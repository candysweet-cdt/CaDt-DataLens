//go:build windows && desktop_e2e

// 在未切换到前台的独立 Win32 桌面创建真实分层窗口，不启动 Worker，也不发送输入。
// 只验证窗口数、显示状态和退出清理，不能代替视觉检查。
package engine

import (
	"fmt"
	"os"
	"runtime"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

func TestOverlayOnIsolatedDesktop(t *testing.T) {
	name, err := windows.UTF16PtrFromString(fmt.Sprintf("DataLensOverlayTest-%d", os.Getpid()))
	if err != nil {
		t.Fatal(err)
	}
	desktop, _, err := user32.NewProc("CreateDesktopW").Call(uintptr(unsafe.Pointer(name)), 0, 0, 0, 0x1ff, 0)
	if desktop == 0 {
		t.Fatal(err)
	}
	defer user32.NewProc("CloseDesktop").Call(desktop)
	o := &controlOverlay{share: true, stop: make(chan struct{}), done: make(chan struct{}), cmd: make(chan overlayCommand, 4),
		clicks: make(chan screenPoint, 16), text: "AI 正在控制电脑 · 操作时 Ctrl+Alt+F10 停止"}
	ready := make(chan error, 1)
	go func() {
		// 保持锁定直到协程退出，令 Go 销毁这个切换过桌面的线程。
		runtime.LockOSThread()
		if ok, _, e := user32.NewProc("SetThreadDesktop").Call(desktop); ok == 0 {
			ready <- e
			return
		}
		o.run(ready)
	}()
	if err := <-ready; err != nil {
		t.Fatal(err)
	}
	defer o.stopOverlay()
	total, visible := 0, 0
	getClass := user32.NewProc("GetClassNameW")
	cb := windows.NewCallback(func(hwnd, _ uintptr) uintptr {
		var buf [80]uint16
		getClass.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
		if windows.UTF16ToString(buf[:]) == "DesktopProbeOverlay" {
			total++
			var affinity uint32
			if ok, _, _ := user32.NewProc("GetWindowDisplayAffinity").Call(hwnd, uintptr(unsafe.Pointer(&affinity))); ok == 0 || affinity != 0 {
				t.Errorf("共享窗口被捕获排除: %d", affinity)
			}
			if ok, _, _ := procIsWindowVisible.Call(hwnd); ok != 0 {
				visible++
			}
		}
		return 1
	})
	check := func(stage string, want, shown int) {
		t.Helper()
		total, visible = 0, 0
		user32.NewProc("EnumDesktopWindows").Call(desktop, cb, 0)
		t.Logf("%s: visible=%d total=%d", stage, visible, total)
		if total != want || visible != shown {
			t.Fatalf("want total=%d visible=%d", want, shown)
		}
	}
	n := len(borderStripsFor(monitorRects(), controlBorderThick)) + 3
	check("first frame", n, n-1)
	o.suspend()
	check("capture", n, 0)
	o.resume()
	check("resume", n, n-1)
	o.click(100, 100)
	time.Sleep(120 * time.Millisecond)
	check("ripple", n, n)
	o.stopOverlay()
	check("exit", 0, 0)
}
