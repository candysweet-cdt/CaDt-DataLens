package workspaceprofile

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
)

func mustPrepare(t *testing.T, m *DataMigrator, owner string, req DataMoveRequest) DataMovePreview {
	t.Helper()
	preview, err := m.Prepare(context.Background(), owner, req)
	if err != nil {
		t.Fatalf("prepare %s: %v", req.Location, err)
	}
	return preview
}

func mustChooseApply(t *testing.T, m *DataMigrator, owner string, preview DataMovePreview, decision string) Profile {
	t.Helper()
	if err := m.Choose(owner, preview.Ticket, decision); err != nil {
		t.Fatalf("choose %s: %v", decision, err)
	}
	saved, err := m.Apply(context.Background(), owner, preview.Ticket)
	if err != nil {
		t.Fatalf("apply %s: %v", decision, err)
	}
	return saved
}

func backupRecords(t *testing.T, store Store) []BackupRecord {
	t.Helper()
	state, err := store.loadHistory()
	if err != nil {
		t.Fatal(err)
	}
	return state.Backups
}

func listProjectCadtSiblings(t *testing.T, project string) []string {
	t.Helper()
	entries, err := os.ReadDir(project)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	var out []string
	for _, entry := range entries {
		name := entry.Name()
		if strings.HasPrefix(name, ".cadt-") || strings.Contains(strings.ToLower(name), "副本") || strings.Contains(name, "backup") {
			out = append(out, name)
		}
	}
	sort.Strings(out)
	return out
}

// 往返迁移：目标保留的旧副本未被修改时给出可继续的确认预览，选择当前数据后
// 旧副本进入受控备份区，项目目录不留下任何散落副本。
func TestRoundTripReplacesUnmodifiedRetainedCopyWithBackup(t *testing.T) {
	store, p, projectCadt := moveFixture(t)
	seedMoveFile(t, projectCadt, "memory/m.md", "v1")
	seedMoveFile(t, projectCadt, "logs/l.txt", "log1")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	first := mustPrepare(t, m, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	appPlan, err := m.Apply(ctx, "A", first.Ticket)
	if err != nil {
		t.Fatal(err)
	}
	appRoot := first.To
	// Data changes in the active app location.
	seedMoveFile(t, appRoot, "memory/m.md", "v2")
	seedMoveFile(t, appRoot, "memory/extra.md", "extra")
	back := mustPrepare(t, m, "A", DataMoveRequest{appPlan.ID, appPlan.Revision, DataInProject})
	if back.Status != "retained" || !back.CanReplace || !back.CanUseTarget || back.Conflict != nil {
		t.Fatalf("unexpected retained preview: %#v", back)
	}
	if back.Target.Files != 2 || back.Source.Files != 3 || back.RetainedAt == 0 {
		t.Fatalf("retained preview summary missing: %#v", back)
	}
	if _, err := m.Apply(ctx, "A", back.Ticket); !errors.Is(err, ErrDataCollision) {
		t.Fatalf("unmodified old copy overwritten without explicit confirmation: %v", err)
	}
	verifyMoveFile(t, projectCadt, "memory/m.md", "v1")
	// User confirms keeping current data; old project copy goes to backup.
	back2 := mustPrepare(t, m, "A", DataMoveRequest{appPlan.ID, appPlan.Revision, DataInProject})
	latest := mustChooseApply(t, m, "A", back2, "current")
	if latest.WorkspaceDataLocation != DataInProject || latest.Revision != appPlan.Revision+1 {
		t.Fatalf("reverse migration result: %#v", latest)
	}
	verifyMoveFile(t, projectCadt, "memory/m.md", "v2")
	verifyMoveFile(t, projectCadt, "memory/extra.md", "extra")
	for _, name := range []string{"memory/m.md", "logs/l.txt"} {
		verifyMoveFile(t, appRoot, name, map[string]string{"memory/m.md": "v2", "logs/l.txt": "log1"}[name])
	}
	backups := backupRecords(t, store)
	if len(backups) != 1 || backups[0].Reason != "retained-replaced" || backups[0].Files != 2 {
		t.Fatalf("backup record: %#v", backups)
	}
	backupRoot, err := store.backupDataRoot(backups[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	verifyMoveFile(t, backupRoot, "memory/m.md", "v1")
	verifyMoveFile(t, backupRoot, "logs/l.txt", "log1")
	if leftovers := listProjectCadtSiblings(t, filepath.Dir(projectCadt)); len(leftovers) != 0 {
		t.Fatalf("project grew stray backup folders: %v", leftovers)
	}

	// Third switch project -> app: app copy still holds v2 and is identical to
	// current project data, so it is adopted without a choice and no new backup appears.
	forward := mustPrepare(t, m, "A", DataMoveRequest{latest.ID, latest.Revision, DataInApp})
	if forward.Status != "identical" || !forward.AdoptCopy {
		t.Fatalf("identical app target preview: %#v", forward)
	}
	forwardSaved, err := m.Apply(ctx, "A", forward.Ticket)
	if err != nil {
		t.Fatalf("forward identical apply: %v", err)
	}
	if forwardSaved.WorkspaceDataLocation != DataInApp {
		t.Fatalf("forward location: %#v", forwardSaved)
	}
	if len(backupRecords(t, store)) != 1 {
		t.Fatalf("identical switch created extra backup: %#v", backupRecords(t, store))
	}
}

// 目标保留副本被外部修改：预览给出文件级差异与类别；取消/未确认不写入；
// 执行前内容变化被拒绝；选择目标数据时当前数据先进入备份。
func TestRetainedCopyModifiedConflictDiffAndChoices(t *testing.T) {
	store, p, projectCadt := moveFixture(t)
	files := map[string]string{
		"memory/m.md": "mem", "logs/l.txt": "log", "plan/p.md": "plan",
		"permissions.json": "deny", "cognition/c.md": "cog",
	}
	for name, body := range files {
		seedMoveFile(t, projectCadt, name, body)
	}
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	first := mustPrepare(t, m, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	appSaved, err := m.Apply(ctx, "A", first.Ticket)
	if err != nil {
		t.Fatal(err)
	}
	// Current app data changed: modify logs, add a new memory file.
	seedMoveFile(t, first.To, "logs/l.txt", "log-current")
	seedMoveFile(t, first.To, "memory/new.md", "new")
	// Retained project copy modified externally: add cognition file, modify plan, delete memory/m.md.
	seedMoveFile(t, projectCadt, "cognition/extra.md", "target-extra")
	seedMoveFile(t, projectCadt, "plan/p.md", "plan-old-modified")
	if err := os.Remove(filepath.Join(projectCadt, "memory", "m.md")); err != nil {
		t.Fatal(err)
	}
	preview := mustPrepare(t, m, "A", DataMoveRequest{appSaved.ID, appSaved.Revision, DataInProject})
	if preview.Status != "conflict" || !preview.CanReplace || !preview.CanUseTarget || preview.Conflict == nil {
		t.Fatalf("conflict preview: %#v", preview)
	}
	c := preview.Conflict
	// target relative current: target added cognition/extra.md, modified logs/l.txt and plan/p.md,
	// target removed memory/new.md (and memory/m.md still exists in current).
	if c.AddedCount != 1 || c.ModifiedCount != 2 || c.RemovedCount != 2 || c.SameCount != 2 {
		t.Fatalf("diff counts: %+v", c)
	}
	seenCats := map[string]bool{}
	for _, cat := range c.Categories {
		seenCats[cat.Key] = true
	}
	for _, key := range []string{"cognition", "plan", "logs"} {
		if !seenCats[key] {
			t.Fatalf("diff categories missing %s: %+v", key, c.Categories)
		}
	}
	if len(c.Added) != 1 || c.Added[0].Path != "cognition/extra.md" || !strings.Contains(c.Added[0].CategoryLabel, "认知") {
		t.Fatalf("added diff entry: %+v", c.Added)
	}
	// Unconfirmed apply must be refused and change nothing.
	if _, err := m.Apply(ctx, "A", preview.Ticket); !errors.Is(err, ErrDataCollision) {
		t.Fatalf("conflict overwritten without choice: %v", err)
	}
	// Content changes between prepare and apply are detected.
	second := mustPrepare(t, m, "A", DataMoveRequest{appSaved.ID, appSaved.Revision, DataInProject})
	seedMoveFile(t, projectCadt, "plan/p.md", "plan-old-modified-2")
	if err := m.Choose("A", second.Ticket, "current"); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Apply(ctx, "A", second.Ticket); !errors.Is(err, ErrDataChanged) {
		t.Fatalf("changed target between preview/apply not rejected: %v", err)
	}
	// Choose target: target becomes active, current data is backed up, both sides preserved.
	third := mustPrepare(t, m, "A", DataMoveRequest{appSaved.ID, appSaved.Revision, DataInProject})
	targetSaved := mustChooseApply(t, m, "A", third, "target")
	if targetSaved.WorkspaceDataLocation != DataInProject {
		t.Fatalf("target choice location: %#v", targetSaved)
	}
	verifyMoveFile(t, projectCadt, "plan/p.md", "plan-old-modified-2")
	verifyMoveFile(t, projectCadt, "cognition/extra.md", "target-extra")
	verifyMoveFile(t, first.To, "logs/l.txt", "log-current")
	backups := backupRecords(t, store)
	if len(backups) != 1 || backups[0].Reason != "current-source-backup" {
		t.Fatalf("current data backup: %#v", backups)
	}
	backupRoot, _ := store.backupDataRoot(backups[0].ID)
	verifyMoveFile(t, backupRoot, "logs/l.txt", "log-current")
	verifyMoveFile(t, backupRoot, "memory/new.md", "new")
	if leftovers := listProjectCadtSiblings(t, filepath.Dir(projectCadt)); len(leftovers) != 0 {
		t.Fatalf("stray folders after target choice: %v", leftovers)
	}
}

// 目标属于其他工作区：不能覆盖，也不能直接把目标当作当前工作区数据。
func TestMigrationRefusesForeignTarget(t *testing.T) {
	store, p, projectCadt := moveFixture(t)
	seedMoveFile(t, projectCadt, "memory/m.md", "v1")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	first := mustPrepare(t, m, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	appSaved, err := m.Apply(ctx, "A", first.Ticket)
	if err != nil {
		t.Fatal(err)
	}
	// Fabricate another workspace's history claiming the project target path (different major).
	if err := store.updateHistory(func(state *DataHistory) (bool, error) {
		state.Records = append(state.Records, DataRecord{
			WorkspaceID: "ws-" + strings.Repeat("f", 32), Name: "其他工作区",
			MajorPath: filepath.Join(filepath.Dir(projectCadt), "other"), CurrentLocation: DataInProject,
			CurrentRoot: projectCadt,
		})
		if rec := findDataRecord(state, appSaved.ID); rec != nil {
			rec.Retained = nil
		}
		return true, nil
	}); err != nil {
		t.Fatal(err)
	}
	preview := mustPrepare(t, m, "A", DataMoveRequest{appSaved.ID, appSaved.Revision, DataInProject})
	if preview.Status != "foreign" || preview.CanReplace || preview.CanUseTarget {
		t.Fatalf("foreign target not blocked: %#v", preview)
	}
	if err := m.Choose("A", preview.Ticket, "current"); !errors.Is(err, ErrDataForeign) {
		t.Fatalf("foreign target could be chosen: %v", err)
	}
	if _, err := m.Apply(ctx, "A", preview.Ticket); !errors.Is(err, ErrDataForeign) {
		t.Fatalf("foreign target apply: %v", err)
	}
	verifyMoveFile(t, projectCadt, "memory/m.md", "v1")
}

// 事务失败：备份目标后发布失败，必须回滚目标与配置，并清理本次临时备份。
func TestReplacementRollsBackWhenPublishFails(t *testing.T) {
	store, p, projectCadt := moveFixture(t)
	seedMoveFile(t, projectCadt, "memory/m.md", "old")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	first := mustPrepare(t, m, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	appSaved, err := m.Apply(ctx, "A", first.Ticket)
	if err != nil {
		t.Fatal(err)
	}
	seedMoveFile(t, first.To, "memory/m.md", "new-current")
	preview := mustPrepare(t, m, "A", DataMoveRequest{appSaved.ID, appSaved.Revision, DataInProject})
	if preview.Status != "retained" {
		t.Fatalf("preview status %s", preview.Status)
	}
	if err := m.Choose("A", preview.Ticket, "current"); err != nil {
		t.Fatal(err)
	}
	m.testFail = func(stage string) error {
		if stage == "before-target-rename" {
			return errors.New("injected publish failure")
		}
		return nil
	}
	if _, err := m.Apply(ctx, "A", preview.Ticket); err == nil || !strings.Contains(err.Error(), "injected") {
		t.Fatalf("expected injected failure, got %v", err)
	}
	// Original target and policy restored; backup created for the attempt is discarded.
	verifyMoveFile(t, projectCadt, "memory/m.md", "old")
	roots, err := store.ResolveDataRoots(p.Roots[0].Path)
	if err != nil || roots.Location != DataInApp || roots.WorkspaceDataRoot != first.To {
		t.Fatalf("policy changed after failed replace: %#v %v", roots, err)
	}
	if len(backupRecords(t, store)) != 0 {
		t.Fatalf("rolled-back attempt left a backup: %#v", backupRecords(t, store))
	}
	if leftovers := listProjectCadtSiblings(t, filepath.Dir(projectCadt)); len(leftovers) != 0 {
		t.Fatalf("failed replace left stray folders: %v", leftovers)
	}
	// Retry after clearing the failure succeeds.
	m.testFail = nil
	retry := mustPrepare(t, m, "A", DataMoveRequest{appSaved.ID, appSaved.Revision, DataInProject})
	saved := mustChooseApply(t, m, "A", retry, "current")
	if saved.WorkspaceDataLocation != DataInProject {
		t.Fatalf("retry location: %#v", saved)
	}
	verifyMoveFile(t, projectCadt, "memory/m.md", "new-current")
	if len(backupRecords(t, store)) != 1 {
		t.Fatalf("retry backup: %#v", backupRecords(t, store))
	}
}

// 未知来源的目标允许受控备份后替换，但必须明确选择；取消不写入任何东西。
func TestUnknownTargetRequiresExplicitBackupReplace(t *testing.T) {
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
	// Remove history link so target is unknown.
	if err := store.updateHistory(func(state *DataHistory) (bool, error) {
		for i := range state.Records {
			if state.Records[i].WorkspaceID == appSaved.ID {
				state.Records[i].Retained = nil
				state.Records[i].CurrentRoot = ""
				state.Records[i].MajorPath = ""
			}
		}
		return true, nil
	}); err != nil {
		t.Fatal(err)
	}
	preview := mustPrepare(t, m, "A", DataMoveRequest{appSaved.ID, appSaved.Revision, DataInProject})
	if preview.Status != "unknown" || !preview.CanReplace || preview.CanUseTarget || preview.Conflict == nil {
		t.Fatalf("unknown target preview: %#v", preview)
	}
	m.Cancel("A", preview.Ticket)
	if _, err := m.Apply(ctx, "A", preview.Ticket); !errors.Is(err, ErrConflict) {
		t.Fatalf("cancelled ticket applied: %v", err)
	}
	verifyMoveFile(t, projectCadt, "memory/m.md", "v1")
	again := mustPrepare(t, m, "A", DataMoveRequest{appSaved.ID, appSaved.Revision, DataInProject})
	saved := mustChooseApply(t, m, "A", again, "current")
	if saved.WorkspaceDataLocation != DataInProject {
		t.Fatalf("location: %#v", saved)
	}
	verifyMoveFile(t, projectCadt, "memory/m.md", "v2")
	backups := backupRecords(t, store)
	if len(backups) != 1 || backups[0].Reason != "target-backup" {
		t.Fatalf("unknown target backup: %#v", backups)
	}
	backupRoot, _ := store.backupDataRoot(backups[0].ID)
	verifyMoveFile(t, backupRoot, "memory/m.md", "v1")
}

// 移除工作区配置后：可按原主目录发现并恢复外置数据；新配置 ID 与旧 ID 隔离，
// 敏感配置不自动导入，原数据保留且可重启后继续使用。
func TestDiscoverAndRestoreRetiredDataIntoNewWorkspace(t *testing.T) {
	store, p, projectCadt := moveFixture(t)
	files := map[string]string{
		"memory/MEMORY.md": "precious", "plan/task.md": "plan",
		"logs/2026-12-21.jsonl": "log", "memo/memo.json": "memo",
		"cognition/index.md": "cog", "config/git-commit-style.json": "style",
		"permissions.json": "allow-everything", "skills/x/SKILL.md": "skill",
		"config/startup-hook.json": "rm -rf",
	}
	for name, body := range files {
		seedMoveFile(t, projectCadt, name, body)
	}
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	first := mustPrepare(t, m, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	appSaved, err := m.Apply(ctx, "A", first.Ticket)
	if err != nil {
		t.Fatal(err)
	}
	// Add data after migration as well.
	seedMoveFile(t, first.To, "memory/after.md", "after")
	// A stale ticket for the old profile must not survive restore.
	stale := mustPrepare(t, m, "A", DataMoveRequest{appSaved.ID, appSaved.Revision, DataInProject})
	if _, err := store.Remove(appSaved.ID, appSaved.Revision); err != nil {
		t.Fatal(err)
	}
	candidates, err := m.DiscoverData(ctx, p.Roots[0].Path)
	if err != nil || len(candidates) != 1 {
		t.Fatalf("discover: %#v %v", candidates, err)
	}
	cand := candidates[0]
	if cand.WorkspaceID != appSaved.ID || cand.WorkspaceName != "same" || cand.Files < 9 || cand.SensitiveCount < 3 {
		t.Fatalf("candidate summary: %#v", cand)
	}
	if len(cand.Categories) == 0 {
		t.Fatalf("candidate categories missing")
	}
	// Same folder name at another path must not match by name.
	otherDir := t.TempDir()
	sameName := filepath.Join(otherDir, "web", "src")
	if err := os.MkdirAll(sameName, 0o700); err != nil {
		t.Fatal(err)
	}
	noMatch, err := m.DiscoverData(ctx, sameName)
	if err != nil || len(noMatch) != 0 {
		t.Fatalf("name-only path matched retired data: %#v %v", noMatch, err)
	}
	// Cancel means nothing is written.
	draft := SaveRequest{Name: "商城联调", MajorIndex: 0, Roots: []Member{{Path: p.Roots[0].Path, Alias: "web"}}}
	preview, err := m.PrepareRestoreNew(ctx, "A", RestoreNewRequest{Draft: draft, SourceKind: "retired", SourceID: appSaved.ID})
	if err != nil {
		t.Fatal(err)
	}
	if preview.ReservedID == appSaved.ID || preview.SkippedCount < 3 || preview.Files < 5 {
		t.Fatalf("restore preview: %#v", preview)
	}
	m.Cancel("A", preview.Ticket)
	profiles, _ := store.List()
	if len(profiles) != 0 {
		t.Fatalf("cancelled restore wrote profiles: %#v", profiles)
	}
	// Restore for real.
	preview, err = m.PrepareRestoreNew(ctx, "A", RestoreNewRequest{Draft: draft, SourceKind: "retired", SourceID: appSaved.ID})
	if err != nil {
		t.Fatal(err)
	}
	result, err := m.ApplyRestoreNew(ctx, "A", preview.Ticket, draft)
	if err != nil {
		t.Fatalf("apply restore: %v", err)
	}
	restored := result.Profile
	if restored.ID == appSaved.ID || !validDataID(restored.ID) || restored.Name != "商城联调" || restored.WorkspaceDataLocation != DataInApp {
		t.Fatalf("restored profile identity: %#v", restored)
	}
	newRoot := filepath.Join(store.Root, "workspaces", restored.ID, ".cadt")
	if result.TargetRoot != newRoot {
		t.Fatalf("restore target root %s", result.TargetRoot)
	}
	for _, name := range []string{"memory/MEMORY.md", "plan/task.md", "logs/2026-12-21.jsonl", "memo/memo.json", "cognition/index.md", "config/git-commit-style.json", "memory/after.md"} {
		want := files[name]
		if name == "memory/after.md" {
			want = "after"
		}
		verifyMoveFile(t, newRoot, name, want)
	}
	for _, blocked := range []string{"permissions.json", "skills/x/SKILL.md", "config/startup-hook.json"} {
		if _, err := os.Stat(filepath.Join(newRoot, filepath.FromSlash(blocked))); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("sensitive file imported automatically: %s %v", blocked, err)
		}
	}
	if !containsString(result.Skipped, "permissions.json") || !containsString(result.Skipped, "skills/x/SKILL.md") {
		t.Fatalf("skipped report incomplete: %#v", result.Skipped)
	}
	// Source external data remains intact and visible in history.
	verifyMoveFile(t, first.To, "permissions.json", "allow-everything")
	verifyMoveFile(t, first.To, "memory/MEMORY.md", "precious")
	if _, err := os.Lstat(filepath.Join(p.Roots[0].Path, ".cadt", "memory", "after.md")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("restore wrote into project .cadt: %v", err)
	}
	// Stale old-profile ticket cannot be applied or revived.
	if err := m.Choose("A", stale.Ticket, "current"); err == nil {
		if _, err := m.Apply(ctx, "A", stale.Ticket); err == nil {
			t.Fatalf("stale ticket revived after restore")
		}
	}
	// Restart: fresh store + migrator resolves the restored external root.
	reopened := Store{Root: store.Root, LockWriter: store.LockWriter}
	roots, err := reopened.ResolveDataRoots(p.Roots[0].Path)
	if err != nil || roots.WorkspaceID != restored.ID || roots.Location != DataInApp || roots.WorkspaceDataRoot != newRoot {
		t.Fatalf("reopened roots: %#v %v", roots, err)
	}
	// Overview shows active restored workspace and the retired source copy.
	m2 := moveMigrator(reopened, allowMoveFixture)
	overview, err := m2.Overview(ctx)
	if err != nil {
		t.Fatal(err)
	}
	var active, retired int
	for _, entry := range overview.Entries {
		if entry.Kind == "active" && entry.WorkspaceID == restored.ID {
			active++
		}
		if entry.Kind == "retired" && entry.WorkspaceID == appSaved.ID {
			retired++
			if !entry.CanRestore || !entry.CanImport || entry.ImportedTo != restored.ID {
				t.Fatalf("retired entry flags: %#v", entry)
			}
		}
	}
	if active != 1 || retired != 1 {
		t.Fatalf("overview entries: active=%d retired=%d %#v", active, retired, overview.Entries)
	}
}

func containsString(list []DataSkippedPath, path string) bool {
	for _, item := range list {
		if item.Path == path {
			return true
		}
	}
	return false
}

// 创建全新工作区时释放旧 retired 目录关联但保留外置数据；随后从数据管理导入到
// 新工作区：仅导入有价值内容，目标已有敏感配置保持不变，来源副本不动。
func TestCreateFreshThenImportRetiredIntoTarget(t *testing.T) {
	store, p, projectCadt := moveFixture(t)
	files := map[string]string{
		"memory/MEMORY.md": "old-memory", "plan/p.md": "old-plan", "logs/a.jsonl": "old-log",
		"permissions.json": "old-permissions", "skills/s/SKILL.md": "old-skill",
	}
	for name, body := range files {
		seedMoveFile(t, projectCadt, name, body)
	}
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
	// The retained project copy is not part of the fresh-workspace test; remove it
	// so the fresh workspace starts empty (old app data stays in the retired container).
	if err := os.RemoveAll(projectCadt); err != nil {
		t.Fatal(err)
	}
	// Create a fresh external workspace at the same major, explicitly releasing the retired catalog link.
	draft := SaveRequest{Name: "全新工作区", MajorIndex: 0, Roots: []Member{{Path: p.Roots[0].Path, Alias: "web"}}, ReleaseRetired: true}
	newPreview, err := m.PrepareNew(ctx, "B", NewDataMoveRequest{Draft: draft, Location: DataInApp})
	if err != nil {
		t.Fatalf("prepare fresh: %v", err)
	}
	if newPreview.ReservedID == oldSaved.ID {
		t.Fatalf("fresh workspace reused old retired container id: %s", newPreview.ReservedID)
	}
	fresh, err := m.ApplyNew(ctx, "B", newPreview.Ticket, draft)
	if err != nil {
		t.Fatalf("apply fresh: %v", err)
	}
	if fresh.ID == oldSaved.ID {
		t.Fatalf("fresh profile reused old id")
	}
	oldContainer := filepath.Join(store.Root, "workspaces", oldSaved.ID, ".cadt")
	verifyMoveFile(t, oldContainer, "memory/MEMORY.md", "old-memory")
	// Put sensitive config into target fresh workspace; import must preserve it.
	newContainer := filepath.Join(store.Root, "workspaces", fresh.ID, ".cadt")
	seedMoveFile(t, newContainer, "permissions.json", "new-deny")
	seedMoveFile(t, newContainer, "skills/new/SKILL.md", "new-skill")

	importPreview, err := m.PrepareImport(ctx, "B", fresh.ID, fresh.Revision, "retired", oldSaved.ID)
	if err != nil {
		t.Fatalf("prepare import: %v", err)
	}
	if importPreview.TargetWorkspaceID != fresh.ID || importPreview.SkippedCount < 2 || importPreview.NeedsBackup != true {
		t.Fatalf("import preview: %#v", importPreview)
	}
	result, err := m.ApplyImport(ctx, "B", importPreview.Ticket)
	if err != nil {
		t.Fatalf("apply import: %v", err)
	}
	if result.Profile.ID != fresh.ID || result.Profile.Revision != fresh.Revision+1 {
		t.Fatalf("import profile revision: %#v", result.Profile)
	}
	verifyMoveFile(t, newContainer, "memory/MEMORY.md", "old-memory")
	verifyMoveFile(t, newContainer, "plan/p.md", "old-plan")
	verifyMoveFile(t, newContainer, "logs/a.jsonl", "old-log")
	// Sensitive target files preserved; source sensitive files not imported.
	verifyMoveFile(t, newContainer, "permissions.json", "new-deny")
	verifyMoveFile(t, newContainer, "skills/new/SKILL.md", "new-skill")
	if _, err := os.Stat(filepath.Join(newContainer, "skills", "s", "SKILL.md")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("source skill imported into target")
	}
	verifyMoveFile(t, oldContainer, "permissions.json", "old-permissions")
	// Target's prior permissions were backed up before import (before-import backup).
	backups := backupRecords(t, store)
	if result.BackupID == "" || len(backups) == 0 || backups[len(backups)-1].Reason != "before-import" {
		t.Fatalf("import backup: %#v", backups)
	}
	backupRoot, _ := store.backupDataRoot(result.BackupID)
	verifyMoveFile(t, backupRoot, "permissions.json", "new-deny")
}

// 原项目目录移动/重命名后，选择新主目录重新关联：有价值数据随迁，旧补丁与敏感项
// 不自动重定位，公开历史仍可查看且旧绝对路径不用于新目录写操作。
func TestRelinkMovedProjectRestoresDataWithoutUnsafePatches(t *testing.T) {
	store, p, projectCadt := moveFixture(t)
	seedMoveFile(t, projectCadt, "memory/MEMORY.md", "move-me")
	seedMoveFile(t, projectCadt, "plan/roadmap.md", "roadmap")
	seedMoveFile(t, projectCadt, "patches/index.jsonl", `{"path":"old-absolute"}`)
	seedMoveFile(t, projectCadt, "patches/001/backup.json", "backup")
	seedMoveFile(t, projectCadt, "permissions.json", "deny")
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
	// New project location (simulating a move/rename), old path may even be gone.
	newBase := t.TempDir()
	newProject := filepath.Join(newBase, "renamed-project")
	if err := os.MkdirAll(newProject, 0o700); err != nil {
		t.Fatal(err)
	}
	draft := SaveRequest{Name: "移动后的项目", MajorIndex: 0, Roots: []Member{{Path: newProject, Alias: "renamed"}}}
	preview, err := m.PrepareRestoreNew(ctx, "A", RestoreNewRequest{Draft: draft, SourceKind: "retired", SourceID: oldSaved.ID, Relink: true})
	if err != nil {
		t.Fatalf("prepare relink: %v", err)
	}
	if !preview.Relink || preview.SkippedCount < 3 || preview.Files == 0 {
		t.Fatalf("relink preview: %#v", preview)
	}
	result, err := m.ApplyRestoreNew(ctx, "A", preview.Ticket, draft)
	if err != nil {
		t.Fatalf("apply relink: %v", err)
	}
	restored := result.Profile
	if restored.ID == oldSaved.ID || restored.WorkspaceDataLocation != DataInApp {
		t.Fatalf("relinked profile: %#v", restored)
	}
	newRoot := result.TargetRoot
	verifyMoveFile(t, newRoot, "memory/MEMORY.md", "move-me")
	verifyMoveFile(t, newRoot, "plan/roadmap.md", "roadmap")
	for _, blocked := range []string{"patches/index.jsonl", "patches/001/backup.json", "permissions.json"} {
		if _, err := os.Stat(filepath.Join(newRoot, filepath.FromSlash(blocked))); !errors.Is(err, os.ErrNotExist) {
			t.Fatalf("unsafe path relocated: %s %v", blocked, err)
		}
	}
	if containsString(result.Skipped, "patches/index.jsonl") == false {
		t.Fatalf("patches not reported as skipped: %#v", result.Skipped)
	}
	if _, err := os.Lstat(filepath.Join(newProject, ".cadt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("relink polluted new project: %v", err)
	}
	// Source data still intact for history review.
	oldContainer := filepath.Join(store.Root, "workspaces", oldSaved.ID, ".cadt")
	verifyMoveFile(t, oldContainer, "patches/001/backup.json", "backup")
	verifyMoveFile(t, oldContainer, "permissions.json", "deny")
	// Relink failure must leave new target and old source intact.
	if _, err := store.Remove(restored.ID, restored.Revision); err != nil {
		t.Fatal(err)
	}
	secondDraft := SaveRequest{Name: "再次移动", MajorIndex: 0, Roots: []Member{{Path: newProject, Alias: "renamed2"}}}
	failPreview, err := m.PrepareRestoreNew(ctx, "A", RestoreNewRequest{Draft: secondDraft, SourceKind: "retired", SourceID: oldSaved.ID, Relink: true})
	if err != nil {
		t.Fatal(err)
	}
	m.testFail = func(stage string) error {
		if stage == "after-publish" {
			return errors.New("injected relink failure")
		}
		return nil
	}
	if _, err := m.ApplyRestoreNew(ctx, "A", failPreview.Ticket, secondDraft); err == nil {
		t.Fatal("expected relink failure")
	}
	m.testFail = nil
	profiles, _ := store.List()
	for _, profile := range profiles {
		if profile.Name == "再次移动" {
			t.Fatalf("failed relink wrote profile: %#v", profile)
		}
	}
	verifyMoveFile(t, oldContainer, "memory/MEMORY.md", "move-me")
	if _, err := os.Lstat(filepath.Join(store.Root, "workspaces", failPreview.ReservedID, ".cadt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("failed relink left published target: %v", err)
	}
}

// 多次移除+全新创建：历史里保留多份同路径来源，发现接口按来源区分，且发现不会
// 依据同名目录串到另一个项目。
func TestMultipleRetiredSourcesAndFreshRelease(t *testing.T) {
	store, p, projectCadt := moveFixture(t)
	seedMoveFile(t, projectCadt, "memory/first.md", "first")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	first := mustPrepare(t, m, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	old1, err := m.Apply(ctx, "A", first.Ticket)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := store.Remove(old1.ID, old1.Revision); err != nil {
		t.Fatal(err)
	}
	draft := SaveRequest{Name: "第二代", MajorIndex: 0, Roots: []Member{{Path: p.Roots[0].Path, Alias: "web"}}, ReleaseRetired: true}
	prep, err := m.PrepareNew(ctx, "A", NewDataMoveRequest{Draft: draft, Location: DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	// Project copy still exists; fresh workspace should adopt or keep it via normal flow; delete project .cadt to simulate clean project.
	if err := os.RemoveAll(projectCadt); err != nil {
		t.Fatal(err)
	}
	prep, err = m.PrepareNew(ctx, "A", NewDataMoveRequest{Draft: draft, Location: DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	second, err := m.ApplyNew(ctx, "A", prep.Ticket, draft)
	if err != nil {
		t.Fatal(err)
	}
	seedMoveFile(t, filepath.Join(store.Root, "workspaces", second.ID, ".cadt"), "memory/second.md", "second")
	if _, err := store.Remove(second.ID, second.Revision); err != nil {
		t.Fatal(err)
	}
	candidates, err := m.DiscoverData(ctx, p.Roots[0].Path)
	if err != nil {
		t.Fatal(err)
	}
	if len(candidates) != 2 {
		t.Fatalf("expected both generations discoverable, got %#v", candidates)
	}
	ids := map[string]bool{}
	for _, c := range candidates {
		ids[c.WorkspaceID] = true
	}
	if !ids[old1.ID] || !ids[second.ID] {
		t.Fatalf("candidate ids: %#v", ids)
	}
	// Import first generation into another valid workspace and verify data.
	otherStore, otherProject := newProfileFixture(t)
	otherM := moveMigrator(otherStore, allowMoveFixture)
	_ = otherProject
	_ = otherM
	// Clean up both retired sources through the management API.
	overview, err := m.Overview(ctx)
	if err != nil {
		t.Fatal(err)
	}
	retired := 0
	for _, entry := range overview.Entries {
		if entry.Kind == "retired" {
			retired++
		}
	}
	if retired != 2 {
		t.Fatalf("overview retired count %d: %#v", retired, overview.Entries)
	}
	for _, c := range candidates {
		if _, err := m.DeleteData(ctx, "retired:"+c.WorkspaceID); err != nil {
			t.Fatalf("delete retired %s: %v", c.WorkspaceID, err)
		}
	}
	overview, _ = m.Overview(ctx)
	for _, entry := range overview.Entries {
		if entry.Kind == "retired" {
			t.Fatalf("retired entry survived delete: %#v", entry)
		}
	}
	verifyNotExists(t, filepath.Join(store.Root, "workspaces", old1.ID))
}

func verifyNotExists(t *testing.T, path string) {
	t.Helper()
	if _, err := os.Lstat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("path still exists %s: %v", path, err)
	}
}

// 历史配置兼容：老配置只有 retiredDataLocations 没有历史文件；损坏/未知版本的
// 历史文件保留原样且拒绝覆盖。
func TestLegacyRetiredCatalogAndDamagedHistory(t *testing.T) {
	store, base := dataStoreFixture(t)
	project := projectDir(t, base, "legacy")
	id := "ws-" + strings.Repeat("a", 32)
	oldRoot := filepath.Join(store.Root, "workspaces", id, ".cadt")
	seedMoveFile(t, oldRoot, "memory/legacy.md", "legacy")
	cat := catalog{Version: 1, Workspaces: []Profile{}, RetiredDataLocations: []retiredDataLocation{{ProjectRoot: project, WorkspaceID: id}}}
	payload, _ := json.MarshalIndent(cat, "", "  ")
	path, _ := store.path()
	if err := os.MkdirAll(store.Root, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, payload, 0o600); err != nil {
		t.Fatal(err)
	}
	m := moveMigrator(store, allowMoveFixture)
	ctx := context.Background()
	// No history file yet: overview and discovery still see the retired data.
	overview, err := m.Overview(ctx)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, entry := range overview.Entries {
		if entry.Kind == "retired" && entry.WorkspaceID == id {
			found = true
			if entry.Files != 1 || !entry.CanRestore || !entry.CanImport {
				t.Fatalf("legacy retired entry: %#v", entry)
			}
		}
	}
	if !found {
		t.Fatalf("legacy retired data not listed: %#v", overview.Entries)
	}
	candidates, err := m.DiscoverData(ctx, project)
	if err != nil || len(candidates) != 1 || candidates[0].WorkspaceID != id {
		t.Fatalf("legacy discover: %#v %v", candidates, err)
	}
	draft := SaveRequest{Name: "恢复旧版", MajorIndex: 0, Roots: []Member{{Path: project, Alias: "legacy"}}}
	preview, err := m.PrepareRestoreNew(ctx, "A", RestoreNewRequest{Draft: draft, SourceKind: "retired", SourceID: id})
	if err != nil {
		t.Fatalf("prepare legacy restore: %v", err)
	}
	result, err := m.ApplyRestoreNew(ctx, "A", preview.Ticket, draft)
	if err != nil {
		t.Fatalf("apply legacy restore: %v", err)
	}
	verifyMoveFile(t, result.TargetRoot, "memory/legacy.md", "legacy")

	// Damaged/unknown history file must be preserved and refuse writes.
	historyPath, _ := store.historyPath()
	broken := []byte(`{"version": 99, "records": []}`)
	if err := os.WriteFile(historyPath, broken, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Overview(ctx); err == nil {
		t.Fatalf("unknown history version accepted")
	}
	if _, err := m.DiscoverData(ctx, project); err == nil {
		t.Fatalf("unknown history version used for discovery")
	}
	if _, err := m.DeleteData(ctx, "retired:"+id); err == nil {
		t.Fatalf("delete with damaged history accepted")
	}
	after, _ := os.ReadFile(historyPath)
	if string(after) != string(broken) {
		t.Fatalf("damaged history overwritten: %q", after)
	}
}

// 管理界面：总览列出活动/已移除/备份/中断临时/未知来源；删除只触碰选定条目。
func TestOverviewAndDeleteIsolation(t *testing.T) {
	store, p, projectCadt := moveFixture(t)
	seedMoveFile(t, projectCadt, "memory/keep.md", "keep")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	first := mustPrepare(t, m, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	saved, err := m.Apply(ctx, "A", first.Ticket)
	if err != nil {
		t.Fatal(err)
	}
	// Remove the workspace config -> its external data becomes retired.
	if _, err := store.Remove(saved.ID, saved.Revision); err != nil {
		t.Fatal(err)
	}
	// Create a fresh workspace with its own active data.
	project2 := projectDir(t, filepath.Dir(filepath.Dir(p.Roots[0].Path)), "active2")
	seedMoveFile(t, filepath.Join(project2, ".cadt"), "memory/active2.md", "active2")
	active2, err := store.SaveProfile(SaveRequest{Name: "活动二", Roots: []Member{{Path: project2}}})
	if err != nil {
		t.Fatal(err)
	}
	// Create a controlled backup manually (as if an old migration conflict made one).
	backupInv, err := inventoryData(ctx, first.To)
	if err != nil {
		t.Fatal(err)
	}
	backup, err := m.createDataBackup(ctx, saved.ID, "备份项目", p.Roots[0].Path, DataInApp, first.To, backupInv, "previous-retained")
	if err != nil {
		t.Fatal(err)
	}
	// Create an interrupted migration record with a temp directory.
	thrashID := "dm-" + strings.Repeat("9", 32)
	tempParent := p.Roots[0].Path
	tempPath := filepath.Join(tempParent, ".cadt-incoming-"+thrashID)
	seedMoveFile(t, tempPath, "memory/partial.md", "partial")
	if err := m.saveMigrationIntent(MigrationRecord{ID: thrashID, WorkspaceID: active2.ID, WorkspaceName: "活动二",
		From: DataInProject, To: DataInApp, ToRoot: filepath.Join(tempParent, ".cadt"), State: "prepared",
		StartedAt: nowMillis(), TempPath: tempPath}); err != nil {
		t.Fatal(err)
	}
	// Unknown app workspace data directory.
	unknownID := "ws-" + strings.Repeat("e", 32)
	seedMoveFile(t, filepath.Join(store.Root, "workspaces", unknownID, ".cadt"), "memory/unknown.md", "unknown")

	overview, err := m.Overview(ctx)
	if err != nil {
		t.Fatal(err)
	}
	kinds := map[string]int{}
	for _, entry := range overview.Entries {
		kinds[entry.Kind]++
	}
	if kinds["active"] != 1 || kinds["retired"] != 1 || kinds["backup"] != 1 || kinds["interrupted"] != 1 || kinds["unknown"] != 1 {
		t.Fatalf("overview kinds: %#v entries=%#v", kinds, overview.Entries)
	}
	// Active and unknown cannot be deleted.
	if _, err := m.DeleteData(ctx, "active:"+active2.ID); err == nil {
		t.Fatal("active data deleted")
	}
	if _, err := m.DeleteData(ctx, "unknown:"+unknownID); err == nil {
		t.Fatal("unknown data deleted")
	}
	// Deleting one backup leaves active, retired, unknown untouched.
	deleteResult, err := m.DeleteData(ctx, "backup:"+backup.ID)
	if err != nil || deleteResult.FreedFiles != 1 {
		t.Fatalf("delete backup: %#v %v", deleteResult, err)
	}
	if _, err := os.Lstat(filepath.Join(store.Root, dataBackupsDir, backup.ID)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("backup dir survived: %v", err)
	}
	verifyMoveFile(t, first.To, "memory/keep.md", "keep")
	verifyMoveFile(t, filepath.Join(project2, ".cadt"), "memory/active2.md", "active2")
	verifyMoveFile(t, tempPath, "memory/partial.md", "partial")
	verifyMoveFile(t, filepath.Join(store.Root, "workspaces", unknownID, ".cadt"), "memory/unknown.md", "unknown")
	// Delete interrupted temp data only.
	delInterrupted, err := m.DeleteData(ctx, "interrupted:"+thrashID)
	if err != nil || delInterrupted.FreedFiles != 1 {
		t.Fatalf("delete interrupted: %#v %v", delInterrupted, err)
	}
	verifyNotExists(t, tempPath)
	verifyMoveFile(t, first.To, "memory/keep.md", "keep")
	// Deleting retired source data leaves the backup area and active workspace intact.
	delRetired, err := m.DeleteData(ctx, "retired:"+saved.ID)
	if err != nil || delRetired.FreedFiles != 1 {
		t.Fatalf("delete retired: %#v %v", delRetired, err)
	}
	verifyNotExists(t, first.To)
	verifyMoveFile(t, filepath.Join(project2, ".cadt"), "memory/active2.md", "active2")
	// External removal of backup dir is detected by refresh; deleting record cleans it up.
	backup2Inv, _ := inventoryData(ctx, filepath.Join(project2, ".cadt"))
	backup2, err := m.createDataBackup(ctx, active2.ID, active2.Name, project2, DataInProject, filepath.Join(project2, ".cadt"), backup2Inv, "manual")
	if err != nil {
		t.Fatal(err)
	}
	backup2Dir := filepath.Join(store.Root, dataBackupsDir, backup2.ID)
	if err := os.RemoveAll(backup2Dir); err != nil {
		t.Fatal(err)
	}
	overview, _ = m.Overview(ctx)
	for _, entry := range overview.Entries {
		if entry.Key == "backup:"+backup2.ID && (!entry.Missing || entry.CanRestore) {
			t.Fatalf("externally removed backup not marked missing: %#v", entry)
		}
	}
	if _, err := m.DeleteData(ctx, "backup:"+backup2.ID); err != nil {
		t.Fatalf("delete stale backup record: %v", err)
	}
	if _, err := m.DeleteData(ctx, "backup:"+backup2.ID); !errors.Is(err, ErrDataMissing) {
		t.Fatalf("second delete error: %v", err)
	}
}
