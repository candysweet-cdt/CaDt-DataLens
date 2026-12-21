//go:build windows

package watch

import (
	"os"
	"path/filepath"
	"sync/atomic"
	"testing"
	"time"
)

func TestOwnedMemoDirectoryScopesAndRevocation(t *testing.T) {
	parent := t.TempDir()
	makeMemo := func(name string) string {
		path := filepath.Join(parent, name, ".cadt", "memo")
		if err := os.MkdirAll(filepath.Join(path, "img"), 0o700); err != nil {
			t.Fatal(err)
		}
		return path
	}
	a, b := makeMemo("a"), makeMemo("a-sibling")
	var appBroadcast atomic.Int32
	w := NewResourceWatcher(Deps{Emit: func(string, any) { appBroadcast.Add(1) }})
	t.Cleanup(w.StopAll)
	var aliveA, aliveB atomic.Bool
	aliveA.Store(true)
	aliveB.Store(true)
	stale := make(chan MemoDirectoryChange, 20)
	others := make(chan MemoDirectoryChange, 20)
	register := func(owner, dir string, live func() bool, recv chan MemoDirectoryChange) error {
		return w.WatchMemoDirectory(owner, dir, live, func(c MemoDirectoryChange) {
			select {
			case recv <- c:
			default:
			}
		})
	}
	if err := register("memo-a", a, aliveA.Load, stale); err != nil {
		t.Fatal(err)
	}
	if err := register("memo-b", b, aliveB.Load, others); err != nil {
		t.Fatal(err)
	}
	write := func(dir, name string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(dir, name), []byte(name), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	wait := func(recv chan MemoDirectoryChange, want func(MemoDirectoryChange) bool) {
		t.Helper()
		deadline := time.After(3 * time.Second)
		for {
			select {
			case change := <-recv:
				if want(change) {
					return
				}
			case <-deadline:
				t.Fatal("directory invalidation did not reach its live owner")
			}
		}
	}
	write(filepath.Dir(filepath.Dir(a)), "unrelated.txt")
	write(a, "not-a-memo.txt")
	write(b, "memo.json")
	wait(others, func(c MemoDirectoryChange) bool { return c.Document })
	select {
	case c := <-stale:
		t.Fatalf("wrong root or unrelated file: %+v", c)
	case <-time.After(220 * time.Millisecond):
	}
	write(a, "img/thumb.png")
	wait(stale, func(c MemoDirectoryChange) bool { return c.Images })
	aliveA.Store(false)
	if got := w.UnwatchByOwner("memo-a"); got != 1 {
		t.Fatalf("released %d", got)
	}
	if err := register("memo-a", a, aliveA.Load, stale); err == nil {
		t.Fatal("late registration was accepted after removal")
	}
	if got := w.UnwatchByOwner("memo-a"); got != 0 {
		t.Fatalf("late slot leaked: %d", got)
	}
	write(b, "img/thumb.png")
	wait(others, func(c MemoDirectoryChange) bool { return c.Images })
	if appBroadcast.Load() != 0 {
		t.Fatal("private memo notification used application-wide paths channel")
	}
}
