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

// 旧 Python 执行器留下的来源行：不再启动，由内置执行器接管，同名工具的勾选继承过来；
// 通用保存不动磁盘上那一行。
func TestDefaultTakesOverLegacyPythonRow(t *testing.T) {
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
	if err != nil || !cfg.DesktopGo || !reflect.DeepEqual(cfg.MCPServers["windows"].EnabledTools, legacy.EnabledTools) {
		t.Fatal(cfg, err)
	}
	if row := cfg.MCPServers["windows"]; row.Command != "self" || row.Enabled == nil || !*row.Enabled {
		t.Fatal("旧 Python 行不应再进入运行态，开关默认开启：", row)
	}
	if err := r.MCPServersSave(cfg); err != nil {
		t.Fatal(err)
	}
	if stored, err := r.ReadToolsConfig(); err != nil || stored.Sources["windows"].Command != "uvx" {
		t.Fatal("通用保存不应改写磁盘上的来源行：", stored.Sources, err)
	}
}

// Python 执行器还在时「切回 Python」留下的偏好（selected=false）：没有自备来源就落到内置
// 执行器，开关与工具勾选沿用已保存的；有自备来源则保持不接管。
func TestLegacyPythonChoiceFallsBackToBuiltin(t *testing.T) {
	root := t.TempDir()
	svc, r := runtimePair(t, root)
	// 先在没有内置执行器的依赖下建一份空配置，下面的改写才有文件可读。
	if err := r.MCPServersSave(mcp.MCPConfig{}); err != nil {
		t.Fatal(err)
	}
	svc.deps.DesktopDefaults = []string{"Observe", "Find"}
	svc.deps.ManagedPython = func(cmd string, _ []string) bool { return cmd == "uvx" }
	svc.deps.DesktopWorker = func(names []string) (mcp.MCPServerConfig, error) {
		return mcp.MCPServerConfig{Command: "self", EnabledTools: names}, nil
	}
	setChoice := func(selected bool, sources map[string]mcp.MCPServerConfig) {
		path := filepath.Join(root, "tools.json")
		cfg, err := toolconfig.Read(path)
		if err != nil {
			t.Fatal(err)
		}
		cfg.Sources = map[string]toolconfig.Source{}
		for name, server := range sources {
			cfg.Sources[name] = toV2Source(server, toolconfig.Source{})
		}
		cfg.DesktopGo = &toolconfig.DesktopGo{Selected: selected, Enabled: true, EnabledTools: []string{"Act"}}
		if err := toolconfig.Write(path, cfg); err != nil {
			t.Fatal(err)
		}
	}

	setChoice(false, nil)
	cfg, err := r.MCPServers()
	if row := cfg.MCPServers["windows"]; err != nil || !cfg.DesktopGo || row.Command != "self" || row.Enabled == nil || !*row.Enabled ||
		!reflect.DeepEqual(row.EnabledTools, []string{"Act"}) {
		t.Fatal("应落到内置执行器并沿用已保存的开关与勾选：", cfg, err)
	}

	custom := map[string]mcp.MCPServerConfig{"windows": {Command: "custom", EnabledTools: []string{"Snapshot"}}}
	setChoice(false, custom)
	if cfg, err = r.MCPServers(); err != nil || cfg.DesktopGo || cfg.MCPServers["windows"].Command != "custom" {
		t.Fatal("有自备来源时保持不接管：", cfg, err)
	}
	setChoice(true, custom)
	if cfg, err = r.MCPServers(); err != nil || !cfg.DesktopGo || cfg.MCPServers["windows"].Command != "self" {
		t.Fatal("偏好里明确选过内置执行器才接管自备来源：", cfg, err)
	}
}

func TestDesktopUpdateOnFreshConfig(t *testing.T) {
	svc, r := runtimePair(t, t.TempDir())
	svc.deps.DesktopWorker = func(names []string) (mcp.MCPServerConfig, error) {
		return mcp.MCPServerConfig{Command: "self.exe", Args: []string{"--desktop-worker"}, EnabledTools: names}, nil
	}
	svc.deps.DesktopDefaults = []string{"Observe"}
	// 还没保存过任何配置：内置执行器按默认清单预选，开关默认开启。
	cfg, err := r.MCPServers()
	if err != nil || !cfg.DesktopGo {
		t.Fatal(cfg, err)
	}
	w := cfg.MCPServers["windows"]
	if w.Enabled == nil || !*w.Enabled || !reflect.DeepEqual(w.EnabledTools, []string{"Observe"}) {
		t.Fatal(w)
	}
	cfg.DesktopEdit = "update"
	// 停用时可以清空勾选。
	w.Enabled, w.EnabledTools = nil, nil
	cfg.MCPServers["windows"] = w
	if err := r.MCPServersSave(cfg); err != nil {
		t.Fatal(err)
	}
	if stored, err := r.ReadToolsConfig(); err != nil || stored.DesktopGo == nil || stored.DesktopGo.Enabled || len(stored.DesktopGo.EnabledTools) != 0 {
		t.Fatal(stored.DesktopGo, err)
	}
	// 用户显式关过（enabled=false 已保存）：默认开启不能把它盖回来。
	offCfg, err := r.MCPServers()
	if row, ok := offCfg.MCPServers["windows"]; err != nil || !ok || row.Enabled == nil || *row.Enabled {
		t.Fatal("已保存的关闭状态必须保持：", row, err)
	}
	// 启用时至少留一项。
	on := true
	w.Enabled = &on
	cfg.MCPServers["windows"] = w
	if r.MCPServersSave(cfg) == nil {
		t.Fatal("不允许零工具启用")
	}
	w.EnabledTools = []string{"Observe"}
	cfg.MCPServers["windows"] = w
	if err := r.MCPServersSave(cfg); err != nil {
		t.Fatal(err)
	}
	if stored, err := r.ReadToolsConfig(); err != nil || stored.DesktopGo == nil || !stored.DesktopGo.Enabled || !reflect.DeepEqual(stored.DesktopGo.EnabledTools, []string{"Observe"}) {
		t.Fatal(stored.DesktopGo, err)
	}
	// 已没有第二种内置执行器可切。
	cfg.MCPServers["windows"] = mcp.MCPServerConfig{EnabledTools: []string{"Observe"}}
	cfg.DesktopEdit = "python"
	if r.MCPServersSave(cfg) == nil {
		t.Fatal("不应再接受切换执行器的指令")
	}
}

// 控制反馈层开关随桌面偏好保存：默认开启（nil）；其他桌面写入不能冲掉它。
func TestDesktopOverlayPreferenceRoundTrip(t *testing.T) {
	svc, r := runtimePair(t, t.TempDir())
	svc.deps.DesktopDefaults = []string{"Observe"}
	svc.deps.DesktopWorker = func(names []string) (mcp.MCPServerConfig, error) {
		return mcp.MCPServerConfig{Command: "self.exe", Args: []string{"--desktop-worker"}, EnabledTools: names}, nil
	}
	c := mcp.NewClient(mcp.Deps{ReadSources: r.MCPServers, WriteSources: r.MCPServersSave})
	read := func() mcp.MCPConfig {
		cfg, err := c.MCPGetConfig()
		if err != nil {
			t.Fatal(err)
		}
		return cfg
	}
	save := func(cfg mcp.MCPConfig) {
		cfg.DesktopEdit = "update"
		if err := c.MCPWriteConfig(cfg); err != nil {
			t.Fatal(err)
		}
	}
	cfg := read()
	if !cfg.DesktopGo || cfg.DesktopOverlay != nil {
		t.Fatal("叠层开关缺省应开启（nil）：", cfg)
	}
	off := false
	cfg.DesktopOverlay = &off
	save(cfg)
	if got := read(); got.DesktopOverlay == nil || *got.DesktopOverlay {
		t.Fatal("关闭叠层未保存：", got)
	}
	// 启用开关/工具勾选的写入不带 desktopOverlay 时，必须保留已保存的叠层设置。
	cfg = read()
	cfg.DesktopOverlay = nil
	on := true
	w := cfg.MCPServers["windows"]
	w.Enabled = &on
	w.EnabledTools = []string{"Observe"}
	cfg.MCPServers["windows"] = w
	save(cfg)
	if got := read(); got.DesktopOverlay == nil || *got.DesktopOverlay {
		t.Fatal("叠层开关被其他桌面写入冲掉：", got)
	}
	cfg = read()
	allow := true
	cfg.DesktopOverlay = &allow
	save(cfg)
	if got := read(); got.DesktopOverlay == nil || !*got.DesktopOverlay {
		t.Fatal("开启叠层未保存：", got)
	}
}

// 偏好更新不动 tools.json 里留着的那一行；别的窗口拿旧卡片写入会被拒。
func TestDesktopUpdateKeepsStoredSource(t *testing.T) {
	svc, r := runtimePair(t, t.TempDir())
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
	stale := read()

	svc.deps.DesktopDefaults = []string{"Observe"}
	svc.deps.ManagedPython = func(cmd string, _ []string) bool { return cmd == "uvx" }
	goCfg := read()
	w := goCfg.MCPServers["windows"]
	if !goCfg.DesktopGo || w.Enabled == nil || !*w.Enabled || !reflect.DeepEqual(w.EnabledTools, []string{"Find"}) || len(w.Env) != 0 {
		t.Fatal(goCfg)
	}
	if c.MCPWriteConfig(stale) == nil {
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
	// 磁盘上留着的那一行原样未动，偏好里只有开关与工具勾选。
	stored, err := r.ReadToolsConfig()
	if err != nil {
		t.Fatal(err)
	}
	if src := stored.Sources["windows"]; src.Command != "uvx" || !reflect.DeepEqual(src.EnabledTools, []string{"Find", "PowerShell"}) || src.Env["A"] != "B" {
		t.Fatal(src)
	}
	if pref := stored.DesktopGo; pref == nil || !pref.Selected || !pref.Enabled || !reflect.DeepEqual(pref.EnabledTools, []string{"Act"}) {
		t.Fatal(pref)
	}
}

// 用户自备的 windows 服务：内置执行器不接管这个名字，照旧按用户配置运行。
func TestBuiltinLeavesCustomSourceAlone(t *testing.T) {
	svc, r := runtimePair(t, t.TempDir())
	custom := mcp.MCPServerConfig{Command: "custom", Args: []string{"serve"}, EnabledTools: []string{"Snapshot"}}
	servers := map[string]mcp.MCPServerConfig{"windows": custom, "other": {Command: "keep"}}
	if err := r.MCPServersSave(mcp.MCPConfig{MCPServers: servers}); err != nil {
		t.Fatal(err)
	}
	svc.deps.DesktopWorker = func(names []string) (mcp.MCPServerConfig, error) {
		return mcp.MCPServerConfig{Command: "self", EnabledTools: names}, nil
	}
	svc.deps.DesktopDefaults = []string{"Observe", "Find"}
	svc.deps.ManagedPython = func(cmd string, _ []string) bool { return cmd == "uvx" }
	cfg, err := r.MCPServers()
	if err != nil || cfg.DesktopGo {
		t.Fatal("有自备的 windows 来源时不应接管：", cfg, err)
	}
	if row := cfg.MCPServers["windows"]; row.Command != "custom" || !reflect.DeepEqual(row.Args, custom.Args) ||
		!reflect.DeepEqual(row.EnabledTools, custom.EnabledTools) {
		t.Fatal(row)
	}
	if cfg.MCPServers["other"].Command != "keep" {
		t.Fatal(cfg.MCPServers)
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
