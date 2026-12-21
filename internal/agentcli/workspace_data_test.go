package agentcli

// workspace_data_test.go：工作区数据容器（A 类落点）的投影口径。
//
// 判定标准：项目内模式下技能目录与记忆索引的路径必须与改造前逐字一致；
// 外置模式下两者都必须落进宿主解析的数据容器，主目录里不得出现 .cadt。

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// TestDataRootOf 表驱动：容器为空 / 与项目根同址 → 项目内 .cadt；否则 → 容器下 .cadt。
func TestDataRootOf(t *testing.T) {
	project := filepath.Join("D:", "repo")
	container := filepath.Join("D:", "appdata", "workspaces", "ws-1")
	cases := []struct {
		name      string
		cwd       string
		container string
		want      string
	}{
		{"未注入容器", project, "", filepath.Join(project, ".cadt")},
		{"容器与项目根同址", project, project, filepath.Join(project, ".cadt")},
		{"容器与项目根同址（大小写不同）", project, strings.ToUpper(project), filepath.Join(project, ".cadt")},
		{"外置容器", project, container, filepath.Join(container, ".cadt")},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := dataRootOf(tc.cwd, tc.container); got != tc.want {
				t.Fatalf("数据根=%q want %q", got, tc.want)
			}
		})
	}
}

// TestWorkspaceSourcesFollowContainer 端到端：外置模式下技能目录与记忆索引都落进容器。
func TestWorkspaceSourcesFollowContainer(t *testing.T) {
	workspace := t.TempDir()
	root := t.TempDir()
	container := t.TempDir()
	src := testConfigSources(root)
	src.DataContainer = func(string) (string, error) { return container, nil }

	report := collectConfig(src, configOptions{AppDataRoot: root, Workspace: workspace, AppVersion: "v0"})

	wantSkills := filepath.Join(container, ".cadt", "skills")
	wantMemory := filepath.Join(container, ".cadt", "memory", memoryIndexName)
	var gotSkills string
	for _, v := range report.Sources {
		if v.ID == "skill_workspace_cadt" {
			gotSkills = v.Path
		}
	}
	if gotSkills != wantSkills {
		t.Fatalf("工作区技能目录=%q want %q", gotSkills, wantSkills)
	}
	if report.MemoryFiles[0].Path != wantMemory {
		t.Fatalf("工作区记忆索引=%q want %q", report.MemoryFiles[0].Path, wantMemory)
	}
	// 主目录里不得出现 .cadt：外置模式下工作区私有数据一律在容器里。
	if _, err := os.Stat(filepath.Join(workspace, ".cadt")); !os.IsNotExist(err) {
		t.Fatalf("主目录里不该有 .cadt（stat err=%v）", err)
	}
}

// TestWorkspaceSourcesProjectModeUnchanged 项目内模式：路径与改造前逐字一致。
func TestWorkspaceSourcesProjectModeUnchanged(t *testing.T) {
	workspace := t.TempDir()
	root := t.TempDir()
	src := testConfigSources(root)
	// 宿主在项目内模式返回的容器就是项目根本身。
	src.DataContainer = func(string) (string, error) { return workspace, nil }

	report := collectConfig(src, configOptions{AppDataRoot: root, Workspace: workspace, AppVersion: "v0"})

	wantSkills := filepath.Join(workspace, ".cadt", "skills")
	wantMemory := filepath.Join(workspace, ".cadt", "memory", memoryIndexName)
	var gotSkills string
	for _, v := range report.Sources {
		if v.ID == "skill_workspace_cadt" {
			gotSkills = v.Path
		}
	}
	if gotSkills != wantSkills {
		t.Fatalf("项目内模式技能目录=%q want %q", gotSkills, wantSkills)
	}
	if report.MemoryFiles[0].Path != wantMemory {
		t.Fatalf("项目内模式记忆索引=%q want %q", report.MemoryFiles[0].Path, wantMemory)
	}
}

// TestContainerForErrors 解析失败时回落项目内 .cadt，并在报告里留警告（诊断是只读的）。
func TestContainerForErrors(t *testing.T) {
	workspace := t.TempDir()
	root := t.TempDir()
	src := testConfigSources(root)
	src.DataContainer = func(string) (string, error) { return "", os.ErrNotExist }

	report := collectConfig(src, configOptions{AppDataRoot: root, Workspace: workspace, AppVersion: "v0"})

	if len(report.Warnings) == 0 {
		t.Fatal("数据目录解析失败必须留警告")
	}
	wantMemory := filepath.Join(workspace, ".cadt", "memory", memoryIndexName)
	if report.MemoryFiles[0].Path != wantMemory {
		t.Fatalf("回落路径=%q want %q", report.MemoryFiles[0].Path, wantMemory)
	}
}

// testConfigSources 造一份只够跑诊断的来源集合（各域能力都是安全的本地替身）。
func testConfigSources(root string) ConfigSources {
	return ConfigSources{
		AppPath:          func() string { return filepath.Join(root, "config.json") },
		AppDefaults:      func() any { return map[string]any{} },
		ReadGitGuard:     func() *ConfigGitGuard { return nil },
		GitGuardPath:     func(root string) string { return filepath.Join(root, "git-guard.mjs") },
		GitGuardScript:   func() ([]byte, error) { return nil, nil },
		AIPath:           func() string { return filepath.Join(root, "ai-config.json") },
		ReadAI:           func() (string, error) { return "", nil },
		ModelCatalogPath: func(root string) string { return filepath.Join(root, "model-catalog.json") },
		MCPServerNames:   func(string) ([]string, error) { return nil, nil },
		MCPSampleNames:   func() []string { return nil },
		ProjectRulesPath: func(dir string) (string, error) { return filepath.Join(dir, ".cadt", "permissions.json"), nil },
		EnvironmentPath:  func() string { return filepath.Join(root, "env.json") },
		ReadEnvironment:  func() (*ConfigEnvironment, error) { return &ConfigEnvironment{}, nil },
		RepoRoot:         func(dir string) string { return dir },
	}
}
