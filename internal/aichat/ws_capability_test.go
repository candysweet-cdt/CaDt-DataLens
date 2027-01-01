package aichat

// 本机真实回环网关：覆盖非 OpenCode 的 Chat 转换、同连接增量、能力降级与日志指标。
// 直接记录网关读到的字节数，不能用同一段客户端计算逻辑充当对照。
import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"datalens/internal/aitransport"
	"datalens/internal/wsconn"
	"github.com/coder/websocket"
)

func TestWSLocalCapabilityAndMetrics(t *testing.T) {
	for _, mode := range []string{"incremental", "full-only", "http-only", "refuse-after-start", "no-retry"} {
		t.Run(mode, func(t *testing.T) {
			var dials, writes, posts atomic.Int32
			observed := make(chan int, 10)
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == "POST" {
					if r.Header.Get("OpenAI-Beta") != "" || r.Header.Get("session_id") != "" || r.Header.Get("X-Client-Request-Id") != "" || r.Header.Get("X-Codex-Turn-State") != "" {
						t.Error("HTTP 混入 WS 头")
					}
					if mode != "http-only" || r.URL.Path != "/v1/chat/completions" {
						t.Errorf("意外 HTTP 请求 %s", r.URL.Path)
					}
					b, _ := io.ReadAll(r.Body)
					observed <- len(b)
					posts.Add(1)
					if !strings.Contains(string(b), `"messages":`) {
						t.Error("未恢复原协议")
					}
					w.Header().Set("Content-Type", "text/event-stream")
					fmt.Fprint(w, "data: {\"choices\":[{\"delta\":{\"content\":\"ok\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
					return
				}
				dials.Add(1)
				session := r.Header.Get("session_id")
				if session == "" || session == "scope" || r.Header.Get("X-Client-Request-Id") != session || r.Header.Get("OpenAI-Beta") != "responses_websockets=2026-02-06" {
					t.Error("V2 握手头缺失或会话未匿名化")
				}
				if r.URL.Path != "/v1/responses" {
					t.Error(r.URL.Path)
				}
				c, err := websocket.Accept(w, r, nil)
				if err != nil {
					t.Error(err)
					return
				}
				defer c.CloseNow()
				for {
					_, b, err := c.Read(r.Context())
					if err != nil {
						return
					}
					n := writes.Add(1)
					var req struct {
						Input        []json.RawMessage `json:"input"`
						Previous     string            `json:"previous_response_id"`
						Model        string            `json:"model"`
						Instructions string            `json:"instructions"`
					}
					if json.Unmarshal(b, &req) != nil || req.Model != "model" || req.Instructions != "rule" {
						t.Error("模型或指令丢失")
					}
					var frame map[string]any
					if json.Unmarshal(b, &frame) != nil || frame["type"] != "response.create" || frame["store"] != false || frame["prompt_cache_key"] != session || frame["stream"] != nil || frame["generate"] != nil || frame["tools"] == nil {
						t.Error("全量或增量帧未按 V2 投影")
					}
					delta := req.Previous != ""
					if delta && (len(req.Input) != 1 || req.Previous != fmt.Sprintf("resp_%d", n-1)) {
						t.Error("增量未对齐", string(b))
					}
					var reply string
					switch {
					case mode == "http-only":
						reply = `{"type":"error","code":"responses_not_supported","status":400}`
					case mode == "refuse-after-start":
						if c.Write(r.Context(), websocket.MessageText, []byte(`{"type":"response.created","response":{"id":"r"}}`)) != nil {
							return
						}
						reply = `{"type":"error","code":"responses_not_supported","status":400}`
					case delta && (mode == "full-only" || mode == "no-retry"):
						if n != 2 {
							t.Error("未缓存不支持增量的判断")
						}
						reply = `{"type":"error","error":{"param":"previous_response_id","code":"unsupported_parameter"},"status":400}`
					default:
						if mode == "full-only" && n >= 3 && len(req.Input) != int(n*2-3) {
							t.Error("全量历史不完整", len(req.Input))
						}
						observed <- len(b)
						reply = fmt.Sprintf(`{"type":"response.completed","response":{"id":"resp_%d","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"ok"}]}]}}`, n)
					}
					if c.Write(r.Context(), websocket.MessageText, []byte(reply)) != nil {
						return
					}
				}
			}))
			defer server.Close()
			pool := wsconn.NewSocketPool(2)
			defer pool.Close()
			tr := aitransport.New(aitransport.Deps{AcquireSocket: func(req *http.Request, rt http.RoundTripper, key string, idle time.Duration, n int64) (aitransport.WSLease, *http.Response, error) {
				return pool.Acquire(req, rt, key, idle, n)
			}})
			cfg := aitransport.Config{Provider: "openai", BaseURL: server.URL + "/v1", Proxy: "direct", Model: "model", PreferWebSocket: true, WSPurpose: "chat", WSProfileID: "client", WSSessionID: "scope"}
			history := []aitransport.Message{{Role: "system", Content: "rule"}}
			for round := 1; round <= 3; round++ {
				history = append(history, aitransport.Message{Role: "user", Content: "中文提问"})
				var got aitransport.DonePayload
				var done int
				ctx, stop := context.WithTimeout(t.Context(), 3*time.Second)
				ctx, cancel := context.WithCancelCause(ctx)
				retries := 2
				if mode == "no-retry" {
					retries = 0
				}
				err := tr.StreamResponse(ctx, cancel, fmt.Sprintf("scope#%d-1", round), cfg, history, nil, func(e string, p any) {
					if e == aitransport.EventDone {
						done++
						got = p.(aitransport.DonePayload)
					}
				}, retries)
				cancel(nil)
				stop()
				if mode == "refuse-after-start" || mode == "no-retry" && round == 2 {
					if err == nil || posts.Load() != 0 || writes.Load() != int32(round) || done != 0 {
						t.Fatal("拒绝后错误重放", err)
					}
					if mode == "refuse-after-start" && !aitransport.NewErrorPayload("id", err).NoReplay {
						t.Fatal("已受理的请求不得重放")
					}
					return
				}
				if err != nil || done != 1 {
					t.Fatal(round, err, done)
				}
				expect, conn := "ws-full", "new"
				if round > 1 {
					conn = "reused"
					if mode == "incremental" {
						expect = "ws-delta"
					}
				}
				if mode == "http-only" {
					expect = "http"
				}
				select {
				case size := <-observed:
					if got.SentBytes != int64(size) || got.Transport != expect || got.ConnectionReuse != conn {
						t.Fatalf("第%d轮 %s/%s/%d，实际 %+v", round, expect, conn, size, got)
					}
				default:
					t.Fatal("模拟网关没有读到业务帧")
				}
				history = append(history, aitransport.Message{Role: "assistant", Content: "ok"})
			}
			if dials.Load() != 1 || mode == "http-only" && (posts.Load() != 3 || writes.Load() != 1) || mode == "full-only" && writes.Load() != 4 || mode == "incremental" && writes.Load() != 3 {
				t.Fatal(dials.Load(), posts.Load(), writes.Load())
			}
		})
	}
}
