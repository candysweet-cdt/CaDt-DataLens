package shellexec

// service_test.go：绑定承载层的路径校验护栏。校验不依赖平台实现，
// 因此不需要真的拉起 explorer / ShellExecute，Windows 与非 Windows 都能跑。
// 错误文案逐字锁定：下沉前根 app_window.go 的语义不能漂移。

import (
	"path/filepath"
	"strings"
	"testing"
)

func TestServiceRejectsBadPaths(t *testing.T) {
	missing := filepath.Join(t.TempDir(), "nope.txt")
	cases := []struct {
		name string
		call func(string) error
		path string
		want string
	}{
		{"ShowInFolder 空串", Service{}.ShowInFolder, "", "没有文件路径"},
		{"ShowInFolder 全空白", Service{}.ShowInFolder, "   ", "没有文件路径"},
		{"ShowInFolder 不存在", Service{}.ShowInFolder, missing, "路径不存在：" + missing},
		{"OpenWithDefaultApp 空串", Service{}.OpenWithDefaultApp, "", "没有文件路径"},
		{"OpenWithDefaultApp 全空白", Service{}.OpenWithDefaultApp, "   ", "没有文件路径"},
		{"OpenWithDefaultApp 不存在", Service{}.OpenWithDefaultApp, missing, "路径不存在：" + missing},
		// OpenWithDefaultApp 先 trim 再校验：错误文案里的路径也是 trim 后的。
		{"OpenWithDefaultApp trim 后报错", Service{}.OpenWithDefaultApp, "  " + missing + "  ", "路径不存在：" + missing},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			err := c.call(c.path)
			if err == nil {
				t.Fatal("无效路径应当报错")
			}
			if err.Error() != c.want {
				t.Fatalf("错误文案 = %q，want %q", err.Error(), c.want)
			}
		})
	}
}

// 零值可用：插件的资源管理器定位回调与 OpenLogDir 都经由零值 App 提升上来的方法。
func TestServiceZeroValueUsable(t *testing.T) {
	var svc Service
	if err := svc.ShowInFolder("  "); err == nil || !strings.Contains(err.Error(), "没有文件路径") {
		t.Fatalf("零值 Service 的 ShowInFolder 应拒绝空白路径：%v", err)
	}
	if err := svc.OpenWithDefaultApp("  "); err == nil || !strings.Contains(err.Error(), "没有文件路径") {
		t.Fatalf("零值 Service 的 OpenWithDefaultApp 应拒绝空白路径：%v", err)
	}
}
