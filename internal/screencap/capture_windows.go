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

// winPlatform 具备「指针入图」的可选能力：编译期钉住，免得哪天把接收者改成指针、设置里的开关静默失效。
var _ CursorGrabber = winPlatform{}

type winPlatform struct{}

// scDPIContextPerMonitorV2 是 DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2（-4）。
const scDPIContextPerMonitorV2 = ^uintptr(3)

// scLockPerMonitorV2Thread 把调用方锁在当前 OS 线程上，并把该线程的 DPI 感知上下文切到 PerMonitorV2，
// 返回的函数把两者都恢复。winPlatform 的每个方法都在这样一段里跑：引擎里的坐标全按「PerMonitorV2 下的
// 物理像素」约定，而 DPI 感知是**线程级**状态、goroutine 又会在 OS 线程之间迁移——不感知 DPI 的线程上，
// 枚举到的显示器是逻辑尺寸（实测 2560×1440@150% 报成 1707×960），GetIconInfo 给的光标也是按 DPI
// 虚拟化缩放过的副本（位图与热点一起缩）。进程清单虽已声明 PerMonitorV2，显式进入之后这条约定才不靠运气；
// GDI 对象也要求在创建它的线程上用，正好是同一段。
func scLockPerMonitorV2Thread() (unlock func()) {
	runtime.LockOSThread()
	if err := procScSetThreadDpiContext.Find(); err != nil {
		// 早于 Windows 10 1703 的系统没有这个 API：清单声明的 PerMonitorV2 在那里本就不生效，保持线程原样。
		return runtime.UnlockOSThread
	}
	previous, _, _ := procScSetThreadDpiContext.Call(scDPIContextPerMonitorV2)
	return func() {
		procScSetThreadDpiContext.Call(previous)
		runtime.UnlockOSThread()
	}
}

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
	defer scLockPerMonitorV2Thread()()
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
// 与 BMP 正文一致。CAPTUREBLT 让分层窗口也入镜；鼠标指针不入镜（要指针用 GrabWithCursor）。
func (winPlatform) Grab(m Monitor, buf []byte) (Frame, error) {
	return grab(m, buf, false)
}

// GrabWithCursor 同 Grab，但把鼠标指针画进画面（设置里开了「指针入图」）。指针正被隐藏、不在这块屏上、
// 或取不到形状时照常抓帧，只是没有指针——它是锦上添花，不能因为它让抓帧失败。
func (winPlatform) GrabWithCursor(m Monitor, buf []byte) (Frame, error) {
	return grab(m, buf, true)
}

func grab(m Monitor, buf []byte, withCursor bool) (Frame, error) {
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

	// GDI 对象只在创建它的线程上用，线程还得是 PerMonitorV2（物理像素 1:1）：建、用、删都在同一段里。
	defer scLockPerMonitorV2Thread()()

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
	// 指针画在还选着这张位图的内存 DC 上（彩色的与单色的光标都由 DrawIconEx 自己合成）。
	if withCursor {
		scDrawCursor(mem, m)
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

// ---- 鼠标指针入图 ----

const (
	// scCURSOR_SHOWING：CURSORINFO.flags 里「指针正被显示」那一位。
	scCURSOR_SHOWING = 0x1
	// scDI_NORMAL：DrawIconEx 画彩色层与掩码层（单色光标只有掩码，也走这一档）。
	scDI_NORMAL = 0x3
	// scCursorReach 是指针图的最大边长：绘制原点离屏超过它，整只指针必然在这块屏之外。
	scCursorReach = 256
)

// scCursorInfo 是 Win32 的 CURSORINFO；scIconInfo 是 ICONINFO（取指针图里的热点偏移）。
type scCursorInfo struct {
	Size   uint32
	Flags  uint32
	Cursor uintptr
	X, Y   int32
}

type scIconInfo struct {
	Icon  int32
	HotX  uint32
	HotY  uint32
	Mask  uintptr
	Color uintptr
}

var (
	procScGetCursorInfo       = scUser32.NewProc("GetCursorInfo")
	procScGetIconInfo         = scUser32.NewProc("GetIconInfo")
	procScDrawIconEx          = scUser32.NewProc("DrawIconEx")
	procScSetThreadDpiContext = scUser32.NewProc("SetThreadDpiAwarenessContext")
)

// scDrawCursor 把当前的鼠标指针画进 memDC 里选着的位图（此刻是一块显示器 m 的画面）。指针正被隐藏、
// 或取不到形状时直接返回：指针入图是可选的修饰，抓帧本身不能受它牵连。
func scDrawCursor(mem uintptr, m Monitor) {
	var ci scCursorInfo
	ci.Size = uint32(unsafe.Sizeof(ci))
	if r, _, _ := procScGetCursorInfo.Call(uintptr(unsafe.Pointer(&ci))); r == 0 || ci.Flags&scCURSOR_SHOWING == 0 || ci.Cursor == 0 {
		return
	}
	scDrawCursorIcon(mem, m, ci.Cursor, int(ci.X), int(ci.Y))
}

// scDrawCursorIcon 把光标 cursor 画进 memDC 里选着的位图，它的热点落在虚拟桌面的 (px, py)；整只光标都在
// 这块屏之外就不画。GetIconInfo 给出的两张位图是本调用方该释放的副本；光标句柄是系统的共享句柄，不能销毁。
func scDrawCursorIcon(mem uintptr, m Monitor, cursor uintptr, px, py int) {
	// 调用方已把线程切到 PerMonitorV2（见 scLockPerMonitorV2Thread）：不感知 DPI 的线程上，GetIconInfo 给的
	// 是按 DPI 虚拟化缩放过的副本（位图与热点一起缩），画出来的指针就不是屏幕上的样子了。
	var ii scIconInfo
	if r, _, _ := procScGetIconInfo.Call(cursor, uintptr(unsafe.Pointer(&ii))); r == 0 {
		return
	}
	if ii.Mask != 0 {
		defer procScDeleteObject.Call(ii.Mask)
	}
	if ii.Color != 0 {
		defer procScDeleteObject.Call(ii.Color)
	}
	x, y, ok := cursorOrigin(m, px, py, int32(ii.HotX), int32(ii.HotY))
	if !ok {
		return
	}
	// cx = cy = 0：按光标自己的像素尺寸画。光标本就是按它所在那块屏的 DPI 加载的物理像素，1:1 画才是
	// 用户看到的样子（PerMonitorV2 线程上实测不缩放；缩放只发生在不感知 DPI 的线程上）。
	procScDrawIconEx.Call(mem, uintptr(int32(x)), uintptr(int32(y)), cursor, 0, 0, 0, 0, scDI_NORMAL)
}

// cursorOrigin 把指针热点在虚拟桌面里的位置换算成这块屏的位图里的绘制原点：指针尖端落在热点上，
// 所以原点 = 热点位置 − 热点在光标图里的偏移 − 本屏原点。原点离屏太远（整只指针必然在屏外）就不画。
// 坐标用的是进程的 DPI 感知上下文（PerMonitorV2）下的物理像素，与 BitBlt 取屏同一套。
func cursorOrigin(m Monitor, px, py int, hotX, hotY int32) (x, y int, ok bool) {
	x, y = px-int(hotX)-m.X, py-int(hotY)-m.Y
	if x <= -scCursorReach || y <= -scCursorReach || x >= m.Width+scCursorReach || y >= m.Height+scCursorReach {
		return 0, 0, false
	}
	return x, y, true
}

// ---- 鼠标位置 ----

type scPoint struct{ X, Y int32 }

func (winPlatform) CursorPosition() (int, int, error) {
	defer scLockPerMonitorV2Thread()()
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
	defer scLockPerMonitorV2Thread()()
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
