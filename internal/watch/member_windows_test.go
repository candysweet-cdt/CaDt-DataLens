//go:build windows

package watch

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func memberTestEvents() (*Watcher, chan memberWatchNotice) {
	events := make(chan memberWatchNotice, 128)
	w := NewWatcher(Deps{Emit: func(name string, data any) {
		if x, ok := data.(memberWatchNotice); name == "resource-changed" && ok {
			select {
			case events <- x:
			default:
			}
		}
	}})
	return w, events
}

func awaitMember(t *testing.T, events <-chan memberWatchNotice, test func(memberWatchNotice) bool) memberWatchNotice {
	t.Helper()
	wait := time.After(4 * time.Second)
	for {
		select {
		case x := <-events:
			if test(x) {
				return x
			}
		case <-wait:
			t.Fatal("no matching member notice")
			return memberWatchNotice{}
		}
	}
}
func quietMember(t *testing.T, events <-chan memberWatchNotice) {
	t.Helper()
	select {
	case n := <-events:
		t.Fatalf("unexpected member event: %+v", n)
	case <-time.After(240 * time.Millisecond):
	}
}

func TestWorkspaceMemberWatchesReuseAndReleaseWin(t *testing.T) {
	dir := t.TempDir()
	if err := os.Mkdir(filepath.Join(dir, "nested"), 0700); err != nil {
		t.Fatal(err)
	}
	// Updating an existing descendant tests exact-directory behavior.
	// Creating a child may also update the direct directory's entry metadata.
	if err := os.WriteFile(filepath.Join(dir, "nested", "not-visible.txt"), []byte("before"), 0600); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(dir)
	if err != nil {
		t.Fatal(err)
	}
	w, events := memberTestEvents()
	defer w.UnwatchAll()
	a := MemberDirectory{dir, info, "show-a"}
	b := MemberDirectory{dir, info, "show-b"}
	if len(SetWorkspaceMemberDirectories(w, "main", 1, []MemberDirectory{a}, nil)) != 1 {
		t.Fatal("first directory was not accepted")
	}
	_ = awaitMember(t, events, func(n memberWatchNotice) bool { return n.Live && n.Token == "show-a" })
	if len(SetWorkspaceMemberDirectories(w, "main-2", 1, []MemberDirectory{b}, nil)) != 1 {
		t.Fatal("second owner was not accepted into already-ready reader")
	}
	_ = awaitMember(t, events, func(n memberWatchNotice) bool { return n.Live && n.Token == "show-b" })
	w.members.mu.Lock()
	if len(w.members.dirs) != 1 {
		w.members.mu.Unlock()
		t.Fatal("same real directory spawned twice")
	}
	var shared *memberWatchDirectory
	for _, s := range w.members.dirs {
		shared = s
	}
	w.members.mu.Unlock()

	// No idle notifications. An actual write below a direct child may
	// legitimately update that child's directory-entry metadata on Windows,
	// so do not equate a metadata invalidation with recursive monitoring.
	quietMember(t, events)
	SetWorkspaceMemberDirectories(w, "main", 3, nil, nil)
	if got := SetWorkspaceMemberDirectories(w, "main", 2, []MemberDirectory{a}, nil); len(got) != 0 {
		t.Fatal("late request reopened old branch")
	}
	if err := os.WriteFile(filepath.Join(dir, "visible.txt"), []byte("x"), 0600); err != nil {
		t.Fatal(err)
	}
	_ = awaitMember(t, events, func(n memberWatchNotice) bool {
		if n.Owner == "main" {
			t.Fatalf("closed member received a notification: %+v", n)
		}
		return n.Live && n.Owner == "main-2" && n.Token == "show-b" && n.Epoch == 1
	})
	ReleaseWorkspaceMemberDirectories(w, "main-2")
	select {
	case <-shared.done:
	case <-time.After(3 * time.Second):
		t.Fatal("native watch did not close")
	}
	w.members.mu.Lock()
	defer w.members.mu.Unlock()
	if len(w.members.dirs) != 0 {
		t.Fatal("native slot retained after release")
	}
}

func TestWorkspaceMemberWatchesRejectDirectoryReplacementWin(t *testing.T) {
	parent := t.TempDir()
	dir := filepath.Join(parent, "orig")
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	prior, err := os.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	before, err := prior.Stat()
	_ = prior.Close()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(dir, filepath.Join(parent, "old")); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	w, events := memberTestEvents()
	defer w.UnwatchAll()
	SetWorkspaceMemberDirectories(w, "main", 1, []MemberDirectory{{dir, before, "orig-only"}}, nil)
	n := awaitMember(t, events, func(n memberWatchNotice) bool { return n.Token == "orig-only" })
	if n.Live {
		t.Fatal("replacement received a live watch")
	}
	quietMember(t, events)
}

func TestWorkspaceMemberWatchesFailedSlotCannotAcceptNextEpochWin(t *testing.T) {
	home := t.TempDir()
	current, old := filepath.Join(home, "folder"), filepath.Join(home, "held")
	if err := os.Mkdir(current, 0700); err != nil {
		t.Fatal(err)
	}
	f, err := os.Open(current)
	if err != nil {
		t.Fatal(err)
	}
	before, err := f.Stat()
	_ = f.Close()
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Rename(current, old); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(current, 0700); err != nil {
		t.Fatal(err)
	}
	failures := make(chan error, 4)
	events := make(chan memberWatchNotice, 4)
	var w *Watcher
	w = NewWatcher(Deps{Emit: func(_ string, data any) {
		x, ok := data.(memberWatchNotice)
		if !ok {
			return
		}
		if x.Token == "before" && !x.Live {
			if err := os.Rename(current, filepath.Join(home, "replacement")); err != nil {
				failures <- err
				return
			}
			if err := os.Rename(old, current); err != nil {
				failures <- err
				return
			}
			// Exercise the old native-error fanout interval: waiting for this
			// callback before removing the slot used to accept into a dead handle.
			if got := SetWorkspaceMemberDirectories(w, "main", 2, []MemberDirectory{{current, before, "after"}}, nil); len(got) != 1 {
				failures <- fmt.Errorf("new epoch was not accepted: %v", got)
				return
			}
		}
		select {
		case events <- x:
		default:
		}
	}})
	defer w.UnwatchAll()
	SetWorkspaceMemberDirectories(w, "main", 1, []MemberDirectory{{current, before, "before"}}, nil)
	deadline := time.After(4 * time.Second)
	for {
		select {
		case <-deadline:
			t.Fatal("new native watch disappeared after the failed registration")
		case err := <-failures:
			t.Fatal(err)
		case x := <-events:
			if x.Token == "after" && x.Live && x.Epoch == 2 {
				return
			}
		}
	}
}
