//go:build windows

package browser

// 隐藏浏览器导航失败的错误文案：HTTP 4xx/5xx 的主文档响应在 WebView2 里报成
// IsSuccess=false + WebErrorStatus=0（UNKNOWN），必须用 HttpStatusCode 还原成 HTTP 状态，
// 不能只给模型一句「未知错误」（回归 2026-12-28 会话里 404 页面被误报为浏览器故障）。

import (
	"context"
	"strings"
	"testing"
)

func TestHiddenWaitNavReportsHTTPStatus(t *testing.T) {
	tests := []struct {
		name   string
		status int32
		http   int32
		want   string
	}{
		{"http404", 0, 404, "页面返回 HTTP 404"},
		{"http403", 0, 403, "页面返回 HTTP 403"},
		{"unknown-without-http", 0, 0, "WebErrorStatus=0：未知错误"},
		{"unknown-with-http200", 0, 200, "WebErrorStatus=0：未知错误"},
		{"transport", 6, 0, "WebErrorStatus=6：服务器不可达"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			inst := &hiddenInstance{}
			inst.navDone.Store(2)
			inst.navStatus.Store(tt.status)
			inst.navHTTP.Store(tt.http)
			err := (&Host{}).hiddenWaitNav(context.Background(), inst)
			if err == nil {
				t.Fatal("导航失败应返回错误")
			}
			if !strings.Contains(err.Error(), tt.want) {
				t.Fatalf("错误 = %q，期望包含 %q", err.Error(), tt.want)
			}
		})
	}
}
