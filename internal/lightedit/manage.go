package lightedit

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"time"
)

// These are the only fields exposed to the main window. No recovery text,
// selection contents or credential-bearing editor state is retained.
type Selection struct {
	FromLine   int `json:"fromLine"`
	FromColumn int `json:"fromColumn"`
	ToLine     int `json:"toLine"`
	ToColumn   int `json:"toColumn"`
}

type Cursor struct {
	Line             int        `json:"line"`
	Column           int        `json:"column"`
	FirstVisibleLine int        `json:"firstVisibleLine,omitempty"`
	LastVisibleLine  int        `json:"lastVisibleLine,omitempty"`
	Selection        *Selection `json:"selection,omitempty"`
}

type Summary struct {
	Cursor
	WindowID  string `json:"windowId"`
	Path      string `json:"path"`
	Document  int    `json:"document"`
	Revision  int    `json:"revision"`
	Dirty     bool   `json:"dirty"`
	ReadOnly  bool   `json:"readOnly"`
	Encoding  string `json:"encoding"`
	EOL       string `json:"eol"`
	FocusedAt int64  `json:"focusedAt"`
}

type Result struct {
	Status  string    `json:"status"`
	Windows []Summary `json:"windows"`
	Window  *Summary  `json:"window,omitempty"`
}

type operation struct {
	token, action, path              string
	generation, ticket, line, column int
	done                             chan string
	timer                            *time.Timer
}

func status(name string) *Result { return &Result{Status: name} }

// Never follow a link on behalf of an app action. The session's independent
// path authorization happens before invoking the bridge.
func actionKey(path string) (string, bool) {
	if !localPath(path) {
		return "", false
	}
	path = filepath.Clean(path)
	actual, err := filepath.EvalSymlinks(path)
	if err != nil || !(actual == path || runtime.GOOS == "windows" && strings.EqualFold(path, actual)) {
		return "", false
	}
	info, err := os.Stat(actual)
	if err != nil || !info.Mode().IsRegular() {
		return "", false
	}
	key, err := Key(actual)
	return key, err == nil
}

func (l *Windows) owned(owner, id string) *lightSlot {
	l.Lock()
	defer l.Unlock()
	if slot := l.slots[id]; slot != nil && owner != "" && slot.owner == owner {
		return slot
	}
	return nil
}

func (slot *lightSlot) snapshot(id string) *Summary {
	s := slot.session
	if !slot.mounted || slot.accepted || slot.request != "" || s.Generation == 0 || s.Version == "" {
		return nil
	}
	return &Summary{Cursor: slot.cursor, WindowID: id, Path: s.Path, Document: s.Generation, Revision: max(slot.cursorRevision, s.Revision), Dirty: s.Dirty, ReadOnly: s.ReadOnly || slot.locked, Encoding: s.Encoding, EOL: s.EOL, FocusedAt: slot.focusedAt}
}

// Capture metadata only, then check the path outside both locks.
func (a Host) summary(owner, id string) *Summary {
	slot := a.owned(owner, id)
	if slot == nil || a.Get(id) == nil {
		return nil
	}
	slot.mu.Lock()
	snap := slot.snapshot(id)
	slot.mu.Unlock()
	if snap == nil {
		return nil
	}
	key, ok := actionKey(snap.Path)
	if !ok {
		return nil
	}
	a.Lock()
	current := a.slots[id] == slot && slot.owner == owner && slot.key == key
	a.Unlock()
	if !current {
		return nil
	}
	// The file can be reloaded in place while the filesystem check runs.
	slot.mu.Lock()
	defer slot.mu.Unlock()
	if slot.session.Generation != snap.Document {
		return nil
	}
	return slot.snapshot(id)
}

func (a Host) list(owner string) *Result {
	a.Lock()
	var ids []string
	for id, s := range a.slots {
		if owner != "" && s.owner == owner {
			ids = append(ids, id)
		}
	}
	a.Unlock()
	r := status("listed")
	r.Windows = make([]Summary, 0, len(ids))
	for _, id := range ids {
		if snap := a.summary(owner, id); snap != nil {
			r.Windows = append(r.Windows, *snap)
		}
	}
	sort.Slice(r.Windows, func(i, j int) bool {
		left, right := r.Windows[i], r.Windows[j]
		if left.FocusedAt != right.FocusedAt {
			return left.FocusedAt > right.FocusedAt
		}
		return left.WindowID < right.WindowID
	})
	return r
}

// Called under slot.mu. A late focus or cursor update may not replace more
// recent document metadata. It never alters the file or the saved revision.
func (slot *lightSlot) metadata(rev int, text string, focus bool) error {
	if slot.session.Version == "" || rev < slot.cursorRevision || rev < slot.session.Revision || len(text) > 1024 {
		return ErrStale
	}
	var in struct {
		Cursor
		ReadOnly bool `json:"readOnly"`
	}
	if json.Unmarshal([]byte(text), &in) != nil || in.Line < 0 || in.Column < 0 || in.Line > 1<<30 || in.Column > 1<<30 {
		return ErrStale
	}
	slot.cursor, slot.cursorRevision, slot.locked = in.Cursor, rev, in.ReadOnly
	if focus || slot.focusedAt == 0 {
		slot.focusedAt = time.Now().UnixMilli()
	}
	slot.mounted = true
	return nil
}

// Must hold slot.mu. Timeout invalidates any uncommitted switch ticket;
// no background operation can force a dirty document to be discarded.
func (slot *lightSlot) finish(status string) {
	op := slot.op
	if op == nil {
		return
	}
	slot.op = nil
	if op.timer != nil {
		op.timer.Stop()
	}
	if p := slot.session.pending; p != nil && p.id == op.ticket {
		slot.session.pending = nil
	}
	op.done <- status
}

func (a Host) operationCommand(slot *lightSlot, command, token string) (*Reply, error) {
	op := slot.op
	s := &slot.session
	if op == nil || op.token != token {
		return nil, ErrStale
	}
	r := &Reply{Generation: s.Generation, Line: op.line, Column: op.column, Action: op.action}
	switch command {
	case "action-decline":
		slot.finish("declined")
	case "action-done":
		switch {
		case op.action == "focus" && s.Generation == op.generation:
			slot.finish("focused")
		case op.action == "switch" && slot.mounted && s.Generation == op.generation+1 && s.Path == op.path:
			slot.finish("switched")
		default:
			slot.finish("unconfirmed")
		}
	case "action":
		if op.generation != s.Generation || slot.request != "" || op.ticket != 0 {
			return nil, ErrStale
		}
		if op.action == "switch" {
			if _, ok := actionKey(op.path); !ok {
				slot.finish("declined")
				return nil, ErrStale
			}
			next, err := a.prepareLight(slot, op.path, false)
			if err != nil {
				slot.finish("conflict")
				return nil, err
			}
			op.ticket = next.Ticket
			next.Action, next.Line, next.Column = op.action, op.line, op.column
			return next, nil
		}
	}
	return r, nil
}

func (a Host) Manage(ctx context.Context, parent View, dir, owner, action, id, path string, line, column, expected int) *Result {
	if parent == nil || parent.ForceClosed() || a.Exiting() || a.Get(parent.Name()) != parent || line < 0 || column < 0 || line > 1<<30 || column > 1<<30 {
		return status("declined")
	}
	name := parent.Name()
	switch action {
	case "list_light_windows":
		return a.list(name)
	case "open_light_window", "switch_light_window_file":
		key, ok := actionKey(path)
		if !ok {
			return status("declined")
		}
		a.Lock()
		other := a.findLocked(name, key)
		a.Unlock()
		if action == "open_light_window" {
			opened, err := a.Launch(ctx, parent, dir, owner, path, line, column, true)
			if err != nil {
				return status("unconfirmed")
			}
			snap := a.summary(name, opened)
			if snap == nil {
				return status("unconfirmed")
			}
			if current, ok := actionKey(snap.Path); !ok || current != key {
				return status("conflict")
			}
			result := "opened"
			if other == opened {
				result = "reused"
			}
			return &Result{Status: result, Window: snap}
		}
		if other != "" {
			return &Result{Status: "conflict", Window: a.summary(name, other)}
		}
	case "get_light_window", "focus_light_window", "close_light_window":
	default:
		return status("declined")
	}
	slot := a.owned(name, id)
	view := a.Get(id)
	if slot == nil || view == nil {
		return status("already_closed")
	}
	snap := a.summary(name, id)
	if snap == nil {
		return status("unconfirmed")
	}
	if action == "get_light_window" {
		return &Result{Status: "ready", Window: snap}
	}
	slot.mu.Lock()
	if expected <= 0 || expected != slot.session.Generation || expected != snap.Document || slot.op != nil || slot.request != "" || slot.accepted || a.owned(name, id) != slot || a.Get(id) != view {
		slot.mu.Unlock()
		return status("conflict")
	}
	dirty := slot.session.Dirty
	if action == "close_light_window" {
		// Reserve the exact document before releasing the lock. No later commit
		// may cross the review gate or race the newly registered request.
		accepted := a.ReviewClose(view, false)
		slot.mu.Unlock()
		if !accepted {
			return status("unconfirmed")
		}
		if dirty {
			return status("needs_user")
		}
		select {
		case <-slot.closed:
			return status("closed")
		case <-ctx.Done():
		case <-time.After(4 * time.Second):
		}
		return status("unconfirmed")
	}
	op := &operation{action: "focus", path: path, generation: expected, line: line, column: column, done: make(chan string, 1)}
	if action == "switch_light_window_file" {
		op.action = "switch"
	}
	var nonce [16]byte
	rand.Read(nonce[:])
	op.token = hex.EncodeToString(nonce[:])
	slot.op = op
	expire := func() {
		slot.mu.Lock()
		defer slot.mu.Unlock()
		if slot.op == op {
			slot.finish("unconfirmed")
		}
	}
	timeout := 12 * time.Second
	if dirty && op.action == "switch" {
		timeout = 90 * time.Second
	}
	op.timer = time.AfterFunc(timeout, expire)
	slot.mu.Unlock()
	a.Activate(view)
	a.Emit(view, "light-window-action", op.token)
	if dirty && op.action == "switch" {
		return status("needs_user")
	}
	select {
	case <-ctx.Done():
		expire()
		return status("unconfirmed")
	case state := <-op.done:
		if state != "focused" && state != "switched" {
			return status(state)
		}
		current := a.summary(name, id)
		if current == nil || (state == "focused" && current.Document != expected) || (state == "switched" && current.Document != expected+1) {
			return status("unconfirmed")
		}
		return &Result{Status: state, Window: current}
	}
}
