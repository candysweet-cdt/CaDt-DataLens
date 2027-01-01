package wsconn

// 在本机 TLS 回环上验证真实握手、独占租约、代次和回收，不访问用户配置。
import (
	"context"
	"errors"
	"github.com/coder/websocket"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func echoPool(t *testing.T) (*SocketPool, *http.Request, http.RoundTripper) {
	t.Helper()
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		c, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		defer c.CloseNow()
		for {
			kind, b, e := c.Read(r.Context())
			if e != nil || c.Write(r.Context(), kind, b) != nil {
				return
			}
		}
	}))
	t.Cleanup(server.Close)
	p := NewSocketPool(1)
	t.Cleanup(p.Close)
	req, _ := http.NewRequestWithContext(t.Context(), "GET", server.URL, nil)
	return p, req, server.Client().Transport
}
func TestSocketExclusiveLease(t *testing.T) {
	p, req, rt := echoPool(t)
	ctx, cancel := context.WithTimeout(t.Context(), 3*time.Second)
	defer cancel()
	a, _, err := p.Acquire(req, rt, "chat/1", time.Minute, 512)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err = p.Acquire(req, rt, "chat/2", time.Minute, 512); err == nil {
		t.Fatal("抢占了使用中的连接")
	}
	wait, stop := context.WithTimeout(ctx, 20*time.Millisecond)
	defer stop()
	if _, _, err = p.Acquire(req.WithContext(wait), rt, "chat/1", time.Minute, 512); !errors.Is(err, context.DeadlineExceeded) {
		t.Fatal(err)
	}
	a.Release(true, 42)
	b, _, err := p.Acquire(req, rt, "chat/1", time.Minute, 512)
	if err != nil || !b.Reused() || b.State() != 42 {
		t.Fatal("丢失同连接状态", err)
	}
	p.expire(a.s, a.epoch)
	a.Release(false, nil)
	if !errors.Is(a.Write(ctx, nil), io.ErrClosedPipe) {
		t.Fatal("旧租约仍能写")
	}
	if err = b.Write(ctx, []byte("测试")); err != nil {
		t.Fatal(err)
	}
	if data, err := b.Read(ctx); err != nil || string(data) != "测试" {
		t.Fatal(err, string(data))
	}
	b.Release(true, 43)
	c, _, err := p.Acquire(req, rt, "other/1", time.Minute, 512)
	if err != nil || c.Reused() || c.State() != nil {
		t.Fatal(err)
	}
	c.Release(true, nil)
	p.expire(c.s, c.epoch)
	d, _, err := p.Acquire(req, rt, "other/1", time.Minute, 2)
	if err != nil || d.Reused() {
		t.Fatal(err)
	}
	if err = d.Write(ctx, []byte("large")); err != nil {
		t.Fatal(err)
	}
	if _, err = d.Read(ctx); err == nil || err.Error() != "WebSocket: frame_too_large" {
		t.Fatal("超大帧未保留诊断", err)
	}
	d.Release(false, nil)
	p.Close()
	p.Close()
	if _, _, err = p.Acquire(req, rt, "new", time.Minute, 512); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestSocketIdleAndShutdown(t *testing.T) {
	p, req, rt := echoPool(t)
	l, _, err := p.Acquire(req, rt, "idle", 20*time.Millisecond, 256)
	if err != nil {
		t.Fatal(err)
	}
	l.Release(true, nil)
	select {
	case <-l.s.conn.ctx.Done():
	case <-time.After(2 * time.Second):
		t.Fatal("闲置连接没有释放")
	}
	l, _, err = p.Acquire(req, rt, "idle", time.Minute, 256)
	if err != nil || l.Reused() {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { _, e := l.Read(t.Context()); done <- e }()
	p.Close()
	select {
	case err = <-done:
		if err == nil {
			t.Fatal("读取未取消")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("停机未释放读循环")
	}
}
