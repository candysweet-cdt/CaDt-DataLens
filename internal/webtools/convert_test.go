// convert_test.go：v1 external-tools → 迁移输入的形状转换。
package webtools

import "testing"

func TestToLegacyExternal(t *testing.T) {
	cfg := Config{
		Providers: []Provider{
			{ID: "p1", Name: "DeepSeek", Enabled: true, BaseURL: "https://api.deepseek.com/v1/tools", APIKey: "sk-test"},
		},
		SearchCount: 15,
		Capabilities: map[string]Capability{
			"search": {Mode: ModeBuiltin},
			"ocr":    {Mode: ModeProvider, ProviderID: "p1"},
		},
		MCPBindings:          map[string]string{"tts": "mcp__tts__speak"},
		BridgeMailboxEnabled: true,
	}
	out := ToLegacyExternal(cfg)
	if len(out.Providers) != 1 || out.Providers[0].APIKey != "sk-test" {
		t.Fatalf("提供方明文应原样带出（由根壳加密）：%+v", out.Providers)
	}
	if out.Capabilities["ocr"].Mode != ModeProvider || out.Capabilities["ocr"].ProviderID != "p1" {
		t.Fatalf("能力模式搬运不符：%+v", out.Capabilities)
	}
	if out.MCPBindings["tts"] != "mcp__tts__speak" {
		t.Fatalf("绑定搬运不符：%+v", out.MCPBindings)
	}
	if out.SearchCount != 15 || !out.BridgeMailbox {
		t.Fatalf("标量搬运不符：%+v", out)
	}
}

func TestToLegacyExternalLegacySingle(t *testing.T) {
	cfg := Config{Enabled: true, BaseURL: "https://api.deepseek.com/v1/tools", APIKey: "sk-legacy"}
	out := ToLegacyExternal(cfg)
	if out.APIKey != "sk-legacy" || !out.Enabled || out.BaseURL == "" {
		t.Fatalf("旧单份字段应保留给迁移合成：%+v", out)
	}
	if len(out.Providers) != 1 || out.Providers[0].ID != LegacyProviderID {
		t.Fatalf("归一化应把旧单份配置合成一家：%+v", out.Providers)
	}
}
