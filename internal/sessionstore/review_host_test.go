package sessionstore

import (
	"context"
	"datalens/internal/fileio"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

type receiptOwnerKey struct{}

func TestSideReviewRequiresLiveRegistrationAndNativeChoice(t *testing.T) {
	root := t.TempDir()
	store := NewBucketed(t.TempDir())
	s := NewService(Deps{Store: store, ReviewRoot: t.TempDir(), Owner: func(context.Context) string { return "main" }})
	id := "side-v1-S1"
	ctx := context.Background()
	for _, key := range []string{id, "A", "B"} {
		seedHeaderBody(t, store, key, filepath.ToSlash(root))
	}
	if err := store.WriteMeta(id, `{"sideOf":"A","sideWorkVersion":1,"workspace":"`+filepath.ToSlash(root)+`"}`); err != nil {
		t.Fatal(err)
	}
	live := true
	read := func(confirm func(string) bool) error {
		_, err := ReadSideReview(ctx, s, id, "turn-test", root, func() bool { return live }, confirm)
		return err
	}
	BeginReviewSelection(s, "main", "A")(true)
	BeginReviewSelection(s, "main", id)(true)
	if _, err := s.AITurnReviewRead(ctx, id, "turn-test", root); err == nil {
		t.Fatal("subscription granted side access")
	}
	if err := read(func(string) bool { return false }); err == nil {
		t.Fatal("cancelled")
	}
	if err := read(func(string) bool {
		BeginReviewSelection(s, "main", "B")(true)
		BeginReviewSelection(s, "main", "A")(true)
		return true
	}); err == nil {
		t.Fatal("stale selection")
	}
	if err := read(func(string) bool { return true }); err != nil {
		t.Fatal(err)
	}
	if err := read(func(string) bool { live = false; return true }); err == nil {
		t.Fatal("unmounted")
	}
}

func TestTurnReviewHostLifecycle(t *testing.T) {
	dir := t.TempDir()
	project := filepath.Join(dir, "docs")
	app := filepath.Join(dir, "app")
	if e := os.MkdirAll(project, 0700); e != nil {
		t.Fatal(e)
	}
	store := NewBucketed(filepath.Join(app, "sessions"))
	session := "review-session"
	seedHeaderBody(t, store, session, filepath.ToSlash(project))
	deps := Deps{Store: store, ReviewRoot: filepath.Join(app, "ai-turn-review"), Owner: func(ctx context.Context) string { v, _ := ctx.Value(receiptOwnerKey{}).(string); return v }}
	service := NewService(deps)
	a := context.WithValue(context.Background(), receiptOwnerKey{}, "main")
	b := context.WithValue(context.Background(), receiptOwnerKey{}, "other")
	if _, err := service.AITurnReviewBegin(a, session, "turn-0", project); !errors.Is(err, errReviewDenied) {
		t.Fatal("unleased", err)
	}
	lease, err := service.AISessionLeaseAcquire(a, session, "test", "", 0)
	if err != nil || !lease.Acquired {
		t.Fatal(lease, err)
	}
	defer service.AISessionLeaseRelease(a, session)
	if _, err := service.AITurnReviewBegin(b, session, "turn-0", project); !errors.Is(err, errReviewDenied) {
		t.Fatal("wrong owner", err)
	}
	token, err := service.AITurnReviewBegin(a, session, "turn-A", project)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(project, "x0.txt")
	if err := os.WriteFile(path, []byte("uncommitted user work"), 0600); err != nil {
		t.Fatal(err)
	}
	ver, err := fileio.DocumentVersion(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := service.AITurnReviewSave(b, session, "turn-A", token, "op-0", "x0.txt", "forbidden", "LF", false, "utf-8", ver, false); err == nil {
		t.Fatal("another window saved")
	}
	save, err := service.AITurnReviewSave(a, session, "turn-A", token, "op-1", "x0.txt", "uncommitted user work plus round", "LF", false, "utf-8", ver, false)
	if err != nil || save.Saved == nil || !save.Saved.OK || !save.Attempted {
		t.Fatal(save, err)
	}
	if _, err := service.AITurnReviewSave(a, session, "turn-A", token, "op-1", "x0.txt", "duplicate", "LF", false, "utf-8", save.Saved.Version, false); err == nil {
		t.Fatal("replay accepted")
	}
	save, err = service.AITurnReviewSave(a, session, "turn-A", token, "op-2", "new.md", "new", "LF", false, "utf-8", "", true)
	if err != nil || save.Saved == nil || !save.Saved.OK {
		t.Fatal(save, err)
	}
	save, err = service.AITurnReviewSave(a, session, "turn-A", token, "op-3", "new.md", "must not clobber", "LF", false, "utf-8", "", true)
	if err != nil || save.Saved == nil || !save.Saved.Conflict {
		t.Fatal("existing create", save, err)
	}
	if err := service.AISessionLeaseRelease(a, session); err != nil {
		t.Fatal(err)
	}
	if _, err := service.AITurnReviewSave(a, session, "turn-A", token, "op-4", "x0.txt", "no lease", "LF", false, "utf-8", "", true); err == nil {
		t.Fatal("late write accepted")
	}
	note, err := service.AITurnReviewSeal(a, session, "turn-A", token, false, true, 100, 30)
	if err != nil || note.Status != "partial" {
		t.Fatal(note, err)
	}
	for _, r := range note.Records {
		if r.Before != "" || r.After != "" {
			t.Fatal("seal returned body")
		}
	}
	// Read a reopened service after an independent external edit: do not query Git/disk.
	if err := os.WriteFile(path, []byte("outside later edit"), 0600); err != nil {
		t.Fatal(err)
	}
	reopened := NewService(deps)
	if _, e := reopened.AITurnReviewRead(a, session, "turn-A", project); e == nil {
		t.Fatal("unselected session read", e)
	}
	stale := BeginReviewSelection(reopened, "main", session)
	bselected := BeginReviewSelection(reopened, "main", "other-session")
	bselected(true)
	stale(true)
	if _, e := reopened.AITurnReviewRead(a, session, "turn-A", project); e == nil {
		t.Fatal("late selection retained foreign session")
	}
	BeginReviewSelection(reopened, "main", session)(true)

	data, err := reopened.AITurnReviewRead(a, session, "turn-A", project)
	if err != nil || len(data.Records) != 2 || data.Records[0].Before != "uncommitted user work" || data.Records[1].BeforeExists {
		t.Fatal(data, err)
	}
	// The same native path can still certify a no-replace create in recent
	// mode. A subsequent ordinary chat with zero controlled writes cannot evict it.
	if l, e := reopened.AISessionLeaseAcquire(a, session, "test", "", 0); e != nil || !l.Acquired {
		t.Fatal(l, e)
	}
	t2, e := reopened.AITurnReviewBegin(a, session, "create-only", project)
	if e != nil {
		t.Fatal(e)
	}
	created, e := reopened.AITurnReviewSave(a, session, "create-only", t2, "op-5", "new2.md", "body", "lf", false, "utf-8", "", true)
	if e != nil || created.Saved == nil || !created.Saved.OK {
		t.Fatal(created, e)
	}
	if e = reopened.AISessionLeaseRelease(a, session); e != nil {
		t.Fatal(e)
	}
	latest, e := reopened.AITurnReviewSeal(a, session, "create-only", t2, false, false, 100, 7)
	if e != nil || latest.Status != "ready" {
		t.Fatal(latest, e)
	}
	if l, e := reopened.AISessionLeaseAcquire(a, session, "test", "", 0); e != nil || !l.Acquired {
		t.Fatal(l, e)
	}
	t3, e := reopened.AITurnReviewBegin(a, session, "chat-only", project)
	if e != nil {
		t.Fatal(e)
	}
	if e = reopened.AISessionLeaseRelease(a, session); e != nil {
		t.Fatal(e)
	}
	if _, e = reopened.AITurnReviewSeal(a, session, "chat-only", t3, false, false, 100, 7); e != nil {
		t.Fatal(e)
	}
	latest, e = reopened.AITurnReviewRead(a, session, "create-only", project)
	if e != nil || latest.Status != "ready" || len(latest.Records) != 1 || latest.Records[0].After != "body" {
		t.Fatal(latest, e)
	}
	if _, err := reopened.AITurnReviewRead(a, session, "turn-A", dir); err == nil {
		t.Fatal("foreign workspace param")
	}
	if err := reopened.AISessionDelete(session); err != nil {
		t.Fatal(err)
	}
	if _, err := service.AITurnReviewRead(a, session, "turn-A", project); err == nil {
		t.Fatal("deleted session read")
	}
}
func TestTurnReviewPathRejectsPrivateAndAliases(t *testing.T) {
	dir := t.TempDir()
	app := filepath.Join(dir, "state")
	if e := os.Mkdir(app, 0700); e != nil {
		t.Fatal(e)
	}
	private := filepath.Join(app, "ai-turn-review")
	for _, bad := range []string{"../a.txt", "state/test.txt", ".env", "dir/.git/HEAD", "credentials.json", "secret.txt", "file.pem", "file.bin"} {
		if _, ok := reviewCandidate(dir, bad, private); ok {
			t.Fatal(bad)
		}
	}
	if _, ok := reviewCandidate(dir, "x0.txt", private); !ok {
		t.Fatal("safe x/0 filename excluded")
	}
}
