package aitransport

// 模拟网关严格记录写帧次数。没有任何测试向真实推理端点发包。
import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

type wsStub struct {
	reads     []string
	frames    []map[string]any
	state     any
	keys      []string
	kept      bool
	failWrite bool
	cancel    context.CancelCauseFunc
}

func (s *wsStub) Read(context.Context) ([]byte, error) {
	if len(s.reads) == 0 {
		if s.cancel != nil {
			s.cancel(context.Canceled)
		}
		return nil, io.EOF
	}
	data := s.reads[0]
	s.reads = s.reads[1:]
	return []byte(data), nil
}
func (s *wsStub) Write(_ context.Context, data []byte) error {
	var obj map[string]any
	if err := json.Unmarshal(data, &obj); err != nil {
		return err
	}
	s.frames = append(s.frames, obj)
	if s.failWrite {
		return io.ErrUnexpectedEOF
	}
	return nil
}
func (s *wsStub) State() any                   { return s.state }
func (s *wsStub) Reused() bool                 { return s.kept }
func (s *wsStub) Release(keep bool, state any) { s.kept = keep; s.state = state }
func (s *wsStub) acquire(req *http.Request, _ http.RoundTripper, key string, idle time.Duration, limit int64) (WSLease, *http.Response, error) {
	if req.URL.String() != openCodeGoBase+"/responses" || req.Header.Get("X-Opencode-Session") == "" || idle != 150*time.Second || limit != 32<<20 {
		panic("错误的握手")
	}
	s.keys = append(s.keys, key)
	return s, nil, nil
}
func wsTestConfig() Config {
	return Config{BaseURL: "https://opencode.ai/zen/go/v1", Provider: "openai", Proxy: "direct", Model: "deepseek-v4.1-flash", Thinking: true, PreferWebSocket: true, WSProfileID: "account-a", WSPurpose: "chat", WSSessionID: "main", ExtraHeaders: map[string]string{"x-opencode-session": "route"}}
}

const wsToolEnd = `{"type":"response.completed","response":{"id":"resp_1","output":[{"type":"function_call","call_id":"call_1","name":"lookup","arguments":"{}"}],"usage":{"input_tokens":51,"output_tokens":5}}}`
const wsTextEnd = `{"type":"response.completed","response":{"id":"resp_2","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}]}]}}`

func TestWSIncrementalToolRound(t *testing.T) {
	for _, test := range []string{"delta", "stale", "edit", "instructions", "reconnect"} {
		t.Run(test, func(t *testing.T) {
			stub := &wsStub{reads: []string{`{"type":"keepalive"}`, wsToolEnd}}
			tr := New(Deps{AcquireSocket: stub.acquire})
			cfg := wsTestConfig()
			tools := []ToolDef{{Name: "lookup", Parameters: json.RawMessage(`{"type":"object"}`)}}
			msgs := []Message{{Role: "user", Content: "hello"}}
			ctx, cancel := context.WithCancelCause(t.Context())
			defer cancel(nil)
			var toolsSent, done int
			var content string
			emit := func(event string, p any) {
				switch event {
				case EventToolCall:
					toolsSent++
					if p.(ToolCallPayload).Contract.Protocol != "responses" {
						t.Error("错误的工具契约")
					}
				case EventDone:
					done++
					if done == 1 && p.(DonePayload).Usage.PromptTokens != 51 {
						t.Error("用量未传递")
					}
				case EventChunk:
					content += p.(ChunkPayload).Delta
				}
			}
			if err := tr.StreamResponse(ctx, cancel, "main#1-1", cfg, msgs, tools, emit, 1); err != nil {
				t.Fatal(err)
			}
			if stub.frames[0]["model"] != cfg.Model || stub.frames[0]["type"] != "response.create" || stub.frames[0]["stream"] != nil || !stub.kept {
				t.Fatal(stub.frames)
			}
			msgs = append(msgs, Message{Role: "assistant", ToolCalls: []ToolCall{{Id: "call_1", Name: "lookup", Arguments: "{}"}}}, Message{Role: "tool", ToolCallId: "call_1", Content: "answer"})
			switch test {
			case "stale":
				stub.reads = append(stub.reads, `{"type":"error","code":"previous_response_not_found"}`)
			case "edit":
				msgs[0].Content = "changed"
			case "instructions":
				cfg.SystemPromptInject = "new"
			case "reconnect":
				stub.state = nil
			}
			stub.reads = append(stub.reads, `{"type":"response.output_text.delta","delta":"ok"}`, wsTextEnd)
			if err := tr.StreamResponse(ctx, cancel, "main#1-2", cfg, msgs, tools, emit, 1); err != nil {
				t.Fatal(err)
			}
			if done != 2 || content != "ok" || toolsSent != 1 || stub.keys[0] != stub.keys[1] {
				t.Fatal(done, content, toolsSent, stub.keys)
			}
			if test == "delta" || test == "stale" {
				f := stub.frames[1]
				if f["previous_response_id"] != "resp_1" || len(f["input"].([]any)) != 1 || f["tools"] != nil {
					t.Fatal(f)
				}
			}
			if test != "delta" {
				last := stub.frames[len(stub.frames)-1]
				if last["previous_response_id"] != nil || len(last["input"].([]any)) != 3 {
					t.Fatal(last)
				}
			}
			if (test == "stale") != (len(stub.frames) == 3) {
				t.Fatal(len(stub.frames))
			}
		})
	}
}

func TestWSHandshakePolicy(t *testing.T) {
	for _, code := range []int{301, 401, 403, 407, 429, 503, 426} {
		cfg := wsTestConfig()
		cfg.Model = "test-handshake"
		w := wsTurn{t: New(Deps{}), cfg: cfg}
		h := http.Header{"Retry-After": []string{"0"}}
		handled, err := w.handshakeFailure(t.Context(), &wsRoute{cooldown: "k"}, &http.Response{StatusCode: code, Header: h}, errors.New("handshake"))
		fallback := code == 503 || code == 426
		if handled == fallback || (err == nil) != fallback || w.t.wsCooldown.active("k") != fallback {
			t.Fatal(code, handled, err)
		}
		if code == 429 && NewErrorPayload("id", err).FailureCode != "rate_limit" {
			t.Fatal(err)
		}
	}
}

func TestWSThoughtHistory(t *testing.T) {
	cfg := wsTestConfig()
	cfg.Thinking = false
	turn := wsTurn{t: New(Deps{}), cfg: cfg, id: "main#1-1"}
	msgs := []Message{{Role: "system", Content: "rules"}, {Role: "user", Content: "hello"}}
	r, err := turn.route(t.Context(), msgs, nil)
	if err != nil || r == nil {
		t.Fatal(err)
	}
	var ev responsesStreamEvent
	if err := json.Unmarshal([]byte(wsToolEnd), &ev); err != nil {
		t.Fatal(err)
	}
	cp := r.checkpoint(ev, "analysis")
	msgs = append(msgs, Message{Role: "assistant", Thinking: "analysis", ToolCalls: []ToolCall{{Id: "call_1", Name: "lookup", Arguments: "{}"}}}, Message{Role: "tool", ToolCallId: "call_1", Content: "answer"})
	for _, tc := range []struct {
		thought         string
		delta, original bool
	}{{"analysis", true, false}, {"changed", false, true}, {"", false, false}} {
		msgs[2].Thinking = tc.thought
		next, err := turn.route(t.Context(), msgs, nil)
		if err != nil || next == nil {
			t.Fatal(err)
		}
		b, delta, err := next.frame(cp)
		if err != nil || delta != tc.delta || (b == nil) != tc.original {
			t.Fatal(tc, err, string(b))
		}
		if tc.delta && strings.Contains(string(b), "analysis") {
			t.Fatal("重复发送思考")
		}
	}
}

func TestWSNoBlindReplay(t *testing.T) {
	for _, tc := range []struct {
		name, frame string
		resume      bool
	}{
		{"write", "", false}, {"unknown", "", false}, {"text", `{"type":"response.output_text.delta","delta":"test"}`, true},
		{"tool", `{"type":"response.function_call_arguments.delta","delta":"{"}`, false}, {"cancel", "", false},
		{"created", `{"type":"response.created","response":{"id":"private"}}`, false},
		{"thinking", `{"type":"response.reasoning_text.delta","delta":"test"}`, false},
		{"invalid", `bad`, false}, {"subagent", `{"type":"response.output_text.delta","delta":"test"}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg := wsTestConfig()
			if tc.name == "subagent" {
				cfg.WSPurpose = "subagent"
			}
			ctx, cancel := context.WithCancelCause(t.Context())
			defer cancel(nil)
			stub := &wsStub{failWrite: tc.name == "write"}
			if tc.frame != "" {
				stub.reads = []string{tc.frame}
			}
			if tc.name == "cancel" {
				stub.cancel = cancel
			}
			tr := New(Deps{AcquireSocket: stub.acquire})
			err := tr.StreamResponse(ctx, cancel, "main#1-1", cfg, nil, nil, func(e string, _ any) {
				if e == EventToolCall || e == EventDone {
					t.Error(e)
				}
			}, 3)
			if err == nil || stub.kept || errors.Is(err, ErrStreamTruncated) != tc.resume || NewErrorPayload("test", err).NoReplay == tc.resume {
				t.Fatal(err)
			}
			turn := wsTurn{t: tr, cfg: cfg, id: "main#1-1"}
			r, routeErr := turn.route(t.Context(), nil, nil)
			if routeErr != nil || r == nil {
				t.Fatal(routeErr)
			}
			wantCooldown := tc.name == "unknown" || tc.name == "created" || tc.name == "write"
			if tr.wsCooldown.active(r.cooldown) != wantCooldown || strings.Contains(err.Error(), "手动重试将使用 HTTP") != wantCooldown {
				t.Fatal(tc.name, err)
			}
			if tc.name == "cancel" {
				if len(stub.frames) != 2 || stub.frames[1]["type"] != "response.interrupt" {
					t.Fatal(stub.frames)
				}
			} else if len(stub.frames) != 1 {
				t.Fatal(stub.frames)
			}
		})
	}
}

func TestWSDisconnectBackoff(t *testing.T) {
	var c wsCooldown
	now := time.Now()
	for _, minutes := range []int{1, 2, 4, 8, 15, 15} {
		want := time.Duration(minutes) * time.Minute
		if got := c.record("a", now, time.Minute); got != want {
			t.Fatalf("冷却 %s，预期 %s", got, want)
		}
		c.succeeded("a", now.Add(-time.Second))
		if got := c.record("a", now.Add(time.Second), time.Minute); got != want-time.Second {
			t.Fatal("并发失败不能延长当前窗口", got)
		}
		now = now.Add(want)
	}
	if c.active("b") {
		t.Fatal("不同路由不应互相影响")
	}
	c.succeeded("a", now)
	if c.record("a", now, time.Minute) != time.Minute {
		t.Fatal("成功后应重置退避")
	}
	if c.record("a", now.Add(time.Hour), time.Minute) != time.Minute {
		t.Fatal("长期未用应重置退避")
	}
}

func TestWS1013Backoff(t *testing.T) {
	var c wsCooldown
	now := time.Now()
	c.record("route", now, time.Minute)
	for _, minutes := range []int{5, 10, 15, 15} {
		want := time.Duration(minutes) * time.Minute
		if got := c.record("route", now, 5*time.Minute); got != want {
			t.Fatalf("1013 冷却 %s，预期 %s", got, want)
		}
		if got := c.record("route", now.Add(time.Second), 5*time.Minute); got != want-time.Second {
			t.Fatal("并发 1013 不得重复续期", got)
		}
		now = now.Add(want)
	}
	c.succeeded("route", now)
	if got := c.record("route", now, 5*time.Minute); got != 5*time.Minute {
		t.Fatal("成功后应重置到 5 分钟", got)
	}
}

func TestWSIdentityAndScope(t *testing.T) {
	cfg := wsTestConfig()
	tr := New(Deps{})
	route := func(c Config) *wsRoute {
		turn := wsTurn{t: tr, cfg: c, id: c.WSSessionID + "#1-1"}
		r, err := turn.route(t.Context(), nil, nil)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	key := route(cfg).key
	for _, change := range []func(*Config){func(c *Config) { c.WSSessionID = "new" }, func(c *Config) { c.WSProfileID = "b" }, func(c *Config) { c.APIKey = "test" }, func(c *Config) { c.Model = "other" }, func(c *Config) { c.Proxy = "http://localhost:1234" }, func(c *Config) { c.WSPurpose = "subagent" }} {
		c := cfg
		change(&c)
		if route(c).key == key {
			t.Fatal("连接未隔离")
		}
	}
	for _, change := range []func(*Config){func(c *Config) { c.PreferWebSocket = false }, func(c *Config) { c.PredictNext = true }, func(c *Config) { c.WSPurpose = "compact" }, func(c *Config) { c.BoundRoute = true }, func(c *Config) { c.FullURL = true }, func(c *Config) { c.BaseURL = "http://example.org" }, func(c *Config) { c.ExtraBody = map[string]any{"previous_response_id": "bad"} }} {
		c := cfg
		change(&c)
		if route(c) != nil {
			t.Fatal("不兼容请求进入 WS")
		}
	}
	cfg.Provider = "responses"
	cfg.BaseURL = "https://example.org/custom/endpoint"
	cfg.FullURL = true
	if r := route(cfg); r.openCode || r.request.URL.String() != cfg.BaseURL {
		t.Fatal("更改自定义完整端点")
	}
}

func TestWSDisabledAndHandshakeFallback(t *testing.T) {
	var attempts, posts atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		posts.Add(1)
		b, _ := io.ReadAll(r.Body)
		if r.Method != "POST" || r.URL.Path != "/responses" || strings.Contains(string(b), "wsProfileId") {
			t.Error("HTTP 语义变化")
		}
		w.Header().Set("Content-Type", "text/event-stream")
		io.WriteString(w, "data: "+wsTextEnd+"\n\n")
	}))
	defer server.Close()
	tr := New(Deps{AcquireSocket: func(*http.Request, http.RoundTripper, string, time.Duration, int64) (WSLease, *http.Response, error) {
		attempts.Add(1)
		return nil, &http.Response{StatusCode: 426}, errors.New("unsupported")
	}})
	tr.chatHTTP = server.Client().Transport.(*http.Transport)
	cfg := wsTestConfig()
	cfg.Provider = "responses"
	cfg.BaseURL = server.URL
	for i, on := range []bool{false, true, true, false} {
		cfg.PreferWebSocket = on
		ctx, cancel := context.WithTimeout(t.Context(), 2*time.Second)
		err := tr.StreamResponse(ctx, func(error) { cancel() }, "main#1-1", cfg, nil, nil, func(string, any) {}, 0)
		cancel()
		if err != nil || posts.Load() != int32(i+1) || attempts.Load() != int32(min(i, 1)) {
			t.Fatal(i, err, attempts.Load(), posts.Load())
		}
	}
}
