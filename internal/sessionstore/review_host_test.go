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
	write := TurnFileWrite{Session: session, Workspace: project, Turn: "turn-A", OpID: "op-0", Path: filepath.Join(project, "x0.txt"), Rel: "x0.txt", Encoding: "utf-8", EOL: "LF", Absent: true}
	if res, err := service.AISaveFileChecked(a, write); err != nil || res.Rejected == "" {
		t.Fatal("unleased", err)
	}
	lease, err := service.AISessionLeaseAcquire(a, session, "test", "", 0)
	if err != nil || !lease.Acquired {
		t.Fatal(lease, err)
	}
	defer service.AISessionLeaseRelease(a, session)
	write.Stamp = lease.WriteStamp
	if status, e := service.AISessionLeaseStatus(session); e != nil || status.WriteStamp != "" {
		t.Fatal("status disclosed write identity")
	}
	path := write.Path
	if err := os.WriteFile(path, []byte("uncommitted user work"), 0600); err != nil {
		t.Fatal(err)
	}
	ver, err := fileio.DocumentVersion(path)
	if err != nil {
		t.Fatal(err)
	}
	write.Absent, write.Expected, write.Content = false, ver, "forbidden"
	if res, err := service.AISaveFileChecked(b, write); err != nil || res.Rejected == "" {
		t.Fatal("another window saved")
	}
	write.OpID, write.Content = "op-1", "uncommitted user work plus round"
	save, err := service.AISaveFileChecked(a, write)
	if err != nil || save.Saved == nil || !save.Saved.OK || !save.Captured {
		t.Fatal("capture failed", err)
	}
	token := save.ReviewToken
	if _, err := service.AITurnReviewSeal(b, session, write.Turn, token, false, false, 1, 7); !errors.Is(err, errReviewDenied) {
		t.Fatal("foreign seal")
	}
	write.Expected, write.Content = save.Saved.Version, "duplicate"
	if res, err := service.AISaveFileChecked(a, write); err != nil || res.Rejected == "" {
		t.Fatal("replay accepted")
	}
	// 模拟一小时到期：活跃租约不能被回收；再次修改只存连续链的首尾。
	p := service.reviewPending[token]
	service.reapReview(p)
	write.OpID, write.Content = "op-next", "final"
	if res, e := service.AISaveFileChecked(a, write); e != nil || !res.Captured || res.ReviewToken != token {
		t.Fatal("long turn lost capture", e)
	}
	write.Path, write.Rel, write.Expected, write.Absent = filepath.Join(project, "new.md"), "new.md", "", true
	write.OpID, write.Content = "op-2", "new"
	save, err = service.AISaveFileChecked(a, write)
	if err != nil || save.Saved == nil || !save.Saved.OK {
		t.Fatal("create", err)
	}
	write.OpID, write.Content = "op-3", "must not clobber"
	save, err = service.AISaveFileChecked(a, write)
	if err != nil || save.Saved == nil || !save.Saved.Conflict {
		t.Fatal("existing create", save, err)
	}
	if err := service.AISessionLeaseRelease(a, session); err != nil {
		t.Fatal(err)
	}
	write.OpID = "op-4"
	if res, err := service.AISaveFileChecked(a, write); err != nil || res.Rejected == "" {
		t.Fatal("late write accepted")
	}
	note, err := service.AITurnReviewSeal(a, session, "turn-A", token, false, false, 100, 7)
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
	if err != nil || len(data.Records) != 2 || data.Records[0].Before != "uncommitted user work" || data.Records[0].After != "final" || data.Records[1].BeforeExists {
		t.Fatal(data, err)
	}
	// The same native path can still certify a no-replace create in recent
	// mode. A subsequent ordinary chat with zero controlled writes cannot evict it.
	l, e := reopened.AISessionLeaseAcquire(a, session, "test", "", 0)
	if e != nil || !l.Acquired {
		t.Fatal("lease", e)
	}
	write.Turn, write.OpID, write.Content = "create-only", "op-5", "body"
	write.Path, write.Rel = filepath.Join(project, "new2.md"), "new2.md"
	if res, e := reopened.AISaveFileChecked(a, write); e != nil || res.Rejected == "" {
		t.Fatal("stale lease accepted")
	}
	write.Stamp = l.WriteStamp
	created, e := reopened.AISaveFileChecked(a, write)
	t2 := created.ReviewToken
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
	if len(reopened.reviewPending) != 0 {
		t.Fatal("chat-only turn allocated review state")
	}
	if e = reopened.AISessionLeaseRelease(a, session); e != nil {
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
func TestTurnWriteIndependentOfReview(t *testing.T) {
	for _, mode := range []string{"disabled", "unavailable", "broken-store", "busy", "cleared", "capacity", "mismatch", "private", "orphan"} {
		t.Run(mode, func(t *testing.T) {
			project := t.TempDir()
			store := NewBucketed(t.TempDir())
			id := "write-" + mode
			seedHeaderBody(t, store, id, filepath.ToSlash(project))
			root := filepath.Join(t.TempDir(), "review")
			if mode == "unavailable" {
				root = ""
			}
			if mode == "broken-store" {
				if e := os.WriteFile(root, []byte("not a directory"), 0600); e != nil {
					t.Fatal(e)
				}
			}
			s := NewService(Deps{Store: store, ReviewRoot: root, Owner: func(context.Context) string { return "main" }})
			ctx := context.Background()
			lease, e := s.AISessionLeaseAcquire(ctx, id, "turn", "", 0)
			if e != nil || !lease.Acquired {
				t.Fatal("lease", e)
			}
			defer s.AISessionLeaseRelease(ctx, id)
			defer CloseReviewOwner(s, "main")
			w := TurnFileWrite{Session: id, Stamp: lease.WriteStamp, OpID: "first", Path: filepath.Join(project, "file.txt"), Content: "one", Absent: true, Encoding: "utf-8", Workspace: project, Turn: "turn-1", Rel: "file.txt"}
			switch mode {
			case "disabled":
				w.Turn = ""
			case "private":
				w.Rel = ".env"
				w.Path = filepath.Join(project, w.Rel)
			case "mismatch":
				w.Rel = "elsewhere.txt"
			case "busy":
				s.reviewLife.Lock()
			}
			first, err := s.AISaveFileChecked(ctx, w)
			if mode == "busy" {
				s.reviewLife.Unlock()
			}
			if err != nil || first.Saved == nil || !first.Saved.OK {
				t.Fatal("create", err)
			}
			p := s.reviewPending[first.ReviewToken]
			switch mode {
			case "cleared":
				// 模拟第 2 次写已开始观察、保存后才返回回执；清空必须赢。
				if p == nil {
					t.Fatal("missing observer")
				}
				late := s.observeTurnWrite(ctx, &w, p.lease)
				BeginReviewSelection(s, "main", id)(true)
				if late == nil || s.AITurnReviewClear(ctx, id, project) != nil {
					t.Fatal("clear")
				}
				if s.recordTurnWrite(late, &w, &fileio.WriteReceipt{After: "late"}) || p.records != nil {
					t.Fatal("late receipt recreated a cleared record")
				}
			case "capacity":
				if p == nil {
					t.Fatal("no receipt")
				}
				p.bytes = 4 << 20
			case "orphan":
				if p == nil {
					t.Fatal("no receipt")
				}
				s.AISessionLeaseRelease(ctx, id)
				s.reapReview(p)
				if len(s.reviewPending) != 0 || p.records != nil {
					t.Fatal("orphan leaked")
				}
				return
			default:
				if first.Captured {
					t.Fatal("unexpected capture")
				}
			}
			w.OpID = "create-again"
			if r, e := s.AISaveFileChecked(ctx, w); e != nil || r.Saved == nil || !r.Saved.Conflict {
				t.Fatal("clobbered existing file", e)
			}
			w.OpID, w.Absent, w.Expected, w.Content = "next", false, first.Saved.Version, "two"
			r, e := s.AISaveFileChecked(ctx, w)
			if e != nil || r.Saved == nil || !r.Saved.OK || (mode != "busy" && r.Captured) {
				t.Fatal("save", e)
			}
			w.OpID, w.Content = "stale", "do not write"
			if r, e := s.AISaveFileChecked(ctx, w); e != nil || r.Saved == nil || !r.Saved.Conflict {
				t.Fatal("lost version check", e)
			}
			if b, e := os.ReadFile(w.Path); e != nil || string(b) != "two" {
				t.Fatal("incorrect final content", e)
			}
			if mode == "cleared" && len(s.reviewPending) != 0 {
				t.Fatal("resurrected cleared review")
			}
		})
	}
}

func TestTurnWriteLateReleaseAfterWindowClose(t *testing.T) {
	ctx := context.Background()
	s := NewService(Deps{Store: NewBucketed(t.TempDir()), Owner: func(context.Context) string { return "reopened-window" }})
	id := "test-write-release"
	old, e := s.AISessionLeaseAcquire(ctx, id, "turn", "", 0)
	if e != nil || !old.Acquired {
		t.Fatal("initial acquire", e)
	}
	defer s.AISessionLeaseReleaseByOwner("reopened-window")
	entry, denied := claimTurnWrite(&TurnFileWrite{Session: id, Stamp: old.WriteStamp, OpID: "first"}, "reopened-window")
	if denied != "" {
		t.Fatal(denied)
	}
	s.AISessionLeaseReleaseByOwner("reopened-window")
	fresh, e := s.AISessionLeaseAcquire(ctx, id, "turn", "", 0)
	if e != nil || !fresh.Acquired || fresh.WriteStamp == old.WriteStamp {
		t.Fatal("new acquire", e)
	}
	releaseLeaseEntry(id, "reopened-window", entry)
	if status, e := s.AISessionLeaseStatus(id); e != nil || !status.Acquired {
		t.Fatal("late release dropped the new lease", e)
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
