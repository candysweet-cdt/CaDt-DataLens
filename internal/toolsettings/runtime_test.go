// runtime_test.go：v3 → 执行引擎的形状翻译（MCP 来源 stdio / http）。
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
