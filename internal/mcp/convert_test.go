// convert_test.go：v1 → 迁移输入的形状转换（字段不漏、勾选工具能反查出公开名）。
package mcp

import (
	"testing"

	"datalens/internal/toolconfig"
)

func TestToLegacyServers(t *testing.T) {
	disabled := false
	cfg := MCPConfig{
		Enabled: boolPtrTest(false),
		MCPServers: map[string]MCPServerConfig{
			"s": {
				Command: "npx", Args: []string{"-y", "pkg"}, Env: map[string]string{"K": "v"},
				Cwd: "/tmp", Enabled: &disabled, StartupTimeoutMs: 1000, CallTimeoutMs: 2000,
				CloseTimeoutMs: 3000, EnabledTools: []string{"echo"}, Notes: "自检",
			},
		},
	}
	out := ToLegacyServers(cfg)
	src, ok := out["s"]
	if !ok {
		t.Fatal("server 应被转换")
	}
	if src.Command != "npx" || len(src.Args) != 2 || src.Env["K"] != "v" || src.Cwd != "/tmp" {
		t.Fatalf("字段搬运不符：%+v", src)
	}
	if src.Enabled == nil || *src.Enabled {
		t.Fatal("显式停用应保留")
	}
	if src.StartupTimeoutMs != 1000 || src.CallTimeoutMs != 2000 || src.CloseTimeoutMs != 3000 || src.Notes != "自检" {
		t.Fatalf("超时/备注搬运不符：%+v", src)
	}
	if ConfigEnabled(cfg) {
		t.Fatal("总开关 false 应被识别")
	}
}

func TestLegacyToolsUsePublicNames(t *testing.T) {
	cfg := MCPConfig{MCPServers: map[string]MCPServerConfig{
		"ctx7": {Command: "npx", EnabledTools: []string{"resolve-library-id"}},
	}}
	tools := LegacyTools(cfg)
	if len(tools) != 1 {
		t.Fatalf("应只列已勾选工具：%+v", tools)
	}
	want := mcpPublicToolName("ctx7", "resolve-library-id")
	if tools[0].Server != "ctx7" || tools[0].Raw != "resolve-library-id" || tools[0].Public != want {
		t.Fatalf("三元组不符：%+v（期望 public=%s）", tools[0], want)
	}
	// 与 toolconfig 的迁移反查对得上（这是两条包之间唯一的契约点）。
	res := toolconfig.MigrateLegacy(true,
		ToLegacyServers(cfg),
		toolconfig.LegacyExternal{
			Capabilities: map[string]toolconfig.LegacyCapability{"ocr": {Mode: "mcp"}},
			MCPBindings:  map[string]string{"ocr": want},
		},
		tools,
	)
	got := res.Config.Capabilities["ocr"]
	if got.Mode != toolconfig.ModeSource || got.SourceID != "ctx7" || got.Tool != "resolve-library-id" {
		t.Fatalf("迁移应把公开名还原成 sourceId+tool：%+v", got)
	}
}

func boolPtrTest(v bool) *bool { return &v }
