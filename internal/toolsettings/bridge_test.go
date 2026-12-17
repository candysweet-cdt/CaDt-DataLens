// bridge_test.go：env 密文、预设一键添加与桥配置保存。
package toolsettings

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"datalens/internal/toolconfig"
)

func TestSourceEnvSecret(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)
	if _, err := s.ToolsConfigPatchV2(`{"sources":{"local":{"transport":"stdio","command":"npx","enabledTools":[]}}}`); err != nil {
		t.Fatal(err)
	}
	if err := s.ToolsConfigSetSourceEnvSecret("local", "BRIDGE_API_KEY", "sk-secret"); err != nil {
		t.Fatalf("设置 env 密钥失败：%v", err)
	}
	cfg, err := toolconfig.Read(filepath.Join(root, "tools.json"))
	if err != nil {
		t.Fatal(err)
	}
	ref := cfg.Sources["local"].Env["BRIDGE_API_KEY"]
	if !strings.HasPrefix(ref, "dpapi:") {
		t.Fatalf("配置里只允许 dpapi 引用：%q", ref)
	}
	raw, _ := os.ReadFile(filepath.Join(root, "tools.json"))
	if strings.Contains(string(raw), "sk-secret") {
		t.Fatal("tools.json 不允许出现明文")
	}
	keys, _ := os.ReadFile(filepath.Join(root, "tool-keys.json"))
	if !strings.Contains(string(keys), "sk-secret") {
		t.Fatal("凭据文件应包含密文")
	}
	if err := s.ToolsConfigClearSourceEnvSecret("local", "BRIDGE_API_KEY"); err != nil {
		t.Fatal(err)
	}
	cfg, _ = toolconfig.Read(filepath.Join(root, "tools.json"))
	if _, has := cfg.Sources["local"].Env["BRIDGE_API_KEY"]; has {
		t.Fatal("清除后不应保留 env 键")
	}
}

func TestAddPreset(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)
	out, err := s.ToolsConfigAddPreset("candysweet-gateway", "sk-preset", nil)
	if err != nil {
		t.Fatalf("添加预设失败：%v", err)
	}
	sourceID, _ := out["sourceId"].(string)
	if sourceID == "" {
		t.Fatalf("应返回来源 id：%+v", out)
	}
	cfg, err := toolconfig.Read(filepath.Join(root, "tools.json"))
	if err != nil {
		t.Fatal(err)
	}
	src, ok := cfg.Sources[sourceID]
	if !ok || src.Transport != toolconfig.TransportStdio {
		t.Fatalf("预设来源未写入：%+v", cfg.Sources)
	}
	if src.Env["BRIDGE_API_KEY"] != "" && !strings.HasPrefix(src.Env["BRIDGE_API_KEY"], "dpapi:") {
		t.Fatalf("env 密钥必须是 dpapi 引用：%q", src.Env["BRIDGE_API_KEY"])
	}
	if len(src.EnabledTools) == 0 {
		t.Fatal("enabledTools 应包含预设工具")
	}
	if _, err := os.Stat(filepath.Join(root, "bridge-candysweet-gateway.json")); err != nil {
		t.Fatal("桥配置文件应写入应用数据目录")
	}
	if got := cfg.Capabilities["ocr"]; len(got.Backends) != 1 || got.Backends[0].Source != sourceID {
		t.Fatalf("能力槽未绑定预设来源：%+v", got)
	}
	raw, _ := os.ReadFile(filepath.Join(root, "tools.json"))
	if strings.Contains(string(raw), "sk-preset") {
		t.Fatal("tools.json 不允许出现明文 Key")
	}
}

func TestAddBridgeCreatesSourceAndFile(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)
	out, err := s.ToolsConfigAddBridge("myapi")
	if err != nil {
		t.Fatalf("新增接口失败：%v", err)
	}
	if out["sourceId"] != "bridge-myapi" {
		t.Fatalf("来源 id 应为 bridge-myapi：%+v", out)
	}
	bridgePath := filepath.Join(root, "bridge-myapi.json")
	if _, err := os.Stat(bridgePath); err != nil {
		t.Fatalf("桥文件未写入：%v", err)
	}
	cfg, err := toolconfig.Read(filepath.Join(root, "tools.json"))
	if err != nil {
		t.Fatal(err)
	}
	src, ok := cfg.Sources["bridge-myapi"]
	if !ok || src.Transport != toolconfig.TransportStdio {
		t.Fatalf("来源未写入：%+v", cfg.Sources)
	}
	if len(src.Args) < 3 || src.Args[0] != "mcp-bridge" || src.Args[2] != bridgePath {
		t.Fatalf("来源参数未指向桥文件：%+v", src.Args)
	}
	if len(src.EnabledTools) == 0 || src.EnabledTools[0] != "ping" {
		t.Fatalf("enabledTools 应来自模板桥：%+v", src.EnabledTools)
	}
	// 同名再建走后缀，且各写各的文件（不能互相覆盖）。
	out2, err := s.ToolsConfigAddBridge("myapi")
	if err != nil {
		t.Fatalf("同名再建失败：%v", err)
	}
	if out2["sourceId"] != "bridge-myapi-2" {
		t.Fatalf("第二次来源名应加后缀：%+v", out2)
	}
	if _, err := os.Stat(filepath.Join(root, "bridge-myapi-2.json")); err != nil {
		t.Fatalf("第二次桥文件未写入：%v", err)
	}
	if _, err := s.ToolsConfigAddBridge("bad name!"); err == nil {
		t.Fatal("非法接口名必须拒绝")
	}
}

func TestAddPresetDuplicateKeepsSeparateBridgeFiles(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)
	first, err := s.ToolsConfigAddPreset("candysweet-gateway", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	second, err := s.ToolsConfigAddPreset("candysweet-gateway", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	id1, _ := first["sourceId"].(string)
	id2, _ := second["sourceId"].(string)
	if id1 == id2 || id2 == "" {
		t.Fatalf("重复接入应生成不同来源名：%q / %q", id1, id2)
	}
	for _, id := range []string{id1, id2} {
		if _, err := os.Stat(filepath.Join(root, id+".json")); err != nil {
			t.Fatalf("来源 %s 的桥文件缺失（不应共用同一个文件）：%v", id, err)
		}
	}
}

func TestSaveBridgeValidatesAndSyncsTools(t *testing.T) {
	root := t.TempDir()
	s := newService(t, root)
	out, err := s.ToolsConfigAddPreset("candysweet-gateway", "", nil)
	if err != nil {
		t.Fatal(err)
	}
	sourceID, _ := out["sourceId"].(string)
	if _, err := s.ToolsConfigSaveBridge(sourceID, `{"tools":{}}`); err == nil {
		t.Fatal("非法桥配置必须拒绝")
	}
	content := `{"baseUrl":"https://example.com/v1","tools":{"ping":{"path":"/ping","request":"json","result":{"text":"ok"}}}}`
	if _, err := s.ToolsConfigSaveBridge(sourceID, content); err != nil {
		t.Fatalf("保存桥配置失败：%v", err)
	}
	cfg, _ := toolconfig.Read(filepath.Join(root, "tools.json"))
	if got := cfg.Sources[sourceID].EnabledTools; len(got) != 1 || got[0] != "ping" {
		t.Fatalf("enabledTools 应同步为新工具：%+v", got)
	}
}
