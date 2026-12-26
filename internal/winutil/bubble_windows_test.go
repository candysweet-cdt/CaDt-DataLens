//go:build windows

package winutil

// bubble_windows_test.go：倒计时气泡。纯逻辑（位置换算）常规跑；真往屏幕上弹气泡的用例要显式打开
// （CADT_BUBBLE_TESTS=1）：它会在屏幕中央闪一枚气泡两秒。

import (
	"math"
	"os"
	"runtime"
	"testing"
	"time"
	"unsafe"
)

func TestBubbleRect(t *testing.T) {
	tests := []struct {
		name               string
		cx, cy             int
		scale              float64
		wantX, wantY, size int
	}{
		{"100%：直径就是基准", 960, 540, 1, 902, 482, 116},
		{"150%：按缩放比放大，仍以给定点为中心", 2000, 1000, 1.5, 1913, 913, 174},
		{"125% 取整", 100, 100, 1.25, 28, 28, 145},
		{"副屏在左上方：中心为负也照算", -640, -300, 2, -756, -416, 232},
		{"没给缩放比按 1", 960, 540, 0, 902, 482, 116},
		{"NaN 按 1", 960, 540, math.NaN(), 902, 482, 116},
		{"离谱的缩放比按 1", 960, 540, 1000, 902, 482, 116},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			x, y, size := bubbleRect(tt.cx, tt.cy, tt.scale)
			if x != tt.wantX || y != tt.wantY || size != tt.size {
				t.Fatalf("bubbleRect = (%d, %d, %d), want (%d, %d, %d)", x, y, size, tt.wantX, tt.wantY, tt.size)
			}
			// 气泡的中心落在给定点上（边长为奇数时差半个像素，四舍五入到同一格）。
			if dx, dy := x+size/2-tt.cx, y+size/2-tt.cy; dx < -1 || dx > 1 || dy < -1 || dy > 1 {
				t.Fatalf("气泡中心偏离了给定点 (%d, %d)：差 (%d, %d)", tt.cx, tt.cy, dx, dy)
			}
		})
	}
}

// TestWin32StructLayout 钉住三个手写 Win32 结构体的尺寸：它们直接当 cbSize / 缓冲区交给系统，
// 多一个填充字段就是「参数错误」（WNDCLASSEXW 曾因此登记不上窗口类）。
func TestWin32StructLayout(t *testing.T) {
	var want map[string]uintptr
	switch runtime.GOARCH {
	case "386":
		want = map[string]uintptr{"WNDCLASSEXW": 48, "PAINTSTRUCT": 64, "MSG": 28}
	default:
		want = map[string]uintptr{"WNDCLASSEXW": 80, "PAINTSTRUCT": 72, "MSG": 48}
	}
	for name, size := range map[string]uintptr{
		"WNDCLASSEXW": unsafe.Sizeof(bubbleWndClass{}),
		"PAINTSTRUCT": unsafe.Sizeof(bubblePaintStruct{}),
		"MSG":         unsafe.Sizeof(bubbleMsg{}),
	} {
		// MSG 允许比 SDK 的旧定义多 4 字节（lPrivate）：只卡「不小于」。
		if size < want[name] || (name != "MSG" && size != want[name]) {
			t.Errorf("%s 的 Go 布局是 %d 字节，Win32 是 %d", name, size, want[name])
		}
	}
	if got := unsafe.Offsetof(bubbleWndClass{}.Instance); got != unsafe.Offsetof(bubbleWndClass{}.ClsExtra)+8 {
		t.Errorf("WNDCLASSEXW.hInstance 应紧跟在两个 int 之后，实际偏移 %d", got)
	}
	if got := unsafe.Offsetof(bubblePaintStruct{}.RcPaint); got != unsafe.Offsetof(bubblePaintStruct{}.FErase)+4 {
		t.Errorf("PAINTSTRUCT.rcPaint 应紧跟在 fErase 之后，实际偏移 %d", got)
	}
}

// TestBubbleLive 真往屏幕上弹一枚倒计时气泡：立即出现、数完自动收起并回调一次；再弹一枚、立刻 Close，
// 不触发任何回调。默认跳过。
func TestBubbleLive(t *testing.T) {
	if os.Getenv("CADT_BUBBLE_TESTS") == "" {
		t.Skip("跳过真实气泡测试（设 CADT_BUBBLE_TESTS=1 打开：会在屏幕中央闪一枚气泡两秒）")
	}
	done := make(chan struct{}, 1)
	started := time.Now()
	bubble, err := ShowCountdown(CountdownOptions{X: 400, Y: 300, Scale: 1, Seconds: 2, Caption: "点击取消", OnEnd: func() { done <- struct{}{} }})
	if bubble == nil {
		t.Fatalf("气泡没弹出来：%v", err)
	}
	select {
	case <-done:
		elapsed := time.Since(started)
		if elapsed < 1500*time.Millisecond || elapsed > 4000*time.Millisecond {
			t.Fatalf("两秒的倒计时 %.1f 秒就数完了", elapsed.Seconds())
		}
	case <-time.After(6 * time.Second):
		t.Fatal("六秒了气泡还没数完")
	}

	fired := make(chan struct{}, 2)
	second, err := ShowCountdown(CountdownOptions{X: 400, Y: 300, Seconds: 30, Caption: "点击取消",
		OnEnd: func() { fired <- struct{}{} }, OnCancel: func() { fired <- struct{}{} }})
	if second == nil {
		t.Fatalf("第二枚气泡没弹出来：%v", err)
	}
	second.Close()
	second.Close() // 重复 Close 无害
	select {
	case <-fired:
		t.Fatal("Close 是静默收窗，不该触发任何回调")
	case <-time.After(1500 * time.Millisecond):
	}
}
