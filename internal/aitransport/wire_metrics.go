package aitransport

// wire_metrics.go：按实际成功的请求记录连接来源和上行业务字节数。
// 连接信息来自 HTTP GotConn 或当前 WS 租约，不能按账号偏好或响应码推断。
import (
	"net/http"
	"net/http/httptrace"
	"sync/atomic"
)

type wireMetrics struct {
	transport, reuse string
	bytes            int64
}

func reuseLabel(reused bool) string {
	if reused {
		return "reused"
	}
	return "new"
}

func wsMetrics(delta, reused bool, n int) wireMetrics {
	mode := "ws-full"
	if delta {
		mode = "ws-delta"
	}
	return wireMetrics{mode, reuseLabel(reused), int64(n)}
}

func traceHTTP(req *http.Request) (*http.Request, func(*http.Response) wireMetrics) {
	var reuse atomic.Pointer[string]
	trace := &httptrace.ClientTrace{GotConn: func(info httptrace.GotConnInfo) {
		label := reuseLabel(info.Reused)
		reuse.Store(&label)
	}}
	return req.WithContext(httptrace.WithClientTrace(req.Context(), trace)), func(resp *http.Response) wireMetrics {
		m := wireMetrics{transport: "http"}
		if label := reuse.Load(); label != nil {
			m.reuse = *label
		}
		if resp.Request != nil && resp.Request.ContentLength > 0 {
			m.bytes = resp.Request.ContentLength
		}
		return m
	}
}
