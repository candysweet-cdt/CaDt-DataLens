package aichat

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"datalens/internal/aitransport"
)

// newTestChat 构造测试用 Chat：Transport 用空依赖（真协议实现，只有宿主能力为空）。
// Chat 自带 Deps，不再有包级 Emit/Logf 可改。
func newTestChat(deps Deps) *Chat {
	if deps.Transport == nil {
		deps.Transport = aitransport.New(aitransport.Deps{})
	}
	return New(deps)
}

func TestWatchdogBelongsToCurrentRequest(t *testing.T) {
	const id = "watchdog-owner"
	oldCtx, cancelOld := context.WithCancel(t.Context())
	defer cancelOld()
	newCtx, cancelNew := context.WithCancel(t.Context())
	defer cancelNew()
	oldEntry := &aiStreamEntry{ctx: oldCtx}
	newEntry := &aiStreamEntry{ctx: newCtx}
	setEntry := func(entry *aiStreamEntry) {
		aiStreams.Lock()
		aiStreams.entries[id] = entry
		aiStreams.Unlock()
	}
	t.Cleanup(func() {
		aiStreams.Lock()
		delete(aiStreams.entries, id)
		aiStreams.Unlock()
	})
	oldTimer := time.AfterFunc(time.Hour, func() {})
	newTimer := time.AfterFunc(time.Hour, func() {})
	t.Cleanup(func() {
		oldTimer.Stop()
		newTimer.Stop()
	})

	setEntry(oldEntry)
	detachOld := AttachWatchdog(oldCtx, id, oldTimer, time.Minute)
	if detachOld == nil {
		t.Fatal("旧请求在被替换前应能挂载计时器")
	}
	setEntry(newEntry)
	detachNew := AttachWatchdog(newCtx, id, newTimer, 2*time.Minute)
	if detachNew == nil {
		t.Fatal("新请求应能挂载计时器")
	}
	if late := AttachWatchdog(oldCtx, id, oldTimer, time.Minute); late != nil {
		t.Fatal("旧请求迟到的挂载应被忽略")
	}
	detachOld()
	if newEntry.watchdog != newTimer || newEntry.idle != 2*time.Minute {
		t.Fatal("旧请求的挂载或清理影响了新请求")
	}
	detachNew()
	if newEntry.watchdog != nil {
		t.Fatal("解除挂载后心跳不能再重置计时器")
	}
}

func TestAIListModelsOpenAI(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/models" {
			t.Errorf("path = %s", r.URL.Path)
		}
		if r.Header.Get("Authorization") != "Bearer test-key" {
			t.Errorf("authorization = %q", r.Header.Get("Authorization"))
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprint(w, `{"data":[{"id":"zeta"},{"id":"alpha"},{"id":"beta"}]}`)
	}))
	defer server.Close()

	cfg := aitransport.Config{BaseURL: server.URL + "/v1", APIKey: "test-key", Proxy: "direct"}
	models, err := newTestChat(Deps{}).AIListModels(cfg)
	if err != nil {
		t.Fatalf("AIListModels: %v", err)
	}
	want := []string{"alpha", "beta", "zeta"}
	if len(models) != len(want) {
		t.Fatalf("models = %#v", models)
	}
	for i := range want {
		if models[i] != want[i] {
			t.Fatalf("models = %#v", models)
		}
	}
}

func TestAISendChatPredictRequiresPrefix(t *testing.T) {
	cfg := aitransport.Config{Provider: "openai", BaseURL: "https://api.openai.com/v1", Model: "m", PredictNext: true}
	err := newTestChat(Deps{}).AISendChat("s1#1-1", cfg,
		[]aitransport.Message{{Role: "user", Content: "x"}}, nil, 0)
	if err == nil || !strings.Contains(err.Error(), "前缀") {
		t.Fatalf("error = %v，期望前缀校验失败", err)
	}
}

func TestAISendChatPredictAllowsThirdPartyGateway(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"好\"},\"finish_reason\":\"stop\"}]}\n\n")
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer server.Close()

	cfg := aitransport.Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: "m", APIKey: "test-key"}
	err := newTestChat(Deps{}).AISendChat(aitransport.PredictIDPrefix+"t1", cfg,
		[]aitransport.Message{{Role: "user", Content: "x"}}, nil, 0)
	if err != nil {
		t.Fatalf("error = %v，期望第三方网关的预测请求被接受", err)
	}
}

func TestAIListModelsAnthropicRefused(t *testing.T) {
	cfg := aitransport.Config{Provider: "anthropic", BaseURL: "https://api.anthropic.com", Proxy: "direct"}
	if _, err := newTestChat(Deps{}).AIListModels(cfg); err == nil || !strings.Contains(err.Error(), "手动填写") {
		t.Fatalf("error = %v", err)
	}
}

// 测试连接 = 可达性探测：GET Base URL 本身、任意 HTTP 状态算可达、不带鉴权头。
func TestAITestConnectionOpenAI(t *testing.T) {
	var gotPath, gotAuth string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotAuth = r.Header.Get("Authorization")
		// 401 是鉴权问题，但服务可达——按 cc-switch 口径仍应判成功。
		w.WriteHeader(http.StatusUnauthorized)
	}))
	defer server.Close()

	cfg := aitransport.Config{BaseURL: server.URL + "/v1", APIKey: "test-key", Proxy: "direct"}
	message, err := newTestChat(Deps{}).AITestConnection(cfg)
	if err != nil {
		t.Fatalf("AITestConnection: %v", err)
	}
	if gotPath != "/v1" {
		t.Fatalf("path = %q，期望探测 Base URL 而非 /models", gotPath)
	}
	if gotAuth != "" {
		t.Fatalf("authorization = %q，探测请求不应带密钥", gotAuth)
	}
	if !strings.Contains(message, "连接正常") || !strings.Contains(message, "HTTP 401") {
		t.Fatalf("message = %q", message)
	}
}

func TestAITestConnectionAnthropic(t *testing.T) {
	var gotPath, gotKey string
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		gotKey = r.Header.Get("x-api-key")
		w.WriteHeader(http.StatusOK)
	}))
	defer server.Close()

	cfg := aitransport.Config{Provider: "anthropic", BaseURL: server.URL, APIKey: "test-key", Model: "claude-test", Proxy: "direct"}
	message, err := newTestChat(Deps{}).AITestConnection(cfg)
	if err != nil {
		t.Fatalf("AITestConnection: %v", err)
	}
	if gotPath != "/" {
		t.Fatalf("path = %q，期望直接探测 Base URL", gotPath)
	}
	if gotKey != "" {
		t.Fatalf("x-api-key = %q，探测请求不应带密钥", gotKey)
	}
	if !strings.Contains(message, "HTTP 200") {
		t.Fatalf("message = %q", message)
	}
}

func TestAITestConnectionRedirectIsReachable(t *testing.T) {
	// 网关 /v1 ↔ /v1/ 互跳时，收到第一个 3xx 就该判可达（不跟随重定向）。
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Location", "/v1/")
		w.WriteHeader(http.StatusMovedPermanently)
	}))
	defer server.Close()

	cfg := aitransport.Config{BaseURL: server.URL + "/v1", Proxy: "direct"}
	message, err := newTestChat(Deps{}).AITestConnection(cfg)
	if err != nil || !strings.Contains(message, "HTTP 301") {
		t.Fatalf("message = %q, err = %v", message, err)
	}
}

func TestAITestConnectionUnreachable(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	url := server.URL
	server.Close()

	cfg := aitransport.Config{BaseURL: url, Proxy: "direct"}
	if message, err := newTestChat(Deps{}).AITestConnection(cfg); err == nil || !strings.Contains(err.Error(), "无法连通") || message != "" {
		t.Fatalf("message = %q, err = %v", message, err)
	}
}

func TestAIEnsureDir(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "ai-memory", "nested")
	if err := newTestChat(Deps{}).AIEnsureDir(dir); err != nil {
		t.Fatalf("AIEnsureDir: %v", err)
	}
	info, err := os.Stat(dir)
	if err != nil || !info.IsDir() {
		t.Fatalf("dir stat: %v %#v", err, info)
	}
	if err := newTestChat(Deps{}).AIEnsureDir("  "); err == nil {
		t.Fatalf("empty dir should fail")
	}
}

// 真实 HTTP 流先返回一段正文，之后只发心跳。缩短已挂载的计时器，
// 若解析器仍按行续期，它会被重置为配置的 30 秒，用例就会超时。
func TestStreamStallRecovery(t *testing.T) {
	for _, tc := range []struct{ provider, text, tool, ping string }{
		{"openai", `{"choices":[{"delta":{"content":"半段"}}]}`,
			`{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"a","function":{"name":"read","arguments":"{"}}]}}]}`,
			`{"choices":[{"delta":{"content":""}}]}`},
		{"responses", `{"type":"response.output_text.delta","delta":"半段"}`,
			`{"type":"response.function_call_arguments.delta","delta":"{"}`,
			`{"type":"response.in_progress"}`},
		{"anthropic", `{"type":"content_block_delta","index":0,"delta":{"text":"半段"}}`,
			`{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","name":"read","id":"a"}}`,
			`{"type":"ping"}`},
	} {
		for _, mode := range []string{"text", "tool", "stop"} {
			t.Run(tc.provider+"/"+mode, func(t *testing.T) {
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", "text/event-stream")
					if mode == "tool" {
						fmt.Fprintf(w, "data: %s\n\n", tc.tool)
					}
					fmt.Fprintf(w, "data: %s\n\n", tc.text)
					for {
						fmt.Fprintf(w, ": keepalive\n\ndata: %s\n\n", tc.ping)
						w.(http.Flusher).Flush()
						select {
						case <-r.Context().Done():
							return
						case <-time.After(10 * time.Millisecond):
						}
					}
				}))
				defer server.Close()
				id := t.Name() + "#1"
				timers := make(chan *time.Timer, 1)
				transport := aitransport.New(aitransport.Deps{AttachWatchdog: func(_ context.Context, _ string, timer *time.Timer, _ time.Duration) func() {
					timers <- timer
					return nil
				}})
				events := make(chan any, 8)
				chat := newTestChat(Deps{Transport: transport, Emit: func(event string, payload any) {
					if event == aitransport.EventChunk || event == aitransport.EventError || event == aitransport.EventDone {
						events <- payload
					}
				}})
				cfg := aitransport.Config{Provider: tc.provider, BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct", APIKey: "test", IdleTimeoutSec: 30}
				if err := chat.AISendChat(id, cfg, []aitransport.Message{{Role: "user", Content: "hi"}}, nil, 2); err != nil {
					t.Fatal(err)
				}
				defer chat.AIStop(id)
				next := func() any {
					select {
					case p := <-events:
						return p
					case <-time.After(3 * time.Second):
						t.Fatal("心跳不应阻止停滞超时")
						return nil
					}
				}
				if p, ok := next().(aitransport.ChunkPayload); !ok || p.Delta != "半段" {
					t.Fatalf("未收到正文：%+v", p)
				}
				if mode == "stop" {
					chat.AIStop(id)
					if p, ok := next().(aitransport.DonePayload); !ok || p.FinishReason != "stopped" {
						t.Fatalf("主动停止不应重试：%+v", p)
					}
					return
				}
				(<-timers).Reset(100 * time.Millisecond)
				p, ok := next().(aitransport.ErrorPayload)
				if !ok || !p.Retryable || p.ToolCallStarted != (mode == "tool") || !strings.Contains(p.Message, "30 秒无有效输出") {
					t.Fatalf("停滞错误不符合预期：%+v", p)
				}
			})
		}
	}
}

func TestToolStreamTerminalOwnership(t *testing.T) {
	for _, tc := range []struct{ provider, call, end string }{
		{"openai", `{"choices":[{"delta":{"tool_calls":[{"id":"a","index":0,"function":{"name":"read","arguments":"{}"}}]}}]}`, `{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}`},
		{"anthropic", `{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","name":"read","id":"a","input":{"path":"x"}}}`, `{"type":"message_stop"}`},
		{"responses", `{"type":"response.output_item.done","item":{"type":"function_call","name":"read","call_id":"a","arguments":"{}"}}`, `{"type":"response.completed"}`},
	} {
		for _, mode := range []string{"cut", "stop-before-done", "stop-in-done"} {
			t.Run(tc.provider+"/"+mode, func(t *testing.T) {
				server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Content-Type", "text/event-stream")
					fmt.Fprintf(w, "data: %s\n\n", tc.call)
					if mode != "cut" {
						fmt.Fprintf(w, "data: %s\n\n", tc.end)
					}
				}))
				defer server.Close()
				id := "tool-" + t.Name() + "#1"
				var chat *Chat
				var terminals []string
				chat = newTestChat(Deps{Emit: func(event string, payload any) {
					switch event {
					case aitransport.EventToolCall:
						if mode == "stop-before-done" {
							chat.AIStop(id)
						}
					case aitransport.EventDone:
						terminals = append(terminals, payload.(aitransport.DonePayload).FinishReason)
						if mode == "stop-in-done" {
							chat.AIStop(id)
						}
					case aitransport.EventError:
						p := payload.(aitransport.ErrorPayload)
						terminals = append(terminals, fmt.Sprintf("error:%t:%t", p.Retryable, p.ToolCallStarted))
					}
				}})
				cfg := aitransport.Config{Provider: tc.provider, BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct", APIKey: "test"}
				if err := chat.AISendChat(id, cfg, []aitransport.Message{{Role: "user", Content: "hi"}}, nil, 0); err != nil {
					t.Fatal(err)
				}
				defer chat.AIStop(id)
				deadline := time.Now().Add(5 * time.Second)
				for {
					aiStreams.Lock()
					active := aiStreams.entries[id] != nil
					aiStreams.Unlock()
					if !active {
						break
					}
					if time.Now().After(deadline) {
						t.Fatal("请求未退出")
					}
					time.Sleep(10 * time.Millisecond)
				}
				want := map[string]string{"cut": "error:true:true", "stop-before-done": "stopped", "stop-in-done": "tool"}[mode]
				if len(terminals) != 1 || terminals[0] != want {
					t.Fatalf("终态 %v，期望仅 %s", terminals, want)
				}
			})
		}
	}
}

func TestAISendChatStopCancels(t *testing.T) {
	started := make(chan struct{}, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		if flusher, ok := w.(http.Flusher); ok {
			flusher.Flush()
		}
		started <- struct{}{}
		<-r.Context().Done()
	}))
	defer server.Close()

	app := newTestChat(Deps{})
	cfg := aitransport.Config{BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct"}
	if err := app.AISendChat("stop-session#0", cfg, []aitransport.Message{{Role: "user", Content: "hi"}}, nil, 0); err != nil {
		t.Fatalf("AISendChat: %v", err)
	}
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatalf("request did not start")
	}
	app.AIStop("stop-session")

	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		aiStreams.Lock()
		active := len(aiStreams.entries)
		aiStreams.Unlock()
		if active == 0 {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatalf("stream entry did not clean up")
}

// 顾问请求不能因为 AISendChat 已返回而被当成「已停止」取消。
func TestAdvisorStreamSurvivesSendReturn(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		time.Sleep(60 * time.Millisecond)
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"第二意见\"}}]}\n\n")
		_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
	}))
	defer server.Close()

	id := aitransport.AdvisorIDPrefix + "survives-send-return"
	chunks := make(chan string, 4)
	done := make(chan aitransport.DonePayload, 1)
	errs := make(chan aitransport.ErrorPayload, 1)
	chat := newTestChat(Deps{Emit: func(event string, payload any) {
		switch event {
		case aitransport.EventChunk:
			chunks <- payload.(aitransport.ChunkPayload).Delta
		case aitransport.EventDone:
			done <- payload.(aitransport.DonePayload)
		case aitransport.EventError:
			errs <- payload.(aitransport.ErrorPayload)
		}
	}})
	cfg := aitransport.Config{Provider: "openai", BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct", APIKey: "test"}
	if err := chat.AISendChat(id, cfg, []aitransport.Message{{Role: "user", Content: "q"}}, nil, 0); err != nil {
		t.Fatal(err)
	}
	defer chat.AIStop(id)
	select {
	case p := <-done:
		if p.FinishReason == "stopped" {
			t.Fatalf("顾问请求在 AISendChat 返回后被立即取消：%+v", p)
		}
	case p := <-errs:
		t.Fatalf("顾问请求失败：%+v", p)
	case <-time.After(5 * time.Second):
		t.Fatal("顾问请求未结束")
	}
	text := ""
	collect:
	for {
		select {
		case d := <-chunks:
			text += d
		default:
			break collect
		}
	}
	if text != "第二意见" {
		t.Fatalf("顾问正文 = %q", text)
	}
}

func TestAISendChatContainsStreamPanic(t *testing.T) {
	for _, test := range []struct {
		name  string
		event string
	}{
		{name: "transport"},
		{name: "terminal event", event: aitransport.EventDone},
		{name: "timer callback", event: aitransport.EventChunk},
	} {
		t.Run(test.name, func(t *testing.T) {
			const marker = "injected stream panic"
			id := "panic-test-" + test.name + "#0"
			failureEvents := make(chan aitransport.ErrorPayload, 1)
			logged := make(chan string, 1)
			transport := aitransport.New(aitransport.Deps{AttachWatchdog: func(context.Context, string, *time.Timer, time.Duration) func() {
				if test.event == "" {
					panic(marker)
				}
				return nil
			}})
			chat := New(Deps{Transport: transport, Emit: func(event string, payload any) {
				if event == test.event {
					panic(marker)
				}
				if event == aitransport.EventError {
					failureEvents <- payload.(aitransport.ErrorPayload)
				}
			}, Logf: func(level, format string, args ...any) {
				if level == "error" {
					logged <- fmt.Sprintf(format, args...)
				}
			}})
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "text/event-stream")
				_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"chunk\"}}]}\n\n")
				w.(http.Flusher).Flush()
				if test.event == aitransport.EventChunk {
					// 不发终态，让增量由 AfterFunc 发送。主请求必须在异步 panic 后取消读取。
					<-r.Context().Done()
					return
				}
				_, _ = fmt.Fprint(w, "data: [DONE]\n\n")
			}))
			defer server.Close()
			defer chat.AIStop(id)
			cfg := aitransport.Config{BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct"}
			if err := chat.AISendChat(id, cfg, []aitransport.Message{{Role: "user", Content: "hi"}}, nil, 0); err != nil {
				t.Fatal(err)
			}
			select {
			case payload := <-failureEvents:
				if payload.Id != id || payload.Retryable || payload.Message != errStreamPanic.Error() {
					t.Fatalf("内部错误的终态不正确：%+v", payload)
				}
			case <-time.After(3 * time.Second):
				t.Fatal("panic 后未收到 ai-error")
			}
			select {
			case line := <-logged:
				if !strings.Contains(line, marker) || !strings.Contains(line, id) || !strings.Contains(line, "goroutine ") {
					t.Fatalf("日志缺少上下文或堆栈：%s", line)
				}
			default:
				t.Fatal("panic 堆栈未在终态前记录")
			}
		})
	}
}

// 流中途被网关掐断时，ai-error 必须带 retryable 标记——前端据此整轮自动重发；
// 普通接口错误（401/400 等）不得带，避免把确定性失败重试成死循环。
func TestAISendChatMarksTruncatedStreamRetryable(t *testing.T) {
	events := make(chan aitransport.ErrorPayload, 1)
	chat := newTestChat(Deps{Emit: func(event string, payload any) {
		if event != aitransport.EventError {
			return
		}
		if p, ok := payload.(aitransport.ErrorPayload); ok {
			events <- p
		}
	}})

	// chunked 流只发一个数据块就不写终止块直接断开：客户端读到 unexpected EOF
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, buf, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		_, _ = buf.WriteString("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nTransfer-Encoding: chunked\r\n\r\n")
		payload := "data: {\"choices\":[{\"delta\":{\"content\":\"半截\"}}]}\n\n"
		_, _ = fmt.Fprintf(buf, "%x\r\n%s\r\n", len(payload), payload)
		_ = buf.Flush()
	}))
	defer server.Close()

	cfg := aitransport.Config{BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct"}
	if err := chat.AISendChat("truncate-session#0", cfg, []aitransport.Message{{Role: "user", Content: "hi"}}, nil, 0); err != nil {
		t.Fatalf("AISendChat: %v", err)
	}
	select {
	case payload := <-events:
		if !payload.Retryable {
			t.Fatalf("断流错误未标记 retryable：%#v", payload)
		}
		if !strings.Contains(payload.Message, "提前断开") {
			t.Fatalf("message = %q", payload.Message)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("3 秒内未收到 ai-error")
	}
}

// 流已正常开启（HTTP 200 + SSE）但网关在流中途发 error 事件（如 502）时，
// HTTP 状态码层面的重试循环够不着，ai-error 也必须带 retryable——前端据此
// 整轮自动重发，而不是把「Streaming response failed: [502]」摆给用户手动点继续。
func TestAISendChatMarksInStreamGatewayErrorRetryable(t *testing.T) {
	events := make(chan aitransport.ErrorPayload, 1)
	chat := newTestChat(Deps{Emit: func(event string, payload any) {
		if event != aitransport.EventError {
			return
		}
		if p, ok := payload.(aitransport.ErrorPayload); ok {
			events <- p
		}
	}})

	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		flusher := w.(http.Flusher)
		_, _ = fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"半截\"}}]}\n\n")
		flusher.Flush()
		_, _ = fmt.Fprint(w, "data: {\"error\":{\"message\":\"Streaming response failed: [502] error code: 502\"}}\n\n")
		flusher.Flush()
	}))
	defer server.Close()

	cfg := aitransport.Config{BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct"}
	if err := chat.AISendChat("instream-gateway#0", cfg, []aitransport.Message{{Role: "user", Content: "hi"}}, nil, 0); err != nil {
		t.Fatalf("AISendChat: %v", err)
	}
	select {
	case payload := <-events:
		if !payload.Retryable {
			t.Fatalf("流内网关错误未标记 retryable：%#v", payload)
		}
		if !strings.Contains(payload.Message, "Streaming response failed") {
			t.Fatalf("原始错误文案丢失：%q", payload.Message)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("3 秒内未收到 ai-error")
	}
}

func TestAIHomeDir(t *testing.T) {
	want, err := os.UserHomeDir()
	if err != nil {
		t.Skipf("当前环境无法获取用户主目录: %v", err)
	}
	if got := newTestChat(Deps{}).AIHomeDir(); got != filepath.Clean(want) {
		t.Fatalf("AIHomeDir = %q，期望 %q", got, filepath.Clean(want))
	}
}

// Emit 接线后失败请求必须发出 ai-error。这是 aichat.Emit 漏注入事故的回归守卫：
// 曾因 startup 忘记注入导致 AI 流式事件（chunk/think/toolcall/done/error）全量静默丢失，
// 且 emit 的 nil 守卫把接线缺失变成无声吞事件，go test 与构建都发现不了。
// Emit 随 Deps 注入：接线是否齐全由 app_wiring / NewApp 断言，
// 这里只守「失败请求确实发出 ai-error」这条行为。
func TestAISendChatEmitsErrorToWiredHook(t *testing.T) {
	events := make(chan string, 8)
	chat := newTestChat(Deps{Emit: func(event string, payload any) { events <- event }})

	// 500 直接走「重试耗尽→失败」路径（retryMax=0 只试一次），不依赖网络拒绝时序。
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "boom", http.StatusInternalServerError)
	}))
	defer server.Close()

	cfg := aitransport.Config{BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct"}
	if err := chat.AISendChat("emit-session#0", cfg, []aitransport.Message{{Role: "user", Content: "hi"}}, nil, 0); err != nil {
		t.Fatalf("AISendChat: %v", err)
	}
	select {
	case event := <-events:
		if event != aitransport.EventError {
			t.Fatalf("event = %q，期望 %q", event, aitransport.EventError)
		}
	case <-time.After(3 * time.Second):
		t.Fatalf("失败请求 3 秒内未发出 ai-error：Emit 事件链路中断")
	}
}
