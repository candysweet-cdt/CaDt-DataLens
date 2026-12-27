//go:build windows

package winutil

// bubble_windows_test.go：倒计时气泡的 Windows 实现里与平台绑住的部分——手写的 Win32 结构体布局常规跑；
// 真往屏幕上弹气泡的用例要显式打开（CADT_BUBBLE_TESTS=1）：它会在屏幕上闪几次气泡，共约 5 秒。
// 不依赖平台的摆位换算在 bubble_test.go。

import (
	"os"
	"runtime"
	"testing"
	"time"
	"unsafe"
)

// TestWin32StructLayout 钉住三个手写 Win32 结构体的尺寸与关键字段的偏移：它们直接当 cbSize / 缓冲区
// 交给系统，多一个填充字段就是「参数错误」（WNDCLASSEXW 曾因此登记不上窗口类；MSG 曾在 32 位下错位）。
func TestWin32StructLayout(t *testing.T) {
	var want map[string]uintptr
	var wParamOffset uintptr
	switch runtime.GOARCH {
	case "386":
		// 32 位：指针 4 字节、不补齐；MSG 带上新 SDK 的 lPrivate 共 32 字节。
		want = map[string]uintptr{"WNDCLASSEXW": 48, "PAINTSTRUCT": 64, "MSG": 32}
		wParamOffset = 8
	default:
		// x64 / arm64：指针 8 字节。
		want = map[string]uintptr{"WNDCLASSEXW": 80, "PAINTSTRUCT": 72, "MSG": 48}
		wParamOffset = 16
	}
	for name, size := range map[string]uintptr{
		"WNDCLASSEXW": unsafe.Sizeof(bubbleWndClass{}),
		"PAINTSTRUCT": unsafe.Sizeof(bubblePaintStruct{}),
		"MSG":         unsafe.Sizeof(bubbleMsg{}),
	} {
		if size != want[name] {
			t.Errorf("%s 的 Go 布局是 %d 字节，Win32（%s）是 %d", name, size, runtime.GOARCH, want[name])
		}
	}
	if got := unsafe.Offsetof(bubbleWndClass{}.Instance); got != unsafe.Offsetof(bubbleWndClass{}.ClsExtra)+8 {
		t.Errorf("WNDCLASSEXW.hInstance 应紧跟在两个 int 之后，实际偏移 %d", got)
	}
	if got := unsafe.Offsetof(bubblePaintStruct{}.RcPaint); got != unsafe.Offsetof(bubblePaintStruct{}.FErase)+4 {
		t.Errorf("PAINTSTRUCT.rcPaint 应紧跟在 fErase 之后，实际偏移 %d", got)
	}
	if got := unsafe.Offsetof(bubbleMsg{}.Wparam); got != wParamOffset {
		t.Errorf("MSG.wParam 在 %s 下应在偏移 %d，实际 %d", runtime.GOARCH, wParamOffset, got)
	}
	if got := unsafe.Offsetof(bubbleMsg{}.Pt); got != wParamOffset+2*unsafe.Sizeof(uintptr(0))+4 {
		t.Errorf("MSG.pt 应紧跟在 time 之后，实际偏移 %d", got)
	}
}

// TestBubbleLive 真往屏幕上弹倒计时气泡，三条出路各走一遍：数完自动收起并回调 OnEnd（且窗口先于回调消失）；
// 点一下（往窗口投 WM_LBUTTONDOWN）回调 OnCancel、不回调 OnEnd；Close 静默收窗、不触发任何回调。
// 默认跳过。
func TestBubbleLive(t *testing.T) {
	if os.Getenv("CADT_BUBBLE_TESTS") == "" {
		t.Skip("跳过真实气泡测试（设 CADT_BUBBLE_TESTS=1 打开：会在屏幕上闪几次气泡，共约 5 秒）")
	}
	fire := make(chan string, 4)
	callbacks := CountdownOptions{OnEnd: func() { fire <- "end" }, OnCancel: func() { fire <- "cancel" }}

	// ① 数完：两秒的倒计时约两秒后回调 OnEnd；回调到达时窗口已经不在了。
	ended, err := ShowCountdown(CountdownOptions{X: 400, Y: 300, Seconds: 2, Caption: "点击取消", OnEnd: callbacks.OnEnd})
	if ended == nil {
		t.Fatalf("气泡没弹出来：%v", err)
	}
	started := time.Now()
	if got := waitOutcome(t, fire, 6*time.Second); got != "end" {
		t.Fatalf("数完应回调 OnEnd，实际 %q", got)
	}
	if elapsed := time.Since(started); elapsed < 1500*time.Millisecond || elapsed > 4000*time.Millisecond {
		t.Fatalf("两秒的倒计时 %.1f 秒就数完了", elapsed.Seconds())
	}
	if bubbleAlive(ended.hwnd) {
		t.Fatal("OnEnd 回调到达时气泡应已经从屏幕上收掉（不然会被截进画面）")
	}

	// ② 点一下：回调 OnCancel，不回调 OnEnd。
	clicked, err := ShowCountdown(CountdownOptions{X: 400, Y: 300, Seconds: 30, Caption: "点击取消", OnEnd: callbacks.OnEnd, OnCancel: callbacks.OnCancel})
	if clicked == nil {
		t.Fatalf("气泡没弹出来：%v", err)
	}
	procBubblePostMessage.Call(clicked.hwnd, wmLButtonDown, 0, 0)
	if got := waitOutcome(t, fire, 3*time.Second); got != "cancel" {
		t.Fatalf("点一下应回调 OnCancel，实际 %q", got)
	}
	if bubbleAlive(clicked.hwnd) {
		t.Fatal("取消后气泡应已经收掉")
	}

	// ③ Close：静默收窗，重复 Close 无害，之后不该再有任何回调。
	third, err := ShowCountdown(CountdownOptions{X: 400, Y: 300, Seconds: 30, Caption: "点击取消", OnEnd: callbacks.OnEnd, OnCancel: callbacks.OnCancel})
	if third == nil {
		t.Fatalf("第三枚气泡没弹出来：%v", err)
	}
	third.Close()
	third.Close()
	if got := waitOutcome(t, fire, 1500*time.Millisecond); got != "" {
		t.Fatalf("Close 是静默收窗，不该触发回调，实际收到 %q", got)
	}
	if bubbleAlive(third.hwnd) {
		t.Fatal("Close 之后气泡应已经收掉")
	}
}

// waitOutcome 等一条回调；超时返回空串。
func waitOutcome(t *testing.T, fire <-chan string, limit time.Duration) string {
	t.Helper()
	select {
	case got := <-fire:
		return got
	case <-time.After(limit):
		return ""
	}
}

// bubbleAlive 报告这扇窗口句柄此刻是否还是一扇有效的窗口。
func bubbleAlive(hwnd uintptr) bool {
	if hwnd == 0 {
		return false
	}
	alive, _, _ := procBubbleIsWindow.Call(hwnd)
	return alive != 0
}
