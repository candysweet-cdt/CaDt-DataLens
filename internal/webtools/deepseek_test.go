package webtools

import (
	"encoding/base64"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestNormalizeConfigDefaults(t *testing.T) {
	cfg := DefaultConfig()
	for _, key := range CapabilityKeys {
		want := ModeOff
		if key == "search" || key == "fetch" {
			want = ModeBuiltin
		}
		if got := cfg.Capabilities[key].Mode; got != want {
			t.Fatalf("%s 默认来源 = %q，期望 %q", key, got, want)
		}
	}
	if cfg.SearchCount != 10 {
		t.Fatalf("默认搜索条数 = %d，期望 10", cfg.SearchCount)
	}

	cfg = NormalizeConfig(Config{
		SearchCount: 999,
		Capabilities: map[string]Capability{
			"search": {Mode: "PROVIDER"},
			"ocr":    {Mode: "builtin"}, // 非搜索/抓取不允许 builtin
			"tts":    {Mode: "mcp"},
		},
		MCPBindings: map[string]string{"tts": "  mcp__srv__say  "},
	})
	if cfg.SearchCount != 50 {
		t.Fatalf("搜索条数未裁剪：%d", cfg.SearchCount)
	}
	if cfg.Capabilities["search"].Mode != ModeProvider {
		t.Fatalf("search mode = %q", cfg.Capabilities["search"].Mode)
	}
	if cfg.Capabilities["ocr"].Mode != ModeOff {
		t.Fatalf("ocr 的非法 builtin 应回落 off，实际 %q", cfg.Capabilities["ocr"].Mode)
	}
	if cfg.Capabilities["tts"].Mode != ModeMCP {
		t.Fatalf("tts mode = %q", cfg.Capabilities["tts"].Mode)
	}
	if cfg.MCPBindings["tts"] != "mcp__srv__say" {
		t.Fatalf("绑定未 trim：%q", cfg.MCPBindings["tts"])
	}
}

func TestConfigLoadSaveMask(t *testing.T) {
	path := filepath.Join(t.TempDir(), "external-tools.json")
	cfg, err := LoadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ModeOf("search") != ModeBuiltin || cfg.ModeOf("ocr") != ModeOff {
		t.Fatalf("缺失文件应返回默认配置：%+v", cfg)
	}
	provider := Provider{ID: "p-main", Name: "主账号", Enabled: true, APIKey: "sk-test", BaseURL: "https://example.com/v1/tools"}
	cfg.Providers = []Provider{provider}
	cfg.Capabilities["ocr"] = Capability{Mode: ModeProvider, ProviderID: "p-main"}
	if err := SaveConfig(path, cfg); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	resolved, ok := loaded.ResolveProvider("ocr")
	if !ok || !resolved.ProviderReady() || resolved.APIKey != "sk-test" || loaded.ModeOf("ocr") != ModeProvider {
		t.Fatalf("保存后读取不一致：%+v / %+v", loaded, resolved)
	}
	masked := MaskedConfig(loaded)
	providers, _ := masked["providers"].([]map[string]interface{})
	if len(providers) != 1 || providers[0]["apiKeySet"] != true || providers[0]["id"] != "p-main" {
		t.Fatalf("掩码应按家报 id 与已配置 key：%+v", masked)
	}
	if _, exists := masked["apiKey"]; exists {
		t.Fatal("掩码配置不得回传 apiKey 明文")
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), `"enabled":`) && !strings.Contains(string(raw), `"providers"`) {
		t.Fatalf("落盘应是新形状（providers[]），旧字段不应再写：%s", raw)
	}
}

func TestLegacyConfigMigration(t *testing.T) {
	// 旧单份配置（enabled/baseUrl/apiKey）首次加载自动合成第一家，
	// mode=provider 的能力回填绑定到它，Key 不丢。
	legacy := Config{
		Enabled: true,
		BaseURL: "https://api.deepseek.com/v1/tools",
		APIKey:  "sk-legacy",
		Capabilities: map[string]Capability{
			"search": {Mode: ModeBuiltin},
			"ocr":    {Mode: ModeProvider},
			"asr":    {Mode: ModeProvider},
		},
	}
	cfg := NormalizeConfig(legacy)
	if len(cfg.Providers) != 1 {
		t.Fatalf("迁移应合成一家，实际 %d 家：%+v", len(cfg.Providers), cfg.Providers)
	}
	p := cfg.Providers[0]
	if !p.Enabled || p.APIKey != "sk-legacy" || p.BaseURL != "https://api.deepseek.com/v1/tools" {
		t.Fatalf("迁移条目字段不对：%+v", p)
	}
	for _, key := range []string{"ocr", "asr"} {
		if cfg.Capabilities[key].ProviderID != p.ID {
			t.Fatalf("%s 应回填绑定迁移条目，实际 %q", key, cfg.Capabilities[key].ProviderID)
		}
		resolved, ok := cfg.ResolveProvider(key)
		if !ok || resolved.ID != p.ID || !resolved.ProviderReady() {
			t.Fatalf("%s 解析失败：%+v ok=%v", key, resolved, ok)
		}
	}
	if cfg.Enabled || cfg.APIKey != "" || cfg.BaseURL != "" {
		t.Fatalf("迁移后旧字段应清空：%+v", cfg)
	}
	// 归一化幂等：再归一一次不重复合成。
	again := NormalizeConfig(cfg)
	if len(again.Providers) != 1 || again.Providers[0].ID != p.ID {
		t.Fatalf("二次归一化不应再合成：%+v", again.Providers)
	}
	// 旧字段全空时不合成空条目。
	empty := NormalizeConfig(Config{})
	if len(empty.Providers) != 0 {
		t.Fatalf("空旧配置不应合成条目：%+v", empty.Providers)
	}
}

// TestLegacyFileRoundTripKeepsKey 是 H1 的回归测试：旧单份配置落盘后，
// 「读掩码 → 前端原样回写（apiKey 留空）→ 保存」往返一次，Key 不能丢。
// 迁移条目 id 必须是确定性的（legacy），否则掩码里的 id 与保存时重读旧文件
// 生成的 id 对不上，按 id 合并 Key 落空，第一次保存即清空旧 Key。
func TestLegacyFileRoundTripKeepsKey(t *testing.T) {
	path := filepath.Join(t.TempDir(), "external-tools.json")
	legacyJSON := `{
  "enabled": true,
  "baseUrl": "https://api.deepseek.com/v1/tools",
  "apiKey": "sk-legacy-keep",
  "searchCount": 10,
  "capabilities": {
    "search": {"mode": "builtin"},
    "fetch": {"mode": "builtin"},
    "ocr": {"mode": "provider"},
    "tts": {"mode": "off"},
    "asr": {"mode": "off"}
  },
  "mcpBindings": {"search": "", "fetch": "", "ocr": "", "tts": "", "asr": ""}
}`
	if err := os.WriteFile(path, []byte(legacyJSON), 0o600); err != nil {
		t.Fatal(err)
	}
	loaded, err := LoadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(loaded.Providers) != 1 || loaded.Providers[0].ID != LegacyProviderID {
		t.Fatalf("迁移条目 id 应为确定性 %q，实际 %+v", LegacyProviderID, loaded.Providers)
	}
	// 模拟前端第一次保存：payload 带掩码 id、apiKey 留空（保持原值）。
	masked := MaskedConfig(loaded)
	providers, _ := masked["providers"].([]map[string]interface{})
	if len(providers) != 1 {
		t.Fatalf("掩码应含一家：%+v", masked)
	}
	payload := map[string]interface{}{
		"providers": []map[string]interface{}{{
			"id": providers[0]["id"], "name": providers[0]["name"],
			"enabled": true, "baseUrl": providers[0]["baseUrl"], "apiKey": "",
		}},
		"searchCount": 12,
		"capabilities": map[string]Capability{
			"search": {Mode: ModeBuiltin},
			"fetch":  {Mode: ModeBuiltin},
			"ocr":    {Mode: ModeProvider, ProviderID: LegacyProviderID},
			"tts":    {Mode: ModeOff},
			"asr":    {Mode: ModeOff},
		},
		"mcpBindings": map[string]string{"search": "", "fetch": "", "ocr": "", "tts": "", "asr": ""},
	}
	rawPayload, err := json.Marshal(payload)
	if err != nil {
		t.Fatal(err)
	}
	var next Config
	if err := json.Unmarshal(rawPayload, &next); err != nil {
		t.Fatal(err)
	}
	merged := mergeProviderKeys(loaded, next)
	if err := SaveConfig(path, merged); err != nil {
		t.Fatal(err)
	}
	reloaded, err := LoadConfig(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(reloaded.Providers) != 1 || reloaded.Providers[0].APIKey != "sk-legacy-keep" {
		t.Fatalf("往返后 Key 丢失：%+v", reloaded.Providers)
	}
	if reloaded.SearchCount != 12 {
		t.Fatalf("往返后 searchCount 应为 12，实际 %d", reloaded.SearchCount)
	}
	resolved, ok := reloaded.ResolveProvider("ocr")
	if !ok || !resolved.ProviderReady() {
		t.Fatalf("往返后 ocr 应仍解析到就绪提供商：%+v ok=%v", resolved, ok)
	}
}

func TestNormalizeDeterministicIDsAndRuneTruncate(t *testing.T) {
	// 空/重复 id 补确定性 id：同一输入归一化两次结果一致（纯函数）。
	in := Config{Providers: []Provider{
		{ID: "", Name: "甲", Enabled: true, APIKey: "sk-a"},
		{ID: "p1", Name: "乙", Enabled: true, APIKey: "sk-b"},
		{ID: "p1", Name: "丙重复", Enabled: true, APIKey: "sk-c"},
	}}
	a := NormalizeConfig(in)
	b := NormalizeConfig(in)
	if len(a.Providers) != 3 {
		t.Fatalf("应保留三家，实际 %+v", a.Providers)
	}
	for i := range a.Providers {
		if a.Providers[i].ID != b.Providers[i].ID {
			t.Fatalf("第 %d 家 id 不确定：%q vs %q", i, a.Providers[i].ID, b.Providers[i].ID)
		}
	}
	if a.Providers[0].ID != "p-auto-1" || a.Providers[1].ID != "p1" || a.Providers[2].ID != "p-auto-3" {
		t.Fatalf("确定性补位不对：%+v", a.Providers)
	}
	// 按 rune 截断：61 个汉字截到 60 个 rune 且不产生乱码（U+FFFD）。
	longName := strings.Repeat("测", 61)
	cfg := NormalizeConfig(Config{Providers: []Provider{{ID: "p1", Name: longName, Enabled: true}}})
	got := cfg.Providers[0].Name
	if len([]rune(got)) != 60 || strings.ContainsRune(got, '\uFFFD') {
		t.Fatalf("名称应按 rune 截到 60：%q（%d runes）", got, len([]rune(got)))
	}
	// 超上限截断到 20 家。
	many := make([]Provider, 25)
	for i := range many {
		many[i] = Provider{ID: "px", Name: "x", Enabled: true}
	}
	if got := NormalizeConfig(Config{Providers: many}); len(got.Providers) != maxProviders {
		t.Fatalf("应截到 %d 家，实际 %d", maxProviders, len(got.Providers))
	}
}

func TestCorruptConfigBackupOnSave(t *testing.T) {
	// 文件损坏时 loadForSave 先备份坏文件再以默认配置继续，不静默丢原文件。
	path := filepath.Join(t.TempDir(), "external-tools.json")
	bad := []byte("{not json")
	if err := os.WriteFile(path, bad, 0o600); err != nil {
		t.Fatal(err)
	}
	cfg, err := loadForSave(path)
	if err != nil {
		t.Fatal(err)
	}
	if len(cfg.Providers) != 0 || cfg.SearchCount != 10 {
		t.Fatalf("损坏时应退回默认配置：%+v", cfg)
	}
	entries, err := os.ReadDir(filepath.Dir(path))
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, e := range entries {
		if strings.Contains(e.Name(), ".corrupt-") {
			found = true
			raw, _ := os.ReadFile(filepath.Join(filepath.Dir(path), e.Name()))
			if string(raw) != string(bad) {
				t.Fatalf("备份内容应为坏文件原文，实际 %q", raw)
			}
		}
	}
	if !found {
		t.Fatal("损坏文件应被备份为 .corrupt-* 后再覆盖")
	}
}

func TestMergeProviderKeysKeepsByID(t *testing.T) {
	old := Config{Providers: []Provider{
		{ID: "p1", Name: "一", Enabled: true, APIKey: "sk-1"},
		{ID: "p2", Name: "二", Enabled: true, APIKey: "sk-2"},
	}}
	next := Config{Providers: []Provider{
		{ID: "p1", Name: "一改名", Enabled: false},             // 留空 = 保持 sk-1
		{ID: "p2", Name: "二", Enabled: true, APIKey: "sk-2new"}, // 显式新值覆盖
		{ID: "p3", Name: "三新加", Enabled: true},               // 新条目无旧值
	}}
	merged := mergeProviderKeys(old, next)
	want := []string{"sk-1", "sk-2new", ""}
	for i, w := range want {
		if merged.Providers[i].APIKey != w {
			t.Fatalf("第 %d 家 Key = %q，期望 %q", i, merged.Providers[i].APIKey, w)
		}
	}
}

func TestApplyConfigPatch(t *testing.T) {
	base := DefaultConfig()
	base.Providers = []Provider{
		{ID: "p1", Name: "一", Enabled: true, APIKey: "sk-1", BaseURL: "https://a/v1/tools"},
		{ID: "p2", Name: "二", Enabled: true, APIKey: "sk-2", BaseURL: "https://b/v1/tools"},
	}
	base.Capabilities["ocr"] = Capability{Mode: ModeProvider, ProviderID: "p1"}
	base.Capabilities["tts"] = Capability{Mode: ModeProvider, ProviderID: "p2"}

	// 只改 p1 的名字（apiKey 留空保持）、删 p2、给 ocr 换绑 p1 不变、tts 绑定随删条目清掉。
	count := 12
	got, err := ApplyConfigPatch(base, ConfigPatch{
		Providers: []Provider{
			{ID: "p1", Name: "一改名", Enabled: false, BaseURL: "https://a2/v1/tools"},
			{ID: "p3", Name: "三新加", Enabled: true, APIKey: "sk-3"},
		},
		DeletedProviderIDs: []string{"p2"},
		Capabilities: map[string]Capability{
			"search": {Mode: ModeProvider, ProviderID: "p1"},
		},
		MCPBindings: map[string]string{"asr": "mcp__srv__hear"},
		SearchCount: &count,
	})
	if err != nil {
		t.Fatalf("正常补丁不应报错：%v", err)
	}
	if len(got.Providers) != 2 {
		t.Fatalf("应剩 p1+p3 两家，实际 %+v", got.Providers)
	}
	if got.Providers[0].ID != "p1" || got.Providers[0].Name != "一改名" || got.Providers[0].APIKey != "sk-1" || got.Providers[0].Enabled {
		t.Fatalf("p1 原位替换且 Key 保持失败：%+v", got.Providers[0])
	}
	if got.Providers[1].ID != "p3" || got.Providers[1].APIKey != "sk-3" {
		t.Fatalf("p3 应追加到末尾：%+v", got.Providers[1])
	}
	if got.Capabilities["search"].ProviderID != "p1" || got.Capabilities["search"].Mode != ModeProvider {
		t.Fatalf("search 应换绑 p1：%+v", got.Capabilities["search"])
	}
	if got.Capabilities["ocr"].ProviderID != "p1" {
		t.Fatalf("ocr 绑定不应受影响：%+v", got.Capabilities["ocr"])
	}
	if got.Capabilities["tts"].ProviderID != "" {
		t.Fatalf("tts 绑定的 p2 已删，providerId 应被归一化清掉：%+v", got.Capabilities["tts"])
	}
	if got.MCPBindings["asr"] != "mcp__srv__hear" {
		t.Fatalf("asr MCP 绑定应覆盖：%q", got.MCPBindings["asr"])
	}
	if got.SearchCount != 12 {
		t.Fatalf("searchCount 应被指针覆盖为 12，实际 %d", got.SearchCount)
	}
	// 空补丁 = 原样（归一化后）。
	same, err := ApplyConfigPatch(base, ConfigPatch{})
	if err != nil {
		t.Fatalf("空补丁不应报错：%v", err)
	}
	if len(same.Providers) != 2 || same.Providers[0].APIKey != "sk-1" || same.SearchCount != base.SearchCount {
		t.Fatalf("空补丁不应改动：%+v", same)
	}
	// 显式新 Key 覆盖旧 Key。
	over, err := ApplyConfigPatch(base, ConfigPatch{Providers: []Provider{{ID: "p1", Name: "一", Enabled: true, APIKey: "sk-new"}}})
	if err != nil {
		t.Fatalf("显式 Key 补丁不应报错：%v", err)
	}
	if over.Providers[0].APIKey != "sk-new" {
		t.Fatalf("显式 Key 应覆盖，实际 %q", over.Providers[0].APIKey)
	}
	off := false
	bridged, err := ApplyConfigPatch(base, ConfigPatch{BridgeMailboxEnabled: &off})
	if err != nil {
		t.Fatalf("桥接开关补丁不应报错：%v", err)
	}
	if bridged.BridgeMailboxEnabled {
		t.Fatalf("BridgeMailboxEnabled 指针 false 应覆盖，实际 true")
	}
}

func TestApplyConfigPatchRejectsResurrect(t *testing.T) {
	base := DefaultConfig()
	base.Providers = []Provider{{ID: "p1", Name: "一", Enabled: true, APIKey: "sk-1"}}

	// A 删除 p1 落盘后，B 用旧快照发带 Tombstone 的更新补丁：应整份拒绝，不复活。
	deleted, err := ApplyConfigPatch(base, ConfigPatch{DeletedProviderIDs: []string{"p1"}})
	if err != nil {
		t.Fatalf("删除补丁不应报错：%v", err)
	}
	if len(deleted.Providers) != 0 {
		t.Fatalf("删除后应无条目：%+v", deleted.Providers)
	}
	if _, err := ApplyConfigPatch(deleted, ConfigPatch{
		Providers: []Provider{{ID: "p1", Name: "一", Enabled: true, Tombstone: true}},
	}); err == nil || !strings.Contains(err.Error(), "已被删除") {
		t.Fatalf("带 Tombstone 的更新已删条目应被拒绝，实际 %v", err)
	}
	// 不带 Tombstone 的同名新建仍可追加（前端新建条目走这条）。
	created, err := ApplyConfigPatch(deleted, ConfigPatch{
		Providers: []Provider{{ID: "p1", Name: "一重建", Enabled: true, APIKey: "sk-new"}},
	})
	if err != nil {
		t.Fatalf("新建条目不应被拒：%v", err)
	}
	if len(created.Providers) != 1 || created.Providers[0].APIKey != "sk-new" {
		t.Fatalf("新建应成功：%+v", created.Providers)
	}
	// 删除与更新同 id 并存 = 冲突，整份拒绝。
	if _, err := ApplyConfigPatch(base, ConfigPatch{
		Providers:          []Provider{{ID: "p1", Name: "一", Enabled: true}},
		DeletedProviderIDs: []string{"p1"},
	}); err == nil || !strings.Contains(err.Error(), "冲突") {
		t.Fatalf("同 id 又删又改应报冲突，实际 %v", err)
	}
}

func TestApplyConfigPatchTwoWindowsNoClobber(t *testing.T) {
	// 双窗口场景：A、B 各持同一份旧快照。A 新增 p3 并落盘后，B 只发自己那条
	// 改动（改 p1 名）的补丁——p3 不能被 B 的补丁误删，p1 的 Key 也不能丢。
	shared := DefaultConfig()
	shared.Providers = []Provider{
		{ID: "p1", Name: "一", Enabled: true, APIKey: "sk-1"},
		{ID: "p2", Name: "二", Enabled: true, APIKey: "sk-2"},
	}
	afterA, err := ApplyConfigPatch(shared, ConfigPatch{
		Providers: []Provider{{ID: "p3", Name: "三", Enabled: true, APIKey: "sk-3"}},
	})
	if err != nil {
		t.Fatalf("A 的补丁不应报错：%v", err)
	}
	afterB, err := ApplyConfigPatch(afterA, ConfigPatch{
		Providers: []Provider{{ID: "p1", Name: "一改名B", Enabled: true}},
	})
	if err != nil {
		t.Fatalf("B 的补丁不应报错：%v", err)
	}
	if len(afterB.Providers) != 3 {
		t.Fatalf("B 的补丁不应删掉 A 新增的 p3：%+v", afterB.Providers)
	}
	byID := map[string]Provider{}
	for _, p := range afterB.Providers {
		byID[p.ID] = p
	}
	if byID["p1"].Name != "一改名B" || byID["p1"].APIKey != "sk-1" {
		t.Fatalf("p1 应为 B 的改名且 Key 保持：%+v", byID["p1"])
	}
	if byID["p3"].APIKey != "sk-3" {
		t.Fatalf("p3 应原样保留：%+v", byID["p3"])
	}
}

func TestRequireProvider(t *testing.T) {
	cfg := DefaultConfig()
	if _, err := RequireProvider(cfg, "search"); err == nil {
		t.Fatal("内置来源不应通过 provider 校验")
	}
	cfg.Capabilities["ocr"] = Capability{Mode: ModeProvider}
	if _, err := RequireProvider(cfg, "ocr"); err == nil || !strings.Contains(err.Error(), "不存在") {
		t.Fatalf("未绑定时应报不存在错误，实际 %v", err)
	}
	cfg.Providers = []Provider{{ID: "p1", Name: "主账号", Enabled: false}}
	cfg.Capabilities["ocr"] = Capability{Mode: ModeProvider, ProviderID: "p1"}
	if _, err := RequireProvider(cfg, "ocr"); err == nil || !strings.Contains(err.Error(), "未启用") {
		t.Fatalf("未启用时应报错，实际 %v", err)
	}
	cfg.Providers[0].Enabled = true
	if _, err := RequireProvider(cfg, "ocr"); err == nil || !strings.Contains(err.Error(), "API Key") {
		t.Fatalf("缺少 key 时应报错，实际 %v", err)
	}
	cfg.Providers[0].APIKey = "sk-test"
	provider, err := RequireProvider(cfg, "ocr")
	if err != nil {
		t.Fatalf("配置完整时应通过：%v", err)
	}
	if provider.ID != "p1" || provider.APIKey != "sk-test" {
		t.Fatalf("应返回解析出的提供商：%+v", provider)
	}
	// 删除被绑定的提供商后能力解析失败（前端矩阵同口径标待配置，不自动换商）。
	cfg.Providers = nil
	if _, ok := cfg.ResolveProvider("ocr"); ok {
		t.Fatal("绑定条目被删后不应再解析出提供商")
	}
}

func providerTestConfig(baseURL string) Config {
	cfg := DefaultConfig()
	cfg.Providers = []Provider{{ID: "p-test", Name: "测试", Enabled: true, APIKey: "sk-test", BaseURL: baseURL}}
	for _, key := range CapabilityKeys {
		cfg.Capabilities[key] = Capability{Mode: ModeProvider, ProviderID: "p-test"}
	}
	return cfg
}

// providerTestProvider 取测试配置解析出的提供商（引擎层只认单家）。
func providerTestProvider(t *testing.T, baseURL string) Provider {
	t.Helper()
	p, err := RequireProvider(providerTestConfig(baseURL), "search")
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func TestProviderSearchMapping(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/search" {
			t.Errorf("路径 = %s", r.URL.Path)
		}
		if got := r.Header.Get("Authorization"); got != "Bearer sk-test" {
			t.Errorf("Authorization = %q", got)
		}
		var body struct {
			Query string `json:"query"`
			Count int    `json:"count"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if body.Query != "golang" || body.Count != 2 {
			t.Errorf("请求体 = %+v", body)
		}
		_, _ = io.WriteString(w, `{"results":[
			{"title":"Go","url":"https://go.dev","snippet":"official","date":"2026-01-02T03:04:05Z"},
			{"title":"Empty snippet","url":"https://example.com","snippet":"","summary":"long summary"},
			{"title":"bad","url":"ftp://x","snippet":"skip"}
		]}`)
	}))
	defer server.Close()
	result, err := ProviderSearch(providerTestProvider(t, server.URL), "golang", 2)
	if err != nil {
		t.Fatal(err)
	}
	if result["engine"] != "deepseek" {
		t.Fatalf("engine = %v", result["engine"])
	}
	results := result["results"].([]map[string]string)
	if len(results) != 2 {
		t.Fatalf("结果数 = %d，期望 2（ftp 条目应跳过）", len(results))
	}
	if results[0]["title"] != "Go" || results[0]["published"] != "2026-01-02T03:04:05Z" {
		t.Fatalf("第一条映射错误：%+v", results[0])
	}
	if results[1]["snippet"] != "long summary" {
		t.Fatalf("snippet 为空时应回退 summary：%+v", results[1])
	}
}

func TestProviderFetchMapping(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/fetch" {
			t.Errorf("路径 = %s", r.URL.Path)
		}
		_, _ = io.WriteString(w, `{"title":"Example","content":"# Title\n\nHello **world**"}`)
	}))
	defer server.Close()
	result, err := ProviderFetch(providerTestProvider(t, server.URL), "https://example.com/a", 5)
	if err != nil {
		t.Fatal(err)
	}
	if result["engine"] != "deepseek" || result["title"] != "Example" {
		t.Fatalf("抓取映射错误：%+v", result)
	}
	if result["text"] != "# Tit" || result["truncated"] != true {
		t.Fatalf("截断行为错误：%+v", result)
	}
	if links, ok := result["links"].([]map[string]string); !ok || len(links) != 0 {
		t.Fatalf("links 应为空数组：%+v", result["links"])
	}
}

func TestProviderFetchRejectsNonPublic(t *testing.T) {
	p := providerTestProvider(t, "http://127.0.0.1:1")
	for _, raw := range []string{"http://localhost/x", "http://127.0.0.1/x", "ftp://example.com/x"} {
		if _, err := ProviderFetch(p, raw, 1000); err == nil {
			t.Fatalf("%s 应被拒绝", raw)
		}
	}
}

func TestProviderOCRMultipart(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/ocr" {
			t.Errorf("路径 = %s", r.URL.Path)
		}
		if err := r.ParseMultipartForm(4 << 20); err != nil {
			t.Fatal(err)
		}
		if got := r.FormValue("purpose"); got != "rich_layout_recognition" {
			t.Errorf("purpose = %q", got)
		}
		file, header, err := r.FormFile("file")
		if err != nil {
			t.Fatal(err)
		}
		defer file.Close()
		data, _ := io.ReadAll(file)
		if string(data) != "fake-image" || header.Filename != "sample.png" {
			t.Errorf("文件 = %s / %q", data, header.Filename)
		}
		_, _ = io.WriteString(w, `{"id":"ocr-1","purpose":"rich_layout_recognition","page_count":2,
			"pages":[{"index":0,"text":"第一页","finish_reason":"stop"},{"index":1,"text":"第二页","finish_reason":"length"}],
			"usage":{"input_tokens":10,"output_tokens":20,"total_tokens":30}}`)
	}))
	defer server.Close()
	path := filepath.Join(t.TempDir(), "sample.png")
	if err := os.WriteFile(path, []byte("fake-image"), 0o644); err != nil {
		t.Fatal(err)
	}
	result, err := ProviderOCR(providerTestProvider(t, server.URL), path, "rich_layout_recognition")
	if err != nil {
		t.Fatal(err)
	}
	if result["pageCount"] != 2 || result["id"] != "ocr-1" {
		t.Fatalf("OCR 结果 = %+v", result)
	}
	pages := result["pages"].([]map[string]interface{})
	if len(pages) != 2 || pages[1]["finishReason"] != "length" {
		t.Fatalf("分页解析错误：%+v", pages)
	}
}

func TestProviderTTSWritesFile(t *testing.T) {
	audio := []byte("RIFF0000WAVEfmt-")
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/tts" {
			t.Errorf("路径 = %s", r.URL.Path)
		}
		var body struct {
			Text           string `json:"text"`
			VoiceID        string `json:"voice_id"`
			Format         string `json:"format"`
			FilterMarkdown bool   `json:"filter_markdown"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Fatal(err)
		}
		if body.Text != "你好" || body.VoiceID != "tide" || body.Format != "wav" || !body.FilterMarkdown {
			t.Errorf("TTS 请求体 = %+v", body)
		}
		w.Header().Set("Content-Type", "audio/wav")
		_, _ = w.Write(audio)
	}))
	defer server.Close()
	workspace := t.TempDir()
	result, err := ProviderTTS(providerTestProvider(t, server.URL), workspace, "你好", "tide")
	if err != nil {
		t.Fatal(err)
	}
	path := result["path"].(string)
	if !strings.HasPrefix(filepath.ToSlash(result["relPath"].(string)), ".cadt/gen/tts/tts-") {
		t.Fatalf("相对路径 = %v", result["relPath"])
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(raw) != string(audio) || result["bytes"] != int64(len(audio)) {
		t.Fatalf("音频落盘不一致：%d 字节", len(raw))
	}
	if result["chars"] != 2 || result["voice"] != "tide" {
		t.Fatalf("TTS 元数据 = %+v", result)
	}
}

func TestProviderASRAndAudioBytes(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseMultipartForm(4 << 20); err != nil {
			t.Fatal(err)
		}
		file, header, err := r.FormFile("file")
		if err != nil {
			t.Fatal(err)
		}
		defer file.Close()
		data, _ := io.ReadAll(file)
		if header.Filename != "clip.wav" || string(data) != "wav-bytes" {
			t.Errorf("上传 = %q / %q", header.Filename, data)
		}
		_, _ = io.WriteString(w, `{"request_id":"asr-1","text":"你好","duration_ms":3200}`)
	}))
	defer server.Close()
	audio, err := AudioBytesForASR("", base64.StdEncoding.EncodeToString([]byte("wav-bytes")))
	if err != nil {
		t.Fatal(err)
	}
	result, err := ProviderASR(providerTestProvider(t, server.URL), "clip.wav", audio)
	if err != nil {
		t.Fatal(err)
	}
	if result["text"] != "你好" || result["durationMs"] != int64(3200) || result["requestId"] != "asr-1" {
		t.Fatalf("ASR 结果 = %+v", result)
	}
}

func TestProviderRecordingStaysAtConfirmedEndpoint(t *testing.T) {
	var uploads, forwarded atomic.Int32
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		forwarded.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer other.Close()
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		uploads.Add(1)
		if r.URL.Path == "/redirect/asr" {
			http.Redirect(w, r, other.URL, http.StatusTemporaryRedirect)
			return
		}
		_, _ = io.WriteString(w, `{"text":"确认地址"}`)
	}))
	defer server.Close()
	wav := base64.StdEncoding.EncodeToString([]byte("wav-bytes"))
	for _, tt := range []struct {
		name, current, consent, errorText string
	}{
		{"same endpoint", server.URL, server.URL + "/", ""},
		{"host changed", server.URL, other.URL, "地址已改变"},
		{"path changed", server.URL, server.URL + "/new", "地址已改变"},
		{"missing consent address", server.URL, "", "地址已改变"},
		{"redirected audio", server.URL + "/redirect", server.URL + "/redirect", "307"},
	} {
		t.Run(tt.name, func(t *testing.T) {
			result, err := transcribeProviderRecording(providerTestConfig(tt.current), tt.consent, wav)
			if tt.errorText != "" {
				if err == nil || !strings.Contains(err.Error(), tt.errorText) {
					t.Fatalf("错误 = %v，期望包含 %q", err, tt.errorText)
				}
				return
			}
			if err != nil || result["text"] != "确认地址" {
				t.Fatalf("结果 = %v，错误 = %v", result, err)
			}
		})
	}
	if uploads.Load() != 2 || forwarded.Load() != 0 {
		t.Fatalf("原地址收到 %d 次，重定向地址收到 %d 次", uploads.Load(), forwarded.Load())
	}
}

func TestProviderHTTPError(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusUnauthorized)
		_, _ = io.WriteString(w, `{"error":{"message":"invalid api key"}}`)
	}))
	defer server.Close()
	_, err := ProviderSearch(providerTestProvider(t, server.URL), "x", 1)
	if err == nil || !strings.Contains(err.Error(), "401") || !strings.Contains(err.Error(), "invalid api key") {
		t.Fatalf("错误透传不足：%v", err)
	}
}

func TestReadAudioDataURL(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "a.wav")
	if err := os.WriteFile(path, []byte("RIFF"), 0o644); err != nil {
		t.Fatal(err)
	}
	url, err := ReadAudioDataURL(path)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.HasPrefix(url, "data:audio/wav;base64,") {
		t.Fatalf("data URL = %q", url)
	}
	txt := filepath.Join(dir, "a.txt")
	_ = os.WriteFile(txt, []byte("x"), 0o644)
	if _, err := ReadAudioDataURL(txt); err == nil {
		t.Fatal("非音频扩展名应被拒绝")
	}
}
