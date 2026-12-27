package capability

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"datalens/internal/toolconfig"
)

// callRecord 记下一次对 MCP 工具的调用：公开名与解出来的入参。
type callRecord struct {
	name string
	args map[string]any
}

// fake 是宿主四个依赖的替身：配置、工具清单（可以「先没就绪」）、调用回复、时钟。
type fake struct {
	cfg     toolconfig.Config
	cfgErr  error
	tools   []Tool
	pending int // 前几次列工具返回空（模拟来源惰性启动中）
	calls   []callRecord
	replies map[string]string
	errors  map[string]error
	now     time.Time
	sleeps  int
}

func (f *fake) clock() time.Time { return f.now }

func (f *fake) sleep(ctx context.Context, d time.Duration) bool {
	f.now = f.now.Add(d)
	f.sleeps++
	return ctx.Err() == nil
}

func (f *fake) toolsFn() ([]Tool, error) {
	if f.pending > 0 {
		f.pending--
		return nil, nil
	}
	return f.tools, nil
}

func (f *fake) call(ctx context.Context, publicName string, args json.RawMessage) (string, error) {
	var decoded map[string]any
	_ = json.Unmarshal(args, &decoded)
	f.calls = append(f.calls, callRecord{name: publicName, args: decoded})
	if err, ok := f.errors[publicName]; ok {
		return "", err
	}
	return f.replies[publicName], nil
}

func (f *fake) runner() *Runner {
	return New(Deps{
		Logf: func(string, ...any) {}, ReadConfig: func() (toolconfig.Config, error) { return f.cfg, f.cfgErr },
		Tools: f.toolsFn, Call: f.call, Now: f.clock, Sleep: f.sleep,
	})
}

// config 造一份 tools.json：两个来源，各自勾选了一个 OCR 工具；槽里的后端由用例给。
func config(backends ...toolconfig.Backend) toolconfig.Config {
	cfg := toolconfig.Default()
	cfg.Sources = map[string]toolconfig.Source{
		"bridge": {Transport: "stdio", Command: "datalens", EnabledTools: []string{"ocr"}},
		"local":  {Transport: "stdio", Command: "powershell", EnabledTools: []string{"ocr_windows"}},
	}
	cfg.Capabilities["ocr"] = toolconfig.CapabilitySlot{Backends: backends}
	return cfg
}

func backend(name, source, tool string) toolconfig.Backend {
	return toolconfig.Backend{Name: name, Source: source, Tool: tool}
}

const (
	bridgeOCR = "mcp__bridge__ocr"
	localOCR  = "mcp__local__ocr_windows"
)

func bothTools() []Tool {
	return []Tool{{PublicName: bridgeOCR, Server: "bridge", RawName: "ocr"}, {PublicName: localOCR, Server: "local", RawName: "ocr_windows"}}
}

func TestNewFailsFastOnMissingDeps(t *testing.T) {
	for name, deps := range map[string]Deps{
		"ReadConfig": {Logf: func(string, ...any) {}, Tools: func() ([]Tool, error) { return nil, nil }, Call: func(context.Context, string, json.RawMessage) (string, error) { return "", nil }},
		"Tools":      {Logf: func(string, ...any) {}, ReadConfig: func() (toolconfig.Config, error) { return toolconfig.Config{}, nil }, Call: func(context.Context, string, json.RawMessage) (string, error) { return "", nil }},
		"Call":       {Logf: func(string, ...any) {}, ReadConfig: func() (toolconfig.Config, error) { return toolconfig.Config{}, nil }, Tools: func() ([]Tool, error) { return nil, nil }},
	} {
		func() {
			defer func() {
				if recover() == nil {
					t.Errorf("缺 %s 应当 panic", name)
				}
			}()
			_ = New(deps)
		}()
	}
}

func TestLabel(t *testing.T) {
	tests := []struct {
		name string
		f    *fake
		want string
	}{
		{"没配置后端：空串", &fake{cfg: config()}, ""},
		{"第一个后端的「来源/工具」", &fake{cfg: config(backend("a", "bridge", "ocr"), backend("b", "local", "ocr_windows"))}, "bridge/ocr"},
		{"内置后端带「内置」前缀", &fake{cfg: func() toolconfig.Config { c := toolconfig.Default(); return c }()}, "内置 bing"},
		{"读配置失败：空串", &fake{cfgErr: errors.New("boom")}, ""},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			capability := "ocr"
			if strings.HasPrefix(tt.want, "内置") {
				capability = "search"
			}
			if got := tt.f.runner().Label(capability); got != tt.want {
				t.Fatalf("Label = %q, want %q", got, tt.want)
			}
		})
	}
}

// TestSlot 设置页下拉要的三样：落定后的后端名、它的可读名、槽里的全部候选（只看配置，不探测连接）。
func TestSlot(t *testing.T) {
	both := []BackendInfo{{Name: "backend-1", Label: "bridge/ocr"}, {Name: "backend-2", Label: "local/ocr_windows"}}
	tests := []struct {
		name   string
		f      *fake
		prefer string
		want   SlotInfo
	}{
		{"没配置后端：全空", &fake{cfg: config()}, "", SlotInfo{}},
		{"没指定：槽里的第一家", &fake{cfg: config(backend("backend-1", "bridge", "ocr"), backend("backend-2", "local", "ocr_windows"))}, "",
			SlotInfo{Choice: "backend-1", Label: "bridge/ocr", Backends: both}},
		{"指定第二家", &fake{cfg: config(backend("backend-1", "bridge", "ocr"), backend("backend-2", "local", "ocr_windows"))}, "backend-2",
			SlotInfo{Choice: "backend-2", Label: "local/ocr_windows", Backends: both}},
		{"指定的已不在槽里：落到第一家", &fake{cfg: config(backend("backend-1", "bridge", "ocr"), backend("backend-2", "local", "ocr_windows"))}, "ghost",
			SlotInfo{Choice: "backend-1", Label: "bridge/ocr", Backends: both}},
		{"读配置失败：全空", &fake{cfgErr: errors.New("boom")}, "", SlotInfo{}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := tt.f.runner().Slot("ocr", tt.prefer)
			if got.Choice != tt.want.Choice || got.Label != tt.want.Label || len(got.Backends) != len(tt.want.Backends) {
				t.Fatalf("Slot = %+v, want %+v", got, tt.want)
			}
			for i, backend := range got.Backends {
				if backend != tt.want.Backends[i] {
					t.Fatalf("候选[%d] = %+v, want %+v", i, backend, tt.want.Backends[i])
				}
			}
		})
	}
}

// TestPreferFirst 指名的后端挪到最前、其余保持原顺序；不改调用方手里的切片。
func TestPreferFirst(t *testing.T) {
	a, b, c := backend("a", "bridge", "ocr"), backend("b", "local", "ocr_windows"), backend("c", "bridge", "ocr_tools")
	backends := []toolconfig.Backend{a, b, c}
	tests := []struct {
		name   string
		prefer string
		want   []string
	}{
		{"不指定", "", []string{"a", "b", "c"}},
		{"本来就是第一个", "a", []string{"a", "b", "c"}},
		{"中间的", "b", []string{"b", "a", "c"}},
		{"最后一个", "c", []string{"c", "a", "b"}},
		{"不在槽里", "ghost", []string{"a", "b", "c"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := preferFirst(backends, tt.prefer)
			names := make([]string, 0, len(got))
			for _, backend := range got {
				names = append(names, backend.Name)
			}
			if strings.Join(names, ",") != strings.Join(tt.want, ",") {
				t.Fatalf("顺序 = %v, want %v", names, tt.want)
			}
			if backends[0].Name != "a" || backends[1].Name != "b" || backends[2].Name != "c" {
				t.Fatalf("不该改动原切片：%v / %v", names, backends)
			}
		})
	}
	if got := preferFirst(nil, "x"); got != nil {
		t.Fatalf("空槽应原样返回 nil，得到 %+v", got)
	}
}

// TestRunBackendPrefersChosen 设置里选了哪家就先调哪家；自动回退开着时，选中的失败后沿其余往后切。
func TestRunBackendPrefersChosen(t *testing.T) {
	two := []toolconfig.Backend{backend("backend-1", "bridge", "ocr"), backend("backend-2", "local", "ocr_windows")}
	input := map[string]any{"path": "a.png"}
	t.Run("单选模式：只调指名的那家", func(t *testing.T) {
		f := &fake{cfg: config(two...), tools: bothTools(), replies: map[string]string{localOCR: "本地结果", bridgeOCR: "桥的结果"}}
		got, err := f.runner().RunBackend(context.Background(), "ocr", " backend-2 ", input)
		if err != nil || got != (Result{Text: "本地结果", Backend: "local/ocr_windows"}) {
			t.Fatalf("RunBackend = %+v, %v", got, err)
		}
		if len(f.calls) != 1 || f.calls[0].name != localOCR {
			t.Fatalf("应只调指名的那家：%+v", f.calls)
		}
	})
	t.Run("回退模式：指名的那家失败后改用另一家", func(t *testing.T) {
		cfg := config(two...)
		slot := cfg.Capabilities["ocr"]
		slot.AutoFallback = true
		cfg.Capabilities["ocr"] = slot
		f := &fake{cfg: cfg, tools: bothTools(), errors: map[string]error{localOCR: errors.New("引擎退出码 1")}, replies: map[string]string{bridgeOCR: "桥的结果"}}
		got, err := f.runner().RunBackend(context.Background(), "ocr", "backend-2", input)
		if err != nil || got != (Result{Text: "桥的结果", Backend: "bridge/ocr"}) {
			t.Fatalf("RunBackend = %+v, %v", got, err)
		}
		if len(f.calls) != 2 || f.calls[0].name != localOCR || f.calls[1].name != bridgeOCR {
			t.Fatalf("应先调指名的那家、再回退到另一家：%+v", f.calls)
		}
	})
	t.Run("指名的已不在槽里：按槽内顺序", func(t *testing.T) {
		f := &fake{cfg: config(two...), tools: bothTools(), replies: map[string]string{bridgeOCR: "桥的结果"}}
		if _, err := f.runner().RunBackend(context.Background(), "ocr", "ghost", input); err != nil {
			t.Fatal(err)
		}
		if len(f.calls) != 1 || f.calls[0].name != bridgeOCR {
			t.Fatalf("应按槽内顺序调第一家：%+v", f.calls)
		}
	})
	t.Run("不指名与 Run 等价", func(t *testing.T) {
		f := &fake{cfg: config(two...), tools: bothTools(), replies: map[string]string{bridgeOCR: "桥的结果"}}
		want, err := f.runner().Run(context.Background(), "ocr", input)
		if err != nil {
			t.Fatal(err)
		}
		got, err := f.runner().RunBackend(context.Background(), "ocr", "", input)
		if err != nil || got != want || len(f.calls) != 2 {
			t.Fatalf("RunBackend(\"\") = %+v, %v；Run = %+v；calls = %+v", got, err, want, f.calls)
		}
	})
	t.Run("没配置后端：与 Run 同一句报错", func(t *testing.T) {
		f := &fake{cfg: config()}
		_, err := f.runner().RunBackend(context.Background(), "ocr", "backend-1", input)
		if err == nil || !errors.Is(err, ErrNotConfigured) {
			t.Fatalf("应报 ErrNotConfigured，got %v", err)
		}
	})
}

func TestRun(t *testing.T) {
	bridgeFailed := map[string]error{bridgeOCR: errors.New("HTTP 502 上游不可用")}
	tests := []struct {
		name       string
		f          *fake
		capability string // 缺省 ocr
		slot       *toolconfig.CapabilitySlot
		wantResult Result
		wantErr    string   // 子串；空 = 不该出错
		wantCalls  []string // 调过的公开名，按顺序
		wantSleeps int
	}{
		{
			name:    "没配置后端",
			f:       &fake{cfg: config()},
			wantErr: "没有为这项能力配置外部工具",
		},
		{
			name: "单后端成功：入参原样给，桥返回的 JSON 拆出 text",
			f: &fake{cfg: config(backend("a", "bridge", "ocr")), tools: bothTools(),
				replies: map[string]string{bridgeOCR: `{"ok":true,"text":"第一行\n第二行"}`}},
			wantResult: Result{Text: "第一行\n第二行", Backend: "bridge/ocr"},
			wantCalls:  []string{bridgeOCR},
		},
		{
			name: "rename 把规范入参换键、extra 追加固定字段",
			f: &fake{cfg: config(toolconfig.Backend{Name: "a", Source: "bridge", Tool: "ocr", Rename: map[string]string{"path": "file"}, Extra: map[string]any{"lang": "auto"}}),
				tools: bothTools(), replies: map[string]string{bridgeOCR: "纯文本"}},
			wantResult: Result{Text: "纯文本", Backend: "bridge/ocr"},
			wantCalls:  []string{bridgeOCR},
		},
		{
			name:       "来源还在惰性启动：等它就绪再调",
			f:          &fake{cfg: config(backend("a", "bridge", "ocr")), tools: bothTools(), pending: 3, replies: map[string]string{bridgeOCR: "ok"}},
			wantResult: Result{Text: "ok", Backend: "bridge/ocr"},
			wantCalls:  []string{bridgeOCR}, wantSleeps: 3,
		},
		{
			name:    "一直不就绪：等满 10 秒后报不可用，不调用",
			f:       &fake{cfg: config(backend("a", "bridge", "ocr"))},
			wantErr: "bridge/ocr：不可用", wantSleeps: int(readyWait / readyPoll),
		},
		{
			name: "单选模式：第一个失败直接报错，不碰第二个",
			f: &fake{cfg: config(backend("a", "bridge", "ocr"), backend("b", "local", "ocr_windows")), tools: bothTools(), errors: bridgeFailed,
				replies: map[string]string{localOCR: "本地结果"}},
			wantErr: "bridge/ocr：HTTP 502 上游不可用", wantCalls: []string{bridgeOCR},
		},
		{
			name: "回退模式：第一个失败改用第二个",
			f: &fake{cfg: config(backend("a", "bridge", "ocr"), backend("b", "local", "ocr_windows")), tools: bothTools(), errors: bridgeFailed,
				replies: map[string]string{localOCR: "本地结果"}},
			slot:       &toolconfig.CapabilitySlot{AutoFallback: true},
			wantResult: Result{Text: "本地结果", Backend: "local/ocr_windows"},
			wantCalls:  []string{bridgeOCR, localOCR},
		},
		{
			name: "回退模式：全失败时列出每个后端的原因",
			f: &fake{cfg: config(backend("a", "bridge", "ocr"), backend("b", "local", "ocr_windows")), tools: bothTools(),
				errors: map[string]error{bridgeOCR: errors.New("HTTP 502 上游不可用"), localOCR: errors.New("引擎退出码 1")}},
			slot:      &toolconfig.CapabilitySlot{AutoFallback: true},
			wantErr:   "bridge/ocr：HTTP 502 上游不可用；local/ocr_windows：引擎退出码 1",
			wantCalls: []string{bridgeOCR, localOCR},
		},
		{
			name: "桥用 ok:false 报上游失败（没带 isError）：折成错误，不把这段 JSON 当结果",
			f: &fake{cfg: config(backend("a", "bridge", "ocr")), tools: bothTools(),
				replies: map[string]string{bridgeOCR: `{"ok":false,"error":"图片读不出来"}`}},
			wantErr: "bridge/ocr：图片读不出来", wantCalls: []string{bridgeOCR},
		},
		{
			name: "回退模式：第一个后端回 ok:false，改用第二个",
			f: &fake{cfg: config(backend("a", "bridge", "ocr"), backend("b", "local", "ocr_windows")), tools: bothTools(),
				replies: map[string]string{bridgeOCR: `{"ok":false,"error":"上游超时"}`, localOCR: "本地结果"}},
			slot:       &toolconfig.CapabilitySlot{AutoFallback: true},
			wantResult: Result{Text: "本地结果", Backend: "local/ocr_windows"},
			wantCalls:  []string{bridgeOCR, localOCR},
		},
		{
			name:       "内置后端不走这条链",
			capability: "search",
			f:          &fake{cfg: toolconfig.Default()},
			wantErr:    "内置实现不走外部工具调用",
		},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if tt.slot != nil {
				cfg := tt.f.cfg
				slot := *tt.slot
				slot.Backends = cfg.Capabilities["ocr"].Backends
				cfg.Capabilities["ocr"] = slot
				tt.f.cfg = cfg
			}
			capability := tt.capability
			if capability == "" {
				capability = "ocr"
			}
			got, err := tt.f.runner().Run(context.Background(), capability, map[string]any{"path": `C:\tmp\shot.png`, "purpose": "text_recognition"})
			if tt.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tt.wantErr) {
					t.Fatalf("Run err = %v, want contains %q", err, tt.wantErr)
				}
			} else if err != nil {
				t.Fatalf("Run err = %v, want nil", err)
			}
			if tt.wantResult != (Result{}) && got != tt.wantResult {
				t.Fatalf("Run = %+v, want %+v", got, tt.wantResult)
			}
			var names []string
			for _, c := range tt.f.calls {
				names = append(names, c.name)
			}
			if strings.Join(names, ",") != strings.Join(tt.wantCalls, ",") {
				t.Fatalf("calls = %v, want %v", names, tt.wantCalls)
			}
			if tt.f.sleeps != tt.wantSleeps {
				t.Fatalf("sleeps = %d, want %d", tt.f.sleeps, tt.wantSleeps)
			}
			switch tt.name {
			case "rename 把规范入参换键、extra 追加固定字段":
				args := tt.f.calls[0].args
				if args["file"] != `C:\tmp\shot.png` || args["path"] != nil || args["lang"] != "auto" || args["purpose"] != "text_recognition" {
					t.Fatalf("入参映射不对：%v", args)
				}
			case "单后端成功：入参原样给，桥返回的 JSON 拆出 text":
				args := tt.f.calls[0].args
				if args["path"] != `C:\tmp\shot.png` || args["purpose"] != "text_recognition" || len(args) != 2 {
					t.Fatalf("入参应原样给：%v", args)
				}
			}
		})
	}
}

func TestRunReadsSlotTimeoutAndRespectsCancel(t *testing.T) {
	f := &fake{cfg: config(backend("a", "bridge", "ocr")), tools: bothTools(), replies: map[string]string{bridgeOCR: "ok"}}
	slot := toolconfig.CapabilitySlot{TimeoutMs: 5000, Backends: f.cfg.Capabilities["ocr"].Backends}
	f.cfg.Capabilities["ocr"] = slot
	var seen time.Duration
	runner := New(Deps{
		Logf: func(string, ...any) {}, ReadConfig: func() (toolconfig.Config, error) { return f.cfg, nil },
		Tools: f.toolsFn,
		Call: func(ctx context.Context, _ string, _ json.RawMessage) (string, error) {
			deadline, ok := ctx.Deadline()
			if !ok {
				t.Fatal("调用应当带截止时间")
			}
			seen = time.Until(deadline)
			return "ok", nil
		},
	})
	if _, err := runner.Run(context.Background(), "ocr", nil); err != nil {
		t.Fatal(err)
	}
	if seen <= 0 || seen > 5*time.Second {
		t.Fatalf("截止时间应约等于槽超时 5s，got %v", seen)
	}
	// 入参过多直接拒绝，不去碰外部工具。
	input := map[string]any{}
	for i := 0; i < inputKeyCap+1; i++ {
		input[string(rune('a'+i%26))+string(rune('a'+i/26))] = i
	}
	if _, err := runner.Run(context.Background(), "ocr", input); err == nil || !strings.Contains(err.Error(), "参数过多") {
		t.Fatalf("参数过多应拒绝，got %v", err)
	}
}

func TestReadable(t *testing.T) {
	tests := map[string]string{
		"  纯文本\n":                 "纯文本",
		`{"ok":true,"text":"你好"}`: "你好",
		`{"ok":true,"text":"结果","files":[{"path":"C:\\a.txt"}],"jobId":"j1"}`: "结果\n- C:\\a.txt\n任务 id：j1",
		`[1,2,3]`:                  `[1,2,3]`,
		`{"ok":true,"text":"   "}`: `{"ok":true,"text":"   "}`,
	}
	for in, want := range tests {
		if got, err := readable(in); err != nil || got != want {
			t.Errorf("readable(%q) = %q, %v, want %q", in, got, err, want)
		}
	}
	// ok:false 是桥报的上游失败：折成错误，错误文案取 error；没给 error 也有话可说。
	for in, want := range map[string]string{
		`{"ok":false,"error":"x"}`: "x",
		`{"ok":false,"text":"x"}`:  "外部工具返回失败",
	} {
		if got, err := readable(in); err == nil || got != "" || !strings.Contains(err.Error(), want) {
			t.Errorf("readable(%q) = %q, %v；应报含 %q 的错误", in, got, err, want)
		}
	}
}

func TestRunToolsFailure(t *testing.T) {
	f := &fake{cfg: config(backend("a", "bridge", "ocr"))}
	runner := New(Deps{
		Logf: func(string, ...any) {}, ReadConfig: func() (toolconfig.Config, error) { return f.cfg, nil },
		Tools: func() ([]Tool, error) { return nil, errors.New("MCP 客户端未启用") },
		Call:  f.call,
	})
	if _, err := runner.Run(context.Background(), "ocr", nil); err == nil || !strings.Contains(err.Error(), "读取 MCP 工具清单失败") {
		t.Fatalf("列工具失败要报出来，got %v", err)
	}
}
