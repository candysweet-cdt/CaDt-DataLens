package aitransport

// V2 的路由身份、显式覆盖、握手与 metadata 回合提示只在内存里测试。
// 不接真实服务；强制换物理连接检查提示可用而 previous_response_id 不可复用。
import (
	"context"
	"net/http"
	"strings"
	"testing"
	"time"
)

func TestWSV2ScopeAndOverrides(t *testing.T) {
	tr := New(Deps{})
	route := func(c Config, step string) *wsRoute {
		t.Helper()
		w := wsTurn{cfg: c, id: c.WSSessionID + "#" + step, t: tr}
		r, err := w.route(t.Context(), nil, nil)
		if err != nil || r == nil {
			t.Fatal(err)
		}
		return r
	}
	c := wsTestConfig()
	goRoute := route(c, "1-1")
	for _, k := range []string{"OpenAI-Beta", "session_id", "X-Client-Request-Id", wsTurnStateHeader} {
		if goRoute.request.Header.Get(k) != "" {
			t.Fatal("OpenCode 混入 V2 头", k)
		}
	}
	for _, k := range []string{"store", "prompt_cache_key", "stream"} {
		if _, ok := goRoute.payload[k]; ok {
			t.Fatal("OpenCode 帧变化", k)
		}
	}
	c.Provider = "responses"
	c.BaseURL = "https://example.org/v1"
	c.ExtraHeaders = nil
	first := route(c, "1-1")
	id := first.request.Header.Get("session_id")
	if len(id) != 36 || strings.Contains(id, c.WSSessionID) || first.payload["prompt_cache_key"] != id || route(c, "2-1").key != first.key || route(c, "1-2").request.Header.Get("session_id") != id {
		t.Fatal("会话身份不稳定")
	}
	for _, change := range []func(*Config){func(c *Config) { c.WSProfileID = "other" }, func(c *Config) { c.WSPurpose = "subagent" }, func(c *Config) { c.WSSessionID = "another" }, func(c *Config) { c.Model = "another" }, func(c *Config) { c.BaseURL = "https://example.net/v1" }} {
		other := c
		change(&other)
		if route(other, "1-2").request.Header.Get("session_id") == id {
			t.Fatal("匿名标识跨身份复用")
		}
	}
	c.ExtraHeaders = map[string]string{"openai-beta": "custom", "SESSION_ID": "user-route", "x-client-request-id": "user-id", "x-codex-turn-state": "manual"}
	custom := route(c, "1-2")
	for k, value := range c.ExtraHeaders {
		if custom.request.Header.Get(k) != value {
			t.Fatal("覆盖自定义头", k)
		}
	}
	if _, ok := custom.payload["prompt_cache_key"]; ok {
		t.Fatal("不应把用户头复制进请求体")
	}
}

func TestWSV2SameTurnReconnect(t *testing.T) {
	for _, source := range []string{"handshake", "metadata", "invalid"} {
		t.Run(source, func(t *testing.T) {
			var dials int
			var key string
			cfg := wsTestConfig()
			cfg.BaseURL = "https://example.org/v1"
			cfg.Provider = "responses"
			cfg.ExtraHeaders = nil
			tr := New(Deps{AcquireSocket: func(req *http.Request, _ http.RoundTripper, k string, _ time.Duration, _ int64) (WSLease, *http.Response, error) {
				dials++
				if key != "" && key != k {
					t.Fatal("回合提示改变连接键")
				}
				key = k
				want := ""
				if dials == 2 && source != "invalid" {
					want = "route-hint"
				}
				if req.Header.Get(wsTurnStateHeader) != want {
					t.Fatal("重连提示范围错误", dials)
				}
				stub := &wsStub{reads: []string{wsTextEnd}}
				resp := &http.Response{StatusCode: 101, Header: make(http.Header)}
				if dials == 1 {
					switch source {
					case "handshake":
						resp.Header.Set(wsTurnStateHeader, "route-hint")
					case "metadata":
						stub.reads = append([]string{`{"type":"response.metadata","headers":{"x-codex-turn-state":"route-hint"}}`}, stub.reads...)
					case "invalid":
						stub.reads = append([]string{`{"type":"response.metadata","headers":{"x-codex-turn-state":"bad\r\nX-Other: invalid"}}`}, stub.reads...)
					}
				}
				return stub, resp, nil
			}})
			for _, step := range []string{"1-1", "1-2", "2-1"} {
				ctx, cancel := context.WithCancelCause(t.Context())
				var done DonePayload
				err := tr.StreamResponse(ctx, cancel, "main#"+step, cfg, []Message{{Role: "user", Content: "hello"}}, nil, func(e string, p any) {
					if e == EventDone {
						done = p.(DonePayload)
					}
				}, 0)
				cancel(nil)
				if err != nil || done.Transport != "ws-full" {
					t.Fatal("换连接后必须全量", step, err)
				}
			}
			if dials != 3 {
				t.Fatal(dials)
			}
		})
	}
}
