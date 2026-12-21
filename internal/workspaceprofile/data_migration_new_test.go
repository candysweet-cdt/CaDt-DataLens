package workspaceprofile

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// 本文件覆盖「新建工作区 + 数据存到应用数据目录」的受控迁移：准备阶段纯读，
// 应用阶段先发布数据副本、最后才写配置。全部使用隔离临时目录，不触碰用户真实数据。

// newProfileFixture 建一个应用数据根与项目目录互不包含的隔离环境。
func newProfileFixture(t *testing.T) (Store, string) {
	t.Helper()
	base := t.TempDir()
	store := Store{Root: filepath.Join(base, "appdata"),
		LockWriter: func(string) (func(), error) { return func() {}, nil }}
	if err := os.MkdirAll(store.Root, 0o700); err != nil {
		t.Fatal(err)
	}
	project := filepath.Join(base, "project")
	if err := os.MkdirAll(project, 0o700); err != nil {
		t.Fatal(err)
	}
	return store, project
}

func newProfileDraft(project, name string) SaveRequest {
	return SaveRequest{Name: name, MajorIndex: 0, Roots: []Member{{Path: project}}}
}

// listDataFiles 列出数据目录下的普通文件，用于比对「源副本没有被删改」。
func listDataFiles(t *testing.T, root string) []string {
	t.Helper()
	var out []string
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		rel, rerr := filepath.Rel(root, path)
		if rerr != nil {
			return rerr
		}
		out = append(out, filepath.ToSlash(rel))
		return nil
	})
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		t.Fatal(err)
	}
	return out
}

func countWorkspaceDirs(t *testing.T, store Store) []string {
	t.Helper()
	entries, err := os.ReadDir(filepath.Join(store.Root, "workspaces"))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	out := make([]string, 0, len(entries))
	for _, entry := range entries {
		out = append(out, entry.Name())
	}
	return out
}

// TestNewWorkspaceDataMoveAdoptionMatrix 是主流程的表驱动用例：主目录有没有
// 数据决定要不要用户明确确认迁移。
func TestNewWorkspaceDataMoveAdoptionMatrix(t *testing.T) {
	cases := []struct {
		name      string
		seedFiles map[string]string
		wantAdopt bool
		wantFiles int
	}{
		{name: "主目录没有数据", seedFiles: nil, wantAdopt: false, wantFiles: 0},
		{name: "主目录已有数据", seedFiles: map[string]string{"memory/n.md": "one", "logs/a.jsonl": "two"},
			wantAdopt: true, wantFiles: 2},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			store, project := newProfileFixture(t)
			source := filepath.Join(project, ".cadt")
			for name, body := range tc.seedFiles {
				seedMoveFile(t, source, name, body)
			}
			before := listDataFiles(t, source)
			ctx := context.Background()
			m := moveMigrator(store, allowMoveFixture)
			draft := newProfileDraft(project, "新建工作区")
			preview, err := m.PrepareNew(ctx, "window-A", NewDataMoveRequest{Draft: draft, Location: DataInApp})
			if err != nil {
				t.Fatalf("prepare: %v", err)
			}
			if preview.Adopt != tc.wantAdopt || preview.Files != tc.wantFiles {
				t.Fatalf("preview %#v", preview)
			}
			if !validDataID(preview.ReservedID) {
				t.Fatalf("reserved id %q", preview.ReservedID)
			}
			wantTo := filepath.Join(store.Root, "workspaces", preview.ReservedID, ".cadt")
			if preview.To != wantTo || preview.From != source {
				t.Fatalf("preview paths %#v", preview)
			}
			saved, err := m.ApplyNew(ctx, "window-A", preview.Ticket, draft)
			if err != nil {
				t.Fatalf("apply: %v", err)
			}
			if saved.WorkspaceDataLocation != DataInApp {
				t.Fatalf("location %s", saved.WorkspaceDataLocation)
			}
			if saved.ID != preview.ReservedID || saved.Revision != 1 {
				t.Fatalf("profile identity %#v", saved)
			}
			// 反向断言：主目录本来没有数据时，不会因为这次迁移长出 .cadt。
			if tc.wantFiles == 0 {
				if _, err := os.Lstat(source); !errors.Is(err, os.ErrNotExist) {
					t.Fatalf("project gained a data directory: %v", err)
				}
			}
			// 有数据时：应用数据容器里出现完整副本，源副本原地保留。
			container := filepath.Join(store.Root, "workspaces", preview.ReservedID, ".cadt")
			for name, body := range tc.seedFiles {
				verifyMoveFile(t, container, name, body)
				verifyMoveFile(t, source, name, body)
			}
			if got := listDataFiles(t, source); len(got) != len(before) {
				t.Fatalf("source files changed: %v -> %v", before, got)
			}
		})
	}
}

// TestNewWorkspaceDataMoveKeepsSourceContentUnchanged 钉住「复制不是搬移」。
func TestNewWorkspaceDataMoveKeepsSourceContentUnchanged(t *testing.T) {
	store, project := newProfileFixture(t)
	source := filepath.Join(project, ".cadt")
	seedMoveFile(t, source, "memory/n.md", "original")
	seedMoveFile(t, source, "plan/task.md", "plan body")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	draft := newProfileDraft(project, "保留源副本")
	preview, err := m.PrepareNew(ctx, "A", NewDataMoveRequest{Draft: draft, Location: DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.ApplyNew(ctx, "A", preview.Ticket, draft); err != nil {
		t.Fatal(err)
	}
	verifyMoveFile(t, source, "memory/n.md", "original")
	verifyMoveFile(t, source, "plan/task.md", "plan body")
	container := filepath.Join(store.Root, "workspaces", preview.ReservedID, ".cadt")
	verifyMoveFile(t, container, "memory/n.md", "original")
	verifyMoveFile(t, container, "plan/task.md", "plan body")
}

// TestNewWorkspaceDataMoveRejectsChangedSource 覆盖「确认之后数据变了」。
func TestNewWorkspaceDataMoveRejectsChangedSource(t *testing.T) {
	store, project := newProfileFixture(t)
	source := filepath.Join(project, ".cadt")
	seedMoveFile(t, source, "memory/n.md", "one")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	draft := newProfileDraft(project, "数据变了")
	preview, err := m.PrepareNew(ctx, "A", NewDataMoveRequest{Draft: draft, Location: DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	seedMoveFile(t, source, "memory/n.md", "two")
	if _, err := m.ApplyNew(ctx, "A", preview.Ticket, draft); !errors.Is(err, ErrDataChanged) {
		t.Fatalf("changed source accepted: %v", err)
	}
	profiles, err := store.List()
	if err != nil {
		t.Fatal(err)
	}
	if len(profiles) != 0 {
		t.Fatalf("refused apply wrote a profile: %#v", profiles)
	}
}

// TestNewWorkspaceDataMoveRejectsForeignAndExpiredTicket 覆盖票据的一次性消费
// 与 TTL。
func TestNewWorkspaceDataMoveRejectsForeignAndExpiredTicket(t *testing.T) {
	store, project := newProfileFixture(t)
	seedMoveFile(t, filepath.Join(project, ".cadt"), "memory/n.md", "one")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	now := time.Unix(1234567, 0)
	m.now = func() time.Time { return now }
	draft := newProfileDraft(project, "票据")
	preview, err := m.PrepareNew(ctx, "owner-A", NewDataMoveRequest{Draft: draft, Location: DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.ApplyNew(ctx, "owner-B", preview.Ticket, draft); !errors.Is(err, ErrConflict) {
		t.Fatalf("foreign owner accepted: %v", err)
	}
	now = now.Add(dataTicketTTL)
	if _, err := m.ApplyNew(ctx, "owner-A", preview.Ticket, draft); !errors.Is(err, ErrConflict) {
		t.Fatalf("expired ticket accepted: %v", err)
	}
	if _, err := store.List(); err != nil {
		t.Fatal(err)
	}
	if profiles, _ := store.List(); len(profiles) != 0 {
		t.Fatalf("rejected tickets wrote a profile: %#v", profiles)
	}
}

// TestNewWorkspaceDataMoveRetryIsIdempotent 覆盖「发布成功但配置写失败」之后的
// 重试：同一个预留 ID、同一份数据目录、只落一份配置。
func TestNewWorkspaceDataMoveRetryIsIdempotent(t *testing.T) {
	store, project := newProfileFixture(t)
	seedMoveFile(t, filepath.Join(project, ".cadt"), "memory/n.md", "one")
	fail := true
	store.LockWriter = func(path string) (func(), error) {
		if fail && strings.HasSuffix(path, profileFile+".lock") {
			return nil, errors.New("fixture profile write unavailable")
		}
		return func() {}, nil
	}
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	draft := newProfileDraft(project, "重试")
	first, err := m.PrepareNew(ctx, "A", NewDataMoveRequest{Draft: draft, Location: DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := m.ApplyNew(ctx, "A", first.Ticket, draft); err == nil {
		t.Fatal("first apply should fail on the profile write")
	}
	// 失败发生在配置写入之前：没有可见配置，但数据副本已经发布。
	if profiles, _ := store.List(); len(profiles) != 0 {
		t.Fatalf("failed apply left a profile: %#v", profiles)
	}
	if dirs := countWorkspaceDirs(t, store); len(dirs) != 1 || dirs[0] != first.ReservedID {
		t.Fatalf("unexpected data containers after failure: %v", dirs)
	}
	// 重试：同一主目录的新票据复用同一个预留 ID，不产生第二个数据目录。
	fail = false
	second, err := m.PrepareNew(ctx, "A", NewDataMoveRequest{Draft: draft, Location: DataInApp})
	if err != nil {
		t.Fatalf("re-prepare: %v", err)
	}
	if second.ReservedID != first.ReservedID {
		t.Fatalf("reserved id changed: %s -> %s", first.ReservedID, second.ReservedID)
	}
	saved, err := m.ApplyNew(ctx, "A", second.Ticket, draft)
	if err != nil {
		t.Fatalf("retry: %v", err)
	}
	profiles, err := store.List()
	if err != nil {
		t.Fatal(err)
	}
	if len(profiles) != 1 || profiles[0].ID != saved.ID {
		t.Fatalf("retry produced %d profiles: %#v", len(profiles), profiles)
	}
	if dirs := countWorkspaceDirs(t, store); len(dirs) != 1 || dirs[0] != saved.ID {
		t.Fatalf("retry produced %d data containers: %v", len(dirs), dirs)
	}
	verifyMoveFile(t, filepath.Join(store.Root, "workspaces", saved.ID, ".cadt"), "memory/n.md", "one")
}

// TestNewWorkspaceDataMovePrepareWritesNothing 钉住「准备阶段纯读」。
func TestNewWorkspaceDataMovePrepareWritesNothing(t *testing.T) {
	store, project := newProfileFixture(t)
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	preview, err := m.PrepareNew(ctx, "A", NewDataMoveRequest{
		Draft: newProfileDraft(project, "纯读"), Location: DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Lstat(filepath.Join(store.Root, profileFile)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("prepare wrote a profile file: %v", err)
	}
	if _, err := os.Lstat(filepath.Join(project, ".cadt")); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("prepare wrote project data: %v", err)
	}
	if dirs := countWorkspaceDirs(t, store); len(dirs) != 0 {
		t.Fatalf("prepare created data containers: %v", dirs)
	}
	if preview.Ticket == "" {
		t.Fatal("prepare returned no ticket")
	}
}

// TestNewWorkspaceDataMoveTwoWindowsShareOneWorkspace 覆盖两个窗口用同一主目录
// 建同一个工作区：只有一个配置、一个数据目录、第二个拿到同一个 ID。
func TestNewWorkspaceDataMoveTwoWindowsShareOneWorkspace(t *testing.T) {
	store, project := newProfileFixture(t)
	seedMoveFile(t, filepath.Join(project, ".cadt"), "memory/n.md", "one")
	ctx := context.Background()
	first := moveMigrator(store, allowMoveFixture)
	second := moveMigrator(store, allowMoveFixture)
	draft := newProfileDraft(project, "共享")
	one, err := first.PrepareNew(ctx, "window-A", NewDataMoveRequest{Draft: draft, Location: DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	savedA, err := first.ApplyNew(ctx, "window-A", one.Ticket, draft)
	if err != nil {
		t.Fatal(err)
	}
	two, err := second.PrepareNew(ctx, "window-B", NewDataMoveRequest{Draft: draft, Location: DataInApp})
	if err != nil {
		t.Fatalf("second window prepare: %v", err)
	}
	savedB, err := second.ApplyNew(ctx, "window-B", two.Ticket, draft)
	if err != nil {
		t.Fatalf("second window apply: %v", err)
	}
	if savedA.ID != savedB.ID {
		t.Fatalf("windows produced different ids: %s / %s", savedA.ID, savedB.ID)
	}
	profiles, err := store.List()
	if err != nil {
		t.Fatal(err)
	}
	if len(profiles) != 1 {
		t.Fatalf("windows produced %d profiles", len(profiles))
	}
	if dirs := countWorkspaceDirs(t, store); len(dirs) != 1 || dirs[0] != savedA.ID {
		t.Fatalf("windows produced %d data containers: %v", len(dirs), dirs)
	}
}

// TestNewWorkspaceDataMoveKeepsExistingWorkspaceFlow 确认已有工作区的位置切换
// 路径不受影响。
func TestNewWorkspaceDataMoveKeepsExistingWorkspaceFlow(t *testing.T) {
	store, p, original := moveFixture(t)
	seedMoveFile(t, original, "memory/n.md", "one")
	ctx := context.Background()
	m := moveMigrator(store, allowMoveFixture)
	preview, err := m.Prepare(ctx, "A", DataMoveRequest{p.ID, p.Revision, DataInApp})
	if err != nil {
		t.Fatal(err)
	}
	if m.IsNewProfileTicket("A", preview.Ticket) {
		t.Fatal("existing workspace ticket reported as a new profile ticket")
	}
	saved, err := m.Apply(ctx, "A", preview.Ticket)
	if err != nil || saved.WorkspaceDataLocation != DataInApp {
		t.Fatalf("existing flow: %#v %v", saved, err)
	}
	verifyMoveFile(t, original, "memory/n.md", "one")
	verifyMoveFile(t, preview.To, "memory/n.md", "one")
}

// TestNewWorkspaceDataMoveRejectsBadProposal 覆盖准备阶段的入参校验。
func TestNewWorkspaceDataMoveRejectsBadProposal(t *testing.T) {
	store, project := newProfileFixture(t)
	withID := newProfileDraft(project, "带 ID")
	withID.ID = "ws-" + strings.Repeat("a", 32)
	cases := []struct {
		name     string
		owner    string
		location DataLocation
		draft    SaveRequest
		want     error
	}{
		{name: "只支持 app 位置", owner: "A", location: DataInProject,
			draft: newProfileDraft(project, "位置"), want: ErrInvalid},
		{name: "草稿不能带 ID", owner: "A", location: DataInApp, draft: withID, want: ErrInvalid},
		{name: "草稿必须有根目录", owner: "A", location: DataInApp,
			draft: SaveRequest{Name: "空根目录"}, want: ErrInvalid},
		{name: "主目录必须是绝对路径", owner: "A", location: DataInApp,
			draft: newProfileDraft("relative/path", "相对路径"), want: ErrInvalid},
		{name: "必须有一个 owner", owner: "", location: DataInApp,
			draft: newProfileDraft(project, "没有 owner"), want: ErrUnavailable},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			m := moveMigrator(store, allowMoveFixture)
			_, err := m.PrepareNew(context.Background(), tc.owner, NewDataMoveRequest{
				Draft: tc.draft, Location: tc.location})
			if !errors.Is(err, tc.want) {
				t.Fatalf("prepare error %v, want %v", err, tc.want)
			}
		})
	}
}

// TestReservedDataWorkspaceIDIsStable 钉住预留 ID 的形状与幂等性。
func TestReservedDataWorkspaceIDIsStable(t *testing.T) {
	majors := []string{`D:workdemo`, `D:workdemo-2`, `C:projectsalpha`}
	seen := map[string]string{}
	for _, major := range majors {
		id := reservedDataWorkspaceID(major)
		if !validDataID(id) {
			t.Fatalf("invalid id %q for %q", id, major)
		}
		if again := reservedDataWorkspaceID(major); again != id {
			t.Fatalf("unstable id for %q: %s / %s", major, id, again)
		}
		if prev, ok := seen[id]; ok && prev != major {
			t.Fatalf("id collision between %q and %q", prev, major)
		}
		seen[id] = major
	}
}
