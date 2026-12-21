package workspaceprofile

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"datalens/internal/sessionlock"
)

func moveFixture(t *testing.T) (Store, Profile, string) {
	t.Helper()
	store, major, _, p := dataPolicyFixture(t)
	return store, p, filepath.Join(major, ".cadt")
}

func seedMoveFile(t *testing.T, root, name, contents string) {
	t.Helper()
	path := filepath.Join(root, filepath.FromSlash(name))
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(contents), 0o600); err != nil {
		t.Fatal(err)
	}
}

func verifyMoveFile(t *testing.T, root, name, want string) {
	t.Helper()
	got, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(name)))
	if err != nil || string(got) != want {
		t.Fatalf("%s: %q %v, want %q", name, got, err, want)
	}
}

func allowMoveFixture(context.Context, DataRoots) (func(), error) { return func() {}, nil }

func moveMigrator(store Store, quiesce DataQuiesce) *DataMigrator {
	return NewDataMigrator(store, quiesce, func(file *os.File, exclusive bool) (func(), error) {
		lock, err := sessionlock.TryLockOpenFile(file, exclusive)
		if err != nil {
			if errors.Is(err, sessionlock.ErrLocked) {
				return nil, ErrDataBusy
			}
			return nil, err
		}
		return lock.Release, nil
	})
}

func TestWorkspaceDataMoveBothWaysRetainsOriginal(t *testing.T) {
	store, p, original := moveFixture(t)
	files := map[string]string{
		"memory/project.md": "project", "cognition/index/manifest.json": "graph",
		"plan/task.md": "plan", "logs/2026-12-21.jsonl": "log", "patches/001/backup.json": "backup",
		"permissions.json": "deny", "config/git-commit-style.json": "style", "memo/long.md": "note",
		"skills/fixture/SKILL.md": "safe", "tmp/paste.txt": "scratch", "gen/output.txt": "generated",
		"answers/a.md": "answer", "scratch/edit.md": "buffer", "rollback-backup/one": "v1",
		"isolation-archive/kept.patch": "archived", "export-reports/check.txt": "report",
	}
	for name, body := range files {
		seedMoveFile(t, original, name, body)
	}
	seedMoveFile(t, original, "patches/.lock", "runtime only")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	next, err := m.Prepare(ctx, "main-A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	if err != nil || next.Files != len(files) || !next.Retained || next.AdoptCopy {
		t.Fatalf("prepare: %#v %v", next, err)
	}
	if _, err := os.Stat(next.To); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("prepare created target: %v", err)
	}
	if _, err := m.Apply(ctx, "main-B", next.Ticket); !errors.Is(err, ErrConflict) {
		t.Fatalf("borrowed receipt accepted: %v", err)
	}
	saved, err := m.Apply(ctx, "main-A", next.Ticket)
	if err != nil || saved.WorkspaceDataLocation != DataInApp || saved.Revision != p.Revision+1 {
		t.Fatalf("apply: %#v %v", saved, err)
	}
	for name, body := range files {
		verifyMoveFile(t, original, name, body)
		verifyMoveFile(t, next.To, name, body)
	}
	if _, err := os.Stat(filepath.Join(next.To, "patches", ".lock")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("copied runtime lock: %v", err)
	}
	fresh := moveMigrator(store, allowMoveFixture)
	back, err := fresh.Prepare(ctx, "restarted-main", DataMoveRequest{saved.ID, saved.Revision, DataInProject})
	if err != nil || !back.AdoptCopy || back.To != original {
		t.Fatalf("verified retained target: %#v %v", back, err)
	}
	last, err := fresh.Apply(ctx, "restarted-main", back.Ticket)
	if err != nil || last.WorkspaceDataLocation != DataInProject || last.Revision != saved.Revision+1 {
		t.Fatalf("reverse: %#v %v", last, err)
	}
	for name, body := range files {
		verifyMoveFile(t, original, name, body)
		verifyMoveFile(t, next.To, name, body)
	}
}

func TestWorkspaceDataMoveCancelExpiryAndStaleRev(t *testing.T) {
	store, p, original := moveFixture(t)
	seedMoveFile(t, original, "memory/n.md", "one")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	now := time.Unix(1234567, 0)
	m.now = func() time.Time { return now }
	req := DataMoveRequest{p.ID, p.Revision, DataInApp}
	move, err := m.Prepare(ctx, "A", req)
	if err != nil {
		t.Fatal(err)
	}
	m.Cancel("A", move.Ticket)
	if _, err = m.Apply(ctx, "A", move.Ticket); !errors.Is(err, ErrConflict) {
		t.Fatalf("cancelled ticket: %v", err)
	}
	if _, err := os.Lstat(move.To); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("cancel wrote: %v", err)
	}
	move, err = m.Prepare(ctx, "A", req)
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(dataTicketTTL)
	if _, err = m.Apply(ctx, "A", move.Ticket); !errors.Is(err, ErrConflict) {
		t.Fatalf("expired ticket: %v", err)
	}
	move, err = m.Prepare(ctx, "A", req)
	if err != nil {
		t.Fatal(err)
	}
	saved, _, err := store.Save(SaveRequest{ID: p.ID, ExpectedRevision: p.Revision, Name: "changed", Roots: p.Roots})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = m.Apply(ctx, "A", move.Ticket); !errors.Is(err, ErrConflict) {
		t.Fatalf("stale ticket: %v", err)
	}
	got, _ := store.ResolveDataRoots(p.Roots[0].Path)
	if got.Revision != saved.Revision || got.Location != DataInProject {
		t.Fatalf("mutated policy: %#v", got)
	}
	verifyMoveFile(t, original, "memory/n.md", "one")
}

func TestWorkspaceDataMoveCanRecoverAfterProfileWriteFailure(t *testing.T) {
	store, p, original := moveFixture(t)
	seedMoveFile(t, original, "logs/one.jsonl", "one")
	var fail bool
	diskFull := errors.New("fixture profile write unavailable")
	store.LockWriter = func(path string) (func(), error) {
		if fail && strings.HasSuffix(path, profileFile+".lock") {
			return nil, diskFull
		}
		return func() {}, nil
	}
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	req := DataMoveRequest{p.ID, p.Revision, DataInApp}
	one, err := m.Prepare(ctx, "A", req)
	if err != nil {
		t.Fatal(err)
	}
	fail = true
	if _, err = m.Apply(ctx, "A", one.Ticket); !errors.Is(err, diskFull) {
		t.Fatalf("unhandled config failure %v", err)
	}
	got, _ := store.ResolveDataRoots(p.Roots[0].Path)
	if got.Location != DataInProject || got.Revision != p.Revision {
		t.Fatalf("old policy was lost %#v", got)
	}
	verifyMoveFile(t, original, "logs/one.jsonl", "one")
	verifyMoveFile(t, one.To, "logs/one.jsonl", "one")
	if _, err = m.Apply(ctx, "A", one.Ticket); !errors.Is(err, ErrConflict) {
		t.Fatalf("replayed crash ticket %v", err)
	}
	fail = false
	m = moveMigrator(store, allowMoveFixture)
	two, err := m.Prepare(ctx, "new-window", req)
	if err != nil || !two.AdoptCopy {
		t.Fatalf("prior copy not detected: %#v %v", two, err)
	}
	if _, err = m.Apply(ctx, "new-window", two.Ticket); err != nil {
		t.Fatal(err)
	}
}

func TestWorkspaceDataMoveRefusesCollisionAndSourceChanges(t *testing.T) {
	store, p, original := moveFixture(t)
	seedMoveFile(t, original, "memory/n.md", "one")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	req := DataMoveRequest{p.ID, p.Revision, DataInApp}
	one, err := m.Prepare(ctx, "A", req)
	if err != nil {
		t.Fatal(err)
	}
	seedMoveFile(t, original, "memory/n.md", "two")
	if _, err = m.Apply(ctx, "A", one.Ticket); !errors.Is(err, ErrDataChanged) {
		t.Fatalf("changed source used %v", err)
	}
	seedMoveFile(t, one.To, "memory/n.md", "different")
	conflict, err := m.Prepare(ctx, "A", req)
	if err != nil {
		t.Fatalf("collision prepare: %v", err)
	}
	if conflict.Status != "unknown" || !conflict.CanReplace || conflict.Conflict == nil {
		t.Fatalf("collision not reported in preview: %#v", conflict)
	}
	if _, err = m.Apply(ctx, "A", conflict.Ticket); !errors.Is(err, ErrDataCollision) {
		t.Fatalf("collision overwritten without choice: %v", err)
	}
	verifyMoveFile(t, original, "memory/n.md", "two")
	verifyMoveFile(t, one.To, "memory/n.md", "different")
}

func TestWorkspaceDataMoveDoesNotVisitLinkedCheckout(t *testing.T) {
	store, p, original := moveFixture(t)
	seedMoveFile(t, original, "worktree/registered/.git", "gitdir: some-unrelated-location")
	m := moveMigrator(store, allowMoveFixture)
	if _, err := m.Prepare(context.Background(), "A", DataMoveRequest{p.ID, p.Revision, DataInApp}); !errors.Is(err, ErrDataBusy) {
		t.Fatalf("nonempty worktree not a blocker: %v", err)
	}
}

func TestWorkspaceDataMoveLeaseCoversManagedWrite(t *testing.T) {
	store, p, original := moveFixture(t)
	seedMoveFile(t, original, "logs/a", "one")
	var mu sync.Mutex
	locks := make(map[string]bool)
	store.LockWriter = func(path string) (func(), error) {
		mu.Lock()
		defer mu.Unlock()
		if locks[path] {
			return nil, ErrDataBusy
		}
		locks[path] = true
		return func() { mu.Lock(); delete(locks, path); mu.Unlock() }, nil
	}
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	req := DataMoveRequest{p.ID, p.Revision, DataInApp}
	ticket, err := m.Prepare(ctx, "A", req)
	if err != nil {
		t.Fatal(err)
	}
	err = m.WithWorkspaceData(ctx, p.Roots[0].Path, func(got DataRoots) error {
		if got.WorkspaceDataRoot != original {
			t.Fatalf("wrong writer roots: %#v", got)
		}
		if _, err := m.Apply(ctx, "A", ticket.Ticket); !errors.Is(err, ErrDataBusy) {
			t.Fatalf("competing migration ran: %v", err)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(ticket.To); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("busy transition wrote: %v", err)
	}
	fresh, err := m.Prepare(ctx, "A", req)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = m.Apply(ctx, "A", fresh.Ticket); err != nil {
		t.Fatal(err)
	}
}
