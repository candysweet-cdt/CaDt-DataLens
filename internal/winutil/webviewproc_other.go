//go:build !windows

package winutil

// webviewproc_other.go：WebView2 进程身份核验的非 Windows 桩（对应 webviewproc_windows.go）。

import "errors"

// errNoWebView2 是非 Windows 平台没有 WebView2 进程组的统一错误。
var errNoWebView2 = errors.New("当前平台没有 WebView2")

// WebView2ProcessesByProfile 非 Windows 没有 WebView2 进程，恒为空。
func WebView2ProcessesByProfile(_ string) []WebView2Process { return nil }

// TerminateWebView2Verified 非 Windows 没有可终止的 WebView2 进程。
func TerminateWebView2Verified(_ uint32, _ string) error { return errNoWebView2 }

// TerminateWebView2GroupByProfile 非 Windows 恒为 0 终止、0 跳过。
func TerminateWebView2GroupByProfile(_ string) (killed int, skipped int, err error) {
	return 0, 0, errNoWebView2
}

// WebView2Process 是一个命令行归属某个 profile 的 WebView2 进程（字段含义见 Windows 实现）。
type WebView2Process struct {
	PID       uint32
	ParentPID uint32
	Kind      string
}

// ErrNotWebView2 是「句柄指向的进程不是本 profile 的 WebView2 进程」。
var ErrNotWebView2 = errors.New("进程身份核验不过，未终止")
