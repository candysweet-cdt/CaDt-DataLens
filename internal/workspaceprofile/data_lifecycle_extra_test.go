package workspaceprofile

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
)

func TestReplacementCommitFailureRollsBack(t *testing.T) {
	store, p, projectCadt := moveFixture(t)
	seedMoveFile(t, projectCadt, "memory/m.md", "old")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	first := mustPrepare(t, m, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	appSaved, err := m.Apply(ctx, "A", first.Ticket)
	if err != nil {
		t.Fatal(err)
	}
	seedMoveFile(t, first.To, "memory/m.md", "new")
	preview := mustPrepare(t, m, "A", DataMoveRequest{appSaved.ID, appSaved.Revision, DataInProject})
	if preview.Status != "retained" {
		t.Fatalf("status %s", preview.Status)
	}
	if err := m.Choose("A", preview.Ticket, "current"); err != nil {
		t.Fatal(err)
	}
	var mu sync.Mutex
	fail := true
	m.store.LockWriter = func(path string) (func(), error) {
		mu.Lock()
		defer mu.Unlock()
		if fail && strings.HasSuffix(path, profileFile+".lock") {
			return nil, errors.New("fixture profile write unavailable")
		}
		return func() {}, nil
	}
	if _, err := m.Apply(ctx, "A", preview.Ticket); err == nil || !strings.Contains(err.Error(), "fixture profile write") {
		t.Fatalf("expected profile write failure, got %v", err)
	}
	// Old target restored; active location still app; no leftover backup/staged dirs.
	verifyMoveFile(t, projectCadt, "memory/m.md", "old")
	roots, err := store.ResolveDataRoots(p.Roots[0].Path)
	if err != nil || roots.Location != DataInApp || roots.WorkspaceDataRoot != first.To {
		t.Fatalf("policy after rollback: %#v %v", roots, err)
	}
	verifyMoveFile(t, first.To, "memory/m.md", "new")
	if len(backupRecords(t, store)) != 0 {
		t.Fatalf("backup kept after clean rollback: %#v", backupRecords(t, store))
	}
	entries, _ := os.ReadDir(filepath.Dir(projectCadt))
	for _, entry := range entries {
		if strings.HasPrefix(entry.Name(), ".cadt") && entry.Name() != ".cadt" {
			t.Fatalf("stray dir after commit failure: %s", entry.Name())
		}
	}
	fail = false
	retry := mustPrepare(t, m, "A", DataMoveRequest{appSaved.ID, appSaved.Revision, DataInProject})
	saved := mustChooseApply(t, m, "A", retry, "current")
	if saved.WorkspaceDataLocation != DataInProject {
		t.Fatalf("retry location: %#v", saved)
	}
	verifyMoveFile(t, projectCadt, "memory/m.md", "new")
}

func TestCrossVolumeReverseReplacesRetainedCopyWithBackup(t *testing.T) {
	other := otherVolumeTempDir(t)
	home := os.TempDir()
	project, err := os.MkdirTemp(home, "cadt-xdisk-retained-")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(project) })
	store := Store{Root: other, LockWriter: func(string) (func(), error) { return func() {}, nil }}
	p, _, err := store.Save(SaveRequest{Name: "xdisk", Roots: []Member{{Path: project}}})
	if err != nil {
		t.Fatal(err)
	}
	projectCadt := filepath.Join(project, ".cadt")
	seedMoveFile(t, projectCadt, "memory/n.md", "v1")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	first := mustPrepare(t, m, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	saved, err := m.Apply(ctx, "A", first.Ticket)
	if err != nil {
		t.Fatal(err)
	}
	if filepath.VolumeName(first.To) == filepath.VolumeName(projectCadt) {
		t.Skip("app data and project share one volume; cross-volume test not meaningful")
	}
	seedMoveFile(t, first.To, "memory/n.md", "v2")
	preview := mustPrepare(t, m, "A", DataMoveRequest{saved.ID, saved.Revision, DataInProject})
	if preview.Status != "retained" || !preview.CanReplace {
		t.Fatalf("cross-volume retained preview: %#v", preview)
	}
	back := mustChooseApply(t, m, "A", preview, "current")
	if back.WorkspaceDataLocation != DataInProject {
		t.Fatalf("cross-volume reverse location: %#v", back)
	}
	verifyMoveFile(t, projectCadt, "memory/n.md", "v2")
	backups := backupRecords(t, store)
	if len(backups) != 1 {
		t.Fatalf("backups: %#v", backups)
	}
	backupRoot, _ := store.backupDataRoot(backups[0].ID)
	if filepath.VolumeName(backupRoot) != filepath.VolumeName(other) {
		t.Fatalf("backup not on app data volume: %s", backupRoot)
	}
	verifyMoveFile(t, backupRoot, "memory/n.md", "v1")
	verifyMoveFile(t, first.To, "memory/n.md", "v2")
}

func TestRepeatedRoundTripsStayManageableAndBackupsDeletable(t *testing.T) {
	store, p, projectCadt := moveFixture(t)
	seedMoveFile(t, projectCadt, "memory/m.md", "v0")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	first := mustPrepare(t, m, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	cur, err := m.Apply(ctx, "A", first.Ticket)
	if err != nil {
		t.Fatal(err)
	}
	appRoot := first.To
	for round := 1; round <= 4; round++ {
		// Change the active side before each switch.
		activeRoot := projectCadt
		if cur.WorkspaceDataLocation == DataInApp {
			activeRoot = appRoot
		}
		version := "v" + itoa(round)
		seedMoveFile(t, activeRoot, "memory/m.md", version)
		seedMoveFile(t, activeRoot, "logs/round-"+itoa(round)+".txt", version)
		target := DataInApp
		if cur.WorkspaceDataLocation == DataInApp {
			target = DataInProject
		}
		preview := mustPrepare(t, m, "A", DataMoveRequest{cur.ID, cur.Revision, target})
		if preview.Status != "retained" {
			t.Fatalf("round %d preview status %s: %#v", round, preview.Status, preview)
		}
		cur = mustChooseApply(t, m, "A", preview, "current")
		verifyMoveFile(t, targetRoot(store, projectCadt, cur), "memory/m.md", version)
		verifyMoveFile(t, targetRoot(store, projectCadt, cur), "logs/round-"+itoa(round)+".txt", version)
		if leftovers := listProjectCadtSiblings(t, filepath.Dir(projectCadt)); len(leftovers) != 0 {
			t.Fatalf("round %d stray folders: %v", round, leftovers)
		}
	}
	backups := backupRecords(t, store)
	if len(backups) != 4 {
		t.Fatalf("expected 4 controlled backups, got %d: %#v", len(backups), backups)
	}
	// Deleting the oldest backup does not affect active data or newer backups.
	oldest := backups[0]
	oldRoot, _ := store.backupDataRoot(oldest.ID)
	verifyMoveFile(t, oldRoot, "memory/m.md", "v0")
	if _, err := m.DeleteData(ctx, "backup:"+oldest.ID); err != nil {
		t.Fatalf("delete oldest backup: %v", err)
	}
	verifyNotExists(t, oldRoot)
	if len(backupRecords(t, store)) != 3 {
		t.Fatalf("backup records after delete: %#v", backupRecords(t, store))
	}
	verifyMoveFile(t, targetRoot(store, projectCadt, cur), "memory/m.md", "v4")
}

func targetRoot(store Store, projectCadt string, p Profile) string {
	if p.WorkspaceDataLocation == DataInApp {
		return filepath.Join(store.Root, "workspaces", p.ID, ".cadt")
	}
	return projectCadt
}

// 两个窗口同时恢复/删除同一备份：由来源锁串行拒绝，不能出现一边删一边读。
func TestConcurrentRestoreAndDeleteSameBackupIsSerialized(t *testing.T) {
	store, p, projectCadt := moveFixture(t)
	seedMoveFile(t, projectCadt, "memory/m.md", "v1")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	first := mustPrepare(t, m, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	appSaved, err := m.Apply(ctx, "A", first.Ticket)
	if err != nil {
		t.Fatal(err)
	}
	seedMoveFile(t, first.To, "memory/m.md", "v2")
	preview := mustPrepare(t, m, "A", DataMoveRequest{appSaved.ID, appSaved.Revision, DataInProject})
	back := mustChooseApply(t, m, "A", preview, "current")
	backups := backupRecords(t, store)
	if len(backups) != 1 {
		t.Fatalf("backups: %#v", backups)
	}
	backupID := backups[0].ID
	importPreview, err := m.PrepareImport(ctx, "B", back.ID, back.Revision, "backup", backupID)
	if err != nil {
		t.Fatalf("prepare import backup: %v", err)
	}
	app, err := inspectDir(store.Root)
	if err != nil {
		t.Fatal(err)
	}
	release, err := m.lockDataKey(app, "backup:"+backupID, true)
	if err != nil {
		t.Fatal(err)
	}
	// Another window tries to delete the same backup and another tries to import it.
	if _, err := m.DeleteData(ctx, "backup:"+backupID); !errors.Is(err, ErrDataBusy) {
		t.Fatalf("concurrent delete not blocked by source lock: %v", err)
	}
	if _, err := m.ApplyImport(ctx, "B", importPreview.Ticket); !errors.Is(err, ErrDataBusy) {
		t.Fatalf("concurrent import not blocked by source lock: %v", err)
	}
	release()
	// Ticket was consumed by the failed attempt; prepare again and succeed.
	again, err := m.PrepareImport(ctx, "B", back.ID, back.Revision, "backup", backupID)
	if err != nil {
		t.Fatalf("re-prepare import: %v", err)
	}
	result, err := m.ApplyImport(ctx, "B", again.Ticket)
	if err != nil {
		t.Fatalf("import backup after lock release: %v", err)
	}
	verifyMoveFile(t, result.TargetRoot, "memory/m.md", "v1")
	// Concurrent delete of the same backup from two migrators: exactly one wins.
	m1 := moveMigrator(store, allowMoveFixture)
	m2 := moveMigrator(store, allowMoveFixture)
	var wg sync.WaitGroup
	errs := make([]error, 2)
	wg.Add(2)
	go func() { defer wg.Done(); _, errs[0] = m1.DeleteData(ctx, "backup:"+backupID) }()
	go func() { defer wg.Done(); _, errs[1] = m2.DeleteData(ctx, "backup:"+backupID) }()
	wg.Wait()
	success := 0
	for _, err := range errs {
		if err == nil {
			success++
		}
	}
	if success != 1 {
		t.Fatalf("concurrent delete results: %v", errs)
	}
}

func TestOverviewKeepsRetiredDataVisibleWhenProjectDirectoryIsGone(t *testing.T) {
	store, p, projectCadt := moveFixture(t)
	seedMoveFile(t, projectCadt, "memory/m.md", "old-project")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	first := mustPrepare(t, m, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	saved, err := m.Apply(ctx, "A", first.Ticket)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Remove(saved.ID, saved.Revision); err != nil {
		t.Fatal(err)
	}
	// Project directory is moved away completely.
	if err := os.RemoveAll(p.Roots[0].Path); err != nil {
		t.Fatal(err)
	}
	overview, err := m.Overview(ctx)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, entry := range overview.Entries {
		if entry.Kind == "retired" && entry.WorkspaceID == saved.ID {
			found = true
			if entry.Missing || !entry.CanRestore || !entry.CanRelink || entry.Files != 1 {
				t.Fatalf("retired entry with missing project: %#v", entry)
			}
		}
	}
	if !found {
		t.Fatalf("retired data vanished with project directory: %#v", overview.Entries)
	}
	// Relink to a brand-new location still works while old path is gone.
	newBase := t.TempDir()
	newProject := filepath.Join(newBase, "moved-again")
	if err := os.MkdirAll(newProject, 0o700); err != nil {
		t.Fatal(err)
	}
	draft := SaveRequest{Name: "异处恢复", MajorIndex: 0, Roots: []Member{{Path: newProject, Alias: "moved"}}}
	relinkPreview, err := m.PrepareRestoreNew(ctx, "A", RestoreNewRequest{Draft: draft, SourceKind: "retired", SourceID: saved.ID, Relink: true})
	if err != nil {
		t.Fatalf("prepare relink after project gone: %v", err)
	}
	result, err := m.ApplyRestoreNew(ctx, "A", relinkPreview.Ticket, draft)
	if err != nil {
		t.Fatalf("apply relink after project gone: %v", err)
	}
	verifyMoveFile(t, result.TargetRoot, "memory/m.md", "old-project")
	verifyMoveFile(t, first.To, "memory/m.md", "old-project")
}

// 数据目录被替换成普通文件/链接时，相关操作拒绝而不是递归覆盖。
func TestImportRefusesReplacedTargetDirectory(t *testing.T) {
	store, p, projectCadt := moveFixture(t)
	seedMoveFile(t, projectCadt, "memory/m.md", "v1")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	first := mustPrepare(t, m, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	oldSaved, err := m.Apply(ctx, "A", first.Ticket)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Remove(oldSaved.ID, oldSaved.Revision); err != nil {
		t.Fatal(err)
	}
	// Prepare a fresh workspace with data, then replace its .cadt directory with a file.
	draft := SaveRequest{Name: "目标", MajorIndex: 0, Roots: []Member{{Path: p.Roots[0].Path, Alias: "web"}}, ReleaseRetired: true}
	prep, err := m.PrepareNew(ctx, "B", NewDataMoveRequest{Draft: draft, Location: DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.RemoveAll(projectCadt); err != nil {
		t.Fatal(err)
	}
	prep, err = m.PrepareNew(ctx, "B", NewDataMoveRequest{Draft: draft, Location: DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	fresh, err := m.ApplyNew(ctx, "B", prep.Ticket, draft)
	if err != nil {
		t.Fatal(err)
	}
	targetRoot := filepath.Join(store.Root, "workspaces", fresh.ID, ".cadt")
	if err := os.RemoveAll(targetRoot); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Dir(targetRoot), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(targetRoot, []byte("not a directory"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := m.PrepareImport(ctx, "B", fresh.ID, fresh.Revision, "retired", oldSaved.ID); !errors.Is(err, ErrDataUnsafe) {
		t.Fatalf("replaced target dir accepted: %v", err)
	}
	if data, err := os.ReadFile(targetRoot); err != nil || string(data) != "not a directory" {
		t.Fatalf("replaced target file altered: %q %v", data, err)
	}
}
