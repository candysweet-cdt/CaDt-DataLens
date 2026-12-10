// toolconfig_test.go：v2 配置模型的归一化、校验、读写与补丁语义（表驱动）。
package toolconfig

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

func TestDefaultConfig(t *testing.T) {
	cfg := Default()
	if cfg.Version != Version {
		t.Fatalf("版本 = %d", cfg.Version)
	}
	if got := cfg.Capabilities["search"]; got.Mode != ModeBuiltin || got.Builtin != BuiltinBing {
		t.Fatalf("搜索默认应为内置 Bing：%+v", got)
	}
	if got := cfg.Capabilities["fetch"]; got.Mode != ModeBuiltin || got.Builtin != BuiltinFetcher {
		t.Fatalf("抓取默认应为内置抓取：%+v", got)
	}
	for _, key := range []string{"ocr", "tts", "asr"} {
		if got := cfg.Capabilities[key]; got.Mode != ModeOff {
			t.Fatalf("%s 默认应关闭：%+v", key, got)
		}
	}
	if cfg.SearchCount != 10 || len(cfg.Sources) != 0 || len(cfg.BuiltinProviders) != 0 {
		t.Fatalf("默认值不符：%+v", cfg)
	}
	if !EnabledState(cfg) {
		t.Fatal("总开关缺省应视为启用")
	}
}

func TestNormalizeDropsInvalidSources(t *testing.T) {
	cfg := Config{
		Sources: map[string]Source{
			"ok":          {Transport: TransportStdio, Command: "npx", Args: []string{"-y", "x"}},
			"no-command":  {Transport: TransportStdio},
			"bad name":    {Transport: TransportStdio, Command: "x"},
			"bad-trans":   {Transport: "sse", Command: "x", URL: "https://x/mcp"},
			"inferred":    {Command: "python"},
			"http-remote": {Transport: TransportHTTP, URL: "https://example.com/mcp"},
		},
	}
	out := Normalize(cfg)
	if _, ok := out.Sources["ok"]; !ok {
		t.Fatal("合法条目应保留")
	}
	if _, ok := out.Sources["inferred"]; !ok {
		t.Fatal("缺少 transport 但有 command 时应推断为 stdio")
	}
	for _, bad := range []string{"no-command", "bad name", "bad-trans"} {
		if _, ok := out.Sources[bad]; ok {
			t.Fatalf("非法条目 %s 应被丢弃", bad)
		}
	}
	if got := out.Sources["inferred"].Transport; got != TransportStdio {
		t.Fatalf("推断传输 = %s", got)
	}
}

func TestNormalizeDropsPlaintextKey(t *testing.T) {
	cfg := Config{
		BuiltinProviders: map[string]BuiltinProvider{
			"p1": {ID: "p1", Name: "DeepSeek", BaseURL: "https://api.deepseek.com/v1/tools", KeyRef: "sk-plaintext-should-not-survive"},
			"p2": {ID: "p2", KeyRef: KeyRef("deepseek-p2")},
		},
	}
	out := Normalize(cfg)
	if got := out.BuiltinProviders["p1"].KeyRef; got != "" {
		t.Fatalf("明文 Key 应被丢弃，实际保留 %q", got)
	}
	if got := out.BuiltinProviders["p2"].KeyRef; got != "dpapi:deepseek-p2" {
		t.Fatalf("合法引用应保留：%q", got)
	}
}

func TestNormalizeBindingFallsBackToOff(t *testing.T) {
	cfg := Config{
		Sources: map[string]Source{"src": {
			Transport: TransportStdio, Command: "x",
			EnabledTools: []string{"web_search", "fetch", "unused"},
		}},
		Capabilities: map[string]CapabilityBinding{
			"ocr":   {Mode: ModeSource, SourceID: "missing", Tool: "t"},
			"tts":   {Mode: ModeSource, SourceID: "src", Tool: ""},
			"asr":   {Mode: ModeBuiltin, Builtin: BuiltinDeepSeek, ProviderID: "nope"},
			"fetch": {Mode: ModeSource, SourceID: "src", Tool: "fetch"},
			"search": {Mode: ModeSource, SourceID: "src", Tool: "web_search"},
		},
	}
	out := Normalize(cfg)
	if got := out.Capabilities["search"]; got.Mode != ModeSource || got.Tool != "web_search" {
		t.Fatalf("合法绑定应保留：%+v", got)
	}
	if got := out.Capabilities["fetch"]; got.Mode != ModeSource {
		t.Fatalf("合法绑定应保留：%+v", got)
	}
	if got := out.Capabilities["ocr"]; got.Mode != ModeOff {
		t.Fatalf("悬空来源应回退 off：%+v", got)
	}
	if got := out.Capabilities["tts"]; got.Mode != ModeOff {
		t.Fatalf("空工具名应回退 off：%+v", got)
	}
	if got := out.Capabilities["asr"]; got.Mode != ModeOff {
		t.Fatalf("内置模式对非搜索/抓取应回退 off：%+v", got)
	}

	// 绑到未勾选的工具：同样回退 off（评审 P0.1-5）。
	cfg.Capabilities["tts"] = CapabilityBinding{Mode: ModeSource, SourceID: "src", Tool: "not_enabled"}
	if got := Normalize(cfg).Capabilities["tts"]; got.Mode != ModeOff {
		t.Fatalf("未勾选工具应回退 off：%+v", got)
	}
}

// KindSource 只是让上面的表更可读，不代表默认值。

func TestNormalizeIsPure(t *testing.T) {
	cfg := Config{
		Sources: map[string]Source{
			"b": {Transport: TransportStdio, Command: "b"},
			"a": {Transport: TransportStdio, Command: "a"},
		},
		Capabilities: map[string]CapabilityBinding{
			"search": {Mode: ModeBuiltin, Builtin: BuiltinBing},
		},
	}
	first, _ := json.Marshal(Normalize(cfg))
	second, _ := json.Marshal(Normalize(cfg))
	if string(first) != string(second) {
		t.Fatalf("归一化不幂等：\n%s\n%s", first, second)
	}
	if !strings.Contains(string(first), `"a"`) {
		t.Fatal("来源应被序列化")
	}
}

func TestValidateRejectsBadEntries(t *testing.T) {
	cases := []struct {
		name string
		cfg  Config
		want string
	}{
		{"缺命令", Config{Sources: map[string]Source{"s": {Transport: TransportStdio}}}, "缺少启动命令"},
		{"远程 http 非本机", Config{Sources: map[string]Source{"s": {Transport: TransportHTTP, URL: "http://example.com/mcp"}}}, "只支持 https"},
		{"远程允许本机 http", Config{Sources: map[string]Source{"s": {Transport: TransportHTTP, URL: "http://127.0.0.1:8080/mcp"}}}, ""},
		{"远程允许 https", Config{Sources: map[string]Source{"s": {Transport: TransportHTTP, URL: "https://example.com/mcp"}}}, ""},
		{"明文令牌", Config{Sources: map[string]Source{"s": {Transport: TransportHTTP, URL: "https://e.com/mcp", Auth: &Auth{Kind: AuthBearer, TokenRef: "sk-abc"}}}}, "dpapi:<id>"},
		{"未知鉴权", Config{Sources: map[string]Source{"s": {Transport: TransportHTTP, URL: "https://e.com/mcp", Auth: &Auth{Kind: "basic"}}}}, "未知鉴权"},
		{"绑定悬空", Config{Capabilities: map[string]CapabilityBinding{"ocr": {Mode: ModeSource, SourceID: "x", Tool: "t"}}}, "不存在"},
		{"内置给非搜索能力", Config{Capabilities: map[string]CapabilityBinding{"ocr": {Mode: ModeBuiltin, Builtin: BuiltinBing}}}, "不支持内置"},
		{"工具名非法", Config{Sources: map[string]Source{"s": {Transport: TransportStdio, Command: "x", EnabledTools: []string{"bad tool!"}}}}, "不合法"},
		{"版本不支持", Config{Version: 99}, "版本不支持"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := Validate(tc.cfg)
			if tc.want == "" {
				if err != nil {
					t.Fatalf("应通过：%v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("错误应包含 %q，实际：%v", tc.want, err)
			}
		})
	}
}

func TestReadWriteRoundTrip(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "tools.json")
	cfg := Default()
	cfg.Sources["everything"] = Source{
		Transport: TransportStdio, Command: "npx",
		Args: []string{"-y", "@modelcontextprotocol/server-everything"},
		EnabledTools: []string{"echo", "ocr"}, Notes: "回显用于自检",
	}
	cfg.Capabilities["ocr"] = CapabilityBinding{Mode: ModeSource, SourceID: "everything", Tool: "ocr"}
	cfg.BuiltinProviders["p1"] = BuiltinProvider{ID: "p1", Name: "DeepSeek", Enabled: true, KeyRef: KeyRef("deepseek-p1")}
	if err := Write(path, cfg); err != nil {
		t.Fatalf("写入失败：%v", err)
	}
	got, err := Read(path)
	if err != nil {
		t.Fatalf("读取失败：%v", err)
	}
	if got.Sources["everything"].Command != "npx" {
		t.Fatalf("来源读回不符：%+v", got.Sources)
	}
	if got.Capabilities["ocr"].Tool != "ocr" {
		t.Fatalf("绑定读回不符：%+v", got.Capabilities["ocr"])
	}
	if got.BuiltinProviders["p1"].KeyRef != "dpapi:deepseek-p1" {
		t.Fatalf("凭据引用读回不符：%+v", got.BuiltinProviders["p1"])
	}

	info, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	// Windows 不尊重 POSIX 权限位（0600 会显示成 0666），只有非 Windows 才校验。
	if runtime.GOOS != "windows" {
		if perm := info.Mode().Perm(); perm != 0o600 {
			t.Fatalf("权限应为 0600，实际 %o", perm)
		}
	}
}

func TestReadMissingReturnsDefault(t *testing.T) {
	cfg, err := Read(filepath.Join(t.TempDir(), "absent.json"))
	if err != nil {
		t.Fatalf("文件不存在不应报错：%v", err)
	}
	if cfg.Version != Version || cfg.Capabilities["search"].Mode != ModeBuiltin {
		t.Fatalf("应返回默认配置：%+v", cfg)
	}
}

func TestReadCorruptAndDuplicates(t *testing.T) {
	dir := t.TempDir()
	broken := filepath.Join(dir, "broken.json")
	if err := os.WriteFile(broken, []byte("{not json"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := Read(broken); !errors.Is(err, ErrCorrupt) {
		t.Fatalf("损坏文件应返回 ErrCorrupt，实际 %v", err)
	}
	dup := filepath.Join(dir, "dup.json")
	if err := os.WriteFile(dup, []byte(`{"version":2,"version":2,"sources":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	err := func() error { _, e := Read(dup); return e }()
	if !errors.Is(err, ErrCorrupt) || !strings.Contains(err.Error(), "重复键") {
		t.Fatalf("重复键应被拒绝：%v", err)
	}
}

func TestApplyPatchSourceLifecycle(t *testing.T) {
	base := Default()
	base.Sources["a"] = Source{Transport: TransportStdio, Command: "a"}
	base.Capabilities["tts"] = CapabilityBinding{Mode: ModeSource, SourceID: "a", Tool: "speak"}
	base.BuiltinProviders["p1"] = BuiltinProvider{ID: "p1", Name: "DeepSeek", Enabled: true, KeyRef: KeyRef("p1")}
	base.Capabilities["ocr"] = CapabilityBinding{Mode: ModeBuiltin, Builtin: BuiltinDeepSeek, ProviderID: "p1"}

	out, err := ApplyPatch(base, Patch{
		Sources: map[string]Source{"b": {Transport: TransportStdio, Command: "b"}},
	})
	if err != nil {
		t.Fatalf("新增来源失败：%v", err)
	}
	if _, ok := out.Sources["b"]; !ok {
		t.Fatal("新来源应被追加")
	}

	out, err = ApplyPatch(out, Patch{DeletedSourceIDs: []string{"a"}})
	if err != nil {
		t.Fatalf("删除来源失败：%v", err)
	}
	if _, ok := out.Sources["a"]; ok {
		t.Fatal("来源应被删除")
	}
	if got := out.Capabilities["tts"]; got.Mode != ModeOff {
		t.Fatalf("删除来源后绑定应回退 off：%+v", got)
	}

	out, err = ApplyPatch(out, Patch{DeletedProviderIDs: []string{"p1"}})
	if err != nil {
		t.Fatalf("删除提供方失败：%v", err)
	}
	if got := out.Capabilities["ocr"]; got.Mode != ModeOff {
		t.Fatalf("删除提供方后能力应回退 off：%+v", got)
	}

	if _, err := ApplyPatch(base, Patch{
		Sources:          map[string]Source{"a": {Transport: TransportStdio, Command: "x"}},
		DeletedSourceIDs: []string{"a"},
	}); err == nil {
		t.Fatal("同一条目同时出现在删除与更新列表应报错")
	}
}

func TestApplyPatchScalars(t *testing.T) {
	count := 20
	out, err := ApplyPatch(Default(), Patch{SearchCount: &count, Enabled: boolPtr(false), BridgeMailboxEnabled: boolPtr(true)})
	if err != nil {
		t.Fatal(err)
	}
	if out.SearchCount != 20 || EnabledState(out) || !out.BridgeMailboxEnabled {
		t.Fatalf("标量补丁未生效：%+v", out)
	}
	if _, err := ApplyPatch(Default(), Patch{SearchCount: &[]int{500}[0]}); err != nil {
		t.Fatalf("越界值应被归一化而不是报错：%v", err)
	}
}

func TestSourceOfAndTimeouts(t *testing.T) {
	cfg := Default()
	cfg.Sources["ocr-src"] = Source{Transport: TransportStdio, Command: "x", CallTimeoutMs: 1500, EnabledTools: []string{"recognize"}}
	cfg.Capabilities["ocr"] = CapabilityBinding{Mode: ModeSource, SourceID: "ocr-src", Tool: "recognize"}
	id, src, tool, ok := cfg.SourceOf("ocr")
	if !ok || id != "ocr-src" || tool != "recognize" {
		t.Fatalf("SourceOf 解析不符：%s %+v %s %v", id, src, tool, ok)
	}
	startup, call, closeTimeout := src.Timeouts()
	if startup != 30*time.Second || call != 1500*time.Millisecond || closeTimeout != 5*time.Second {
		t.Fatalf("默认超时不符：%v %v %v", startup, call, closeTimeout)
	}
	if _, _, _, ok := cfg.SourceOf("tts"); ok {
		t.Fatal("未绑定的能力不应解析出来")
	}
}

// ---- P0.1 评审修复的回归用例 ----

func TestRemoteURLWhitelistRejectsTricks(t *testing.T) {
	allowed := []string{
		"https://example.com/mcp",
		"https://example.com:8443/mcp",
		"http://127.0.0.1:8080/mcp",
		"http://localhost/mcp",
		"http://[::1]:9000/mcp",
	}
	for _, raw := range allowed {
		if !isAllowedRemoteURL(raw) {
			t.Fatalf("应允许：%s", raw)
		}
	}
	// 前缀匹配时代全部被放行的绕过写法（评审 P0.1-1）。
	denied := []string{
		"http://127.0.0.1.evil.com/mcp",
		"http://localhost.evil.com/mcp",
		"http://localhost@evil.com/mcp",
		"http://127.0.0.1@evil.com/mcp",
		"http://user:pass@127.0.0.1/mcp",
		"ftp://example.com/mcp",
		"//example.com/mcp",
		"not a url",
	}
	for _, raw := range denied {
		if isAllowedRemoteURL(raw) {
			t.Fatalf("必须拒绝：%s", raw)
		}
	}
}

func TestMigrateExplicitOffForSearchFetch(t *testing.T) {
	ext := LegacyExternal{
		Capabilities: map[string]LegacyCapability{
			"search": {Mode: "provider", ProviderID: "gone"},
			"fetch":  {Mode: "mcp"},
		},
	}
	res := MigrateLegacy(true, nil, ext, nil)
	// 不写 off 会保留 Default 的 Bing / 自写抓取，与「按关闭处理」的诊断矛盾。
	if got := res.Config.Capabilities["search"]; got.Mode != ModeOff {
		t.Fatalf("search 应显式 off：%+v", got)
	}
	if got := res.Config.Capabilities["fetch"]; got.Mode != ModeOff {
		t.Fatalf("fetch 应显式 off：%+v", got)
	}
	if len(res.Diags) < 2 {
		t.Fatalf("两条都应留诊断：%v", res.Diags)
	}
}

func TestWriteRejectsDroppedEntries(t *testing.T) {
	path := filepath.Join(t.TempDir(), "tools.json")
	err := Write(path, Config{
		Sources: map[string]Source{"bad name": {Transport: TransportStdio, Command: "x"}},
	})
	if err == nil || !strings.Contains(err.Error(), "来源名") {
		t.Fatalf("非法来源名应报错而不是静默丢弃：%v", err)
	}
	if err := Write(path, Config{
		Sources: map[string]Source{"ok": {Transport: TransportStdio}},
	}); err == nil {
		t.Fatal("缺启动命令应报错")
	}
}

func TestPatchTombstoneAndKeyRef(t *testing.T) {
	base := Default()
	base.BuiltinProviders["p1"] = BuiltinProvider{ID: "p1", Name: "DeepSeek", Enabled: true, KeyRef: KeyRef("builtin-p1")}

	// KeyRef 留空 = 保持原值（前端拿不到引用，不能一保存就把凭据清空）。
	out, err := ApplyPatch(base, Patch{
		BuiltinProviders: map[string]BuiltinProvider{"p1": {ID: "p1", Name: "改名", Enabled: true}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if got := out.BuiltinProviders["p1"].KeyRef; got != "dpapi:builtin-p1" {
		t.Fatalf("空 KeyRef 应保持原值：%q", got)
	}
	if got := out.BuiltinProviders["p1"].Name; got != "改名" {
		t.Fatalf("其他字段应更新：%q", got)
	}

	// Tombstone：条目已被删除时拒绝复活。
	_, err = ApplyPatch(out, Patch{
		BuiltinProviders: map[string]BuiltinProvider{"gone": {ID: "gone", Tombstone: true}},
	})
	if err == nil || !strings.Contains(err.Error(), "不自动复活") {
		t.Fatalf("墓碑条目应拒绝复活：%v", err)
	}
	_, err = ApplyPatch(out, Patch{
		Sources: map[string]Source{"gone-src": {Transport: TransportStdio, Command: "x", Tombstone: true}},
	})
	if err == nil || !strings.Contains(err.Error(), "不自动复活") {
		t.Fatalf("来源墓碑应拒绝复活：%v", err)
	}
}

func TestProviderIDAndEnabledRules(t *testing.T) {
	// 非法 id 读路径丢弃、写路径报错（否则 KeyRef 静默丢失、密文成孤儿）。
	cfg := Config{BuiltinProviders: map[string]BuiltinProvider{"bad id!": {ID: "bad id!", Enabled: true}}}
	out, dropped := NormalizeReport(cfg)
	if len(out.BuiltinProviders) != 0 || len(dropped) == 0 {
		t.Fatalf("非法 id 应被丢弃并记入报告：%+v %v", out.BuiltinProviders, dropped)
	}
	if err := Validate(Normalize(cfg)); err != nil {
		t.Fatalf("归一化后应可校验：%v", err)
	}

	// 停用的账号按未配置处理（PickProvider 语义）。
	cfg2 := Default()
	cfg2.BuiltinProviders["p1"] = BuiltinProvider{ID: "p1", Enabled: false}
	cfg2.Capabilities["ocr"] = CapabilityBinding{Mode: ModeBuiltin, Builtin: BuiltinDeepSeek, ProviderID: "p1"}
	if got := Normalize(cfg2).Capabilities["ocr"]; got.Mode != ModeOff {
		t.Fatalf("停用账号应回退 off：%+v", got)
	}
	// 写路径显式绑定停用账号要报错。
	if err := Validate(cfg2); err == nil || !strings.Contains(err.Error(), "已停用") {
		t.Fatalf("绑定停用账号应报错：%v", err)
	}
}
