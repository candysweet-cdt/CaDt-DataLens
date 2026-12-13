// runtime_test.go：v3 → 执行引擎的形状翻译（MCP 来源 stdio / http）。
package toolsettings

import (
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"datalens/internal/mcp"
	"datalens/internal/toolconfig"
)

func TestDefaultGoPreservesLegacyPythonUntilUninstall(t *testing.T) {
	svc, r := runtimePair(t, t.TempDir())
	legacy := mcp.MCPServerConfig{Command: "uvx", EnabledTools: []string{"Find"}}
	if err := r.MCPServersSave(mcp.MCPConfig{MCPServers: map[string]mcp.MCPServerConfig{"windows": legacy}}); err != nil {
		t.Fatal(err)
	}
	svc.deps.DesktopDefaults = []string{"Observe", "Find"}
	svc.deps.ManagedPython = func(cmd string, _ []string) bool { return cmd == "uvx" }
	svc.deps.DesktopWorker = func(names []string) (mcp.MCPServerConfig, error) {
		return mcp.MCPServerConfig{Command: "self", EnabledTools: names}, nil
	}
	cfg, err := r.MCPServers()
	if err != nil || !cfg.DesktopGo || !cfg.DesktopPythonInstalled || !reflect.DeepEqual(cfg.MCPServers["windows"].EnabledTools, legacy.EnabledTools) {
		t.Fatal(cfg, err)
	}
	cfg.DesktopEdit = "uninstall-python"
	if err := r.MCPServersSave(cfg); err != nil {
		t.Fatal(err)
	}
	cfg, err = r.MCPServers()
	if err != nil || !cfg.DesktopGo || cfg.DesktopPythonInstalled || cfg.MCPServers["windows"].Command != "self" {
		t.Fatal(cfg, err)
	}
}

func TestDesktopDefaultAndUninstall(t *testing.T) {
	svc, r := runtimePair(t, t.TempDir())
	svc.deps.DesktopWorker = func(names []string) (mcp.MCPServerConfig, error) {
		return mcp.MCPServerConfig{Command: "self", EnabledTools: names}, nil
	}
	svc.deps.DesktopDefaults = []string{"Observe", "Find"}
	svc.deps.ManagedPython = func(cmd string, _ []string) bool { return cmd == "uvx" }
	read := func() mcp.MCPConfig {
		cfg, e := r.MCPServers()
		if e != nil {
			t.Fatal(e)
		}
		return cfg
	}
	save := func(cfg mcp.MCPConfig, edit string) {
		cfg.DesktopEdit = edit
		if err := r.MCPServersSave(cfg); err != nil {
			t.Fatal(err)
		}
	}
	cfg := read()
	if !cfg.DesktopGo || *cfg.MCPServers["windows"].Enabled || len(cfg.MCPServers["windows"].EnabledTools) != 2 {
		t.Fatal(cfg)
	}
	save(cfg, "python")
	cfg = read()
	if cfg.DesktopGo {
		t.Fatal("explicit python ignored")
	}
	cfg.MCPServers["windows"] = mcp.MCPServerConfig{Command: "custom"}
	save(cfg, "")
	if r.MCPServersSave(mcp.MCPConfig{DesktopEdit: "uninstall-python"}) == nil {
		t.Fatal("deleted custom")
	}
	cfg.MCPServers["windows"] = mcp.MCPServerConfig{Command: "uvx"}
	cfg.MCPServers["other"] = mcp.MCPServerConfig{Command: "keep"}
	save(cfg, "")
	if !read().DesktopPythonInstalled {
		t.Fatal("missing installation")
	}
	save(read(), "uninstall-python")
	cfg = read()
	if !cfg.DesktopGo || cfg.DesktopPythonInstalled || cfg.MCPServers["other"].Command != "keep" {
		t.Fatal(cfg)
	}
	save(cfg, "python")
	if _, ok := read().MCPServers["windows"]; ok {
		t.Fatal("resurrected")
	}
}

func TestDesktopSwitchEmptyConfig(t *testing.T) {
	svc, r := runtimePair(t, t.TempDir())
	svc.deps.DesktopWorker = func(names []string) (mcp.MCPServerConfig, error) {
		return mcp.MCPServerConfig{Command: "self.exe", Args: []string{"--desktop-worker"}, EnabledTools: names}, nil
	}
	if err := r.MCPServersSave(mcp.MCPConfig{DesktopEdit: "go"}); err != nil {
		t.Fatal(err)
	}
	cfg, err := r.MCPServers()
	if err != nil || !cfg.DesktopGo {
		t.Fatal(cfg, err)
	}
	w := cfg.MCPServers["windows"]
	if w.Enabled == nil || *w.Enabled || len(w.EnabledTools) != 0 {
		t.Fatal(w)
	}
	on := true
	w.Enabled = &on
	cfg.MCPServers["windows"] = w
	cfg.DesktopEdit = "update"
	if r.MCPServersSave(cfg) == nil {
		t.Fatal("不允许零工具启用")
	}
	w.EnabledTools = []string{"Observe"}
	cfg.MCPServers["windows"] = w
	if err := r.MCPServersSave(cfg); err != nil {
		t.Fatal(err)
	}
	cfg.DesktopEdit = "python"
	if err := r.MCPServersSave(cfg); err != nil {
		t.Fatal(err)
	}
	if orig, err := r.MCPServers(); err != nil || orig.DesktopGo || len(orig.MCPServers) != 0 {
		t.Fatal(orig, err)
	}
}

func TestDesktopSwitchPreservesOriginalSource(t *testing.T) {
	root := t.TempDir()
	svc, r := runtimePair(t, root)
	svc.deps.DesktopWorker = func(names []string) (mcp.MCPServerConfig, error) {
		row := mcp.MCPServerConfig{Command: "self.exe", Args: []string{"--desktop-worker"}}
		for _, n := range names {
			if n == "Find" || n == "Act" {
				row.EnabledTools = append(row.EnabledTools, n)
			}
		}
		return row, nil
	}
	c := mcp.NewClient(mcp.Deps{ReadSources: r.MCPServers, WriteSources: r.MCPServersSave})
	read := func() mcp.MCPConfig {
		cfg, err := c.MCPGetConfig()
		if err != nil {
			t.Fatal(err)
		}
		return cfg
	}
	save := func(cfg mcp.MCPConfig, edit string) {
		cfg.DesktopEdit = edit
		if err := c.MCPWriteConfig(cfg); err != nil {
			t.Fatal(edit, err)
		}
	}
	base := read()
	base.MCPServers["windows"] = mcp.MCPServerConfig{Command: "uvx", Args: []string{"--no-control"}, Notes: "mine", Env: map[string]string{"A": "B"}, EnabledTools: []string{"Find", "PowerShell"}}
	save(base, "")
	original := read()
	save(original, "go")
	goCfg := read()
	w := goCfg.MCPServers["windows"]
	if !goCfg.DesktopGo || w.Enabled == nil || *w.Enabled || !reflect.DeepEqual(w.EnabledTools, []string{"Find"}) || len(w.Env) != 0 {
		t.Fatal(goCfg)
	}
	if c.MCPWriteConfig(original) == nil {
		t.Fatal("旧窗口覆盖了执行器")
	}
	on := true
	w.Enabled = &on
	w.EnabledTools = []string{"Act"}
	goCfg.MCPServers["windows"] = w
	save(goCfg, "update")
	save(read(), "")
	if row := read().MCPServers["windows"]; !*row.Enabled || !reflect.DeepEqual(row.EnabledTools, []string{"Act"}) {
		t.Fatal(row)
	}
	save(read(), "python")
	if after := read(); !reflect.DeepEqual(original, after) {
		t.Fatal(original, after)
	}
	save(read(), "go")
	if row := read().MCPServers["windows"]; *row.Enabled || !reflect.DeepEqual(row.EnabledTools, []string{"Act"}) {
		t.Fatal(row)
	}
}

// fakeSeal 用前缀模拟 dpapi：Seal 加前缀、Unseal 去前缀，测试不依赖 Windows API。
func fakeSeal(deps Deps) Deps {
	deps.Seal = func(plain, _ string) (string, error) { return "sealed:" + plain, nil }
	deps.Unseal = func(stored, _ string) (string, error) { return strings.TrimPrefix(stored, "sealed:"), nil }
	return deps
}

// runtimePair 同时给出绑定层（补丁）与执行侧读取口。
func runtimePair(t *testing.T, root string) (*Service, *Reader) {
	t.Helper()
	svc := New(fakeSeal(Deps{Root: func() string { return root }}))
	return svc, RuntimeReader(svc)
}

func TestMCPServersTranslatesStdioAndHTTP(t *testing.T) {
	root := t.TempDir()
	svc, r := runtimePair(t, root)
	patch := `{
      "sources": {
        "local": {"transport": "stdio", "command": "npx", "args": ["-y", "srv"],
                  "enabledTools": ["echo"], "notes": "自检", "callTimeoutMs": 1500},
        "remote": {"transport": "http", "url": "https://example.com/mcp",
                   "headers": {"X-Tenant": "acme"}, "auth": {"kind": "bearer", "tokenRef": "dpapi:tok"},
                   "enabledTools": []}
      }
    }`
	if _, err := svc.ToolsConfigPatchV2(patch); err != nil {
		t.Fatalf("补丁失败：%v", err)
	}
	cfg, err := r.MCPServers()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := cfg.MCPServers["local"]; !ok {
		t.Fatalf("stdio 来源应被翻译：%+v", cfg.MCPServers)
	}
	local := cfg.MCPServers["local"]
	if local.Command != "npx" || len(local.Args) != 2 || local.CallTimeoutMs != 1500 || local.Notes != "自检" {
		t.Fatalf("字段透传不符：%+v", local)
	}
	remote, ok := cfg.MCPServers["remote"]
	if !ok {
		t.Fatalf("http 来源应被翻译：%+v", cfg.MCPServers)
	}
	if remote.Transport != "http" || remote.URL != "https://example.com/mcp" {
		t.Fatalf("http 字段透传不符：%+v", remote)
	}
	if remote.Headers["X-Tenant"] != "acme" {
		t.Fatalf("请求头未透传：%+v", remote.Headers)
	}
	if remote.Auth == nil || remote.Auth.Kind != "bearer" || remote.Auth.TokenRef != "dpapi:tok" {
		t.Fatalf("鉴权配置未透传：%+v", remote.Auth)
	}
}

func TestMCPServersSaveKeepsCapabilities(t *testing.T) {
	root := t.TempDir()
	svc, r := runtimePair(t, root)
	patch := `{
      "sources": {
        "remote": {"transport": "http", "url": "https://example.com/mcp", "enabledTools": ["t"]},
        "old": {"transport": "stdio", "command": "old-cmd"}
      },
      "capabilities": {"ocr": {"backends": [{"name": "r", "source": "remote", "tool": "t"}]}}
    }`
	if _, err := svc.ToolsConfigPatchV2(patch); err != nil {
		t.Fatalf("补丁失败：%v", err)
	}

	enabled := true
	if err := r.MCPServersSave(mcp.MCPConfig{Enabled: &enabled, MCPServers: map[string]mcp.MCPServerConfig{
		"local":  {Command: "npx", Args: []string{"-y", "srv"}, EnabledTools: []string{"echo"}},
		"remote": {Transport: "http", URL: "https://example.com/mcp", EnabledTools: []string{"t"}},
	}}); err != nil {
		t.Fatalf("保存失败：%v", err)
	}

	cfg, err := r.ReadToolsConfig()
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := cfg.Sources["local"]; !ok {
		t.Fatalf("新条目应写入：%+v", cfg.Sources)
	}
	if _, ok := cfg.Sources["old"]; ok {
		t.Fatal("未出现在保存内容里的 stdio 来源应被删除")
	}
	if remote, ok := cfg.Sources["remote"]; !ok || remote.Transport != "http" || remote.URL != "https://example.com/mcp" {
		t.Fatalf("http 来源应同步写入：%+v", cfg.Sources)
	}
	slot := cfg.Capabilities["ocr"]
	if len(slot.Backends) != 1 || slot.Backends[0].Source != "remote" {
		t.Fatalf("能力槽不应被 MCP 保存动到：%+v", slot)
	}
}

// 保存来源时：被删来源的悬空后端要裁掉，OAuth 元数据要保留。
func TestMCPServersSavePrunesAndKeepsOAuthMetadata(t *testing.T) {
	root := t.TempDir()
	svc, r := runtimePair(t, root)
	patch := `{
      "sources": {
        "a": {"transport": "stdio", "command": "a", "enabledTools": ["t"]},
        "remote": {"transport": "http", "url": "https://x/mcp", "enabledTools": ["t"],
                   "auth": {"kind": "oauth", "clientId": "cid-1",
                            "clientMetadataUrl": "https://x/meta.json", "expiresAt": 12345}}
      },
      "capabilities": {"tts": {"backends": [{"name": "a", "source": "a", "tool": "t"}]}}
    }`
	if _, err := svc.ToolsConfigPatchV2(patch); err != nil {
		t.Fatal(err)
	}
	enabled := true
	if err := r.MCPServersSave(mcp.MCPConfig{Enabled: &enabled, MCPServers: map[string]mcp.MCPServerConfig{
		// a 被删除：tts 的悬空后端应被裁掉，且保存不能因为严格校验失败
		"remote": {Transport: "http", URL: "https://x/mcp", EnabledTools: []string{"t"},
			Auth: &mcp.MCPServerAuth{Kind: "oauth"}},
	}}); err != nil {
		t.Fatalf("保存失败：%v", err)
	}
	cfg, err := r.ReadToolsConfig()
	if err != nil {
		t.Fatal(err)
	}
	if got := cfg.Capabilities["tts"].Backends; len(got) != 0 {
		t.Fatalf("删除来源后应裁掉悬空后端：%+v", got)
	}
	auth := cfg.Sources["remote"].Auth
	if auth == nil || auth.ClientID != "cid-1" || auth.ClientMetadataURL != "https://x/meta.json" || auth.ExpiresAt != 12345 {
		t.Fatalf("OAuth 元数据必须保留：%+v", auth)
	}
}

// 表单没带 env 值时保留来源原有的 dpapi 引用（避免一次保存抹掉密钥）。
func TestMCPServersSaveKeepsEnvRefs(t *testing.T) {
	root := t.TempDir()
	svc, r := runtimePair(t, root)
	if _, err := svc.ToolsConfigPatchV2(`{"sources":{"local":{"transport":"stdio","command":"x","enabledTools":[],
        "env":{"BRIDGE_API_KEY":"dpapi:source-env-local-BRIDGE_API_KEY"}}}}`); err != nil {
		t.Fatal(err)
	}
	enabled := true
	if err := r.MCPServersSave(mcp.MCPConfig{Enabled: &enabled, MCPServers: map[string]mcp.MCPServerConfig{
		"local": {Command: "x", EnabledTools: []string{}},
	}}); err != nil {
		t.Fatal(err)
	}
	cfg, _ := r.ReadToolsConfig()
	if got := cfg.Sources["local"].Env["BRIDGE_API_KEY"]; got != "dpapi:source-env-local-BRIDGE_API_KEY" {
		t.Fatalf("env 引用应保留：%q", got)
	}
}

// 执行侧读口遇到旧版本文件：留档改名并按默认配置继续（不阻塞 MCP 管理器加载）。
func TestReadToolsConfigArchivesLegacy(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "tools.json"), `{"version":2,"sources":{},"capabilities":{}}`)
	_, r := runtimePair(t, root)
	cfg, err := r.ReadToolsConfig()
	if err != nil {
		t.Fatalf("旧版本不应阻塞执行侧读取：%v", err)
	}
	if cfg.Version != toolconfig.Version || len(cfg.Sources) != 0 {
		t.Fatalf("应拿到默认配置：%+v", cfg)
	}
	if _, err := filepath.Glob(filepath.Join(root, "tools.json.v2.bak")); err != nil {
		t.Fatal(err)
	}
}
