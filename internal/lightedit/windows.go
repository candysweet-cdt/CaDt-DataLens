package lightedit

// The native shell owns window creation, dialogs and teardown. This coordinator
// owns path reservations and document sessions without any GUI dependency.
import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"sync"
	"time"
)

// View values are comparable live window handles, never a typed nil.
type View interface {
	Name() string
	ForceClosed() bool
	MarkForceClose()
	SetDirty(bool)
}

type Host struct {
	BeforeCommitClose func(target View, all bool) (release func(), ok bool)
	*Windows
	Get      func(string) View
	Exiting  func() bool
	NextName func() string
	Create   func(string, string)
	Activate func(View)
	Emit     func(View, string, string)
	Close    func(View)
	Quit     func()
	Warn     func(string, ...any)
	Deliver  func(View, string, int, int)
}

type Windows struct {
	Launches   LaunchQueue
	sync.Mutex // registration, path reservations and close gates only
	slots      map[string]*lightSlot
	closing    bool
}

type lightSlot struct {
	mounted, locked bool
	cursor          Cursor
	cursorRevision  int
	focusedAt       int64
	op              *operation
	closed          chan struct{}
	line, column    int
	owner, key      string // guarded by Windows
	ready           chan struct{}
	mu              sync.Mutex // per-document operations, never held while waiting for UI
	session         Session
	drop            string
	request         string
	ack             chan bool
	accepted        bool
}

func (l *Windows) Remove(name string) {
	l.Launches.Ready(name)
	l.Lock()
	slot := l.slots[name]
	delete(l.slots, name)
	l.Unlock()
	if slot != nil {
		if slot.closed != nil {
			close(slot.closed)
		}
		slot.mu.Lock()
		slot.finish("unconfirmed")
		slot.mu.Unlock()
	}
}

func (l *Windows) Dropped(name string, paths []string) {
	l.Lock()
	slot := l.slots[name]
	l.Unlock()
	if slot == nil {
		return
	}
	slot.mu.Lock()
	slot.drop = ""
	if len(paths) == 1 {
		slot.drop = paths[0]
	}
	slot.mu.Unlock()
}

func (l *Windows) findLocked(owner, key string) string {
	for name, s := range l.slots {
		if s.owner == owner && s.key == key {
			return name
		}
	}
	return ""
}

func (a Host) Open(ctx context.Context, parent View, dir, owner, path string) error {
	_, err := a.Launch(ctx, parent, dir, owner, path, 0, 0, true)
	return err
}

// Launch creates a process-owned window when parent is nil. Cold start must
// return before Wails.Run, so only the in-app path waits for a renderer ack.
func (a Host) Launch(ctx context.Context, parent View, dir, owner, path string, line, column int, wait bool) (string, error) {
	parentName := ""
	if parent != nil {
		parentName = parent.Name()
	}
	if !filepath.IsAbs(path) {
		return "", errors.New("请选择已保存的本地文件")
	}
	key, err := Key(path)
	if err != nil {
		return "", err
	}
	host := a.Windows
	host.Lock()
	if host.closing || a.Exiting() || (parent != nil && (a.Get(parentName) != parent || parent.ForceClosed())) {
		host.Unlock()
		return "", errors.New("正在关闭窗口，暂不能打开文件")
	}
	name := host.findLocked(parentName, key)
	slot := host.slots[name]
	create := slot == nil
	if create {
		name = a.NextName()
		if host.slots == nil {
			host.slots = make(map[string]*lightSlot)
		}
		if owner == "" {
			owner = "window:" + parentName
		}
		slot = &lightSlot{closed: make(chan struct{}), key: key, owner: parentName, line: line, column: column, ready: make(chan struct{}),
			session: Session{Path: path, Dir: dir, Owner: owner}}
		host.slots[name] = slot
	}
	host.Unlock()
	if create {
		a.Create(name, parentName)
	} else if st := a.Get(name); st != nil {
		a.Activate(st)
	}
	if !wait && create {
		return name, nil
	}
	select {
	case <-ctx.Done():
		return "", ctx.Err()
	case <-time.After(12 * time.Second):
		return "", errors.New("轻量编辑窗未确认就绪，已保留窗口，请在该窗重试")
	case <-slot.closed:
		return "", errors.New("轻量编辑窗已关闭")
	case <-slot.ready:
		slot.mu.Lock()
		mounted := slot.mounted && slot.request == "" && !slot.accepted
		slot.mu.Unlock()
		if !mounted {
			return "", errors.New("轻量编辑窗尚未就绪，请在该窗重试")
		}
		view := a.Get(name)
		host.Lock()
		current := host.slots[name] == slot && slot.key == key && !host.closing
		host.Unlock()
		if view == nil || !current {
			return "", errors.New("轻量编辑窗已关闭或切换文件")
		}
		if !create && line > 0 {
			a.Emit(view, "light-editor-goto", fmt.Sprintf("%d:%d", line, max(1, column)))
		}
		return name, nil
	}
}

// Unowned windows belong to this process. Preserve their original draft namespace.
func (l *Windows) Adopt(name string) {
	l.Lock()
	defer l.Unlock()
	for _, s := range l.slots {
		if s.owner == "" {
			s.owner = name
		}
	}
}

func (l *Windows) HasUnowned() bool {
	l.Lock()
	defer l.Unlock()
	for _, s := range l.slots {
		if s.owner == "" {
			return true
		}
	}
	return false
}

func (a Host) prepareLight(slot *lightSlot, path string, reload bool) (*Reply, error) {
	key, err := Key(path)
	if err != nil {
		return nil, err
	}
	a.Windows.Lock()
	other := a.Windows.findLocked(slot.owner, key)
	isSelf := other != "" && a.Windows.slots[other] == slot
	a.Windows.Unlock()
	if isSelf && !reload && slot.session.Generation > 0 {
		return nil, errors.New("已在当前窗口打开")
	}
	if other != "" && !isSelf {
		if st := a.Get(other); st != nil {
			a.Activate(st)
		}
		return nil, errors.New("已前置目标文件所在窗口，当前文件未切换")
	}
	return slot.session.Prepare(path, reload && slot.session.Dirty)
}

// Command accepts a path only in picked, supplied by the trusted host.
func (a Host) Command(st View, command string, generation, revision int, text, picked string) (*Reply, error) {
	a.Windows.Lock()
	slot := a.Windows.slots[st.Name()]
	ownerName := ""
	if slot != nil {
		ownerName = slot.owner
	}
	a.Windows.Unlock()
	if slot == nil || (ownerName != "" && a.Get(ownerName) == nil) {
		return nil, ErrStale
	}
	slot.mu.Lock()
	defer slot.mu.Unlock()
	s := &slot.session
	if a.Get(st.Name()) != st || slot.accepted {
		return nil, ErrStale
	}
	if command == "boot" {
		if slot.request != "" {
			return nil, ErrStale
		}
		// Invalidate every outstanding call from a previous renderer.
		slot.finish("unconfirmed")
		slot.mounted = false
		slot.cursorRevision = 0
		s.Generation++
		// No buffer exists in the new renderer until commit. In particular a
		// missing file must not strand a failed boot behind a close vote.
		s.Dirty, s.Version, s.Revision = false, "", 0
		r, err := s.Prepare(s.Path, false)
		if err == nil {
			r.Line, r.Column = slot.line, slot.column
			slot.line, slot.column = 0, 0
		}
		return r, err
	}
	if generation != s.Generation {
		return nil, ErrStale
	}
	r := &Reply{Generation: s.Generation}
	switch command {
	case "metadata", "focus":
		return r, slot.metadata(revision, text, command == "focus")
	case "action", "action-decline", "action-done":
		return a.operationCommand(slot, command, text)
	case "choose", "copy":
		if picked == "" {
			return r, nil
		}
		if command == "copy" {
			return &Reply{Generation: s.Generation, Notice: "已另存 UTF-8 副本，当前文件未切换"}, SaveCopy(picked, text)
		}
		return a.prepareLight(slot, picked, false)
	case "drop":
		path := slot.drop
		slot.drop = ""
		if path == "" {
			return nil, errors.New("请拖入一个文件；多项或目录请用完整界面")
		}
		return a.prepareLight(slot, path, false)
	case "reload":
		return a.prepareLight(slot, s.Path, true)
	case "commit", "discard-commit":
		path, e := s.Target(revision)
		if e != nil {
			return nil, e
		}
		key, e := Key(path)
		if e != nil {
			return nil, e
		}
		a.Windows.Lock()
		defer a.Windows.Unlock()
		if a.Windows.slots[st.Name()] != slot || slot.request != "" || a.closing {
			return nil, ErrStale
		}
		if slot.op != nil && (slot.op.ticket != revision || slot.op.path != path) {
			return nil, ErrStale
		}
		if other := a.Windows.findLocked(slot.owner, key); other != "" && other != st.Name() {
			return nil, errors.New("该文件已在其他窗口打开")
		}
		reply, e := s.Commit(revision, command == "discard-commit")
		if e == nil {
			slot.key = key
			slot.mounted = false
			slot.cursorRevision = 0
			slot.cursor = Cursor{}
			st.SetDirty(false)
		}
		return reply, e
	case "ready":
		a.Launches.Ready(st.Name())
		select {
		case <-slot.ready:
		default:
			close(slot.ready)
		}
		return r, nil
	case "full":
		owner := a.Get(ownerName)
		if ownerName != "" && owner == nil {
			return nil, ErrStale
		}
		line, col := 1, 1
		_, _ = fmt.Sscanf(text, "%d:%d", &line, &col)
		a.Deliver(owner, s.Path, max(1, line), max(1, col))
		return r, nil
	case "approve", "cancel":
		if slot.request == "" || text != slot.request || slot.ack == nil {
			return nil, ErrStale
		}
		slot.accepted = command == "approve"
		slot.ack <- slot.accepted
		slot.ack = nil
		return r, nil
	}
	r, err := s.Apply(command, revision, text)
	if err == nil {
		st.SetDirty(s.Dirty)
	}
	return r, err
}
