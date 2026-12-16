package lightedit

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type fakeView struct {
	name          string
	dirty, closed atomic.Bool
}

func (f *fakeView) Name() string      { return f.name }
func (f *fakeView) SetDirty(b bool)   { f.dirty.Store(b) }
func (f *fakeView) ForceClosed() bool { return f.closed.Load() }
func (f *fakeView) MarkForceClose()   { f.closed.Store(true) }

func managedFixture(t *testing.T) (Host, *fakeView, *fakeView, *fakeView, string, string) {
	t.Helper()
	doc, a, b := editorFixture(t)
	parent := &fakeView{name: "main1"}
	sibling := &fakeView{name: "main2"}
	child := &fakeView{name: "light-edit-1"}
	k, err := Key(a)
	if err != nil {
		t.Fatal(err)
	}
	l := &Windows{slots: map[string]*lightSlot{child.name: {owner: parent.name, key: k, session: *doc, mounted: true, closed: make(chan struct{})}}}
	views := map[string]View{parent.name: parent, sibling.name: sibling, child.name: child}
	return Host{Windows: l, Get: func(id string) View { return views[id] }, Exiting: func() bool { return false }, Activate: func(View) {}, Warn: func(string, ...any) {}}, parent, sibling, child, a, b
}

func TestManageScopeRecoveryAndOpaquePayload(t *testing.T) {
	h, parent, other, child, path, _ := managedFixture(t)
	ctx := context.Background()
	get := func(p View, action string, doc int) *Result {
		return h.Manage(ctx, p, "", "", action, child.name, "", 0, 0, doc)
	}
	for _, action := range []string{"get_light_window", "focus_light_window", "close_light_window"} {
		if v := get(other, action, 1); v.Status != "already_closed" || v.Window != nil {
			t.Fatal(v)
		}
	}
	if len(get(other, "list_light_windows", 0).Windows) != 0 {
		t.Fatal("foreign window in list")
	}
	if v := get(parent, "close_light_window", 99); v.Status != "conflict" {
		t.Fatal(v)
	}
	if v := get(parent, "focus_light_window", 0); v.Status != "conflict" {
		t.Fatal("missing generation accepted")
	}
	if v := get(parent, "save", 1); v.Status != "declined" {
		t.Fatal("model save accepted")
	}
	if _, err := h.Command(child, "draft", 1, 1, "private text", ""); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Command(child, "focus", 1, 1, `{"line":2,"column":8,"selection":{"fromLine":1,"toLine":2,"body":"private text"}}`, ""); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Command(child, "metadata", 1, 0, "{}", ""); !errors.Is(err, ErrStale) {
		t.Fatal("out-of-order metadata accepted")
	}
	v := get(parent, "get_light_window", 0)
	if v.Window == nil || v.Window.Path != path || !v.Window.Dirty || v.Window.Revision != 1 || v.Window.Column != 8 {
		t.Fatal(v)
	}
	wire, _ := json.Marshal(v)
	if strings.Contains(string(wire), "private text") {
		t.Fatal("body exposed")
	}
	if _, err := h.Command(child, "boot", 0, 0, "", ""); err != nil {
		t.Fatal(err)
	}
	if v := get(parent, "get_light_window", 0); v.Status != "unconfirmed" || v.Window != nil {
		t.Fatal("recovering editor still visible")
	}
	if _, err := h.Command(child, "save", 1, 1, "late", ""); !errors.Is(err, ErrStale) {
		t.Fatal("stale renderer mutated document")
	}
}

func TestManagedSwitchTokenAndCancellation(t *testing.T) {
	h, parent, _, child, original, next := managedFixture(t)
	events := make(chan string, 1)
	h.Emit = func(_ View, _ string, token string) { events <- token }
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	outcome := make(chan *Result, 1)
	go func() {
		outcome <- h.Manage(ctx, parent, "", "", "switch_light_window_file", child.name, next, 1, 1, 1)
	}()
	var token string
	select {
	case token = <-events:
	case <-ctx.Done():
		t.Fatal("no request")
	}
	if _, err := h.Command(child, "action", 1, 0, "wrong", ""); !errors.Is(err, ErrStale) {
		t.Fatal("bad token accepted")
	}
	r, err := h.Command(child, "action", 1, 0, token, "")
	if err != nil || r.Ticket == 0 {
		t.Fatal(r, err)
	}
	cancel()
	if v := <-outcome; v.Status != "unconfirmed" {
		t.Fatal(v)
	}
	if _, err := h.Command(child, "commit", 1, r.Ticket, "", ""); !errors.Is(err, ErrStale) {
		t.Fatal("late switch accepted")
	}
	if got := h.summary(parent.name, child.name); got == nil || got.Path != original {
		t.Fatal(got)
	}
}

func TestPendingDirtyVoteIsNotAutomaticDiscard(t *testing.T) {
	h, parent, _, child, _, _ := managedFixture(t)
	if _, err := h.Command(child, "draft", 1, 1, "unsaved", ""); err != nil {
		t.Fatal(err)
	}
	ack := make(chan string, 2)
	h.Emit = func(v View, event, token string) {
		if event == "light-close-request" {
			if _, err := h.Command(v, "approve", 1, 1, token+"-other", ""); !errors.Is(err, ErrStale) {
				ack <- "forged token"
				return
			}
			if _, err := h.Command(v, "cancel", 1, 1, token, ""); err != nil {
				ack <- fmt.Sprint(err)
				return
			}
		} else if event == "light-close-cancel" {
			ack <- "cancelled"
		}
	}
	if v := h.Manage(context.Background(), parent, "", "", "close_light_window", child.name, "", 0, 0, 1); v.Status != "needs_user" {
		t.Fatal(v)
	}
	select {
	case v := <-ack:
		if v != "cancelled" {
			t.Fatal(v)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("missing cancellation")
	}
	if snap := h.summary(parent.name, child.name); snap == nil || !snap.Dirty || child.ForceClosed() {
		t.Fatal("dirty veto lost edits")
	}
}
func TestUnownedWindowsAdoptOnce(t *testing.T) {
	h, parent, other, child, _, _ := managedFixture(t)
	s := h.slots[child.name]
	s.owner = ""
	if !h.HasUnowned() || len(h.list(parent.name).Windows) != 0 {
		t.Fatal("temporary ownership lost")
	}
	h.Adopt(parent.name)
	h.Adopt(other.name)
	if h.HasUnowned() || h.owned(parent.name, child.name) != s || h.owned(other.name, child.name) != nil {
		t.Fatal("wrong parent after adoption")
	}
	if _, ok := actionKey(filepath.Join(t.TempDir(), "missing")); ok {
		t.Fatal("missing file allowed")
	}
}

func TestFailedRendererBootDoesNotResurrectTheOldSession(t *testing.T) {
	h, parent, _, child, path, _ := managedFixture(t)
	if _, err := h.Command(child, "draft", 1, 1, "recover me", ""); err != nil {
		t.Fatal(err)
	}
	// This is a synthetic file in editorFixture's own test directory.
	if err := os.Rename(path, path+".moved"); err != nil {
		t.Fatal(err)
	}
	if _, err := h.Command(child, "boot", 0, 0, "", ""); err == nil {
		t.Fatal("missing file reopened")
	}
	slot := h.owned(parent.name, child.name)
	if slot.session.Version != "" || slot.session.Dirty || slot.mounted {
		t.Fatal("failed renderer still reports a loaded document")
	}
	for _, cmd := range []string{"clear", "edit", "save", "metadata"} {
		if _, err := h.Command(child, cmd, slot.session.Generation, 2, "{}", ""); !errors.Is(err, ErrStale) {
			t.Fatal(cmd, err)
		}
	}
	if err := os.Rename(path+".moved", path); err != nil {
		t.Fatal(err)
	}
	reopened, err := h.Command(child, "boot", 0, 0, "", "")
	if err != nil || reopened.Draft == nil || *reopened.Draft != "recover me" {
		t.Fatal("draft lost on failed renderer boot", err)
	}
}
