//go:build windows

package screencap

// capture_windows.go：屏幕截图引擎的 Win32 实现——显示器枚举、GDI 抓屏、鼠标位置、
// 窗口区域识别、已知目录。算法与 tools/desktop-probe/engine 的 capture.go / display.go 同源，
// 但不直接 import：那个包是以 --desktop-worker 独立子进程运行的契约包。
//
// 两个与 go vet 有关的取舍：枚举类 API（EnumDisplayMonitors / EnumWindows）的回调是包级的
// syscall.NewCallback（每调用一次 NewCallback 就永久占一个 Go 回调槽），回调里不把 uintptr
// 参数还原成指针（unsafeptr 会报），上下文走「互斥锁保护的包级状态」；抓屏用
// CreateCompatibleBitmap + GetDIBits 而不是 CreateDIBSection，同样是为了不把位图内存地址
// 从 uintptr 还原成 unsafe.Pointer——多一次 GDI 内部的整帧拷贝（几十毫秒级）换一段经得起
// 静态检查的代码。

import (
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"syscall"
	"unsafe"
)

const (
	scSRCCOPY    = 0x00CC0020
	scCAPTUREBLT = 0x40000000 // 把分层窗口（多数应用的浮层 / 提示）也抓进来
	scDIBRGB     = 0

	scMonitorInfoPrimary = 0x1

	scGWLExStyle      = ^uintptr(19) // GWL_EXSTYLE = -20
	scWSExLayered     = 0x00080000
	scWSExTransparent = 0x00000020
	scLWAAlpha        = 0x2

	scDWMWAExtendedFrameBounds = 9
	scDWMWACloaked             = 14
)

var (
	scUser32  = syscall.NewLazyDLL("user32.dll")
	scGdi32   = syscall.NewLazyDLL("gdi32.dll")
	scShcore  = syscall.NewLazyDLL("shcore.dll")
	scShell32 = syscall.NewLazyDLL("shell32.dll")
	scOle32   = syscall.NewLazyDLL("ole32.dll")
	scDwmapi  = syscall.NewLazyDLL("dwmapi.dll")

	procScGetDC              = scUser32.NewProc("GetDC")
	procScReleaseDC          = scUser32.NewProc("ReleaseDC")
	procScCreateCompatibleDC = scGdi32.NewProc("CreateCompatibleDC")
	procScDeleteDC           = scGdi32.NewProc("DeleteDC")
	procScCreateCompatBitmap = scGdi32.NewProc("CreateCompatibleBitmap")
	procScSelectObject       = scGdi32.NewProc("SelectObject")
	procScDeleteObject       = scGdi32.NewProc("DeleteObject")
	procScBitBlt             = scGdi32.NewProc("BitBlt")
	procScGetDIBits          = scGdi32.NewProc("GetDIBits")

	procScEnumDisplayMonitors = scUser32.NewProc("EnumDisplayMonitors")
	procScGetMonitorInfoW     = scUser32.NewProc("GetMonitorInfoW")
	procScGetDpiForMonitor    = scShcore.NewProc("GetDpiForMonitor")

	procScGetCursorPos               = scUser32.NewProc("GetCursorPos")
	procScEnumWindows                = scUser32.NewProc("EnumWindows")
	procScGetWindowThreadProcessID   = scUser32.NewProc("GetWindowThreadProcessId")
	procScIsWindowVisible            = scUser32.NewProc("IsWindowVisible")
	procScGetWindowRect              = scUser32.NewProc("GetWindowRect")
	procScGetWindowLongW             = scUser32.NewProc("GetWindowLongW")
	procScGetLayeredWindowAttributes = scUser32.NewProc("GetLayeredWindowAttributes")
	procScDwmGetWindowAttribute      = scDwmapi.NewProc("DwmGetWindowAttribute")

	procScSHGetKnownFolderPath = scShell32.NewProc("SHGetKnownFolderPath")
	procScCoTaskMemFree        = scOle32.NewProc("CoTaskMemFree")
)

type scRect struct{ Left, Top, Right, Bottom int32 }

func (r scRect) toRect() Rect {
	return Rect{X: int(r.Left), Y: int(r.Top), Width: int(r.Right - r.Left), Height: int(r.Bottom - r.Top)}
}

// NativePlatform 返回当前平台的屏幕能力实现。
func NativePlatform() Platform { return winPlatform{} }

type winPlatform struct{}

// ---- 显示器枚举 ----

type scMonitorInfo struct {
	Size       uint32
	Monitor    scRect
	Work       scRect
	Flags      uint32
	DeviceName [32]uint16
}

type scMonitorEntry struct {
	hmon uintptr
	info scMonitorInfo
}

var (
	scEnumMonitorsCallback = syscall.NewCallback(scEnumMonitorsProc)

	scEnumMu       sync.Mutex
	scEnumMonitors []scMonitorEntry
)

func scEnumMonitorsProc(hmon, _, _, _ uintptr) uintptr {
	var mi scMonitorInfo
	mi.Size = uint32(unsafe.Sizeof(mi))
	if r, _, _ := procScGetMonitorInfoW.Call(hmon, uintptr(unsafe.Pointer(&mi))); r != 0 {
		scEnumMonitors = append(scEnumMonitors, scMonitorEntry{hmon: hmon, info: mi})
	}
	return 1
}

func (winPlatform) Monitors() ([]Monitor, error) {
	scEnumMu.Lock()
	defer scEnumMu.Unlock()
	scEnumMonitors = scEnumMonitors[:0]
	if r, _, err := procScEnumDisplayMonitors.Call(0, 0, scEnumMonitorsCallback, 0); r == 0 {
		return nil, fmt.Errorf("EnumDisplayMonitors 失败：%v", err)
	}
	out := make([]Monitor, 0, len(scEnumMonitors))
	for _, e := range scEnumMonitors {
		m := Monitor{
			Device:  syscall.UTF16ToString(e.info.DeviceName[:]),
			X:       int(e.info.Monitor.Left),
			Y:       int(e.info.Monitor.Top),
			Width:   int(e.info.Monitor.Right - e.info.Monitor.Left),
			Height:  int(e.info.Monitor.Bottom - e.info.Monitor.Top),
			Primary: e.info.Flags&scMonitorInfoPrimary != 0,
			Scale:   1,
		}
		var dx, dy uint32
		if hr, _, _ := procScGetDpiForMonitor.Call(e.hmon, 0, uintptr(unsafe.Pointer(&dx)), uintptr(unsafe.Pointer(&dy))); hr == 0 && dx > 0 {
			m.Scale = float64(dx) / 96
		}
		out = append(out, m)
	}
	return out, nil
}

// ---- 抓屏 ----

type scBitmapInfoHeader struct {
	Size          uint32
	Width, Height int32
	Planes        uint16
	BitCount      uint16
	Compression   uint32
	SizeImage     uint32
	XPelsPerMeter int32
	YPelsPerMeter int32
	ClrUsed       uint32
	ClrImportant  uint32
}

type scBitmapInfo struct {
	Header scBitmapInfoHeader
	Colors [1]uint32
}

// Grab 抓取一块显示器的当前画面到 buf（容量合适时原地复用）。输出的行序自下而上，
// 与 BMP 正文一致。CAPTUREBLT 让分层窗口也入镜；鼠标指针不入镜（P2 的可选项）。
func (winPlatform) Grab(m Monitor, buf []byte) (Frame, error) {
	w, h := m.Width, m.Height
	if w <= 0 || h <= 0 || int64(w)*int64(h) > maxPixels {
		return Frame{}, fmt.Errorf("显示器 %s 尺寸无效（%dx%d）", m.Device, w, h)
	}
	need := w * h * 4
	pix := buf
	if cap(pix) < need {
		pix = make([]byte, need)
	}
	pix = pix[:need]

	// GDI 对象只在创建它的线程上用：同一 OS 线程里建、用、删。
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()

	screen, _, _ := procScGetDC.Call(0)
	if screen == 0 {
		return Frame{}, fmt.Errorf("获取屏幕 DC 失败")
	}
	defer procScReleaseDC.Call(0, screen)
	mem, _, _ := procScCreateCompatibleDC.Call(screen)
	if mem == 0 {
		return Frame{}, fmt.Errorf("创建内存 DC 失败")
	}
	defer procScDeleteDC.Call(mem)
	bmp, _, _ := procScCreateCompatBitmap.Call(screen, uintptr(w), uintptr(h))
	if bmp == 0 {
		return Frame{}, fmt.Errorf("创建位图失败")
	}
	defer procScDeleteObject.Call(bmp)
	old, _, _ := procScSelectObject.Call(mem, bmp)
	if old == 0 {
		return Frame{}, fmt.Errorf("位图选入内存 DC 失败")
	}
	defer procScSelectObject.Call(mem, old)
	if ok, _, err := procScBitBlt.Call(mem, 0, 0, uintptr(w), uintptr(h), screen,
		uintptr(int32(m.X)), uintptr(int32(m.Y)), scSRCCOPY|scCAPTUREBLT); ok == 0 {
		// 安全桌面（UAC）、锁屏会话下 BitBlt 会在这里失败。
		return Frame{}, fmt.Errorf("抓取屏幕失败（%v）", err)
	}
	// GetDIBits 的文档要求位图此刻不在任何 DC 里：先把原位图选回去再读像素
	// （defer 里那一次成了重复选入，无害）。
	procScSelectObject.Call(mem, old)
	var bi scBitmapInfo
	bi.Header.Size = uint32(unsafe.Sizeof(bi.Header))
	bi.Header.Width, bi.Header.Height = int32(w), int32(h) // 正高度 = 自下而上
	bi.Header.Planes, bi.Header.BitCount = 1, 32
	bi.Header.SizeImage = uint32(need)
	if rows, _, _ := procScGetDIBits.Call(mem, bmp, 0, uintptr(h), uintptr(unsafe.Pointer(&pix[0])),
		uintptr(unsafe.Pointer(&bi)), scDIBRGB); rows == 0 {
		return Frame{}, fmt.Errorf("读取位图像素失败")
	}
	return Frame{Pix: pix, Width: w, Height: h}, nil
}

// ---- 鼠标位置 ----

type scPoint struct{ X, Y int32 }

func (winPlatform) CursorPosition() (int, int, error) {
	var pt scPoint
	if r, _, err := procScGetCursorPos.Call(uintptr(unsafe.Pointer(&pt))); r == 0 {
		return 0, 0, fmt.Errorf("获取鼠标位置失败：%v", err)
	}
	return int(pt.X), int(pt.Y), nil
}

// ---- 窗口区域识别 ----

type scRegionScan struct {
	x, y int32
	self uint32
	hwnd uintptr
	// isOverlay 判定一扇本进程窗口是不是截图遮罩；nil = 拿不到判定，保守跳过本进程全部窗口。
	isOverlay func(hwnd uintptr) bool
}

var (
	scEnumWindowsCallback = syscall.NewCallback(scEnumWindowsProc)

	scScanMu sync.Mutex
	scScan   scRegionScan
)

// scWindowFrame 给出窗口的可见边框：DWM 的扩展边框排除 Win10/11 最大化窗口那一圈看不见的
// 调整边；取不到时回落 GetWindowRect。
func scWindowFrame(hwnd uintptr) (scRect, bool) {
	var r scRect
	if hr, _, _ := procScDwmGetWindowAttribute.Call(hwnd, scDWMWAExtendedFrameBounds,
		uintptr(unsafe.Pointer(&r)), unsafe.Sizeof(r)); hr == 0 && r.Right > r.Left && r.Bottom > r.Top {
		return r, true
	}
	if ok, _, _ := procScGetWindowRect.Call(hwnd, uintptr(unsafe.Pointer(&r))); ok != 0 && r.Right > r.Left && r.Bottom > r.Top {
		return r, true
	}
	return scRect{}, false
}

// scEnumWindowsProc 按 Z 序自上而下找第一扇「该被识别的」窗口：跳过截图遮罩自己、不可见窗口、
// 点击穿透 / 全透明浮层、被 DWM 隐藏（别的虚拟桌面、已挂起的应用）的窗口。本应用的普通
// 窗口照常识别——只有遮罩要跳过。
func scEnumWindowsProc(hwnd, _ uintptr) uintptr {
	s := &scScan
	var pid uint32
	procScGetWindowThreadProcessID.Call(hwnd, uintptr(unsafe.Pointer(&pid)))
	if pid == s.self && (s.isOverlay == nil || s.isOverlay(hwnd)) {
		return 1
	}
	if v, _, _ := procScIsWindowVisible.Call(hwnd); v == 0 {
		return 1
	}
	if ex, _, _ := procScGetWindowLongW.Call(hwnd, scGWLExStyle); ex&scWSExLayered != 0 {
		if ex&scWSExTransparent != 0 {
			return 1
		}
		var key, flags uint32
		var alpha byte
		if ok, _, _ := procScGetLayeredWindowAttributes.Call(hwnd, uintptr(unsafe.Pointer(&key)),
			uintptr(unsafe.Pointer(&alpha)), uintptr(unsafe.Pointer(&flags))); ok != 0 && flags&scLWAAlpha != 0 && alpha == 0 {
			return 1
		}
	}
	var cloaked uint32
	if hr, _, _ := procScDwmGetWindowAttribute.Call(hwnd, scDWMWACloaked,
		uintptr(unsafe.Pointer(&cloaked)), unsafe.Sizeof(cloaked)); hr == 0 && cloaked != 0 {
		return 1
	}
	r, ok := scWindowFrame(hwnd)
	if !ok {
		return 1
	}
	if s.x >= r.Left && s.x < r.Right && s.y >= r.Top && s.y < r.Bottom {
		s.hwnd = hwnd
		return 0
	}
	return 1
}

// RegionAt 给出点所在的「别的程序的」顶层窗口矩形。遮罩自己置顶在最上层，WindowFromPoint
// 只会命中它，所以改按 Z 序枚举并跳过遮罩；isOverlay 用来把「本进程窗口」细分成
// 「截图遮罩（要跳过）」与「本应用的普通窗口（要照常识别）」。
func (winPlatform) RegionAt(x, y int, isOverlay func(hwnd uintptr) bool) (Rect, bool) {
	scScanMu.Lock()
	defer scScanMu.Unlock()
	scScan = scRegionScan{x: int32(x), y: int32(y), self: uint32(os.Getpid()), isOverlay: isOverlay}
	procScEnumWindows.Call(scEnumWindowsCallback, 0)
	if scScan.hwnd == 0 {
		return Rect{}, false
	}
	r, ok := scWindowFrame(scScan.hwnd)
	if !ok {
		return Rect{}, false
	}
	return r.toRect(), true
}

// ---- 已知目录 ----

// scGUID 是 Win32 的 GUID / KNOWNFOLDERID 布局。
type scGUID struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]byte
}

// scFolderPictures 是 FOLDERID_Pictures。
var scFolderPictures = scGUID{0x33E28130, 0x4E1E, 0x4676, [8]byte{0x83, 0x5A, 0x98, 0x39, 0x5C, 0x3B, 0xC3, 0xBB}}

// DefaultSaveDir 给出「图片\Screenshots」——与 Win+PrtScr 的落点是同一个目录。
func (winPlatform) DefaultSaveDir() string {
	var p *uint16
	if hr, _, _ := procScSHGetKnownFolderPath.Call(uintptr(unsafe.Pointer(&scFolderPictures)), 0, 0,
		uintptr(unsafe.Pointer(&p))); hr != 0 || p == nil {
		return ""
	}
	defer procScCoTaskMemFree.Call(uintptr(unsafe.Pointer(p)))
	// UTF16ToString 遇 NUL 即停；32768 只是切片上限，正常路径远在此前就截断。
	return filepath.Join(syscall.UTF16ToString(unsafe.Slice(p, 32768)), "Screenshots")
}
