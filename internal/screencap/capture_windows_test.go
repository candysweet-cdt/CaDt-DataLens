//go:build windows

package screencap

// 真实桌面的集成测试：枚举显示器、抓真实屏幕、取鼠标位置、识别屏幕上的窗口。
// 只校验尺寸与耗时，不把任何像素写盘。-short 或设置 CADT_SKIP_SCREEN_TESTS 时跳过。
//
// 这些测试同时是方案（docs/unfinished-plans/screen-capture.md §4）的探针第 1 项：
// 「抓屏耗时」以 -v 跑出来的日志为准。

import (
	"os"
	"runtime"
	"syscall"
	"testing"
	"time"
)

func skipWithoutDesktop(t *testing.T) {
	t.Helper()
	if testing.Short() || os.Getenv("CADT_SKIP_SCREEN_TESTS") != "" {
		t.Skip("跳过真实屏幕测试（-short 或 CADT_SKIP_SCREEN_TESTS）")
	}
}

// enterPerMonitorV2 把测试线程对齐成主程序的 DPI 感知级别：主程序靠清单是 PerMonitorV2，
// go test 进程默认不感知——枚举到的显示器是逻辑尺寸、抓到的帧也是系统缩放过的，量出的
// 耗时偏乐观。DPI 感知上下文是**线程级**的，所以顺手锁住 OS 线程，goroutine 换了线程就对不上了。
func enterPerMonitorV2(t *testing.T) {
	t.Helper()
	user32 := syscall.NewLazyDLL("user32.dll")
	get := user32.NewProc("GetThreadDpiAwarenessContext")
	set := user32.NewProc("SetThreadDpiAwarenessContext")
	runtime.LockOSThread()
	previous, _, _ := get.Call()
	set.Call(^uintptr(3)) // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
	t.Cleanup(func() {
		set.Call(previous)
		runtime.UnlockOSThread()
	})
}

func TestWindowsMonitorsAndGrabEveryScreen(t *testing.T) {
	skipWithoutDesktop(t)
	enterPerMonitorV2(t)
	p := winPlatform{}
	monitors, err := p.Monitors()
	if err != nil {
		t.Fatalf("枚举显示器失败：%v", err)
	}
	if len(monitors) == 0 {
		t.Fatal("没有枚举到显示器")
	}
	SortMonitors(monitors)
	if !monitors[0].Primary {
		t.Fatalf("排序后首块应是主屏：%+v", monitors[0])
	}
	for _, m := range monitors {
		t.Logf("显示器 %d %s：(%d,%d) %dx%d 缩放 %.2f", m.Index, m.Device, m.X, m.Y, m.Width, m.Height, m.Scale)
	}

	// 逐屏抓（主程序里是各屏并行，这里是串行上界），每一屏都要能编码成 PNG、且不是整屏单色。
	total := time.Duration(0)
	megapixels := 0.0
	for _, m := range monitors {
		started := time.Now()
		frame, err := p.Grab(m, nil)
		if err != nil {
			t.Fatalf("抓 %s 失败：%v", m.Device, err)
		}
		elapsed := time.Since(started)
		total += elapsed
		megapixels += float64(frame.Width*frame.Height) / 1e6
		t.Logf("抓屏 %d %s：物理 %dx%d，%.1f 百万像素，耗时 %v", m.Index, m.Device, frame.Width, frame.Height,
			float64(frame.Width*frame.Height)/1e6, elapsed.Round(time.Millisecond))
		if frame.Width != m.Width || frame.Height != m.Height || len(frame.Pix) != frame.Width*frame.Height*4 {
			t.Fatalf("帧与显示器不符：%dx%d（%d 字节），显示器 %dx%d", frame.Width, frame.Height, len(frame.Pix), m.Width, m.Height)
		}
		pngData, err := encodeFramePNG(frame)
		if err != nil || len(pngData) == 0 {
			t.Fatalf("%s 的帧编码不成 PNG：%v", m.Device, err)
		}
		seen := map[byte]bool{}
		for i := 0; i < len(frame.Pix); i += 4099 {
			seen[frame.Pix[i]] = true
		}
		if len(seen) < 2 {
			t.Fatalf("%s 的抓屏结果近乎单色（%d 种字节值），可能抓到了黑帧", m.Device, len(seen))
		}
		// 复用缓冲：第二次抓同一块屏拿到同一块内存（热路径上不反复分配）。
		again, err := p.Grab(m, frame.Pix)
		if err != nil || &again.Pix[0] != &frame.Pix[0] {
			t.Fatalf("容量合适的缓冲应被原地复用：err %v", err)
		}
	}
	t.Logf("全部 %d 块显示器串行抓完：共 %.1f 百万像素，合计 %v（方案探针第 1 项的门槛是 4K 单屏 < 150ms）",
		len(monitors), megapixels, total.Round(time.Millisecond))
}

func TestWindowsGrabRejectsAbsurdSize(t *testing.T) {
	skipWithoutDesktop(t)
	_, err := winPlatform{}.Grab(Monitor{Device: "x", Width: 100000, Height: 100000}, nil)
	if err == nil {
		t.Fatal("超过面积上限的尺寸应报错，而不是照单分配")
	}
}

func TestWindowsCursorPositionAndRegion(t *testing.T) {
	skipWithoutDesktop(t)
	enterPerMonitorV2(t)
	p := winPlatform{}
	x, y, err := p.CursorPosition()
	if err != nil {
		t.Fatalf("取鼠标位置失败：%v", err)
	}
	monitors, err := p.Monitors()
	if err != nil {
		t.Fatal(err)
	}
	SortMonitors(monitors)
	m, idx := MonitorAt(monitors, x, y)
	if idx < 0 {
		t.Skipf("鼠标 (%d,%d) 不在任何显示器上", x, y)
	}
	// 取主屏中心点：那里至少有桌面窗口（Progman / WorkerW）接着，区域识别应命中，
	// 且命中的矩形与显示器清单在同一套物理坐标系里。
	cx, cy := monitors[0].X+monitors[0].Width/2, monitors[0].Y+monitors[0].Height/2
	r, ok := p.RegionAt(cx, cy, func(uintptr) bool { return false })
	if !ok || r.Empty() || !r.Contains(cx, cy) {
		t.Fatalf("主屏中心 (%d,%d) 的区域识别应命中一个包含该点的窗口：%+v ok %v", cx, cy, r, ok)
	}
	t.Logf("鼠标 (%d,%d) 在 %s 上；主屏中心识别到窗口矩形 %+v", x, y, m.Device, r)
}
