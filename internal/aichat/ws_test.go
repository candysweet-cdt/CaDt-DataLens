package aichat

// 真实 TLS 模拟网关：从 AISendChat 到 WS 读帧，半个工具调用后断开必须只报错一次。
import (
	"datalens/internal/aitransport"
	"datalens/internal/wsconn"
	"github.com/coder/websocket"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"
)

func TestWSInterruptedToolNoReplay(t *testing.T) {
	var writes atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			t.Error(err)
			return
		}
		defer c.CloseNow()
		if _, _, err = c.Read(r.Context()); err != nil {
			t.Error(err)
			return
		}
		writes.Add(1)
		if err = c.Write(r.Context(), websocket.MessageText, []byte(`{"type":"response.function_call_arguments.delta","delta":"{"}`)); err != nil {
			t.Error(err)
		}
	}))
	defer server.Close()
	pool := wsconn.NewSocketPool(1)
	defer pool.Close()
	tr := aitransport.New(aitransport.Deps{AcquireSocket: func(req *http.Request, _ http.RoundTripper, key string, idle time.Duration, n int64) (aitransport.WSLease, *http.Response, error) {
		return pool.Acquire(req, server.Client().Transport, key, idle, n)
	}})
	events := make(chan aitransport.ErrorPayload, 2)
	chat := newTestChat(Deps{Transport: tr, Emit: func(e string, p any) {
		if e != aitransport.EventError {
			t.Errorf("意外事件 %s", e)
			return
		}
		events <- p.(aitransport.ErrorPayload)
	}})
	cfg := aitransport.Config{Provider: "responses", BaseURL: server.URL, Proxy: "direct", Model: "test", PreferWebSocket: true, WSPurpose: "chat", WSProfileID: "test", WSSessionID: "ws-chat"}
	if err := chat.AISendChat("ws-chat#1-1", cfg, []aitransport.Message{{Role: "user", Content: "hi"}}, nil, 3); err != nil {
		t.Fatal(err)
	}
	select {
	case p := <-events:
		if !p.NoReplay || p.Retryable || !p.ToolCallStarted || p.FailureKind != "fatal" || writes.Load() != 1 {
			t.Fatal(p, writes.Load())
		}
	case <-time.After(5 * time.Second):
		t.Fatal("未收到终态")
	}
}
