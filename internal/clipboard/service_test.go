package clipboard

// service_test.go：绑定承载层的签名与零值可用性护栏。
// 不碰真实系统剪贴板：Windows 上读写会改掉用户的剪贴板内容，测试只做编译期
// 签名对账与非 Windows 桩的透明转发验证（Win32 行为由 clipboard_files_test.go
// 的纯数据层用例覆盖）。

import (
	"runtime"
	"testing"
)

// 三个绑定方法的签名必须原样保留：前端 backend.d.ts 与 mock-backend 都按它对账。
var (
	_ interface{ GetClipboardImage() (string, error) }        = Service{}
	_ interface{ CopyFilesToClipboard([]string, bool) error } = Service{}
	_ interface {
		ReadClipboardFiles() (ClipboardFiles, error)
	} = Service{}
)

func TestServiceNonWindowsStub(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("Windows 上不动真实系统剪贴板")
	}
	var svc Service
	data, err := svc.GetClipboardImage()
	if err != nil || data != "" {
		t.Fatalf("非 Windows 的图片读取应返回空串 + nil：%q, %v", data, err)
	}
	if err := svc.CopyFilesToClipboard([]string{"/tmp/a.txt"}, true); err != nil {
		t.Fatalf("非 Windows 的文件写入应是透明 no-op：%v", err)
	}
	files, err := svc.ReadClipboardFiles()
	if err != nil || len(files.Entries) != 0 || files.Cut || files.Missing != 0 {
		t.Fatalf("非 Windows 的文件读取应返回空列表：%+v, %v", files, err)
	}
}
