package aitransport

// 区分发送阶段的 HTTP 退避与 SSE 断流后的前端恢复。
// 全部请求由本地测试服务器响应，覆盖三种协议及系统错误包装。
import (
	"context"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime"
	"sync/atomic"
	"syscall"
	"testing"
)

func TestNetworkRetryHTTP408(t *testing.T) {
	for _, budget := range []int{0, 1} {
		var sent atomic.Int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if sent.Add(1) == 1 {
				w.Header().Set("Retry-After", "0")
				w.WriteHeader(http.StatusRequestTimeout)
				return
			}
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, "data: [DONE]\n\n")
		}))
		cfg := Config{BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct"}
		events, err := runAIStreamForTestRetry(cfg, []Message{{Role: "user", Content: "hi"}}, nil, budget)
		server.Close()
		if int(sent.Load()) != 1+budget || len(aiEventsNamed(events, EventRetry)) != budget || (err == nil) != (budget == 1) {
			t.Fatalf("budget=%d sent=%d events=%v err=%v", budget, sent.Load(), events, err)
		}
	}
}

func TestNetworkRetryDisconnects(t *testing.T) {
	for _, raw := range []error{
		net.ErrClosed,
		errors.New("http2: server sent GOAWAY and closed the connection; LastStreamID=1, ErrCode=NO_ERROR"),
		errors.New("http2: client connection lost"),
		errors.New("stream error: stream ID 3; INTERNAL_ERROR; received from peer"),
		errors.New("stream error: stream ID 1; REFUSED_STREAM"),
		errors.New("stream error: stream ID 9; CANCEL; received from peer"),
		errors.New("wsarecv: An established connection was aborted by the software in your host machine."),
		errors.New("wsarecv: The specified network name is no longer available."),
		errors.New("proxy: read ECONNRESET"),
		errors.New("request to upstream failed: socket hang up"),
		errors.New("upstream connect error or disconnect/reset before headers"),
		errors.New("read tcp 192.0.2.1:123->192.0.2.2:443: EOF"),
		errors.New("write tcp 192.0.2.1:123->192.0.2.2:443: i/o timeout"),
	} {
		err := aiStreamErrorText(&InterruptedToolError{raw})
		var partial *InterruptedToolError
		if !errors.Is(err, ErrStreamTruncated) || !errors.As(err, &partial) {
			t.Errorf("丢失断流或工具标记：%v", err)
		}
	}
	for _, raw := range []error{
		fmt.Errorf("http2: client connection lost: %w", context.Canceled),
		errors.New("stream error: stream ID 1; PROTOCOL_ERROR"),
		errors.New("invalid parameter: my_econnreset_setting"),
		errors.New("HTTP 5000"), errors.New("invalid status: 400"), errors.New("invalid timeout"),
	} {
		if aiStreamErrorText(raw) != raw {
			t.Errorf("误重试 %v", raw)
		}
	}
}

func TestNetworkRetryWindows(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Winsock")
	}
	for _, n := range []syscall.Errno{64, 121, 1231, 1232, 1236, 10050, 10051, 10052, 10053, 10054, 10057, 10060, 10064, 10065, 10101} {
		raw := &net.OpError{Op: "read", Net: "tcp", Err: os.NewSyscallError("wsarecv", n)}
		if !errors.Is(aiStreamErrorText(raw), ErrStreamTruncated) {
			t.Errorf("漏判 Windows 错误 %d", n)
		}
		reason, retry := aiRequestErrorReason(raw)
		if !retry || reason == "网络错误" {
			t.Errorf("发包错误未归类 %d: %s", n, reason)
		}
	}
}

func TestNetworkRetryProtocolErrors(t *testing.T) {
	for _, tc := range []struct {
		provider, data string
		retry          bool
	}{
		{"openai", `{"error":{"code":503,"message":"busy"}}`, true},
		{"openai", `{"error":{"type":"server_error","message":"busy"}}`, true},
		{"openai", `{"error":{"type":"invalid_request_error","message":"expected HTTP 500"}}`, false},
		{"openai", `{"error":{"code":"insufficient_quota","type":"server_error","message":"quota"}}`, false},
		{"anthropic", `{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}`, true},
		{"anthropic", `{"type":"error","error":{"type":"authentication_error","message":"Bad credentials"}}`, false},
		{"responses", `{"type":"error","code":"server_error","message":"busy"}`, true},
		{"responses", `{"type":"error","code":"ECONNRESET","message":"lost"}`, true},
		{"responses", `{"type":"response.cancelled","response":{"error":{"code":"server_error","message":"read ECONNRESET"}}}`, false},
		{"responses", `{"type":"response.failed","response":{"error":{"code":"gateway_timeout"}}}`, true},
		{"responses", `{"type":"error","message":"HTTP/2 408 Request Timeout"}`, true},
		{"responses", `{"type":"error","message":"Upstream request failed"}`, true},
		{"responses", `{"type":"error","message":"Upstream request failed: invalid API key"}`, false},
		{"responses", `{"type":"error","code":"invalid_api_key","message":"Upstream request failed"}`, false},
		{"responses", `{"type":"error","code":"context_length_exceeded","message":"status code: 502"}`, false},
	} {
		t.Run(tc.provider, func(t *testing.T) {
			var sent atomic.Int32
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				sent.Add(1)
				w.Header().Set("Content-Type", "text/event-stream")
				fmt.Fprintf(w, "data: %s\n\n", tc.data)
			}))
			defer server.Close()
			cfg := Config{Provider: tc.provider, BaseURL: server.URL + "/v1", Model: "m", Proxy: "direct"}
			events, err := runAIStreamForTestRetry(cfg, []Message{{Role: "user", Content: "hi"}}, nil, 2)
			if err == nil || errors.Is(err, ErrStreamUpstreamError) != tc.retry || errors.Is(err, ErrStreamTruncated) ||
				sent.Load() != 1 || len(aiEventsNamed(events, EventDone)) != 0 {
				t.Fatalf("SSE 恢复归属错误：%s sent=%d err=%v", tc.data, sent.Load(), err)
			}
		})
	}
}
