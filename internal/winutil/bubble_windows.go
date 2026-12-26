//go:build windows

package winutil

// bubble_windows.go：屏幕上的倒计时气泡——一枚不抢焦点的置顶圆形小窗，纯 GDI 画数字。
// 给「延迟截图」用：用户要在倒计时里把悬停提示 / 右键菜单摆出来，气泡一抢焦点它们就收起了。
// 不走 Wails 窗口：WebView2 冷启动常常一秒以上，三五秒的倒计时等不起；一次性的提示也不该
// 再起一个渲染进程。
//
// 线程模型：一枚气泡一条带消息循环的 OS 线程（窗口只在创建它的线程上用）。跨线程的控制只有
// Close，经 PostMessage 送回窗口线程。窗口过程是包级的 syscall.NewCallback（回调必须是包级写法），
// 窗口 → 状态的查找走「互斥锁保护的包级表」，不在回调里把 uintptr 还原成指针（go vet 的 unsafeptr）。

import (
	"fmt"
	"math"
	"runtime"
	"strconv"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

// Close 立刻收起气泡，不触发 OnEnd / OnCancel（截图已由别的入口开始时用它收尾）。
func (b *Bubble) Close() {
	if b == nil || b.hwnd == 0 {
		return
	}
	procBubblePostMessage.Call(b.hwnd, wmBubbleClose, 0, 0)
}

// bubbleDIP 是气泡的基准直径（96 dpi 下的逻辑像素）。
const bubbleDIP = 116

// bubbleFade 是收窗到通知「数完了」之间的间隔：等合成器把窗口的移除画出来，免得气泡被截进画面。
const bubbleFade = 60 * time.Millisecond

// bubbleScale 归一缩放比（没给、或离谱的按 1 算）。
func bubbleScale(scale float64) float64 {
	if scale <= 0 || math.IsNaN(scale) || scale > 8 {
		return 1
	}
	return scale
}

// bubbleRect 给出气泡的左上角与边长：中心落在 (cx, cy)，边长按缩放比取整。
func bubbleRect(cx, cy int, scale float64) (x, y, size int) {
	size = int(math.Round(bubbleDIP * bubbleScale(scale)))
	return cx - size/2, cy - size/2, size
}

// ShowCountdown 在屏幕上弹一枚倒计时气泡并立即返回：数到 0 调 OnEnd，被点一下调 OnCancel。
// 弹不出来（系统资源紧张等）时气泡为 nil，err 说明是哪一步——调用方记进日志，再决定没有倒计时
// 可看时怎么办。
func ShowCountdown(opts CountdownOptions) (*Bubble, error) {
	ready := make(chan bubbleResult)
	go runBubble(opts, ready)
	got := <-ready
	return got.bubble, got.err
}

// bubbleResult 是窗口线程建完窗给调用方的回执。
type bubbleResult struct {
	bubble *Bubble
	err    error
}

func runBubble(opts CountdownOptions, ready chan<- bubbleResult) {
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	hwnd, err := createBubble(opts)
	if err != nil {
		ready <- bubbleResult{err: err}
		return
	}
	ready <- bubbleResult{bubble: &Bubble{hwnd: hwnd}}
	var msg bubbleMsg
	for {
		r, _, _ := procBubbleGetMessage.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0)
		// GetMessage 返回 0 = 收到 WM_QUIT，-1 = 出错：两者都结束循环。
		if int32(r) == 0 || int32(r) == -1 {
			break
		}
		procBubbleTranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
		procBubbleDispatchMessage.Call(uintptr(unsafe.Pointer(&msg)))
	}
}

// createBubble 在调用线程上建窗并显示（不激活）；半途失败时把已建的东西都清掉，错误里带上系统给的缘由。
func createBubble(opts CountdownOptions) (uintptr, error) {
	instance, _, err := procBubbleGetModuleHandle.Call(0)
	if instance == 0 {
		return 0, fmt.Errorf("取模块句柄失败：%v", err)
	}
	class, err := registerBubbleClass(instance)
	if err != nil {
		return 0, err
	}
	x, y, size := bubbleRect(opts.X, opts.Y, opts.Scale)
	hwnd, _, err := procBubbleCreateWindow.Call(
		wsExTopmost|wsExToolWindow|wsExLayered|wsExNoActivate,
		uintptr(unsafe.Pointer(class)), 0, wsPopup,
		uintptr(int32(x)), uintptr(int32(y)), uintptr(size), uintptr(size), 0, 0, instance, 0)
	if hwnd == 0 {
		return 0, fmt.Errorf("建窗失败：%v", err)
	}
	st := newBubbleState(opts, size)
	if st.brush == 0 || st.numFont == 0 || (st.hasCap && st.capFont == 0) {
		what := "字体"
		if st.brush == 0 {
			what = "画刷"
		}
		st.release()
		procBubbleDestroyWindow.Call(hwnd)
		return 0, fmt.Errorf("建%s失败", what)
	}
	bubblePut(hwnd, st)
	// 整窗就是一个圆形区域：命中与绘制都按圆来，不用自己算。
	if region, _, _ := procBubbleCreateEllipticRgn.Call(0, 0, uintptr(size), uintptr(size)); region != 0 {
		// SetWindowRgn 成功后区域归系统管，这里不用删。
		procBubbleSetWindowRgn.Call(hwnd, region, 1)
	}
	procBubbleSetLayeredAttributes.Call(hwnd, 0, bubbleAlpha, lwaAlpha)
	procBubbleSetWindowPos.Call(hwnd, hwndTopmost, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoActivate|swpShowWindow)
	procBubbleSetTimer.Call(hwnd, 1, 1000, 0)
	return hwnd, nil
}

// bubbleState 是一枚气泡在窗口线程上用的东西：剩余秒数与它自己的 GDI 对象。
type bubbleState struct {
	opts    CountdownOptions
	left    int
	size    int
	hasCap  bool
	brush   uintptr
	numFont uintptr
	capFont uintptr
}

func newBubbleState(opts CountdownOptions, size int) *bubbleState {
	scale := bubbleScale(opts.Scale)
	st := &bubbleState{opts: opts, left: max(opts.Seconds, 1), size: size, hasCap: opts.Caption != ""}
	st.brush, _, _ = procBubbleCreateBrush.Call(bubbleBackColor)
	// 字高取负 = 按字符高度的逻辑单位（这里是物理像素）定字号。
	numPx := int32(-math.Round(46 * scale))
	capPx := int32(-math.Round(13 * scale))
	st.numFont = createBubbleFont(numPx, fwSemibold, "Segoe UI")
	if st.hasCap {
		st.capFont = createBubbleFont(capPx, fwNormal, "Microsoft YaHei UI")
	}
	return st
}

func createBubbleFont(height int32, weight uintptr, face string) uintptr {
	ptr, err := syscall.UTF16PtrFromString(face)
	if err != nil {
		return 0
	}
	// CreateFontW(字高, 字宽, 倾斜, 方向, 字重, 斜体, 下划线, 删除线, 字符集, 输出精度, 裁剪精度, 质量, 字距族, 字体名)。
	font, _, _ := procBubbleCreateFont.Call(uintptr(height), 0, 0, 0, weight, 0, 0, 0,
		defaultCharset, 0, 0, cleartypeQuality, 0, uintptr(unsafe.Pointer(ptr)))
	return font
}

// release 释放这枚气泡的 GDI 对象（WM_DESTROY 与建窗半途失败共用）。
func (st *bubbleState) release() {
	for _, obj := range []uintptr{st.brush, st.numFont, st.capFont} {
		if obj != 0 {
			procBubbleDeleteObject.Call(obj)
		}
	}
	st.brush, st.numFont, st.capFont = 0, 0, 0
}

// ---- 窗口 → 状态 ----

var (
	bubbleMu  sync.Mutex
	bubbleLut map[uintptr]*bubbleState
)

func bubblePut(hwnd uintptr, st *bubbleState) {
	bubbleMu.Lock()
	defer bubbleMu.Unlock()
	if bubbleLut == nil {
		bubbleLut = map[uintptr]*bubbleState{}
	}
	bubbleLut[hwnd] = st
}

// bubbleTake 摘掉一枚气泡的状态（窗口正在销毁）。
func bubbleTake(hwnd uintptr) *bubbleState {
	bubbleMu.Lock()
	defer bubbleMu.Unlock()
	st := bubbleLut[hwnd]
	delete(bubbleLut, hwnd)
	return st
}

func bubbleGet(hwnd uintptr) *bubbleState {
	bubbleMu.Lock()
	defer bubbleMu.Unlock()
	return bubbleLut[hwnd]
}

// ---- 窗口过程 ----

// bubbleWndProc 气泡的窗口过程：画数字、每秒减一、被点一下取消。所有动作都只在窗口线程上发生。
func bubbleWndProc(hwnd, msg, wparam, lparam uintptr) uintptr {
	switch msg {
	case wmPaint:
		if st := bubbleGet(hwnd); st != nil {
			paintBubble(hwnd, st)
		}
		return 0
	case wmTimer:
		if st := bubbleGet(hwnd); st != nil && st.left > 0 {
			st.left--
			if st.left <= 0 {
				finishBubble(hwnd, st, true)
			} else {
				procBubbleInvalidateRect.Call(hwnd, 0, 1)
			}
		}
		return 0
	case wmLButtonDown, wmRButtonDown:
		if st := bubbleGet(hwnd); st != nil {
			finishBubble(hwnd, st, false)
		}
		return 0
	case wmMouseActivate:
		return maNoActivate
	case wmBubbleClose:
		procBubbleDestroyWindow.Call(hwnd)
		return 0
	case wmDestroy:
		if st := bubbleTake(hwnd); st != nil {
			st.release()
		}
		procBubblePostQuitMessage.Call(0)
		return 0
	}
	result, _, _ := procBubbleDefWindowProc.Call(hwnd, msg, wparam, lparam)
	return result
}

// finishBubble 结束一枚倒计时：先把窗口从屏幕上收掉（WM_DESTROY 里顺带清 GDI 对象），再通知调用方。
func finishBubble(hwnd uintptr, st *bubbleState, natural bool) {
	procBubbleDestroyWindow.Call(hwnd)
	if !natural {
		if st.opts.OnCancel != nil {
			st.opts.OnCancel()
		}
		return
	}
	time.Sleep(bubbleFade)
	if st.opts.OnEnd != nil {
		st.opts.OnEnd()
	}
}

// paintBubble 画一枚气泡：深色圆底 + 居中的数字 + 可选的一行小字。
func paintBubble(hwnd uintptr, st *bubbleState) {
	var ps bubblePaintStruct
	hdc, _, _ := procBubbleBeginPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))
	if hdc == 0 {
		return
	}
	defer procBubbleEndPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))
	full := bubbleRectR{Right: int32(st.size), Bottom: int32(st.size)}
	procBubbleFillRect.Call(hdc, uintptr(unsafe.Pointer(&full)), st.brush)
	procBubbleSetBkMode.Call(hdc, transparentBk)
	if !st.hasCap {
		drawBubbleText(hdc, strconv.Itoa(st.left), st.numFont, bubbleNumColor, full)
		return
	}
	// 带小字时数字占上面约六成，小字在它下面那条带子里居中。
	num := bubbleRectR{Right: int32(st.size), Bottom: int32(float64(st.size) * 0.64)}
	caption := bubbleRectR{Top: int32(float64(st.size) * 0.64), Right: int32(st.size), Bottom: int32(float64(st.size) * 0.86)}
	drawBubbleText(hdc, strconv.Itoa(st.left), st.numFont, bubbleNumColor, num)
	drawBubbleText(hdc, st.opts.Caption, st.capFont, bubbleCapColor, caption)
}

func drawBubbleText(hdc uintptr, text string, font uintptr, color uintptr, rc bubbleRectR) {
	runes, err := syscall.UTF16FromString(text)
	if err != nil || len(runes) < 1 {
		return
	}
	procBubbleSetTextColor.Call(hdc, color)
	old, _, _ := procBubbleSelectObject.Call(hdc, font)
	if old != 0 && old != hgdiError {
		defer procBubbleSelectObject.Call(hdc, old)
	}
	procBubbleDrawText.Call(hdc, uintptr(unsafe.Pointer(&runes[0])), uintptr(len(runes)-1), uintptr(unsafe.Pointer(&rc)),
		dtCenter|dtVCenter|dtSingleLine|dtNoPrefix)
}

// ---- 窗口类 ----

var (
	bubbleClassOnce sync.Once
	bubbleClassName = syscall.StringToUTF16Ptr("CaDtDataLensCountdownBubble")
	bubbleClassErr  error
	// bubbleProc 是窗口过程的包级回调：syscall.NewCallback 的返回值必须保持包级引用。
	bubbleProc = syscall.NewCallback(bubbleWndProc)
)

// registerBubbleClass 每个进程只登记一次窗口类；返回类名指针。
func registerBubbleClass(instance uintptr) (*uint16, error) {
	bubbleClassOnce.Do(func() {
		cursor, _, _ := procBubbleLoadCursor.Call(0, idcArrow)
		wc := bubbleWndClass{
			Size: uint32(unsafe.Sizeof(bubbleWndClass{})), WndProc: bubbleProc, Instance: instance, Cursor: cursor,
			ClassName: uintptr(unsafe.Pointer(bubbleClassName)),
		}
		atom, _, err := procBubbleRegisterClass.Call(uintptr(unsafe.Pointer(&wc)))
		if atom == 0 {
			bubbleClassErr = fmt.Errorf("登记窗口类失败：%v", err)
		}
	})
	return bubbleClassName, bubbleClassErr
}

// ---- Win32 ----

const (
	bubbleAlpha = 236 // 整窗不透明度（0–255）：略透，不像贴在屏幕上的一块死色
	// COLORREF 是 0x00BBGGRR。
	bubbleBackColor = 0x00211D1C // 深灰 RGB(28, 29, 33)
	bubbleNumColor  = 0x00FFFFFF
	bubbleCapColor  = 0x00BEB6B2 // RGB(178, 182, 190)

	hgdiError      = ^uintptr(0) // HGDI_ERROR
	hwndTopmost    = ^uintptr(0) // HWND_TOPMOST
	wsPopup        = 0x80000000
	wsExTopmost    = 0x8
	wsExToolWindow = 0x80
	wsExLayered    = 0x80000
	wsExNoActivate = 0x8000000

	wmDestroy       = 0x2
	wmPaint         = 0xF
	wmMouseActivate = 0x21
	wmLButtonDown   = 0x201
	wmRButtonDown   = 0x204
	wmTimer         = 0x113
	wmBubbleClose   = 0x8000 + 1 // WM_APP+1：跨线程收窗
	maNoActivate    = 1

	swpNoMove        = 0x2
	swpNoSize        = 0x1
	swpNoActivate    = 0x10
	swpShowWindow    = 0x40
	lwaAlpha         = 0x2
	transparentBk    = 1
	dtCenter         = 0x1
	dtVCenter        = 0x4
	dtSingleLine     = 0x20
	dtNoPrefix       = 0x800
	fwNormal         = 400
	fwSemibold       = 600
	cleartypeQuality = 5
	defaultCharset   = 1
	idcArrow         = 32512
)

// bubbleRectR 是 RECT；bubbleMsg 是 MSG；bubblePaintStruct 是 PAINTSTRUCT；
// bubbleWndClass 是 WNDCLASSEXW。字段顺序与对齐按 Win32 的 C 布局来，不手工加填充：
// x64 下 PAINTSTRUCT 的 rcPaint 紧跟在 fErase 之后（RECT 只要求 4 字节对齐），WNDCLASSEXW 的
// hInstance 紧跟在两个 int 之后——多塞一个填充就把 cbSize 报大，RegisterClassExW 直接报参数错误。
// 尺寸由 TestWin32StructLayout 钉住。
type bubbleRectR struct{ Left, Top, Right, Bottom int32 }

type bubbleMsg struct {
	Hwnd    uintptr
	Message uint32
	_       uint32
	Wparam  uintptr
	Lparam  uintptr
	Time    uint32
	Pt      [2]int32
	_       uint32
}

type bubblePaintStruct struct {
	Hdc         uintptr
	FErase      int32
	RcPaint     bubbleRectR
	FRestore    int32
	FIncUpdate  int32
	RgbReserved [32]byte
}

type bubbleWndClass struct {
	Size, Style        uint32
	WndProc            uintptr
	ClsExtra, WndExtra int32
	Instance           uintptr
	Icon               uintptr
	Cursor             uintptr
	Background         uintptr
	MenuName           uintptr
	ClassName          uintptr
	IconSm             uintptr
}

var (
	bubbleUser32 = syscall.NewLazyDLL("user32.dll")
	bubbleGdi32  = syscall.NewLazyDLL("gdi32.dll")
	bubbleKernel = syscall.NewLazyDLL("kernel32.dll")

	procBubbleRegisterClass        = bubbleUser32.NewProc("RegisterClassExW")
	procBubbleCreateWindow         = bubbleUser32.NewProc("CreateWindowExW")
	procBubbleDestroyWindow        = bubbleUser32.NewProc("DestroyWindow")
	procBubbleDefWindowProc        = bubbleUser32.NewProc("DefWindowProcW")
	procBubbleSetWindowRgn         = bubbleUser32.NewProc("SetWindowRgn")
	procBubbleSetLayeredAttributes = bubbleUser32.NewProc("SetLayeredWindowAttributes")
	procBubbleSetWindowPos         = bubbleUser32.NewProc("SetWindowPos")
	procBubbleSetTimer             = bubbleUser32.NewProc("SetTimer")
	procBubbleInvalidateRect       = bubbleUser32.NewProc("InvalidateRect")
	procBubbleGetMessage           = bubbleUser32.NewProc("GetMessageW")
	procBubbleTranslateMessage     = bubbleUser32.NewProc("TranslateMessage")
	procBubbleDispatchMessage      = bubbleUser32.NewProc("DispatchMessageW")
	procBubblePostMessage          = bubbleUser32.NewProc("PostMessageW")
	procBubblePostQuitMessage      = bubbleUser32.NewProc("PostQuitMessage")
	procBubbleBeginPaint           = bubbleUser32.NewProc("BeginPaint")
	procBubbleEndPaint             = bubbleUser32.NewProc("EndPaint")
	procBubbleFillRect             = bubbleUser32.NewProc("FillRect")
	procBubbleLoadCursor           = bubbleUser32.NewProc("LoadCursorW")
	procBubbleSetBkMode            = bubbleGdi32.NewProc("SetBkMode")
	procBubbleSetTextColor         = bubbleGdi32.NewProc("SetTextColor")
	procBubbleSelectObject         = bubbleGdi32.NewProc("SelectObject")
	procBubbleCreateBrush          = bubbleGdi32.NewProc("CreateSolidBrush")
	procBubbleCreateFont           = bubbleGdi32.NewProc("CreateFontW")
	procBubbleCreateEllipticRgn    = bubbleGdi32.NewProc("CreateEllipticRgn")
	procBubbleDeleteObject         = bubbleGdi32.NewProc("DeleteObject")
	procBubbleDrawText             = bubbleUser32.NewProc("DrawTextW")
	procBubbleGetModuleHandle      = bubbleKernel.NewProc("GetModuleHandleW")
)
