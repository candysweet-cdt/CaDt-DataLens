package peerchat

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"datalens/internal/aichat"
	"datalens/internal/aitransport"
)

// 故意用完全相同的逻辑标识，验证停止某个群回复不会走单聊的前缀取消路径。
// httptest 只监听本进程的回环地址，无外部模型、私有配置或真实会话。
func TestPeerStopDoesNotStopSingleChat(t *testing.T) {
	begun := make(chan struct{})
	roomHub, r := fresh(t, fake(func(ctx context.Context, p Prompt, d func(string) error) error {
		close(begun)
		<-ctx.Done()
		return ctx.Err()
	}))
	_, err := roomHub.PeerSend(Send{Room: r.ID, ClientID: "one", Text: "hello", Mode: "auto"})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-begun:
	case <-time.After(3 * time.Second):
		t.Fatal("room did not start")
	}
	id := get(t, roomHub, r, 0).Messages[1].ID
	started := make(chan struct{}, 1)
	stopped := make(chan struct{}, 1)
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		w.WriteHeader(http.StatusOK)
		w.(http.Flusher).Flush()
		started <- struct{}{}
		<-req.Context().Done()
		stopped <- struct{}{}
	}))
	defer server.Close()
	single := aichat.New(aichat.Deps{Transport: aitransport.New(aitransport.Deps{})})
	defer single.AIStop(id)
	cfg := aitransport.Config{BaseURL: server.URL + "/v1", Model: "simulated", Proxy: "direct"}
	if err = single.AISendChat(id+"#0", cfg, []aitransport.Message{{Role: "user", Content: "test"}}, nil, 0); err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("single chat did not start")
	}
	if err = roomHub.PeerStop(r.ID, id); err != nil {
		t.Fatal(err)
	}
	if get(t, roomHub, r, 0).Messages[1].Status != "cancelled" {
		t.Fatal("room not stopped")
	}
	select {
	case <-stopped:
		t.Fatal("unrelated single chat was stopped")
	case <-time.After(100 * time.Millisecond):
	}
	single.AIStop(id)
	select {
	case <-stopped:
	case <-time.After(3 * time.Second):
		t.Fatal("single cancellation lost")
	}
}
