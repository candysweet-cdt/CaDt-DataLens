package gitinfo

// workspace_data_test.go：工作区私有数据（A 类）的落点。
//
// 项目内模式：路径与改造前逐字一致（<项目>/.cadt/…）。
// 外置模式：隔离区 / 回滚备份 / 导出报告 / 补丁快照全部落进宿主解析的数据容器，
// 主目录里不产生 .cadt。

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// TestDataRootModes 表驱动：容器为空 → 项目内 .cadt；容器非空 → 容器下 .cadt。
func TestDataRootModes(t *testing.T) {
	root := filepath.Join("D:\\", "repo")
	container := filepath.Join("D:\\", "appdata", "workspaces", "ws-1")
	cases := []struct {
		name      string
		container string
		wantRoot  string
		wantWt    string
	}{
		{
			name: "项目内模式", container: "",
			wantRoot: filepath.Join(root, ".cadt"),
			wantWt:   filepath.Join(root, ".cadt", "worktree"),
		},
		{
			name: "外置模式", container: container,
			wantRoot: filepath.Join(container, ".cadt"),
			wantWt:   filepath.Join(container, ".cadt", "worktree"),
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := dataRootIn(root, tc.container); got != tc.wantRoot {
				t.Fatalf("数据根=%q want %q", got, tc.wantRoot)
			}
			if got := worktreeRootIn(root, tc.container); got != tc.wantWt {
				t.Fatalf("隔离区根=%q want %q", got, tc.wantWt)
			}
		})
	}
}

// TestWorktreePathOfModes 表驱动：隔离区路径按容器走；非法名一律拒绝。
func TestWorktreePathOfModes(t *testing.T) {
	root := filepath.Join("D:\\", "repo")
	container := filepath.Join("D:\\", "appdata", "workspaces", "ws-1")
	cases := []struct {
		name      string
		container string
		slug      string
		want      string
		wantErr   bool
	}{
		{name: "项目内模式", slug: "wt-1", want: filepath.Join(root, ".cadt", "worktree", "wt-1")},
		{name: "外置模式", container: container, slug: "wt-1", want: filepath.Join(container, ".cadt", "worktree", "wt-1")},
		{name: "非法名", slug: "../evil", wantErr: true},
		{name: "空名", slug: "", wantErr: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := worktreePathOfIn(root, tc.slug, tc.container)
			if tc.wantErr {
				if err == nil {
					t.Fatalf("非法名必须报错，得到 %q", got)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if got != tc.want {
				t.Fatalf("隔离区路径=%q want %q", got, tc.want)
			}
		})
	}
}

// TestWorktreeAddFollowsDataContainer 集成：外置模式下隔离区落容器，主目录无 .cadt。
func TestWorktreeAddFollowsDataContainer(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("未安装 git，跳过隔离区集成测试")
	}
	dir := worktreeTestRepo(t)
	container := t.TempDir()

	added, err := WorktreeAddIn(dir, "feature", "session-abcdef123456", false, nil, container)
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(container, ".cadt", "worktree", added.Name)
	if added.Path != want {
		t.Fatalf("隔离区路径=%q want %q", added.Path, want)
	}
	if _, err := os.Stat(want); err != nil {
		t.Fatalf("隔离区目录未落盘：%v", err)
	}
	if _, err := os.Stat(filepath.Join(dir, ".cadt")); !os.IsNotExist(err) {
		t.Fatalf("主目录里不该出现 .cadt（stat err=%v）", err)
	}

	// 列表仍要认出它是 AI 隔离区（外置模式下它在主目录之外）。
	list, err := WorktreeListIn(dir, container)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, item := range list.Items {
		if strings.EqualFold(item.Path, want) {
			found = true
			if !item.UnderCadt {
				t.Fatalf("外置隔离区仍应标记 UnderCadt：%+v", item)
			}
		}
	}
	if !found {
		t.Fatalf("列表里没有隔离区：%+v", list.Items)
	}
}

// TestRollbackBackupFollowsDataContainer 集成：回滚前的备份副本落数据容器。
func TestRollbackBackupFollowsDataContainer(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("未安装 git，跳过回滚备份集成测试")
	}
	dir := worktreeTestRepo(t)
	container := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.txt"), []byte("local-change\n"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := RollbackForIn(dir, []string{"a.txt"}, nil, nil, container); err != nil {
		t.Fatal(err)
	}
	backups, err := filepath.Glob(filepath.Join(container, ".cadt", "rollback-backup", "*", "a.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if len(backups) != 1 {
		t.Fatalf("应生成 1 份回滚前备份，实际 %d：%v", len(backups), backups)
	}
	saved, err := os.ReadFile(backups[0])
	if err != nil {
		t.Fatal(err)
	}
	if strings.TrimRight(string(saved), "\r\n") != "local-change" {
		t.Fatalf("备份内容不是回滚前的改动：%q", saved)
	}
	if _, err := os.Stat(filepath.Join(dir, ".cadt")); !os.IsNotExist(err) {
		t.Fatalf("主目录里不该出现 .cadt（stat err=%v）", err)
	}
}

// TestWriteExportReportFollowsDataContainer 导出报告落数据容器；报告里的隔离区路径跟着变。
func TestWriteExportReportFollowsDataContainer(t *testing.T) {
	root := t.TempDir()
	container := t.TempDir()
	res := &GitWorktreeMergePreviewResult{Applicable: []string{}, AlreadyApplied: []string{}}

	path, reportErr := writeExportReportIn(root, "wt-1", "base", "ours", "theirs", res, container)
	if reportErr != "" {
		t.Fatalf("报告落盘失败：%s", reportErr)
	}
	if !strings.HasPrefix(path, filepath.ToSlash(filepath.Join(container, ".cadt", "export-reports"))) {
		t.Fatalf("报告应落在外置数据容器下，实际 %q", path)
	}
	body, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(body), filepath.ToSlash(filepath.Join(container, ".cadt", "worktree", "wt-1"))) {
		t.Fatalf("报告里的隔离区路径应指向外置隔离区：%q", string(body))
	}
	if _, err := os.Stat(filepath.Join(root, ".cadt")); !os.IsNotExist(err) {
		t.Fatalf("主目录里不该出现 .cadt（stat err=%v）", err)
	}
}

// TestWriteExportReportProjectModeUnchanged 项目内模式：报告路径与文案逐字不变。
func TestWriteExportReportProjectModeUnchanged(t *testing.T) {
	root := t.TempDir()
	res := &GitWorktreeMergePreviewResult{Applicable: []string{}, AlreadyApplied: []string{}}

	path, reportErr := writeExportReport(root, "wt-1", "base", "ours", "theirs", res)
	if reportErr != "" {
		t.Fatalf("报告落盘失败：%s", reportErr)
	}
	if !strings.HasPrefix(path, filepath.ToSlash(filepath.Join(root, ".cadt", "export-reports"))) {
		t.Fatalf("报告应落在项目内 .cadt 下，实际 %q", path)
	}
	body, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(body), "- 隔离区：.cadt/worktree/wt-1") {
		t.Fatalf("报告里的隔离区路径应保持 .cadt/worktree/<name>：%q", string(body))
	}
}

// TestWorktreeSnapshotPatchFollowsDataContainer 补丁快照落数据容器（discard 保底存档）。
func TestWorktreeSnapshotPatchFollowsDataContainer(t *testing.T) {
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("未安装 git，跳过补丁快照集成测试")
	}
	dir := worktreeTestRepo(t)
	container := t.TempDir()
	added, err := WorktreeAddIn(dir, "feature", "session-abcdef123456", false, nil, container)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(added.Path, "b.txt"), []byte("b\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	path, err := WorktreeSnapshotPatchIn(dir, added.Name, added.BaseSha, container)
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.ToSlash(filepath.Join(container, ".cadt", "patches"))
	if !strings.HasPrefix(filepath.ToSlash(path), want) {
		t.Fatalf("补丁快照应落在外置数据容器下，实际 %q", path)
	}
	if _, err := os.Stat(filepath.Join(dir, ".cadt")); !os.IsNotExist(err) {
		t.Fatalf("主目录里不该出现 .cadt（stat err=%v）", err)
	}
}
