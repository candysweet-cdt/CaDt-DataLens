package agentcli

// config_test.go 验证配置探测和完整报告的形状。

import (
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"testing/fstest"

	"datalens/internal/appconfig"
)

func TestProbeJSONSourceStates(t *testing.T) {
	dir := t.TempDir()
	t.Run("合法 JSON 只报顶层键", func(t *testing.T) {
		path := filepath.Join(dir, "good.json")
		if err := os.WriteFile(path, []byte(`{"zeta":1,"alpha":{"deep":"value"},"mid":2}`), 0o644); err != nil {
			t.Fatal(err)
		}
		src := probeJSONSource("x", "X", path, "ns")
		if !src.Exists || !src.Readable || src.ParseError != "" {
			t.Fatalf("got %+v", src)
		}
		if len(src.Contributes) != 3 || src.Contributes[0] != "alpha" || src.Contributes[2] != "zeta" {
			t.Fatalf("顶层键必须排序且不递归：%v", src.Contributes)
		}
		if src.Bytes == 0 {
			t.Fatal("bytes 要报出来（判断是不是空文件）")
		}
	})
	t.Run("坏 JSON 标 ParseError 但不炸", func(t *testing.T) {
		path := filepath.Join(dir, "bad.json")
		if err := os.WriteFile(path, []byte(`{"a": 1,}`), 0o644); err != nil {
			t.Fatal(err)
		}
		src := probeJSONSource("x", "X", path, "ns")
		if src.ParseError == "" || !src.Exists {
			t.Fatalf("got %+v", src)
		}
		if len(src.Contributes) != 0 {
			t.Fatalf("坏文件不该认领键：%v", src.Contributes)
		}
	})
	t.Run("不存在是正常状态而非错误", func(t *testing.T) {
		src := probeJSONSource("x", "X", filepath.Join(dir, "missing.json"), "ns")
		if src.Exists || src.ParseError != "" {
			t.Fatalf("got %+v", src)
		}
	})
	t.Run("目录不是文件", func(t *testing.T) {
		src := probeJSONSource("x", "X", dir, "ns")
		if src.Exists && src.Readable {
			t.Fatalf("把目录当 JSON 读必须留下状态：%+v", src)
		}
	})
	t.Run("空路径（应用数据根不可用）", func(t *testing.T) {
		src := probeJSONSource("x", "X", "", "ns")
		if src.ParseError == "" {
			t.Fatalf("got %+v", src)
		}
	})
}

func TestMemoryAndSkillProbes(t *testing.T) {
	dir := t.TempDir()
	memPath := filepath.Join(dir, "MEMORY.md")
	body := "# Memory\n\n- [a](a.md) — 一条\n  - 缩进的子项不算\n- [b](b.md) — 两条\n\n正文\n"
	if err := os.WriteFile(memPath, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
	if got := countIndexEntries(body); got != 2 {
		t.Fatalf("条目数=%d want 2（缩进子项不重复计数）", got)
	}
	skillsDir := filepath.Join(dir, "skills")
	for _, name := range []string{"zeta", "alpha"} {
		if err := os.MkdirAll(filepath.Join(skillsDir, name), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(skillsDir, "loose.md"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	names := subDirNames(skillsDir)
	if len(names) != 2 || names[0] != "alpha" {
		t.Fatalf("只数子目录并排序：%v", names)
	}
	if got := subDirNames(filepath.Join(dir, "nope")); len(got) != 0 {
		t.Fatalf("不存在的目录返回空：%v", got)
	}
	item := probeMemoryFile(memPath, "workspace", dir, false)
	if !item.Exists || item.Entries != 2 || item.OutsideProject {
		t.Fatalf("got %+v", item)
	}
	missing := probeMemoryFile(filepath.Join(dir, "NONE.md"), "app", dir, true)
	if missing.Exists || !missing.OutsideProject {
		t.Fatalf("got %+v", missing)
	}
}

func TestEmbeddedSkillNames(t *testing.T) {
	// 内嵌技能列表来自根包注入的 embed.FS（本包测试里恒为 nil），所以用替身 FS 验证提取逻辑；
	// 真实的 embed 接线由门禁的构建步骤兜（dist 缺文件时 go build 就红）。
	mfs := fstest.MapFS{
		skillsBuiltinSource + "/zeta/SKILL.md":  {Data: []byte("z")},
		skillsBuiltinSource + "/alpha/SKILL.md": {Data: []byte("a")},
		skillsBuiltinSource + "/README.md":      {Data: []byte("r")},
	}
	names := embeddedSkillNames(mfs)
	if len(names) != 2 || names[0] != "alpha" || names[1] != "zeta" {
		t.Fatalf("只数子目录并排序：%v", names)
	}
	if got := embeddedSkillNames(nil); len(got) != 0 {
		t.Fatalf("nil FS 必须返回空而不是 panic：%v", got)
	}
	if _, err := fs.Stat(mfs, filepath.ToSlash(skillsBuiltinSource)+"/"+names[0]); err != nil {
		t.Fatalf("列出的名字在 FS 里找不到：%v", err)
	}
}

func TestJSONTopKeysUsesMarshalling(t *testing.T) {
	keys := jsonTopKeys(appconfig.Default())
	// 默认值投影出的键集是「磁盘没写时取自哪里」的答案，不能是空表。
	if len(keys) == 0 {
		t.Fatal("内置默认值没有键？")
	}
	seen := map[string]bool{}
	for _, k := range keys {
		seen[k] = true
	}
	for _, want := range []string{"openMode", "closeAction", "pluginsPathMode"} {
		if !seen[want] {
			t.Fatalf("默认值键表缺少 %s：%v", want, keys)
		}
	}
}

func TestFmtCount(t *testing.T) {
	if got := fmtCount(0, nil); got != "0 个" {
		t.Fatalf("got %q", got)
	}
	if got := fmtCount(2, []string{"a", "b"}); got != "2 个（a, b）" {
		t.Fatalf("got %q", got)
	}
	// 名称只列前 4 个：诊断输出是给人读的，不是把整份配置再打印一遍。
	if got := fmtCount(7, []string{"1", "2", "3", "4", "5", "6", "7"}); got != "7 个（1, 2, 3, 4 …）" {
		t.Fatalf("got %q", got)
	}
}

func TestCollectShape(t *testing.T) {
	workspace := t.TempDir()
	root := t.TempDir()
	sources := ConfigSources{
		AppPath:          func() string { return filepath.Join(root, "config.json") },
		AppDefaults:      func() any { return appconfig.Default() },
		ReadGitGuard:     func() *ConfigGitGuard { return nil },
		GitGuardPath:     func(root string) string { return filepath.Join(root, "git-guard.mjs") },
		GitGuardScript:   func() ([]byte, error) { return nil, nil },
		AIPath:           func() string { return filepath.Join(root, "ai-config.json") },
		ReadAI:           func() (string, error) { return `{"models":"private-test-value"}`, nil },
		ModelCatalogPath: func(root string) string { return filepath.Join(root, "model-catalog.json") },
		MCPServerNames:   func(string) ([]string, error) { return nil, nil },
		MCPSampleNames:   func() []string { return []string{"sample"} },
		ProjectRulesPath: func(dir string) (string, error) { return filepath.Join(dir, ".cadt", "permissions.json"), nil },
		EnvironmentPath:  func() string { return filepath.Join(root, "env.json") },
		ReadEnvironment: func() (*ConfigEnvironment, error) {
			return &ConfigEnvironment{EnabledNames: []string{"TEST_ENABLED"}, Encrypted: true}, nil
		},
		RepoRoot: func(dir string) string { return dir },
	}
	report := collectConfig(sources, configOptions{
		AppDataRoot: root,
		Workspace:   workspace,
		AppVersion:  "v0",
	})
	if report.Type != "config" || report.Version != 1 {
		t.Fatalf("信封头部不对：%+v", report)
	}
	if len(report.Sources) < 10 {
		t.Fatalf("来源太少（装配漏了域？）：%d", len(report.Sources))
	}
	ids := map[string]bool{}
	prevRank := 0
	for _, v := range report.Sources {
		if v.ID == "" {
			t.Fatal("有来源没有 id")
		}
		if ids[v.ID] {
			t.Fatalf("来源 id 重复：%s", v.ID)
		}
		ids[v.ID] = true
		if v.PrecedenceRank < prevRank {
			t.Fatalf("排序破了：%s(%d) 排在 %d 之后", v.ID, v.PrecedenceRank, prevRank)
		}
		prevRank = v.PrecedenceRank
	}
	for _, want := range []string{"app_config", "app_defaults", "git_guard", "ai_config", "mcp_config", "project_rules", "env_vars", "skill_builtin"} {
		if !ids[want] {
			t.Fatalf("报告缺少来源 %s：%v", want, ids)
		}
	}
	if len(report.MemoryFiles) != 2 {
		t.Fatalf("记忆文件应报两处（工作区 + 应用数据）：%d", len(report.MemoryFiles))
	}
	app := report.MemoryFiles[1]
	if !app.OutsideProject {
		t.Fatal("应用数据模式的记忆必须标 outside_project——这正是过去完全隐形的情况")
	}
	// 值不外泄：报告里不得出现 env 值或凭据字段（只允许键名/条目名）。
	raw, err := json.Marshal(report)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "TEST_ENABLED") || strings.Contains(string(raw), "private-test-value") {
		t.Fatal("诊断应列出注入的环境变量名称，且不输出 AI 配置值")
	}
	for _, banned := range []string{"api_key", "apiKey", "value", "secret", "token"} {
		if containsJSONKey(string(raw), banned) {
			t.Fatalf("报告疑似泄漏取值字段 %s", banned)
		}
	}
}

// containsJSONKey 只在「键」的位置匹配禁用串，避免把标签文案里的普通词也判成泄漏。
func containsJSONKey(raw string, key string) bool {
	var parsed map[string]any
	if json.Unmarshal([]byte(raw), &parsed) != nil {
		return false
	}
	found := false
	var walk func(any)
	walk = func(node any) {
		switch v := node.(type) {
		case map[string]any:
			for k, child := range v {
				if k == key {
					found = true
				}
				walk(child)
			}
		case []any:
			for _, child := range v {
				walk(child)
			}
		}
	}
	walk(parsed)
	return found
}
