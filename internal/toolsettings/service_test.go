// service_test.go：v3 配置的读写、旧版留档与凭据链路（临时目录、假 Seal）。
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

func TestGetReturnsDefaultWithoutFile(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)
	out, err := s.ToolsConfigGetV2()
	if err != nil {
		t.Fatalf("空目录读取应成功：%v", err)
	}
	if out["migrated"] != false {
		t.Fatal("没有 tools.json 时应标记 migrated=false")
	}
	cfg := out["config"].(toolconfig.Config)
	if len(cfg.Capabilities["search"].Backends) != 1 {
		t.Fatalf("应返回默认配置：%+v", cfg.Capabilities["search"])
	}
	if _, err := os.Stat(filepath.Join(root, "tools.json")); err == nil {
		t.Fatal("读取不应创建 tools.json")
	}
}

func TestPatchCreatesFromDefault(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)
	patch := `{
      "sources": {"tts-sapi": {"transport": "stdio", "command": "pwsh", "args": ["-File", "tts.ps1"], "enabledTools": ["speak"]}},
      "capabilities": {"tts": {"autoFallback": true, "backends": [
        {"name": "sapi", "source": "tts-sapi", "tool": "speak", "rename": {"text": "input"}}
      ]}}
    }`
	out, err := s.ToolsConfigPatchV2(patch)
	if err != nil {
		t.Fatalf("补丁失败：%v", err)
	}
	cfg := out["config"].(toolconfig.Config)
	slot := cfg.Capabilities["tts"]
	if !slot.AutoFallback || len(slot.Backends) != 1 ||
		slot.Backends[0].Tool != "speak" || slot.Backends[0].Rename["text"] != "input" {
		t.Fatalf("后端列表未生效：%+v", slot)
	}

	// 拒绝非法补丁（删除与更新同条目）。
	if _, err := s.ToolsConfigPatchV2(`{"sources":{"tts-sapi":{"transport":"stdio","command":"x"}},"deletedSourceIds":["tts-sapi"]}`); err == nil {
		t.Fatal("冲突补丁应报错")
	}

	if err := s.ToolsConfigValidateV2(`{"sources":{"s":{"transport":"http","url":"http://example.com/mcp"}}}`); err == nil {
		t.Fatal("非 https 远程来源应校验失败")
	}
}

// 旧版本文件：留档改名 + 返回默认配置 + 诊断；不解析成半成品、不覆盖原文件内容。
func TestGetArchivesLegacyV2(t *testing.T) {
	root := t.TempDir()
	legacy := `{"version":2,"sources":{"old":{"transport":"stdio","command":"x"}},"capabilities":{"search":{"mode":"builtin","builtin":"bing"}}}`
	writeFile(t, filepath.Join(root, "tools.json"), legacy)
	s := newService(t, root)

	out, err := s.ToolsConfigGetV2()
	if err != nil {
		t.Fatalf("旧版本应被留档而不是报错：%v", err)
	}
	diags, _ := out["diags"].([]string)
	if !strings.Contains(strings.Join(diags, "\n"), "tools.json.v2.bak") {
		t.Fatalf("应给出留档诊断：%v", diags)
	}
	cfg := out["config"].(toolconfig.Config)
	if len(cfg.Sources) != 0 {
		t.Fatalf("旧来源不得被解析成半成品：%+v", cfg.Sources)
	}
	if _, err := os.Stat(filepath.Join(root, "tools.json")); err == nil {
		t.Fatal("旧文件应已改名")
	}
	raw, err := os.ReadFile(filepath.Join(root, "tools.json.v2.bak"))
	if err != nil {
		t.Fatalf("备份文件应存在：%v", err)
	}
	if string(raw) != legacy {
		t.Fatal("备份必须是原文件逐字内容")
	}
	if _, err := os.Stat(filepath.Join(root, "tool-keys.json")); err == nil {
		t.Fatal("留档不应触碰凭据文件")
	}
}

// 旧版本文件上的第一次补丁：先留档，再以默认配置为底写入 v3。
func TestPatchArchivesLegacyThenWritesV3(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "tools.json"), `{"version":2,"sources":{},"capabilities":{}}`)
	s := newService(t, root)

	if _, err := s.ToolsConfigPatchV2(`{"sources":{"a":{"transport":"stdio","command":"x","enabledTools":[]}}}`); err != nil {
		t.Fatalf("旧文件上的补丁应成功：%v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "tools.json.v2.bak")); err != nil {
		t.Fatal("旧文件应先留档")
	}
	cfg, err := toolconfig.Read(filepath.Join(root, "tools.json"))
	if err != nil {
		t.Fatalf("新配置应可读：%v", err)
	}
	if cfg.Version != toolconfig.Version || len(cfg.Sources) != 1 {
		t.Fatalf("应写入 v3 新配置：%+v", cfg)
	}
}

// 同名备份已存在：保留原文件不动、不覆盖旧备份，按默认配置启动并留诊断。
func TestArchiveKeepsExistingBackup(t *testing.T) {
	root := t.TempDir()
	writeFile(t, filepath.Join(root, "tools.json"), `{"version":2,"sources":{},"capabilities":{}}`)
	writeFile(t, filepath.Join(root, "tools.json.v2.bak"), `{"older":"backup"}`)
	s := newService(t, root)

	out, err := s.ToolsConfigGetV2()
	if err != nil {
		t.Fatal(err)
	}
	diags, _ := out["diags"].([]string)
	if !strings.Contains(strings.Join(diags, "\n"), "tools.json.v2-") {
		t.Fatalf("应说明旧配置已改名到带时间戳的备份：%v", diags)
	}
	if _, err := os.Stat(filepath.Join(root, "tools.json")); err == nil {
		t.Fatal("旧配置应改名离开原路径（否则下一次写入会覆盖它）")
	}
	raw, _ := os.ReadFile(filepath.Join(root, "tools.json.v2.bak"))
	if string(raw) != `{"older":"backup"}` {
		t.Fatal("不得覆盖更早的备份")
	}
	matches, _ := filepath.Glob(filepath.Join(root, "tools.json.v2-*.bak"))
	if len(matches) != 1 {
		t.Fatalf("旧配置应改名到带时间戳的备份，实际 %v", matches)
	}
	raw, _ = os.ReadFile(matches[0])
	if string(raw) != `{"version":2,"sources":{},"capabilities":{}}` {
		t.Fatal("时间戳备份必须是旧文件逐字内容")
	}
}

func TestNoRoot(t *testing.T) {
	s := New(Deps{Root: func() string { return "" }})
	if _, err := s.ToolsConfigGetV2(); err == nil {
		t.Fatal("无应用数据目录应报错")
	}
	if _, err := s.ToolsConfigPatchV2(`{"sources":{}}`); err == nil {
		t.Fatal("无应用数据目录应报错")
	}
}

// ---- 远程来源 Bearer 令牌：密文进 tool-keys.json，配置只留 tokenRef ----

func TestSetClearSourceToken(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)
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

// 非 Windows 的 dpapi.Protect 是明文透传：Seal 返回与输入相同的内容时必须拒写。
func TestSourceTokenSealPlaintextRejected(t *testing.T) {
	root := t.TempDir()
	s := New(Deps{
		Root: func() string { return root },
		Seal: func(plain, desc string) (string, error) { return plain, nil },
	})
	if _, err := s.ToolsConfigPatchV2(`{"sources":{"remote":{"transport":"http","url":"https://x/mcp","enabledTools":[]}}}`); err != nil {
		t.Fatal(err)
	}
	if err := s.ToolsConfigSetSourceToken("remote", "tok-abc"); err == nil {
		t.Fatal("明文透传应拒绝写入")
	}
	if _, err := os.Stat(filepath.Join(root, "tool-keys.json")); err == nil {
		t.Fatal("拒绝写入时不应创建凭据文件")
	}
}

// 凭据文件内容必须是 Seal 输出，不得出现明文。
func TestSourceTokenSealed(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)
	if _, err := s.ToolsConfigPatchV2(`{"sources":{"remote":{"transport":"http","url":"https://x/mcp","enabledTools":[]}}}`); err != nil {
		t.Fatal(err)
	}
	if err := s.ToolsConfigSetSourceToken("remote", "tok-abc"); err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(filepath.Join(root, "tool-keys.json"))
	if err != nil {
		t.Fatal(err)
	}
	var keys map[string]string
	if err := json.Unmarshal(raw, &keys); err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(keys["source-remote"], "sealed:") || !strings.Contains(keys["source-remote"], "tok-abc") {
		t.Fatalf("凭据应经 Seal 处理：%+v", keys)
	}
}

func TestMailboxAndPatchPreserveBothFields(t *testing.T) {
	root := t.TempDir()
	a, b := newService(t, root), newService(t, root)
	for i := 0; i < 6; i++ {
		enabled := i%2 == 0
		count := 5 + i
		start := make(chan struct{})
		errs := make(chan error, 2)
		patch, _ := json.Marshal(map[string]int{"searchCount": count})
		go func() { <-start; errs <- a.BridgeSetEnabled(enabled) }()
		go func() { <-start; _, err := b.ToolsConfigPatchV2(string(patch)); errs <- err }()
		close(start)
		for range 2 {
			if err := <-errs; err != nil {
				t.Error(err)
			}
		}
		cfg, err := toolconfig.Read(filepath.Join(root, "tools.json"))
		if err != nil || cfg.BridgeMailboxEnabled != enabled || cfg.SearchCount != count {
			t.Fatalf("lost update: bridge=%t count=%d error=%v", cfg.BridgeMailboxEnabled, cfg.SearchCount, err)
		}
	}
}
