package memo

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

type callerKey struct{}

type testCaller struct {
	owner string
	key   string
}

func callerCtx(owner, key string) context.Context {
	return context.WithValue(context.Background(), callerKey{}, testCaller{owner: owner, key: key})
}

func callerValues(ctx context.Context) testCaller {
	if ctx == nil {
		return testCaller{}
	}
	if c, ok := ctx.Value(callerKey{}).(testCaller); ok {
		return c
	}
	return testCaller{}
}

func leaseDeps(base string, withIdentity bool) Deps {
	d := Deps{
		AppDataDir:   func() string { return base },
		OwnerForCall: func(ctx context.Context) string { return callerValues(ctx).owner },
	}
	if withIdentity {
		d.CallerKeyForCall = func(ctx context.Context) string { return callerValues(ctx).key }
	}
	return d
}

func seedMemo(t *testing.T, ws, doc string) (string, int64) {
	t.Helper()
	path := filepath.Join(ws, ".cadt", "memo", "memo.json")
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(doc), 0o644); err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return path, info.ModTime().UnixMilli()
}

func readDisk(t *testing.T, path string) (string, int64) {
	t.Helper()
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw), info.ModTime().UnixMilli()
}

func heldOwnerLabel(t *testing.T, d Deps, scope, ws string) string {
	t.Helper()
	st, err := LeaseStatusFor(d, scope, ws)
	if err != nil {
		t.Fatal(err)
	}
	if !st.Acquired {
		t.Fatalf("expected in-process lease held, got %+v", st)
	}
	return st.Owner.Label
}

func TestLateWriteRejectedAfterLeaseTakeover(t *testing.T) {
	base, ws := t.TempDir(), t.TempDir()
	d := leaseDeps(base, true)
	svc := New(d)
	seed := `{"version":1,"blocks":[{"id":"b1","items":[]}]}`
	path, seedMtime := seedMemo(t, ws, seed)
	root := filepath.Dir(path)
	imgDir := filepath.Join(root, "img")

	ctxA := callerCtx("memo-a", "memo-a#1")
	ctxB := callerCtx("memo-b", "memo-b#2")
	st, err := svc.MemoLeaseAcquire(ctxA, "workspace", ws, "label-A")
	if err != nil || !st.Acquired {
		t.Fatalf("A acquire: %+v %v", st, err)
	}
	if got := heldOwnerLabel(t, d, "workspace", ws); !strings.Contains(got, "label-A") {
		t.Fatalf("holder label before release = %q", got)
	}
	if err := svc.MemoLeaseRelease(ctxA, "workspace", ws); err != nil {
		t.Fatal(err)
	}
	stB, err := svc.MemoLeaseAcquire(ctxB, "workspace", ws, "label-B")
	if err != nil || !stB.Acquired {
		t.Fatalf("B acquire: %+v %v", stB, err)
	}
	if got := heldOwnerLabel(t, d, "workspace", ws); !strings.Contains(got, "label-B") {
		t.Fatalf("holder label after takeover = %q", got)
	}

	lateDoc := `{"version":1,"blocks":[{"id":"b1","items":[{"id":"i1","text":"late-A"}]}]}`
	res := svc.MemoSave(ctxA, "workspace", ws, lateDoc, seedMtime)
	if res.OK || !res.Busy || res.Conflict || res.MtimeMs != 0 || !strings.Contains(res.Error, "memo-busy") {
		t.Fatalf("late doc write should be rejected busy, got %+v", res)
	}
	disk, mtime := readDisk(t, path)
	if disk != seed || mtime != seedMtime {
		t.Fatalf("late doc write changed disk/mtime: disk=%q mtime %d->%d", disk, seedMtime, mtime)
	}
	entries, _ := os.ReadDir(root)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), "memo-conflict-") {
			t.Fatalf("rejected lease write created recovery file %s", e.Name())
		}
	}

	rel, imgErr := svc.MemoSaveImage(ctxA, "workspace", ws, pngDataURL(32))
	if imgErr == nil || rel != "" || !strings.Contains(imgErr.Error(), "memo-busy") {
		t.Fatalf("late image write should be rejected, rel=%q err=%v", rel, imgErr)
	}
	if _, err := os.Stat(imgDir); !os.IsNotExist(err) {
		t.Fatalf("rejected image write created img dir: %v", err)
	}
	if got := heldOwnerLabel(t, d, "workspace", ws); !strings.Contains(got, "label-B") {
		t.Fatalf("rejected write changed holder: %q", got)
	}

	docB := `{"version":1,"blocks":[{"id":"b1","items":[{"id":"i2","text":"B-ok"}]}]}`
	okB := svc.MemoSave(ctxB, "workspace", ws, docB, seedMtime)
	if !okB.OK {
		t.Fatalf("holder B save failed: %+v", okB)
	}
	relB, err := svc.MemoSaveImage(ctxB, "workspace", ws, pngDataURL(16))
	if err != nil || !strings.HasPrefix(relB, "img/img-") {
		t.Fatalf("holder B image save failed: rel=%q err=%v", relB, err)
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(relB))); err != nil {
		t.Fatalf("holder B image not on disk: %v", err)
	}

	// 重新取得租约后可重试 A 的草稿，成功落盘。
	if err := svc.MemoLeaseRelease(ctxB, "workspace", ws); err != nil {
		t.Fatal(err)
	}
	reacquired, err := svc.MemoLeaseAcquire(ctxA, "workspace", ws, "label-A2")
	if err != nil || !reacquired.Acquired {
		t.Fatalf("A reacquire: %+v %v", reacquired, err)
	}
	_, baseMtime := readDisk(t, path)
	retry := svc.MemoSave(ctxA, "workspace", ws, lateDoc, baseMtime)
	if !retry.OK {
		t.Fatalf("retry after reacquire failed: %+v", retry)
	}
	if disk, _ := readDisk(t, path); disk != lateDoc {
		t.Fatalf("retry disk mismatch: %q", disk)
	}
	if _, err := svc.MemoSaveImage(ctxA, "workspace", ws, pngDataURL(24)); err != nil {
		t.Fatalf("retry image after reacquire failed: %v", err)
	}
	if err := svc.MemoLeaseRelease(ctxA, "workspace", ws); err != nil {
		t.Fatal(err)
	}
}

func TestLeaseScopesAreIsolatedAndWrongScopeRejected(t *testing.T) {
	base, ws := t.TempDir(), t.TempDir()
	d := leaseDeps(base, true)
	svc := New(d)
	ctxA := callerCtx("main", "main#1")
	ctxB := callerCtx("memo", "memo#2")

	st, err := svc.MemoLeaseAcquire(ctxA, "global", "", "label-G")
	if err != nil || !st.Acquired {
		t.Fatalf("A global acquire: %+v %v", st, err)
	}
	doc := `{"version":1,"blocks":[]}`
	if res := svc.MemoSave(ctxA, "workspace", ws, doc, 0); res.OK || !res.Busy {
		t.Fatalf("holding global lease must not allow workspace write: %+v", res)
	}
	if _, err := svc.MemoSaveImage(ctxA, "workspace", ws, pngDataURL(8)); err == nil {
		t.Fatal("holding global lease must not allow workspace image write")
	}
	if _, err := os.Stat(filepath.Join(ws, ".cadt", "memo")); !os.IsNotExist(err) {
		t.Fatalf("wrong-scope reject created workspace memo dir: %v", err)
	}

	stB, err := svc.MemoLeaseAcquire(ctxB, "workspace", ws, "label-W")
	if err != nil || !stB.Acquired {
		t.Fatalf("B workspace acquire: %+v %v", stB, err)
	}
	if res := svc.MemoSave(ctxA, "global", "", doc, 0); !res.OK {
		t.Fatalf("A global save failed: %+v", res)
	}
	if res := svc.MemoSave(ctxA, "workspace", ws, doc, 0); res.OK || !res.Busy {
		t.Fatalf("A workspace save must be rejected while B holds workspace lease: %+v", res)
	}
	globalPath := filepath.Join(base, "memo", "memo.json")
	globalDisk, _ := readDisk(t, globalPath)
	if res := svc.MemoSave(ctxB, "global", "", `{"version":1,"blocks":[{"id":"x","items":[]}]}`, 0); res.OK || !res.Busy {
		t.Fatalf("B global save must be rejected while A holds global lease: %+v", res)
	}
	if after, _ := readDisk(t, globalPath); after != globalDisk {
		t.Fatal("wrong-scope global write changed disk")
	}
	if res := svc.MemoSave(ctxB, "workspace", ws, doc, 0); !res.OK {
		t.Fatalf("B workspace save failed: %+v", res)
	}
	if res := svc.MemoSave(ctxA, "bogus", ws, doc, 0); res.OK || res.Busy || !strings.Contains(res.Error, "未知作用域") {
		t.Fatalf("invalid scope should report scope error, got %+v", res)
	}
	if err := svc.MemoLeaseRelease(ctxA, "global", ""); err != nil {
		t.Fatal(err)
	}
	if err := svc.MemoLeaseRelease(ctxB, "workspace", ws); err != nil {
		t.Fatal(err)
	}
}

func TestReopenedSameNameWindowDoesNotInheritLease(t *testing.T) {
	base, ws := t.TempDir(), t.TempDir()
	d := leaseDeps(base, true)
	svc := New(d)
	seed := `{"version":1,"blocks":[]}`
	path, seedMtime := seedMemo(t, ws, seed)
	oldCtx := callerCtx("memo", "memo#old")
	newCtx := callerCtx("memo", "memo#new")

	st, err := svc.MemoLeaseAcquire(oldCtx, "workspace", ws, "old")
	if err != nil || !st.Acquired {
		t.Fatalf("old acquire: %+v %v", st, err)
	}
	if err := svc.MemoLeaseRelease(oldCtx, "workspace", ws); err != nil {
		t.Fatal(err)
	}
	stNew, err := svc.MemoLeaseAcquire(newCtx, "workspace", ws, "new")
	if err != nil || !stNew.Acquired {
		t.Fatalf("new same-name acquire: %+v %v", stNew, err)
	}
	// 旧窗口同名实例的迟到绑定调用不能借用新窗口按名分桶的租约。
	res := svc.MemoSave(oldCtx, "workspace", ws, `{"version":1,"blocks":[{"id":"late","items":[]}]}`, seedMtime)
	if res.OK || !res.Busy {
		t.Fatalf("old same-name window late save must be rejected: %+v", res)
	}
	if disk, _ := readDisk(t, path); disk != seed {
		t.Fatalf("old same-name window overwrote disk: %q", disk)
	}
	if _, err := svc.MemoSaveImage(oldCtx, "workspace", ws, pngDataURL(8)); err == nil {
		t.Fatal("old same-name window image write must be rejected")
	}
	// 旧 ctx 的释放不能摘掉新窗口实例的租约。
	if err := svc.MemoLeaseRelease(oldCtx, "workspace", ws); err != nil {
		t.Fatal(err)
	}
	if res := svc.MemoSave(newCtx, "workspace", ws, seed, seedMtime); !res.OK {
		t.Fatalf("new same-name window should still hold lease and save: %+v", res)
	}
	// 按名释放（窗口关闭收口）后，即使无人占用，旧实例也不能再写。
	if n := ReleaseLeaseByOwner("memo"); n != 1 {
		t.Fatalf("ReleaseLeaseByOwner touched %d scopes, want 1", n)
	}
	if res := svc.MemoSave(oldCtx, "workspace", ws, `{"version":1,"blocks":[{"id":"x","items":[]}]}`, seedMtime); res.OK || !res.Busy {
		t.Fatalf("old window save without active lease must be rejected: %+v", res)
	}
	stAfter, err := LeaseStatusFor(d, "workspace", ws)
	if err != nil || stAfter.Acquired || stAfter.Busy {
		t.Fatalf("lease should be idle after owner release: %+v %v", stAfter, err)
	}
}

func TestLegacyEntryWriterAndOwnerlessPaths(t *testing.T) {
	base, ws := t.TempDir(), t.TempDir()
	d := leaseDeps(base, true)
	svc := New(d)
	doc := `{"version":1,"blocks":[]}`

	// 旧入口主窗（main）与独立便签窗（无主窗的 memo）按真实 ctx 身份合法读写。
	for _, tc := range []struct {
		owner string
		key   string
	}{{"main", "main#1"}, {"memo", "memo#1"}} {
		ctx := callerCtx(tc.owner, tc.key)
		st, err := svc.MemoLeaseAcquire(ctx, "workspace", ws, tc.owner)
		if err != nil || !st.Acquired {
			t.Fatalf("%s acquire: %+v %v", tc.owner, st, err)
		}
		baseMtime := int64(0)
		if info, err := os.Stat(filepath.Join(ws, ".cadt", "memo", "memo.json")); err == nil {
			baseMtime = info.ModTime().UnixMilli()
		}
		if res := svc.MemoSave(ctx, "workspace", ws, doc, baseMtime); !res.OK {
			t.Fatalf("%s save failed: %+v", tc.owner, res)
		}
		if _, err := svc.MemoSaveImage(ctx, "workspace", ws, pngDataURL(8)); err != nil {
			t.Fatalf("%s image failed: %v", tc.owner, err)
		}
		if err := svc.MemoLeaseRelease(ctx, "workspace", ws); err != nil {
			t.Fatal(err)
		}
	}

	// 无窗口身份的旧引擎调用（Deps 未注入 OwnerForCall）保持单桶直写兼容。
	legacyDeps := Deps{AppDataDir: func() string { return base }}
	legacyWS := t.TempDir()
	if res := Save(legacyDeps, "workspace", legacyWS, doc, 0); !res.OK {
		t.Fatalf("legacy direct Save failed: %+v", res)
	}
	if _, err := SaveImage(legacyDeps, "workspace", legacyWS, pngDataURL(8)); err != nil {
		t.Fatalf("legacy direct SaveImage failed: %v", err)
	}
	// 但任何已持有租约存在时，无身份调用不能绕过租约写入。
	holderCtx := callerCtx("main", "main#2")
	if st, err := svc.MemoLeaseAcquire(holderCtx, "workspace", legacyWS, "holder"); err != nil || !st.Acquired {
		t.Fatalf("holder acquire: %+v %v", st, err)
	}
	path := filepath.Join(legacyWS, ".cadt", "memo", "memo.json")
	before, _ := readDisk(t, path)
	if res := Save(legacyDeps, "workspace", legacyWS, `{"version":1,"blocks":[{"id":"x","items":[]}]}`, 0); res.OK || !res.Busy {
		t.Fatalf("ownerless write bypassed active lease: %+v", res)
	}
	if after, _ := readDisk(t, path); after != before {
		t.Fatal("ownerless write changed disk while lease held")
	}
	if _, err := SaveImage(legacyDeps, "workspace", legacyWS, pngDataURL(8)); err == nil || !strings.Contains(err.Error(), "memo-busy") {
		t.Fatalf("ownerless image write bypassed active lease: %v", err)
	}
	if err := svc.MemoLeaseRelease(holderCtx, "workspace", legacyWS); err != nil {
		t.Fatal(err)
	}
	// 旧路径显式空身份租约也可匹配空身份写入。
	emptyCtx := context.Background()
	if st, err := svc.MemoLeaseAcquire(emptyCtx, "workspace", legacyWS, "legacy"); err != nil || !st.Acquired {
		t.Fatalf("empty-owner acquire: %+v %v", st, err)
	}
	_, legacyMtime := readDisk(t, path)
	if res := svc.MemoSave(emptyCtx, "workspace", legacyWS, doc, legacyMtime); !res.OK {
		t.Fatalf("empty-owner save failed: %+v", res)
	}
	if err := svc.MemoLeaseRelease(emptyCtx, "workspace", legacyWS); err != nil {
		t.Fatal(err)
	}
}

func TestWritePinBlocksReleaseAndTakeoverUntilSaveFinishes(t *testing.T) {
	base, ws := t.TempDir(), t.TempDir()
	d := leaseDeps(base, true)
	svc := New(d)
	seed := `{"version":1,"blocks":[]}`
	path, _ := seedMemo(t, ws, seed)
	ctxA := callerCtx("memo-a", "memo-a#1")
	ctxB := callerCtx("memo-b", "memo-b#2")
	if st, err := svc.MemoLeaseAcquire(ctxA, "workspace", ws, "A"); err != nil || !st.Acquired {
		t.Fatalf("A acquire: %+v %v", st, err)
	}
	lockPath, err := LeasePath(d, "workspace", ws)
	if err != nil {
		t.Fatal(err)
	}
	writer := memoWriter{Deps: d, caller: svc.callerFor(ctxA)}
	finish, err := writer.beginWrite(lockPath, "memo-save")
	if err != nil {
		t.Fatalf("beginWrite: %v", err)
	}
	// 写盘引脚存在期间释放：标记 releasePending，内核锁不换手；B 不能接管。
	if err := svc.MemoLeaseRelease(ctxA, "workspace", ws); err != nil {
		t.Fatal(err)
	}
	stB, err := svc.MemoLeaseAcquire(ctxB, "workspace", ws, "B")
	if err != nil || stB.Acquired || !stB.Busy {
		t.Fatalf("B must be busy while A write pinned: %+v %v", stB, err)
	}
	if res := svc.MemoSave(ctxA, "workspace", ws, seed, 0); res.OK || !res.Busy {
		t.Fatalf("released A must not start another write while draining: %+v", res)
	}
	finish()
	// 写引脚归零后才释放内核锁，B 此时可接管；A 的迟到写仍被拒绝。
	stB2, err := svc.MemoLeaseAcquire(ctxB, "workspace", ws, "B2")
	if err != nil || !stB2.Acquired {
		t.Fatalf("B acquire after drain: %+v %v", stB2, err)
	}
	if res := svc.MemoSave(ctxA, "workspace", ws, `{"version":1,"blocks":[{"id":"late","items":[]}]}`, 0); res.OK || !res.Busy {
		t.Fatalf("A late save after B takeover must be rejected: %+v", res)
	}
	if disk, _ := readDisk(t, path); disk != seed {
		t.Fatalf("disk changed by rejected late save: %q", disk)
	}
	_, baseMtime := readDisk(t, path)
	if res := svc.MemoSave(ctxB, "workspace", ws, `{"version":1,"blocks":[{"id":"b","items":[]}]}`, baseMtime); !res.OK {
		t.Fatalf("B save after takeover failed: %+v", res)
	}
	if err := svc.MemoLeaseRelease(ctxB, "workspace", ws); err != nil {
		t.Fatal(err)
	}
	// 窗口关闭按名释放（ReleaseLeaseByOwner）同样要等在途写结束才放内核锁。
	ctxC := callerCtx("memo-c", "memo-c#1")
	ctxD := callerCtx("memo-d", "memo-d#2")
	if st, err := svc.MemoLeaseAcquire(ctxC, "workspace", ws, "C"); err != nil || !st.Acquired {
		t.Fatalf("C acquire: %+v %v", st, err)
	}
	writerC := memoWriter{Deps: d, caller: svc.callerFor(ctxC)}
	finishC, err := writerC.beginWrite(lockPath, "memo-image")
	if err != nil {
		t.Fatalf("beginWrite C: %v", err)
	}
	if n := ReleaseLeaseByOwner("memo-c"); n != 1 {
		t.Fatalf("ReleaseLeaseByOwner touched %d, want 1", n)
	}
	stD, err := svc.MemoLeaseAcquire(ctxD, "workspace", ws, "D")
	if err != nil || stD.Acquired || !stD.Busy {
		t.Fatalf("D must be busy while C write pinned: %+v %v", stD, err)
	}
	finishC()
	if stD2, err := svc.MemoLeaseAcquire(ctxD, "workspace", ws, "D2"); err != nil || !stD2.Acquired {
		t.Fatalf("D acquire after drain: %+v %v", stD2, err)
	}
	if res := svc.MemoSave(ctxC, "workspace", ws, seed, 0); res.OK || !res.Busy {
		t.Fatalf("C late save after close-release must be rejected: %+v", res)
	}
	if err := svc.MemoLeaseRelease(ctxD, "workspace", ws); err != nil {
		t.Fatal(err)
	}
}

// 绑定签名守卫：ctx 是 Go 注入参数（方法首参），前端参数数量不变。
func TestMemoSaveBindingSignaturesKeepContextInjected(t *testing.T) {
	typ := reflect.TypeOf(&Service{})
	cases := []struct {
		name         string
		frontendArgs int
	}{
		{"MemoSave", 4},
		{"MemoSaveImage", 3},
	}
	for _, tc := range cases {
		m, ok := typ.MethodByName(tc.name)
		if !ok {
			t.Fatalf("missing binding method %s", tc.name)
		}
		mt := m.Type
		if mt.NumIn() != 2+tc.frontendArgs {
			t.Fatalf("%s has %d inputs (want receiver+ctx+%d frontend args)", tc.name, mt.NumIn(), tc.frontendArgs)
		}
		if got := mt.In(1).String(); got != "context.Context" {
			t.Fatalf("%s first Go param = %s, want context.Context", tc.name, got)
		}
	}
}

// 编译期确认 Load 信封 JSON 形状未变（正文与 mtime 字段名保持）。
func TestEnvelopeShapeUnaffectedByLeaseGuard(t *testing.T) {
	base := t.TempDir()
	d := leaseDeps(base, true)
	ws := t.TempDir()
	doc := `{"version":1,"blocks":[]}`
	path, _ := seedMemo(t, ws, doc)
	out, err := Load(d, "workspace", ws)
	if err != nil {
		t.Fatal(err)
	}
	var env envelope
	if err := json.Unmarshal([]byte(out), &env); err != nil {
		t.Fatal(err)
	}
	if env.Data != doc || env.MtimeMs == 0 {
		t.Fatalf("envelope mismatch: %+v", env)
	}
	if _, err := os.Stat(path); err != nil {
		t.Fatal(err)
	}
}

func TestRejectedImageWriteLeavesExistingImageDirectoryUnchanged(t *testing.T) {
	base, ws := t.TempDir(), t.TempDir()
	d := leaseDeps(base, true)
	svc := New(d)
	seed := `{"version":1,"blocks":[]}`
	path, seedMtime := seedMemo(t, ws, seed)
	imgDir := filepath.Join(filepath.Dir(path), "img")
	if err := os.MkdirAll(imgDir, 0o755); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(imgDir, "keep.png")
	if err := os.WriteFile(sentinel, []byte("keep"), 0o644); err != nil {
		t.Fatal(err)
	}
	infoBefore, err := os.Stat(sentinel)
	if err != nil {
		t.Fatal(err)
	}
	ctxA := callerCtx("memo-a", "memo-a#1")
	ctxB := callerCtx("memo-b", "memo-b#2")
	if st, err := svc.MemoLeaseAcquire(ctxB, "workspace", ws, "B"); err != nil || !st.Acquired {
		t.Fatalf("B acquire: %+v %v", st, err)
	}
	if _, err := svc.MemoSaveImage(ctxA, "workspace", ws, pngDataURL(48)); err == nil || !strings.Contains(err.Error(), "memo-busy") {
		t.Fatalf("A image write should be rejected busy: %v", err)
	}
	entries, err := os.ReadDir(imgDir)
	if err != nil || len(entries) != 1 || entries[0].Name() != "keep.png" {
		t.Fatalf("image directory changed after rejected write: entries=%v err=%v", entries, err)
	}
	raw, err := os.ReadFile(sentinel)
	if err != nil || string(raw) != "keep" {
		t.Fatalf("sentinel changed: %q %v", raw, err)
	}
	infoAfter, _ := os.Stat(sentinel)
	if !infoAfter.ModTime().Equal(infoBefore.ModTime()) {
		t.Fatalf("sentinel mtime changed: %v -> %v", infoBefore.ModTime(), infoAfter.ModTime())
	}
	if disk, mtime := readDisk(t, path); disk != seed || mtime != seedMtime {
		t.Fatalf("doc changed by rejected image: %q mtime %d->%d", disk, seedMtime, mtime)
	}
	if err := svc.MemoLeaseRelease(ctxB, "workspace", ws); err != nil {
		t.Fatal(err)
	}
}

func TestWrongWorkspaceArgumentRejected(t *testing.T) {
	base := t.TempDir()
	ws, other := t.TempDir(), t.TempDir()
	d := leaseDeps(base, true)
	svc := New(d)
	ctx := callerCtx("memo-a", "memo-a#1")
	if st, err := svc.MemoLeaseAcquire(ctx, "workspace", ws, "A"); err != nil || !st.Acquired {
		t.Fatalf("acquire: %+v %v", st, err)
	}
	doc := `{"version":1,"blocks":[]}`
	if res := svc.MemoSave(ctx, "workspace", other, doc, 0); res.OK || !res.Busy {
		t.Fatalf("write to lease-less workspace should be rejected: %+v", res)
	}
	if _, err := os.Stat(filepath.Join(other, ".cadt", "memo")); !os.IsNotExist(err) {
		t.Fatalf("wrong workspace reject created memo dir: %v", err)
	}
	if _, err := svc.MemoSaveImage(ctx, "workspace", other, pngDataURL(16)); err == nil || !strings.Contains(err.Error(), "memo-busy") {
		t.Fatalf("wrong workspace image should be rejected: %v", err)
	}
	if err := svc.MemoLeaseRelease(ctx, "workspace", ws); err != nil {
		t.Fatal(err)
	}
}
