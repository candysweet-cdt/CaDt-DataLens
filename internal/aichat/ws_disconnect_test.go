package aichat

// 网关已收到业务帧但没有生成输出时，不在同一请求内重放。
// 仅下一次独立发送改走 HTTP，并检查日志不含对端控制的文本。
import (
	"context"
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

func TestWSDisconnectManualRetry(t *testing.T) {
	for _, tc := range []struct{ mode, reason, closeText, class, message string }{
		{"busy", "reason=peer_close closeCode=1013", "no available account private-close-reason", "unknown", "服务端暂时无法处理 WebSocket 请求"},
		{"account", "reason=peer_close closeCode=1013", "no available account", "no_available_account", "网关没有可用的 WebSocket 上游账号"},
		{"timeout", "reason=peer_close closeCode=1013", "Upstream WebSocket connect timeout", "upstream_connect_timeout", "网关连接上游 WebSocket 超时"},
		{"close", "reason=peer_close closeCode=1011", "", "none", ""},
		{"binary", "reason=binary_frame closeCode=0", "", "none", ""},
	} {
		t.Run(tc.mode, func(t *testing.T) {
			var frames, posts atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method == http.MethodPost {
					posts.Add(1)
					if r.URL.Path != "/v1/responses" {
						t.Error("未走原来的 Responses 路径")
					}
					w.Header().Set("Content-Type", "text/event-stream")
					io.WriteString(w, "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\",\"output\":[{\"type\":\"message\",\"content\":[{\"type\":\"output_text\",\"text\":\"ok\"}]}]}}\n\n")
					return
				}
				conn, err := websocket.Accept(w, r, nil)
				if err != nil {
					t.Error(err)
					return
				}
				defer conn.CloseNow()
				if _, _, err = conn.Read(r.Context()); err != nil {
					t.Error(err)
					return
				}
				frames.Add(1)
				if tc.closeText != "" {
					_ = conn.Close(websocket.StatusTryAgainLater, tc.closeText)
					return
				}
				if err = conn.Write(r.Context(), websocket.MessageText, []byte(`{"type":"response.created","response":{"id":"private-id"}}`)); err != nil {
					t.Error(err)
					return
				}
				if tc.mode == "binary" {
					_ = conn.Write(r.Context(), websocket.MessageBinary, []byte("private-body"))
					return
				}
				_ = conn.Close(websocket.StatusInternalError, "private-close-reason")
			}))
			defer server.Close()
			pool := wsconn.NewSocketPool(2)
			defer pool.Close()
			var logs strings.Builder
			tr := aitransport.New(aitransport.Deps{Logf: func(_, format string, args ...any) { fmt.Fprintf(&logs, format, args...) }, AcquireSocket: func(req *http.Request, rt http.RoundTripper, key string, idle time.Duration, n int64) (aitransport.WSLease, *http.Response, error) {
				return pool.Acquire(req, rt, key, idle, n)
			}})
			cfg := aitransport.Config{Provider: "responses", BaseURL: server.URL + "/v1", Proxy: "direct", Model: "test", PreferWebSocket: true, WSPurpose: "chat", WSProfileID: "client", WSSessionID: "scope"}
			send := func(id string) (aitransport.DonePayload, error) {
				ctx, stop := context.WithTimeout(t.Context(), 5*time.Second)
				defer stop()
				ctx, cancel := context.WithCancelCause(ctx)
				defer cancel(nil)
				var done aitransport.DonePayload
				err := tr.StreamResponse(ctx, cancel, id, cfg, []aitransport.Message{{Role: "user", Content: "private-prompt"}}, nil, func(e string, p any) {
					if e == aitransport.EventDone {
						done = p.(aitransport.DonePayload)
					}
				}, 3)
				return done, err
			}
			done, err := send("scope#1-1")
			if err == nil || !aitransport.NewErrorPayload("id", err).NoReplay || done.Id != "" || frames.Load() != 1 || posts.Load() != 0 {
				t.Fatal("不可自动重放", done, err)
			}
			created, cooldown := "created=true", "cooldown=1m0s"
			if !strings.Contains(logs.String(), "closeClass="+tc.class) || !strings.Contains(err.Error(), tc.message) {
				t.Fatal("关闭原因未正确分类", tc.mode, err)
			}
			if tc.closeText != "" {
				created, cooldown = "created=false", "cooldown=5m0s"
				if strings.Contains(logs.String()+err.Error(), tc.closeText) {
					t.Fatal("关闭理由原文泄漏")
				}
				if !strings.Contains(err.Error(), "1013") || !strings.Contains(err.Error(), "5 分钟内手动重试将使用 HTTP") {
					t.Fatal("1013 提示未说明冷却时间和重试方式", err)
				}
			}
			for _, want := range []string{"phase=read", tc.reason, created + " thinking=false text=false tool=false", cooldown} {
				if !strings.Contains(logs.String(), want) {
					t.Fatal(want, logs.String())
				}
			}
			if strings.Contains(logs.String()+err.Error(), "private-") {
				t.Fatal("对端提供的内容进入诊断")
			}
			done, err = send("scope#2-1")
			if err != nil || done.Transport != "http" || posts.Load() != 1 || frames.Load() != 1 {
				t.Fatal("手动重试应使用 HTTP", done, err)
			}
			cfg.WSProfileID = "other"
			if _, err = send("scope#3-1"); err == nil || frames.Load() != 2 || posts.Load() != 1 {
				t.Fatal("不应影响其他账号", err)
			}
		})
	}
}
