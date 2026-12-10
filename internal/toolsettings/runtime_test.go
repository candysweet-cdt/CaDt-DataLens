// runtime_test.go：v2 → 执行引擎的形状翻译（MCP 来源、DeepSeek 账号与凭据解密）。
package toolsettings

import (
	"path/filepath"
	"strings"
	"testing"

	"datalens/internal/mcp"
	"datalens/internal/toolconfig"
)

// fakeSeal 用前缀模拟 dpapi：Seal 加前缀、Unseal 去前缀，测试不依赖 Windows API。
func fakeSeal(deps Deps) Deps {
	deps.Seal = func(plain, _ string) (string, error) { return "sealed:" + plain, nil }
	deps.Unseal = func(stored, _ string) (string, error) { return strings.TrimPrefix(stored, "sealed:"), nil }
	return deps
}

// runtimePair 同时给出绑定层（迁移/补丁）与执行侧读取口。
func runtimePair(t *testing.T, root string) (*Service, *Reader) {
	t.Helper()
	svc := New(fakeSeal(Deps{Root: func() string { return root }}))
	return svc, RuntimeReader(svc)
}

func TestMCPServersTranslatesStdioAndHTTP(t *testing.T) {
	root := t.TempDir()
	svc, r := runtimePair(t, root)
	if _, err := svc.ToolsConfigMigrate(); err != nil {
		t.Fatal(err)
	}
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
	// P2 起 http 来源也交给管理器（Streamable HTTP 传输）。
	remote, ok := cfg.MCPServers["remote"]
	if !ok {
		t.Fatalf("http 来源应被翻译（P2 起可用）：%+v", cfg.MCPServers)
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

func TestMCPServersSaveKeepsHTTPAndCapabilities(t *testing.T) {
	root := t.TempDir()
	svc, r := runtimePair(t, root)
	if _, err := svc.ToolsConfigMigrate(); err != nil {
		t.Fatal(err)
	}
	patch := `{
      "sources": {
        "remote": {"transport": "http", "url": "https://example.com/mcp", "enabledTools": []},
        "old": {"transport": "stdio", "command": "old-cmd"}
      },
      "capabilities": {"ocr": {"mode": "off"}}
    }`
	if _, err := svc.ToolsConfigPatchV2(patch); err != nil {
		t.Fatalf("补丁失败：%v", err)
	}

	// P2 起 MCPServersSave 管理全部来源（stdio + http）：传入的 MCP 配置代表「全部来源」，
	// 未出现的条目删除；http 由前端按 transport 编辑，同样经这里落盘。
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
	if got := cfg.Capabilities["ocr"]; got.Mode != toolconfig.ModeOff {
		t.Fatalf("能力绑定不应被 MCP 保存动到：%+v", got)
	}
}

func TestBuiltinProviderResolvesAndDecrypts(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "external-tools.json"), `{
      "providers": [{"id": "p1", "name": "DeepSeek 默认", "enabled": true, "apiKey": "sk-plain"}],
      "capabilities": {"ocr": {"mode": "provider", "providerId": "p1"}}
    }`)
	svc, r := runtimePair(t, root)
	if _, err := svc.ToolsConfigMigrate(); err != nil {
		t.Fatalf("迁移失败：%v", err)
	}
	provider, err := r.BuiltinProvider("ocr")
	if err != nil {
		t.Fatalf("应解析出账号：%v", err)
	}
	if provider.ID != "p1" || provider.APIKey != "sk-plain" {
		t.Fatalf("凭据解密不符：%+v", provider)
	}
	if provider.BaseURL == "" {
		t.Fatal("空 BaseURL 应回落到默认地址")
	}
	if !provider.Enabled {
		t.Fatal("解析出的账号应视为已启用")
	}
}

func TestBuiltinProviderErrors(t *testing.T) {
	root := t.TempDir()
	svc, r := runtimePair(t, root)
	if _, err := svc.ToolsConfigMigrate(); err != nil {
		t.Fatal(err)
	}

	// 默认 search 是内置 Bing，不是 DeepSeek。
	if _, err := r.BuiltinProvider("search"); err == nil || !strings.Contains(err.Error(), "不是内置 DeepSeek") {
		t.Fatalf("非 DeepSeek 来源应报错：%v", err)
	}

	// 有绑定但账号没配 Key。
	if _, err := svc.ToolsConfigPatchV2(`{
      "builtinProviders": {"p1": {"id": "p1", "name": "DeepSeek", "enabled": true}},
      "capabilities": {"ocr": {"mode": "builtin", "builtin": "deepseek", "providerId": "p1"}}
    }`); err != nil {
		t.Fatalf("补丁失败：%v", err)
	}
	if _, err := r.BuiltinProvider("ocr"); err == nil || !strings.Contains(err.Error(), "尚未填写 API Key") {
		t.Fatalf("缺 Key 应报错：%v", err)
	}

	// 密文丢失：引用还在，凭据文件里没有对应条目。
	if _, err := svc.ToolsConfigPatchV2(`{
      "builtinProviders": {"p1": {"id": "p1", "name": "DeepSeek", "enabled": true, "keyRef": "dpapi:builtin-p1"}}
    }`); err != nil {
		t.Fatalf("补丁失败：%v", err)
	}
	if _, err := r.BuiltinProvider("ocr"); err == nil || !strings.Contains(err.Error(), "密文丢失") {
		t.Fatalf("缺密文应报错：%v", err)
	}

	// 平台不支持解密（没有 Unseal）。
	noUnseal := New(Deps{Root: func() string { return root }})
	if _, err := RuntimeReader(noUnseal).BuiltinProvider("ocr"); err == nil || !strings.Contains(err.Error(), "不支持加密存储") {
		t.Fatalf("缺 Unseal 应报错：%v", err)
	}
}
