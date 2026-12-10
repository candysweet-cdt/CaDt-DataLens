// migrate_test.go：v1 → v2 迁移的纯函数语义（表驱动 + 幂等）。
package toolconfig

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestMigrateLegacyServersAndProviders(t *testing.T) {
	servers := map[string]LegacyServer{
		"everything": {Command: "npx", Args: []string{"-y", "server-everything"}, EnabledTools: []string{"echo"}, Notes: "自检"},
		"broken":     {},
	}
	ext := LegacyExternal{
		Providers: []LegacyProvider{
			{ID: "p1", Name: "DeepSeek 默认", Enabled: true, BaseURL: "https://api.deepseek.com/v1/tools", APIKey: "sk-test"},
			{ID: "p2", Name: "中转", Enabled: false, BaseURL: "https://relay.example.com/v1/tools", APIKey: ""},
		},
		Capabilities: map[string]LegacyCapability{
			"search": {Mode: ModeBuiltin},
			"fetch":  {Mode: ModeBuiltin},
			"ocr":    {Mode: legacyModeProvider, ProviderID: "p1"},
			"tts":    {Mode: legacyModeMCP},
			"asr":    {Mode: ModeOff},
		},
		MCPBindings: map[string]string{
			"tts": "mcp__tts_sapi__speak",
			"asr": "mcp__asr__transcribe",
		},
		SearchCount:  15,
		BridgeMailbox: true,
	}
	tools := []LegacyTool{{Server: "tts_sapi", Raw: "speak", Public: "mcp__tts_sapi__speak"}}

	res := MigrateLegacy(true, servers, ext, tools)

	if _, ok := res.Config.Sources["everything"]; !ok {
		t.Fatal("合法 server 应迁成 stdio 来源")
	}
	if got := res.Config.Sources["everything"]; got.Transport != TransportStdio || got.Command != "npx" {
		t.Fatalf("迁移字段不符：%+v", got)
	}
	if _, ok := res.Config.Sources["broken"]; ok {
		t.Fatal("缺命令的 server 应被跳过")
	}
	if len(res.Diags) == 0 || !strings.Contains(res.Diags[0], "broken") {
		t.Fatalf("应记录跳过原因：%v", res.Diags)
	}

	if got := res.Config.BuiltinProviders["p1"]; got.KeyRef != "dpapi:builtin-p1" {
		t.Fatalf("提供方应带占位 KeyRef：%+v", got)
	}
	if got := res.Config.BuiltinProviders["p2"].KeyRef; got != "" {
		t.Fatalf("无 Key 的提供方不应有 KeyRef：%q", got)
	}
	if len(res.KeyMigrations) != 1 || res.KeyMigrations[0].ProviderID != "p1" || res.KeyMigrations[0].PlainKey != "sk-test" {
		t.Fatalf("明文 Key 应单独交回调用方：%+v", res.KeyMigrations)
	}
	if strings.Contains(mustJSON(t, res.Config), "sk-test") {
		t.Fatal("配置里绝不允许出现明文 Key")
	}

	if got := res.Config.Capabilities["search"]; got.Mode != ModeBuiltin || got.Builtin != BuiltinBing {
		t.Fatalf("search 内置迁移不符：%+v", got)
	}
	if got := res.Config.Capabilities["ocr"]; got.Mode != ModeBuiltin || got.Builtin != BuiltinDeepSeek || got.ProviderID != "p1" {
		t.Fatalf("provider 能力应迁成内置 DeepSeek：%+v", got)
	}
	if got := res.Config.Capabilities["tts"]; got.Mode != ModeSource || got.SourceID != "tts_sapi" || got.Tool != "speak" {
		t.Fatalf("MCP 绑定应拆成 sourceId+tool：%+v", got)
	}
	if got := res.Config.Capabilities["asr"]; got.Mode != ModeOff {
		t.Fatalf("未知绑定工具应回退 off：%+v", got)
	}
	if res.Config.SearchCount != 15 || !res.Config.BridgeMailboxEnabled || !EnabledState(res.Config) {
		t.Fatalf("标量字段迁移不符：%+v", res.Config)
	}
}

func TestMigrateLegacySingleConfig(t *testing.T) {
	ext := LegacyExternal{Enabled: true, BaseURL: "https://api.deepseek.com/v1/tools", APIKey: "sk-legacy"}
	res := MigrateLegacy(false, nil, ext, nil)
	if got, ok := res.Config.BuiltinProviders["legacy"]; !ok || got.Name != "DeepSeek 默认" {
		t.Fatalf("旧单份配置应合成一家默认提供方：%+v", res.Config.BuiltinProviders)
	}
	if len(res.KeyMigrations) != 1 || res.KeyMigrations[0].PlainKey != "sk-legacy" {
		t.Fatalf("旧 Key 应该交回加密：%+v", res.KeyMigrations)
	}
}

func TestMigrateLegacyDanglingProvider(t *testing.T) {
	ext := LegacyExternal{
		Capabilities: map[string]LegacyCapability{"ocr": {Mode: legacyModeProvider, ProviderID: "gone"}},
	}
	res := MigrateLegacy(true, nil, ext, nil)
	if got := res.Config.Capabilities["ocr"]; got.Mode != ModeOff {
		t.Fatalf("悬空 provider 应回退 off：%+v", got)
	}
	if len(res.Diags) == 0 || !strings.Contains(res.Diags[0], "已不存在") {
		t.Fatalf("应记录诊断：%v", res.Diags)
	}
}

func TestMigrateLegacyIdempotent(t *testing.T) {
	servers := map[string]LegacyServer{"s": {Command: "x", EnabledTools: []string{"a"}}}
	ext := LegacyExternal{
		Providers:    []LegacyProvider{{ID: "p1", Enabled: true, APIKey: "k"}},
		Capabilities: map[string]LegacyCapability{"ocr": {Mode: legacyModeProvider, ProviderID: "p1"}},
	}
	first := mustJSON(t, MigrateLegacy(true, servers, ext, nil).Config)
	second := mustJSON(t, MigrateLegacy(true, servers, ext, nil).Config)
	if first != second {
		t.Fatalf("迁移不幂等：\n%s\n%s", first, second)
	}
}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	raw, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}
