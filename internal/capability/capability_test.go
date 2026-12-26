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
		`{"ok":false,"error":"x"}`: `{"ok":false,"error":"x"}`,
		`[1,2,3]`:                  `[1,2,3]`,
		`{"ok":true,"text":"   "}`: `{"ok":true,"text":"   "}`,
	}
	for in, want := range tests {
		if got := readable(in); got != want {
			t.Errorf("readable(%q) = %q, want %q", in, got, want)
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
