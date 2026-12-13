//go:build windows

package engine

// 表单路由不从自绘按钮推断角色；未知窗口走整树。
import "testing"

func TestProbeHybridRoute(t *testing.T) {
	for _, tc := range []struct {
		class string
		style uint32
		want  string
	}{
		{"button", 0, "caption"}, {"button", 0x50000001, "caption"},
		{"button", 3, "probe"}, {"button", 9, "probe"}, {"windowsforms10.button.app.0", 11, "probe"},
		{"windowsforms10.edit.app.0", 32, "probe"}, {"edit", 0, "probe"},
		{"button", 7, "skip"}, {"chrome_renderwidgethosthwnd", 0, "tree"},
	} {
		if got := formRoute(tc.class, tc.style); got != tc.want {
			t.Error(tc, got)
		}
	}
}
