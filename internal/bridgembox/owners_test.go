package bridgembox

import (
	"errors"
	"os"
	"sync"
	"testing"
)

type fakeSettings struct {
	enabled bool
	writes  int
	saveErr error
	readErr error
}

func (f *fakeSettings) BridgeEnabled() (bool, error) { return f.enabled, f.readErr }
func (f *fakeSettings) BridgeSetEnabled(enabled bool) error {
	f.writes++
	if f.saveErr == nil {
		f.enabled = enabled
	}
	return f.saveErr
}

func TestMailboxHalfEnabledRollback(t *testing.T) {
	settings := &fakeSettings{saveErr: os.ErrPermission}
	watch := &fakeWatcher{}
	s := New(Config{Root: t.TempDir(), Settings: settings, Watcher: watch})
	defer s.Close()
	if err := s.Toggle("one", true); !errors.Is(err, os.ErrPermission) || s.Enabled() || len(watch.watching) != 0 || len(s.owners) != 0 || s.sweepStop != nil || settings.enabled {
		t.Fatalf("failed save leaked active state: %v", err)
	}
	settings.saveErr = nil
	if err := s.Toggle("one", true); err != nil {
		t.Fatal(err)
	}
	generation := s.sweepStop
	settings.saveErr = os.ErrPermission
	if err := s.Toggle("one", false); !errors.Is(err, os.ErrPermission) || !s.Enabled() || len(watch.watching) != 1 || s.sweepStop != generation || !settings.enabled {
		t.Fatalf("failed disable tore down running mailbox: %v", err)
	}
	settings.readErr = os.ErrInvalid
	if err := s.RestoreOwner("two"); !errors.Is(err, os.ErrInvalid) || len(watch.watching) != 1 {
		t.Fatalf("read error: %v", err)
	}
}

func TestMailboxOwnerLifecycle(t *testing.T) {
	settings := &fakeSettings{}
	watch := &fakeWatcher{}
	alive := true
	s := New(Config{Root: t.TempDir(), Settings: settings, Watcher: watch, OwnerAlive: func(string) bool { return alive }})
	defer s.Close()
	if err := s.RestoreOwner("one"); err != nil || s.Enabled() {
		t.Fatal("restored despite preference", err)
	}
	if err := s.Toggle("one", true); err != nil {
		t.Fatal(err)
	}
	first := s.sweepStop
	if first == nil {
		t.Fatal("no poller")
	}
	if err := s.RestoreOwner("two"); err != nil {
		t.Fatal(err)
	}
	if err := s.Toggle("two", true); err != nil {
		t.Fatal(err)
	}
	if watch.calls != 2 || len(watch.watching) != 2 || s.sweepStop != first || settings.writes != 1 {
		t.Fatal("duplicate registration, setting write or poller")
	}
	s.ReleaseOwner("one")
	s.ReleaseOwner("one")
	if !s.Enabled() || !settings.enabled || len(watch.watching) != 1 || stopped(first) {
		t.Fatal("one close tore down both owners")
	}
	s.ReleaseOwner("two")
	if !stopped(first) || !settings.enabled || s.Enabled() || s.sweepStop != nil || len(watch.watching) != 0 {
		t.Fatal("last close did not cleanly suspend")
	}
	alive = false
	if err := s.Toggle("two", false); !errors.Is(err, ErrDisabled) || !settings.enabled {
		t.Fatal("closed window modified preference", err)
	}
	alive = true
	if err := s.RestoreOwner("three"); err != nil {
		t.Fatal(err)
	}
	mustDeliver(t, s, "s-a", "msg-fresh", "payload")
	if s.sweepStop == first || s.scanPending(first) || !s.scanPending(s.sweepStop) {
		t.Fatal("stale tick ran or new generation failed")
	}
	s.Close()
	s.Close()
	if s.Enabled() || len(watch.watching) != 0 || s.sweepStop != nil || !settings.enabled {
		t.Fatal("teardown leaked running state or changed preference")
	}
	if err := s.RestoreOwner("four"); !errors.Is(err, ErrDisabled) {
		t.Fatal("restarted after teardown", err)
	}
}

func TestMailboxConcurrentRestoreAndClose(t *testing.T) {
	settings := &fakeSettings{enabled: true}
	watch := &fakeWatcher{}
	s := New(Config{Root: t.TempDir(), Settings: settings, Watcher: watch})
	defer s.Close()
	if err := s.RestoreOwner("anchor"); err != nil {
		t.Fatal(err)
	}
	first := s.sweepStop
	var group sync.WaitGroup
	for range 24 {
		group.Add(1)
		go func() {
			defer group.Done()
			if err := s.RestoreOwner("shared"); err != nil {
				t.Error(err)
			}
			s.ReleaseOwner("shared")
		}()
	}
	group.Wait()
	if len(watch.watching) != 1 || len(s.owners) != 1 || s.sweepStop != first || !s.Enabled() {
		t.Fatal("owner map, poller and watcher diverged")
	}
	s.ReleaseOwner("anchor")
	if !stopped(first) || len(watch.watching) != 0 || s.Enabled() {
		t.Fatal("leaked registrations")
	}
}
