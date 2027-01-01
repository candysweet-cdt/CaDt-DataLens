// dial.go：远端强制加密，明文仅限本机回环。调用方提供 HTTP transport。
// 独立读循环持续处理控制帧；数据帧有界排队，连接结束时先交付已经读到的终帧。
package wsconn

import (
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
)

type socket struct {
	raw    *websocket.Conn
	ctx    context.Context
	cancel context.CancelFunc
	frames chan []byte
	// 仅由读循环写；租约在 frames 关闭且排空之后读取，通道关闭提供同步。
	readErr error
	once    sync.Once
}

func dial(ctx context.Context, req *http.Request, transport http.RoundTripper, maxFrame int64) (*socket, *http.Response, error) {
	if req.URL.User != nil || transport == nil || req.URL.Hostname() == "" {
		return nil, nil, errors.New("无效的 WebSocket 握手地址或传输策略")
	}
	if req.URL.Scheme != "https" {
		host := req.URL.Hostname()
		rt, ok := transport.(*http.Transport)
		if req.URL.Scheme != "http" || !ok || (!strings.EqualFold(host, "localhost") && !net.ParseIP(host).IsLoopback()) {
			return nil, nil, errors.New("明文 WebSocket 仅限本机回环地址")
		}
		// localhost 仍保留原 Host，但实际拨号只使用回环 IP，避免 DNS 或代理改变目的地。
		if rt.Proxy != nil {
			if proxy, err := rt.Proxy(req); err != nil || proxy != nil {
				return nil, nil, errors.New("本机明文 WebSocket 不经代理")
			}
		}
		local := rt.Clone()
		local.Proxy = nil
		local.DialContext = loopbackDial
		transport = local
	}
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	raw, resp, err := websocket.Dial(ctx, req.URL.String(), &websocket.DialOptions{HTTPClient: client, HTTPHeader: req.Header})
	if err != nil {
		return nil, resp, err
	}
	raw.SetReadLimit(maxFrame)
	life, stop := context.WithCancel(context.Background())
	return &socket{raw: raw, ctx: life, cancel: stop, frames: make(chan []byte, 1)}, resp, nil
}

func loopbackDial(ctx context.Context, network, addr string) (net.Conn, error) {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return nil, err
	}
	d := net.Dialer{}
	if strings.EqualFold(host, "localhost") {
		conn, err := d.DialContext(ctx, network, net.JoinHostPort("127.0.0.1", port))
		if err == nil || ctx.Err() != nil {
			return conn, err
		}
		host = "::1"
	}
	if !net.ParseIP(host).IsLoopback() {
		return nil, errors.New("非回环地址")
	}
	return d.DialContext(ctx, network, net.JoinHostPort(host, port))
}

func (c *socket) stop() { c.once.Do(func() { c.cancel(); _ = c.raw.CloseNow() }) }

// 对端的关闭理由和底层错误文本可能包含地址、请求内容或凭据。只向租用方传分类和关闭码。
// 无关闭帧时 code=0，不能将 EOF 当成服务端发来的 1006。
type socketFault struct {
	kind  string
	code  int
	class string // 只保留精确命中的类别，绝不保留原文
}

func (e *socketFault) Error() string                   { return "WebSocket: " + e.kind }
func (e *socketFault) SocketDiagnostic() (string, int) { return e.kind, e.code }
func (e *socketFault) SocketCloseClass() string        { return e.class }

func socketCloseClass(reason string) string {
	switch strings.ToLower(strings.TrimSpace(reason)) {
	case "no available account":
		return "no_available_account"
	case "upstream websocket connect timeout":
		return "upstream_connect_timeout"
	default:
		return "unknown"
	}
}

func socketFailure(err error) error {
	if err == nil {
		return nil
	}
	var closeErr websocket.CloseError
	if errors.As(err, &closeErr) {
		fault := &socketFault{kind: "peer_close", code: int(closeErr.Code)}
		if closeErr.Code == websocket.StatusTryAgainLater {
			fault.class = socketCloseClass(closeErr.Reason)
		}
		return fault
	}
	var ne net.Error
	kind := "io_error"
	switch {
	case errors.Is(err, websocket.ErrMessageTooBig):
		kind = "frame_too_large"
	case errors.Is(err, context.Canceled):
		kind = "canceled"
	case errors.Is(err, context.DeadlineExceeded), errors.As(err, &ne) && ne.Timeout():
		kind = "timeout"
	case errors.Is(err, io.ErrUnexpectedEOF):
		kind = "unexpected_eof"
	case errors.Is(err, io.EOF):
		kind = "eof"
	case errors.Is(err, net.ErrClosed), errors.Is(err, io.ErrClosedPipe):
		kind = "closed"
	case ne != nil:
		kind = "network_error"
	}
	return &socketFault{kind: kind}
}

func (c *socket) readLoop() {
	defer close(c.frames)
	for {
		kind, b, err := c.raw.Read(c.ctx)
		if err != nil {
			c.readErr = socketFailure(err)
			return
		}
		if kind != websocket.MessageText {
			c.readErr = &socketFault{kind: "binary_frame"}
			return
		}
		select {
		case c.frames <- b:
		case <-c.ctx.Done():
			return
		}
	}
}
