// service_test.go：v1 → v2 迁移的端到端语义（临时目录、假 Seal、幂等）。
package toolsettings

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"datalens/internal/toolconfig"
)

func newService(t *testing.T, root string) *Service {
	t.Helper()
	return New(Deps{
		Root: func() string { return root },
		Seal: func(plain, desc string) (string, error) { return "sealed:" + desc + ":" + plain, nil },
	})
}

func writeFile(t *testing.T, path, content string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestMigrateEmptyRoot(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)
	out, err := s.ToolsConfigMigrate()
	if err != nil {
		t.Fatalf("空目录迁移应成功：%v", err)
	}
	if out["migrated"] != true {
		t.Fatal("首次应标记为已迁移")
	}
	if _, err := os.Stat(filepath.Join(root, "tools.json")); err != nil {
		t.Fatalf("tools.json 应被生成：%v", err)
	}
	cfg, err := toolconfig.Read(filepath.Join(root, "tools.json"))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.Capabilities["search"].Mode != toolconfig.ModeBuiltin {
		t.Fatalf("默认能力应保留：%+v", cfg.Capabilities)
	}
}

func TestMigrateFromV1Files(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "mcp.json"), `{
      "version": 1,
      "mcpServers": {
        "everything": {"command": "npx", "args": ["-y", "srv"], "enabledTools": ["echo"], "notes": "自检"}
      }
    }`)
	writeFile(t, filepath.Join(root, "external-tools.json"), `{
      "providers": [{"id": "p1", "name": "DeepSeek 默认", "enabled": true,
        "baseUrl": "https://api.deepseek.com/v1/tools", "apiKey": "sk-plain"}],
      "searchCount": 12,
      "capabilities": {"search": {"mode": "builtin"}, "ocr": {"mode": "provider", "providerId": "p1"},
        "tts": {"mode": "mcp"}},
      "mcpBindings": {"tts": "mcp__everything__speak"}
    }`)

	s := newService(t, root)
	out, err := s.ToolsConfigMigrate()
	if err != nil {
		t.Fatalf("迁移失败：%v", err)
	}
	cfg := out["config"].(toolconfig.Config)

	if src, ok := cfg.Sources["everything"]; !ok || src.Command != "npx" {
		t.Fatalf("MCP 来源未迁移：%+v", cfg.Sources)
	}
	if got := cfg.Capabilities["ocr"]; got.Mode != toolconfig.ModeBuiltin ||
		got.Builtin != toolconfig.BuiltinDeepSeek || got.ProviderID != "p1" {
		t.Fatalf("provider 能力迁移不符：%+v", got)
	}
	// tts 绑定的是未勾选的工具 → 应按 off 处理并给出诊断。
	if got := cfg.Capabilities["tts"]; got.Mode != toolconfig.ModeOff {
		t.Fatalf("失效绑定应回退 off：%+v", got)
	}
	if provider := cfg.BuiltinProviders["p1"]; provider.KeyRef != toolconfig.KeyRef("builtin-p1") {
		t.Fatalf("提供方应带凭据引用：%+v", provider)
	}
	if cfg.SearchCount != 12 {
		t.Fatalf("搜索结果数未迁移：%d", cfg.SearchCount)
	}

	// 明文 Key 只能出现在凭据文件里，且被 Seal 过。
	rawConfig, err := os.ReadFile(filepath.Join(root, "tools.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(rawConfig), "sk-plain") {
		t.Fatal("tools.json 里不允许出现明文 Key")
	}
	rawKeys, err := os.ReadFile(filepath.Join(root, "tool-keys.json"))
	if err != nil {
		t.Fatalf("凭据文件应被写入：%v", err)
	}
	var keys map[string]string
	if err := json.Unmarshal(rawKeys, &keys); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(keys["builtin-p1"], "sealed:") || !strings.Contains(keys["builtin-p1"], "sk-plain") {
		t.Fatalf("凭据应经 Seal 处理：%+v", keys)
	}
}

func TestMigrateClearsKeyWhenSealMissing(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "external-tools.json"), `{
      "providers": [{"id": "p1", "name": "DeepSeek", "enabled": true, "apiKey": "sk-x"}]
    }`)
	s := New(Deps{Root: func() string { return root }}) // 无 Seal
	out, err := s.ToolsConfigMigrate()
	if err != nil {
		t.Fatalf("迁移失败：%v", err)
	}
	cfg := out["config"].(toolconfig.Config)
	if ref := cfg.BuiltinProviders["p1"].KeyRef; ref != "" {
		t.Fatalf("无法加密时应清空引用，避免指向不存在的密文：%q", ref)
	}
	diags, _ := out["diags"].([]string)
	joined := strings.Join(diags, "\n")
	if !strings.Contains(joined, "不支持加密存储") {
		t.Fatalf("应给出诊断：%v", diags)
	}
}

func TestMigrateIsIdempotentAndKeepsEdits(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)
	if _, err := s.ToolsConfigMigrate(); err != nil {
		t.Fatal(err)
	}
	// 迁移后手工改一处（模拟 P1 之前的 v2 编辑）
	patch := `{"sources":{"manual":{"transport":"stdio","command":"python","enabledTools":[]}}}`
	if _, err := s.ToolsConfigPatchV2(patch); err != nil {
		t.Fatalf("补丁失败：%v", err)
	}
	out, err := s.ToolsConfigMigrate()
	if err != nil {
		t.Fatal(err)
	}
	if out["migrated"] != false {
		t.Fatal("已存在时应标记 migrated=false")
	}
	cfg := out["config"].(toolconfig.Config)
	if _, ok := cfg.Sources["manual"]; !ok {
		t.Fatal("重复迁移不应冲掉已有编辑")
	}
}

func TestMigrateToleratesCorruptV1(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "mcp.json"), "{not json")
	writeFile(t, filepath.Join(root, "external-tools.json"), "{also broken")
	s := newService(t, root)
	out, err := s.ToolsConfigMigrate()
	if err != nil {
		t.Fatalf("坏文件不应让迁移整体失败：%v", err)
	}
	diags, _ := out["diags"].([]string)
	if len(diags) < 2 {
		t.Fatalf("两份坏文件都应留下诊断：%v", diags)
	}
	// 两步迁移的第二步：即使 v1 文件损坏，迁移完成后也改名为 .v1.bak 快照
	// （内容原样保留，运行态不再读它；改名失败才留在原地）。
	if _, err := os.Stat(filepath.Join(root, "mcp.json")); err == nil {
		t.Fatal("迁移后 v1 文件应改名为 .v1.bak 快照")
	}
	if _, err := os.Stat(filepath.Join(root, "mcp.json.v1.bak")); err != nil {
		t.Fatal("坏文件应改名保留（.v1.bak），不能静默丢弃")
	}
	if _, err := os.Stat(filepath.Join(root, "external-tools.json.v1.bak")); err != nil {
		t.Fatal("external-tools.json 也应改名保留")
	}
}

func TestGetAndPatch(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)

	out, err := s.ToolsConfigGetV2()
	if err != nil {
		t.Fatal(err)
	}
	if out["migrated"] != false {
		t.Fatal("未迁移时 migrated 应为 false")
	}

	if _, err := s.ToolsConfigMigrate(); err != nil {
		t.Fatal(err)
	}
	patch := `{
      "sources": {"tts-sapi": {"transport": "stdio", "command": "pwsh", "args": ["-File", "tts.ps1"], "enabledTools": ["speak"]}},
      "capabilities": {"tts": {"mode": "source", "sourceId": "tts-sapi", "tool": "speak"}}
    }`
	out, err = s.ToolsConfigPatchV2(patch)
	if err != nil {
		t.Fatalf("补丁失败：%v", err)
	}
	cfg := out["config"].(toolconfig.Config)
	if cfg.Capabilities["tts"].Mode != toolconfig.ModeSource || cfg.Capabilities["tts"].Tool != "speak" {
		t.Fatalf("绑定未生效：%+v", cfg.Capabilities["tts"])
	}

	// 拒绝非法补丁（删除与更新同条目）。
	if _, err := s.ToolsConfigPatchV2(`{"sources":{"tts-sapi":{"transport":"stdio","command":"x"}},"deletedSourceIds":["tts-sapi"]}`); err == nil {
		t.Fatal("冲突补丁应报错")
	}

	if err := s.ToolsConfigValidateV2(`{"sources":{"s":{"transport":"http","url":"http://example.com/mcp"}}}`); err == nil {
		t.Fatal("非 https 远程来源应校验失败")
	}
}

// 非 Windows 的 dpapi.Protect 是明文透传：Seal 返回与输入相同的内容时必须拒写（评审 P0.1-3）。
func TestSealPlaintextRejected(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "external-tools.json"), `{
      "providers": [{"id": "p1", "name": "DeepSeek", "enabled": true, "apiKey": "sk-plain"}]
    }`)
	s := New(Deps{
		Root: func() string { return root },
		Seal: func(plain, desc string) (string, error) { return plain, nil }, // 明文透传
	})
	out, err := s.ToolsConfigMigrate()
	if err != nil {
		t.Fatalf("迁移失败：%v", err)
	}
	cfg := out["config"].(toolconfig.Config)
	if ref := cfg.BuiltinProviders["p1"].KeyRef; ref != "" {
		t.Fatalf("未加密的 Key 不应留下引用：%q", ref)
	}
	if _, statErr := os.Stat(filepath.Join(root, "tool-keys.json")); statErr == nil {
		t.Fatal("凭据文件不应被写出")
	}
	diags, _ := out["diags"].([]string)
	if !strings.Contains(strings.Join(diags, "\n"), "拒绝以明文落盘") {
		t.Fatalf("应给出明文拒写诊断：%v", diags)
	}
}

// tools.json 缺失时补丁必须拒绝：否则会先写出空 v2，让迁移永久早退（评审 P0.1-4）。
func TestPatchRequiresMigrated(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)
	if _, err := s.ToolsConfigPatchV2(`{"sources":{}}`); err == nil {
		t.Fatal("未迁移时补丁应报错")
	}
	if _, statErr := os.Stat(filepath.Join(root, "tools.json")); statErr == nil {
		t.Fatal("未迁移时不应创建 tools.json")
	}
}

func TestNoRoot(t *testing.T) {
	s := New(Deps{Root: func() string { return "" }})
	if _, err := s.ToolsConfigGetV2(); err == nil {
		t.Fatal("无应用数据目录应报错")
	}
	if _, err := s.ToolsConfigMigrate(); err == nil {
		t.Fatal("无应用数据目录应报错")
	}
}

// ---- v2 Key 写入 / 清除（P1-2：前端切 v2 后 DeepSeek 账号编辑的唯一落盘通道）----

// 设置 Key：密文进 tool-keys.json，配置里只留 dpapi 引用；明文绝不进 tools.json。
func TestSetProviderKey(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)
	if _, err := s.ToolsConfigMigrate(); err != nil {
		t.Fatal(err)
	}
	// 建一个内置提供方（迁移空目录不带账号，用补丁造一个）。
	if _, err := s.ToolsConfigPatchV2(`{"builtinProviders":{"p1":{"id":"p1","name":"主账号","enabled":true}}}`); err != nil {
		t.Fatalf("建账号失败：%v", err)
	}
	if err := s.ToolsConfigSetProviderKey("p1", "  sk-secret-123  "); err != nil {
		t.Fatalf("设置 Key 失败：%v", err)
	}
	cfg, err := toolconfig.Read(filepath.Join(root, "tools.json"))
	if err != nil {
		t.Fatal(err)
	}
	if got := cfg.BuiltinProviders["p1"].KeyRef; got != toolconfig.KeyRef("builtin-p1") {
		t.Fatalf("KeyRef 不符：%q", got)
	}
	rawConfig, _ := os.ReadFile(filepath.Join(root, "tools.json"))
	if strings.Contains(string(rawConfig), "sk-secret-123") {
		t.Fatal("tools.json 里不允许出现明文 Key")
	}
	rawKeys, err := os.ReadFile(filepath.Join(root, "tool-keys.json"))
	if err != nil {
		t.Fatalf("凭据文件应被写入：%v", err)
	}
	var keys map[string]string
	if err := json.Unmarshal(rawKeys, &keys); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(keys["builtin-p1"], "sealed:") || !strings.Contains(keys["builtin-p1"], "sk-secret-123") {
		t.Fatalf("凭据应经 Seal 处理：%+v", keys)
	}
}

// 清除 Key：凭据文件条目删除、配置引用清空，账号本身保留。
func TestClearProviderKey(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)
	if _, err := s.ToolsConfigMigrate(); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ToolsConfigPatchV2(`{"builtinProviders":{"p1":{"id":"p1","name":"主账号","enabled":true}}}`); err != nil {
		t.Fatalf("建账号失败：%v", err)
	}
	if err := s.ToolsConfigSetProviderKey("p1", "sk-secret-123"); err != nil {
		t.Fatal(err)
	}
	if err := s.ToolsConfigClearProviderKey("p1"); err != nil {
		t.Fatalf("清除 Key 失败：%v", err)
	}
	cfg, err := toolconfig.Read(filepath.Join(root, "tools.json"))
	if err != nil {
		t.Fatal(err)
	}
	if ref := cfg.BuiltinProviders["p1"].KeyRef; ref != "" {
		t.Fatalf("清除后不应保留引用：%q", ref)
	}
	if _, ok := cfg.BuiltinProviders["p1"]; !ok {
		t.Fatal("清除 Key 不应删除账号本身")
	}
	rawKeys, err := os.ReadFile(filepath.Join(root, "tool-keys.json"))
	if err == nil {
		var keys map[string]string
		_ = json.Unmarshal(rawKeys, &keys)
		if _, has := keys["builtin-p1"]; has {
			t.Fatal("凭据文件不应残留条目")
		}
	}
}

// 不存在的账号：设置 / 清除都报错，不动任何文件。
func TestProviderKeyMissingProvider(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)
	if _, err := s.ToolsConfigMigrate(); err != nil {
		t.Fatal(err)
	}
	if err := s.ToolsConfigSetProviderKey("nope", "sk-x"); err == nil {
		t.Fatal("不存在的账号设置 Key 应报错")
	}
	if err := s.ToolsConfigClearProviderKey("nope"); err == nil {
		t.Fatal("不存在的账号清除 Key 应报错")
	}
	if _, err := os.Stat(filepath.Join(root, "tool-keys.json")); err == nil {
		t.Fatal("失败路径不应创建凭据文件")
	}
}

// 明文透传 / 无 Seal：拒绝写入，配置与凭据文件都不动。
func TestSetProviderKeyRejectsUnsealed(t *testing.T) {
	root := t.TempDir()
	// 无 Seal
	s0 := New(Deps{Root: func() string { return root }})
	if _, err := s0.ToolsConfigMigrate(); err != nil {
		t.Fatal(err)
	}
	if _, err := s0.ToolsConfigPatchV2(`{"builtinProviders":{"p1":{"id":"p1","name":"主账号","enabled":true}}}`); err != nil {
		t.Fatal(err)
	}
	if err := s0.ToolsConfigSetProviderKey("p1", "sk-x"); err == nil {
		t.Fatal("无 Seal 时设置 Key 应报错")
	}
	// 明文透传
	s1 := New(Deps{Root: func() string { return root }, Seal: func(p, d string) (string, error) { return p, nil }})
	if err := s1.ToolsConfigSetProviderKey("p1", "sk-x"); err == nil {
		t.Fatal("明文透传应拒绝写入")
	}
	cfg, err := toolconfig.Read(filepath.Join(root, "tools.json"))
	if err != nil {
		t.Fatal(err)
	}
	if ref := cfg.BuiltinProviders["p1"].KeyRef; ref != "" {
		t.Fatalf("拒绝写入时不应留下引用：%q", ref)
	}
	if _, err := os.Stat(filepath.Join(root, "tool-keys.json")); err == nil {
		t.Fatal("拒绝写入时不应创建凭据文件")
	}
}

// ---- 远程来源 Bearer 令牌（P2）：密文进 tool-keys.json，配置只留 tokenRef ----

func TestSetClearSourceToken(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)
	if _, err := s.ToolsConfigMigrate(); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ToolsConfigPatchV2(`{"sources":{"remote":{"transport":"http","url":"https://x/mcp","enabledTools":[]}}}`); err != nil {
		t.Fatalf("建远程来源失败：%v", err)
	}
	if err := s.ToolsConfigSetSourceToken("remote", "  tok-abc  "); err != nil {
		t.Fatalf("设置令牌失败：%v", err)
	}
	cfg, err := toolconfig.Read(filepath.Join(root, "tools.json"))
	if err != nil {
		t.Fatal(err)
	}
	src := cfg.Sources["remote"]
	if src.Auth == nil || src.Auth.Kind != toolconfig.AuthBearer || src.Auth.TokenRef != toolconfig.KeyRef("source-remote") {
		t.Fatalf("tokenRef 不符：%+v", src.Auth)
	}
	rawConfig, _ := os.ReadFile(filepath.Join(root, "tools.json"))
	if strings.Contains(string(rawConfig), "tok-abc") {
		t.Fatal("tools.json 不允许出现明文令牌")
	}
	rawKeys, err := os.ReadFile(filepath.Join(root, "tool-keys.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(rawKeys), "source-remote") || !strings.Contains(string(rawKeys), "tok-abc") {
		t.Fatalf("凭据文件应含 source-remote：%s", string(rawKeys))
	}

	// 清除
	if err := s.ToolsConfigClearSourceToken("remote"); err != nil {
		t.Fatal(err)
	}
	cfg, _ = toolconfig.Read(filepath.Join(root, "tools.json"))
	if cfg.Sources["remote"].Auth.TokenRef != "" {
		t.Fatal("清除后 tokenRef 应为空")
	}
}

func TestSetSourceTokenRejectsStdioAndMissing(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)
	if _, err := s.ToolsConfigMigrate(); err != nil {
		t.Fatal(err)
	}
	if _, err := s.ToolsConfigPatchV2(`{"sources":{"local":{"transport":"stdio","command":"npx","enabledTools":[]}}}`); err != nil {
		t.Fatal(err)
	}
	if err := s.ToolsConfigSetSourceToken("local", "tok"); err == nil {
		t.Fatal("stdio 来源不该能设令牌")
	}
	if err := s.ToolsConfigSetSourceToken("nope", "tok"); err == nil {
		t.Fatal("不存在的来源应报错")
	}
}

// 两步迁移的第二步：改名幂等——已存在同名 .v1.bak 时不覆盖，原文件保留并留诊断。
func TestMigrateRenameIdempotent(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "mcp.json"), `{"mcpServers":{}}`)
	writeFile(t, filepath.Join(root, "mcp.json.v1.bak"), `{"mcpServers":{"old":{}}}`)
	s := newService(t, root)
	out, err := s.ToolsConfigMigrate()
	if err != nil {
		t.Fatal(err)
	}
	diags, _ := out["diags"].([]string)
	if _, err := os.Stat(filepath.Join(root, "mcp.json")); err != nil {
		t.Fatal("同名备份已存在时原文件应保留")
	}
	joined := strings.Join(diags, "\n")
	if !strings.Contains(joined, "已存在") {
		t.Fatalf("应留诊断说明备份已存在：%v", diags)
	}
}
