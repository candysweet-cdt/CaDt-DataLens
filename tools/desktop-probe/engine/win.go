//go:build windows

package engine

// win.go：探针用到的 Win32 基础封装（窗口枚举、DPI、系统度量、GDI 资源）。

import (
	"fmt"
	"strings"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	user32   = windows.NewLazySystemDLL("user32.dll")
	kernel32 = windows.NewLazySystemDLL("kernel32.dll")
	gdi32    = windows.NewLazySystemDLL("gdi32.dll")
	shcore   = windows.NewLazySystemDLL("shcore.dll")

	procEnumWindows           = user32.NewProc("EnumWindows")
	procGetWindowTextW        = user32.NewProc("GetWindowTextW")
	procGetWindowTextLengthW  = user32.NewProc("GetWindowTextLengthW")
	procIsWindowVisible       = user32.NewProc("IsWindowVisible")
	procGetWindowRect         = user32.NewProc("GetWindowRect")
	procGetWindowThreadProcID = user32.NewProc("GetWindowThreadProcessId")
	procGetForegroundWindow   = user32.NewProc("GetForegroundWindow")
	procGetSystemMetrics      = user32.NewProc("GetSystemMetrics")
	procSetDPIAwarenessCtx    = user32.NewProc("SetProcessDpiAwarenessContext")
	procSetProcessDPIAware    = user32.NewProc("SetProcessDPIAware")
	procSetProcessDPIAwareEx  = shcore.NewProc("SetProcessDpiAwareness")
	procGetDC                 = user32.NewProc("GetDC")
	procReleaseDC             = user32.NewProc("ReleaseDC")
	procSendInput             = user32.NewProc("SendInput")
	procGetCursorPos          = user32.NewProc("GetCursorPos")
)

const (
	smXVirtualScreen  = 76
	smYVirtualScreen  = 77
	smCXVirtualScreen = 78
	smCYVirtualScreen = 79
)

type point struct{ X, Y int32 }
type rect struct{ Left, Top, Right, Bottom int32 }

func (r rect) width() int32  { return r.Right - r.Left }
func (r rect) height() int32 { return r.Bottom - r.Top }

// setDPIAware 尽量声明 per-monitor v2，保证 UIA 矩形与 SendInput 坐标都是物理像素。
func setDPIAware() {
	if r, _, _ := procSetDPIAwarenessCtx.Call(^uintptr(3)); r != 0 { // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 == -4
		return
	}
	if r, _, _ := procSetProcessDPIAwareEx.Call(2); r == 0 { // PROCESS_PER_MONITOR_DPI_AWARE
		procSetProcessDPIAware.Call()
	}
}

// virtualScreen 返回虚拟桌面包围盒（物理像素，含负坐标）。
func virtualScreen() rect {
	get := func(idx uintptr) int32 {
		v, _, _ := procGetSystemMetrics.Call(idx)
		return int32(int(v))
	}
	x, y := get(smXVirtualScreen), get(smYVirtualScreen)
	w, h := get(smCXVirtualScreen), get(smCYVirtualScreen)
	return rect{Left: x, Top: y, Right: x + w, Bottom: y + h}
}

type windowInfo struct {
	HWND  uintptr
	PID   uint32
	Title string
	Rect  rect
}

var enumWindowsCallback = windows.NewCallback(func(hwnd uintptr, _ uintptr) uintptr {
	// 同一进程的 GetWindowTextLength 会同步发送 WM_GETTEXTLENGTH，
	// 枚举时跳过反馈层，避免等待另一个锁定的 OS 线程。
	var owner uint32
	procGetWindowThreadProcID.Call(hwnd, uintptr(unsafe.Pointer(&owner)))
	if owner == windows.GetCurrentProcessId() {
		return 1
	}
	n, _, _ := procGetWindowTextLengthW.Call(hwnd)
	if n > 0 {
		buf := make([]uint16, int(n)+1)
		procGetWindowTextW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
		title := windows.UTF16ToString(buf)
		if visible, _, _ := procIsWindowVisible.Call(hwnd); visible != 0 && strings.TrimSpace(title) != "" {
			var pid uint32
			procGetWindowThreadProcID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
			var r rect
			procGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&r)))
			windowsList = append(windowsList, windowInfo{HWND: hwnd, PID: pid, Title: title, Rect: r})
		}
	}
	return 1
})

var windowsList []windowInfo

// listWindows 按 Z 序（前到后）返回可见的顶层窗口。
func listWindows() []windowInfo {
	windowsList = windowsList[:0]
	procEnumWindows.Call(enumWindowsCallback, 0)
	return windowsList
}

func foregroundWindow() uintptr {
	h, _, _ := procGetForegroundWindow.Call()
	return h
}

// resolveWindow 按标题子串选窗口：前台优先，其次 Z 序第一个匹配；空模式取前台。
func resolveWindow(pattern string) (windowInfo, error) {
	list := listWindows()
	if list == nil {
		list = []windowInfo{}
	}
	if strings.TrimSpace(pattern) == "" {
		fg := foregroundWindow()
		for _, w := range list {
			if w.HWND == fg {
				return w, nil
			}
		}
		if fg != 0 {
			return windowInfo{HWND: fg, Title: "(foreground)"}, nil
		}
		return windowInfo{}, fmt.Errorf("没有前台窗口")
	}
	needle := strings.ToLower(pattern)
	var matches []windowInfo
	for _, w := range list {
		if strings.Contains(strings.ToLower(w.Title), needle) {
			matches = append(matches, w)
			if w.HWND == foregroundWindow() {
				return w, nil
			}
		}
	}
	if len(matches) == 0 {
		return windowInfo{}, fmt.Errorf("没有标题包含 %q 的可见窗口", pattern)
	}
	return matches[0], nil
}
