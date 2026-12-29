// toolconfig_test.go：v3 配置模型（能力槽 = 有序后端列表 + autoFallback）的
// 归一化、校验、版本哨兵、读写与补丁语义（表驱动）。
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
	search := cfg.Capabilities["search"]
	if len(search.Backends) != 1 || search.Backends[0].Builtin != BuiltinBing || search.AutoFallback {
		t.Fatalf("搜索默认应为单个内置 Bing 后端：%+v", search)
	}
	fetch := cfg.Capabilities["fetch"]
	if len(fetch.Backends) != 1 || fetch.Backends[0].Builtin != BuiltinFetcher {
		t.Fatalf("抓取默认应为单个内置抓取后端：%+v", fetch)
	}
	for _, key := range []string{"ocr", "asr", "translate", "tts", "image", "video"} {
		if got := cfg.Capabilities[key]; len(got.Backends) != 0 {
			t.Fatalf("%s 默认应关闭：%+v", key, got)
		}
	}
	if cfg.SearchCount != 10 || len(cfg.Sources) != 0 {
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

func TestSlotTimeoutNormalizeAndValidate(t *testing.T) {
	// 读路径宽容：0 = 用默认，越界夹取。
	cases := []struct {
		name string
		in   int
		want int
	}{
		{"零表示默认", 0, 0},
		{"负数归一为默认", -5, 0},
		{"低于下限夹取", 1200, MinSlotTimeoutMs},
		{"合法值原样", 30000, 30000},
		{"超上限夹取", 900000, MaxSlotTimeoutMs},
	}
	for _, c := range cases {
		out := Normalize(Config{Capabilities: map[string]CapabilitySlot{
			"search": {TimeoutMs: c.in, Backends: []Backend{{Name: "bing", Builtin: BuiltinBing}}},
		}})
		if got := out.Capabilities["search"].TimeoutMs; got != c.want {
			t.Fatalf("%s：归一后 = %d，期望 %d", c.name, got, c.want)
		}
	}

	// 写路径严格：显式越界直接报错，不做静默夹取。
	base := Default()
	slot := base.Capabilities["search"]
	slot.TimeoutMs = 1000
	base.Capabilities["search"] = slot
	if err := Validate(base); err == nil || !strings.Contains(err.Error(), "超时") {
		t.Fatalf("越界超时应在写路径报错：%v", err)
	}
	slot.TimeoutMs = MaxSlotTimeoutMs + 1
	base.Capabilities["search"] = slot
	if err := Validate(base); err == nil || !strings.Contains(err.Error(), "超时") {
		t.Fatalf("超上限应在写路径报错：%v", err)
	}
	slot.TimeoutMs = 0
	base.Capabilities["search"] = slot
	if err := Validate(base); err != nil {
		t.Fatalf("0（用默认）应合法：%v", err)
	}
	slot.TimeoutMs = 30000
	base.Capabilities["search"] = slot
	if err := Validate(base); err != nil {
		t.Fatalf("合法超时不应报错：%v", err)
	}

	// 补丁：整槽覆盖时 timeoutMs 跟随新槽（沿用旧值不该发生）。
	patched, err := ApplyPatch(base, Patch{Capabilities: map[string]CapabilitySlot{
		"search": {TimeoutMs: 45000, Backends: []Backend{{Name: "bing", Builtin: BuiltinBing}}},
	}})
	if err != nil {
		t.Fatalf("补丁失败：%v", err)
	}
	if got := patched.Capabilities["search"].TimeoutMs; got != 45000 {
		t.Fatalf("补丁后超时 = %d，期望 45000", got)
	}
}

func TestNormalizeSlotBackends(t *testing.T) {
	cfg := Config{
		Sources: map[string]Source{"src": {
			Transport: TransportStdio, Command: "x",
			EnabledTools: []string{"search_web", "fetch"},
		}},
		Capabilities: map[string]CapabilitySlot{
			"search": {AutoFallback: true, Backends: []Backend{
				{Name: "ctx7", Source: "src", Tool: "search_web", Rename: map[string]string{"query": "q"}, Extra: map[string]any{"engine": "google"}},
				{Name: "bing", Builtin: BuiltinBing, SystemProxy: true},
				{Name: "bing", Builtin: BuiltinBing}, // 重名
			}},
			"ocr": {Backends: []Backend{
				{Name: "dangling", Source: "missing", Tool: "ocr"},
				{Name: "not-enabled", Source: "src", Tool: "ocr"},
				{Name: "bing-ocr", Builtin: BuiltinBing},
				{Name: "both", Source: "src", Tool: "fetch", Builtin: BuiltinFetcher},
				{Name: "ctx7"}, // 重名（第一个后端已叫 ctx7）
			}},
			"tts": {Backends: []Backend{{Name: "bad name!", Builtin: BuiltinBing}}},
		},
	}
	out := Normalize(cfg)
	search := out.Capabilities["search"]
	if !search.AutoFallback || len(search.Backends) != 2 {
		t.Fatalf("合法后端应保留：%+v", search)
	}
	if search.Backends[0].Rename["query"] != "q" || search.Backends[0].Extra["engine"] != "google" {
		t.Fatalf("rename / extra 应保留：%+v", search.Backends[0])
	}
	if !search.Backends[1].SystemProxy {
		t.Fatalf("内置 bing 的 systemProxy 应保留：%+v", search.Backends[1])
	}
	if len(out.Capabilities["ocr"].Backends) != 0 {
		t.Fatalf("非法后端应全部丢弃：%+v", out.Capabilities["ocr"])
	}
	if len(out.Capabilities["tts"].Backends) != 0 {
		t.Fatalf("非法 name 应丢弃：%+v", out.Capabilities["tts"])
	}

	// 写路径严格：被丢弃的后端要把原因带出来。
	_, dropped := NormalizeReport(cfg)
	joined := strings.Join(dropped, "\n")
	for _, want := range []string{"不存在", "未在来源", "不适用于", "二选一", "重复"} {
		if !strings.Contains(joined, want) {
			t.Fatalf("丢弃报告应包含 %q：%v", want, dropped)
		}
	}
}

func TestNormalizeAuthDropsPlaintextToken(t *testing.T) {
	cfg := Config{Sources: map[string]Source{
		"s": {Transport: TransportHTTP, URL: "https://e.com/mcp", Auth: &Auth{Kind: AuthBearer, TokenRef: "sk-plaintext"}},
	}}
	out := Normalize(cfg)
	if got := out.Sources["s"].Auth.TokenRef; got != "" {
		t.Fatalf("明文令牌应被丢弃，实际保留 %q", got)
	}
}

func TestNormalizeIsPure(t *testing.T) {
	cfg := Config{
		Sources: map[string]Source{
			"b": {Transport: TransportStdio, Command: "b"},
			"a": {Transport: TransportStdio, Command: "a"},
		},
		Capabilities: map[string]CapabilitySlot{
			"search": {Backends: []Backend{{Name: "bing", Builtin: BuiltinBing}}},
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
		{"后端悬空", Config{Capabilities: map[string]CapabilitySlot{"ocr": {Backends: []Backend{{Name: "x", Source: "gone", Tool: "t"}}}}}, "不存在"},
		{"内置给非搜索能力", Config{Capabilities: map[string]CapabilitySlot{"ocr": {Backends: []Backend{{Name: "x", Builtin: BuiltinBing}}}}}, "不适用于"},
		{"后端二选一", Config{Capabilities: map[string]CapabilitySlot{"search": {Backends: []Backend{{Name: "x", Source: "s", Tool: "t", Builtin: BuiltinBing}}}}}, "二选一"},
		{"后端重名", Config{Capabilities: map[string]CapabilitySlot{"search": {Backends: []Backend{
			{Name: "x", Builtin: BuiltinBing}, {Name: "x", Builtin: BuiltinBing},
		}}}}, "重复"},
		{"后端名字非法", Config{Capabilities: map[string]CapabilitySlot{"search": {Backends: []Backend{{Name: "bad name!", Builtin: BuiltinBing}}}}}, "不合法"},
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
		Args:         []string{"-y", "@modelcontextprotocol/server-everything"},
		EnabledTools: []string{"echo", "ocr"}, Notes: "回显用于自检",
	}
	cfg.Capabilities["ocr"] = CapabilitySlot{Backends: []Backend{{
		Name: "everything", Source: "everything", Tool: "ocr",
		Rename: map[string]string{"path": "file"}, Extra: map[string]any{"mode": "vl"},
	}}}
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
	slot := got.Capabilities["ocr"]
	if len(slot.Backends) != 1 || slot.Backends[0].Tool != "ocr" ||
		slot.Backends[0].Rename["path"] != "file" || slot.Backends[0].Extra["mode"] != "vl" {
		t.Fatalf("后端读回不符：%+v", slot)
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
	if cfg.Version != Version || len(cfg.Capabilities["search"].Backends) != 1 {
		t.Fatalf("应返回默认配置：%+v", cfg)
	}
}

func TestReadLegacyVersionSentinel(t *testing.T) {
	dir := t.TempDir()
	cases := map[string]string{
		"v2 版本号":       `{"version":2,"sources":{},"capabilities":{}}`,
		"旧形状 mode":     `{"version":3,"sources":{},"capabilities":{"search":{"mode":"builtin"}}}`,
		"旧内置提供方":       `{"version":3,"sources":{},"builtinProviders":{"p1":{"id":"p1"}},"capabilities":{}}`,
		"旧形状 provider": `{"version":3,"capabilities":{"ocr":{"mode":"builtin","providerId":"p1"}}}`,
	}
	for name, content := range cases {
		t.Run(name, func(t *testing.T) {
			path := filepath.Join(dir, name+".json")
			if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := Read(path); !errors.Is(err, ErrVersion) {
				t.Fatalf("应返回 ErrVersion，实际 %v", err)
			}
		})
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
	if err := os.WriteFile(dup, []byte(`{"version":3,"version":3,"sources":{}}`), 0o600); err != nil {
		t.Fatal(err)
	}
	err := func() error { _, e := Read(dup); return e }()
	if !errors.Is(err, ErrCorrupt) || !strings.Contains(err.Error(), "重复键") {
		t.Fatalf("重复键应被拒绝：%v", err)
	}
}

func TestApplyPatchSourceLifecycle(t *testing.T) {
	base := Default()
	base.Sources["a"] = Source{Transport: TransportStdio, Command: "a", EnabledTools: []string{"speak"}}
	base.Sources["b"] = Source{Transport: TransportStdio, Command: "b", EnabledTools: []string{"speak"}}
	base.Capabilities["tts"] = CapabilitySlot{Backends: []Backend{
		{Name: "a-tts", Source: "a", Tool: "speak"},
		{Name: "b-tts", Source: "b", Tool: "speak"},
	}}

	out, err := ApplyPatch(base, Patch{
		Sources: map[string]Source{"c": {Transport: TransportStdio, Command: "c"}},
	})
	if err != nil {
		t.Fatalf("新增来源失败：%v", err)
	}
	if _, ok := out.Sources["c"]; !ok {
		t.Fatal("新来源应被追加")
	}

	out, err = ApplyPatch(out, Patch{DeletedSourceIDs: []string{"a"}})
	if err != nil {
		t.Fatalf("删除来源失败：%v", err)
	}
	if _, ok := out.Sources["a"]; ok {
		t.Fatal("来源应被删除")
	}
	// 只裁掉引用已删来源的后端，同槽其余后端保留（v3 不再整槽回退 off）。
	slot := out.Capabilities["tts"]
	if len(slot.Backends) != 1 || slot.Backends[0].Source != "b" {
		t.Fatalf("删除来源后应只保留另一来源的后端：%+v", slot)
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
	if _, err := ApplyPatch(Default(), Patch{
		Capabilities: map[string]CapabilitySlot{"ocr": {Backends: []Backend{{Name: "gone", Source: "nope", Tool: "t"}}}},
	}); err == nil || !strings.Contains(err.Error(), "补丁未保存") {
		t.Fatalf("补丁里的坏后端必须报错，而不是静默丢弃：%v", err)
	}
}

func TestBackendsOfAndTimeouts(t *testing.T) {
	cfg := Default()
	cfg.Sources["ocr-src"] = Source{Transport: TransportStdio, Command: "x", CallTimeoutMs: 1500, EnabledTools: []string{"recognize"}}
	cfg.Capabilities["ocr"] = CapabilitySlot{Backends: []Backend{{Name: "recognize", Source: "ocr-src", Tool: "recognize"}}}
	backends := cfg.BackendsOf("ocr")
	if len(backends) != 1 || backends[0].Source != "ocr-src" || backends[0].Tool != "recognize" {
		t.Fatalf("BackendsOf 解析不符：%+v", backends)
	}
	startup, call, closeTimeout := cfg.Sources["ocr-src"].Timeouts()
	if startup != 30*time.Second || call != 1500*time.Millisecond || closeTimeout != 5*time.Second {
		t.Fatalf("默认超时不符：%v %v %v", startup, call, closeTimeout)
	}
	if got := cfg.BackendsOf("tts"); len(got) != 0 {
		t.Fatalf("未配置的槽应返回空：%+v", got)
	}
}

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
	if err := Write(path, Config{
		Capabilities: map[string]CapabilitySlot{"ocr": {Backends: []Backend{{Name: "gone", Source: "nope", Tool: "t"}}}},
	}); err == nil || !strings.Contains(err.Error(), "后端") {
		t.Fatalf("非法后端应报错：%v", err)
	}
}

// P0 门槛守卫：外部工具链路里不允许再出现厂商名或已删除的迁移符号。
// 扫描范围刻意限定在「实现层」；旧设置页的厂商文案在 P1 删面板时一并清掉。
func TestV3NoVendorOrMigrationSymbols(t *testing.T) {
	root := filepath.Clean(filepath.Join("..", ".."))
	vendorScope := []string{
		"internal/toolconfig",
		"internal/toolsettings",
		"frontend/src/ai/tools/ai-external-tools.ts",
		"frontend/src/ai/tools/ai-external-tool-exec.ts",
		"frontend/src/ai/tools/bundles/external-service-bundle.ts",
		"frontend/src/ai/voice/voice-transcription.ts",
	}
	removed := []string{"MigrateLegacy", "ToolsConfigMigrate", "ToLegacyServers", "ToLegacyExternal", "BuiltinDeepSeek"}
	skipDirs := map[string]bool{".git": true, "node_modules": true, ".cadt": true, "dist": true, "docs": true}
	var hits []string
	err := filepath.WalkDir(root, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if skipDirs[d.Name()] {
				return filepath.SkipDir
			}
			return nil
		}
		switch strings.ToLower(filepath.Ext(path)) {
		case ".go", ".ts", ".mjs":
		default:
			return nil
		}
		rel, err := filepath.Rel(root, path)
		if err != nil {
			return err
		}
		rel = filepath.ToSlash(rel)
		if rel == "internal/toolconfig/toolconfig_test.go" {
			// 守卫自身的 removed 名单当然包含这些符号，跳过自扫。
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		text := string(data)
		for _, prefix := range vendorScope {
			if rel == prefix || strings.HasPrefix(rel, prefix+"/") {
				if strings.Contains(strings.ToLower(text), "deepseek") {
					hits = append(hits, rel+" 仍含厂商名")
				}
				break
			}
		}
		for _, symbol := range removed {
			if strings.Contains(text, symbol) {
				hits = append(hits, rel+" 仍含已删除符号 "+symbol)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) > 0 {
		t.Fatalf("P0 门槛未满足：\n%s", strings.Join(hits, "\n"))
	}
}

func TestPatchTombstone(t *testing.T) {
	base := Default()
	base.Sources["a"] = Source{Transport: TransportStdio, Command: "a"}

	out, err := ApplyPatch(base, Patch{
		Sources: map[string]Source{"a": {Transport: TransportStdio, Command: "a2", Tombstone: true}},
	})
	if err != nil {
		t.Fatalf("更新已有来源应成功：%v", err)
	}
	if out.Sources["a"].Command != "a2" {
		t.Fatalf("来源应更新：%+v", out.Sources["a"])
	}
	if _, err := ApplyPatch(out, Patch{
		Sources: map[string]Source{"gone-src": {Transport: TransportStdio, Command: "x", Tombstone: true}},
	}); err == nil || !strings.Contains(err.Error(), "不自动复活") {
		t.Fatalf("来源墓碑应拒绝复活：%v", err)
	}
}
