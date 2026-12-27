//go:build windows

package winutil

// bubble_windows.go：屏幕上的倒计时气泡——一枚不抢焦点的置顶圆形小窗，纯 GDI 画数字。
// 给「延迟截图」用：用户要在倒计时里把悬停提示 / 右键菜单摆出来，气泡一抢焦点它们就收起了。
// 不走 Wails 窗口：WebView2 冷启动常常一秒以上，三五秒的倒计时等不起；一次性的提示也不该
// 再起一个渲染进程。
//
// 线程模型：一枚气泡一条带消息循环的 OS 线程（窗口只在创建它的线程上用）。跨线程的控制只有
// Close，经 PostMessage 送回窗口线程。窗口过程是包级的 syscall.NewCallback（回调必须是包级写法），
// 它只做三件事——画数字、每秒减一、记下结局并销毁窗口；对调用方的通知（OnEnd / OnCancel）留在
// 消息循环退出之后由窗口线程自己发：那时窗口已经不在屏幕上，回调也不跑在 syscall 回调里
// （那里面的 panic 是整个进程的 fatal error）。窗口 → 状态的查找走「互斥锁保护的包级表」，
// 不在回调里把 uintptr 还原成指针（go vet 的 unsafeptr）。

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

const (
	// bubbleFade 是收窗到通知「数完了」之间的间隔：等合成器把窗口的移除画出来，免得气泡被截进画面。
	bubbleFade = 60 * time.Millisecond
	// bubbleTick 是倒计时每格的时长。
	bubbleTick = 1000
)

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
	run, err := createBubble(opts)
	if err != nil {
		ready <- bubbleResult{err: err}
		return
	}
	ready <- bubbleResult{bubble: &Bubble{hwnd: run.hwnd}}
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
	// 出错退出时窗口可能还在：收掉它（WM_DESTROY 里顺带清 GDI 对象）。已经不在了就是一次空调用。
	procBubbleDestroyWindow.Call(run.hwnd)
	// 窗口已经从屏幕上消失了，这才通知调用方。数完的那种再等合成器出一帧，免得气泡被截进画面。
	switch run.outcome {
	case bubbleEnded:
		time.Sleep(bubbleFade)
		if opts.OnEnd != nil {
			opts.OnEnd()
		}
	case bubbleCancelled:
		if opts.OnCancel != nil {
			opts.OnCancel()
		}
	}
}

// bubbleOutcome 是一枚气泡的结局，由窗口过程记下、消息循环退出后照着它通知调用方。
type bubbleOutcome uint8

const (
	bubbleStillCounting bubbleOutcome = iota
	bubbleEnded                       // 数到 0
	bubbleCancelled                   // 被点了一下
	bubbleClosed                      // 外面要求收掉（Close）：不通知
)

// bubbleRun 是一枚气泡在它自己的窗口线程上的全部状态：剩余秒数、它自己的 GDI 对象与结局。
type bubbleRun struct {
	opts    CountdownOptions
	hwnd    uintptr
	left    int
	size    int
	hasCap  bool
	brush   uintptr
	numFont uintptr
	capFont uintptr
	outcome bubbleOutcome
}

// createBubble 在调用线程上建窗并显示（不激活）；半途失败时把已建的东西都清掉，错误里带上系统给的缘由。
func createBubble(opts CountdownOptions) (*bubbleRun, error) {
	instance, _, err := procBubbleGetModuleHandle.Call(0)
	if instance == 0 {
		return nil, fmt.Errorf("取模块句柄失败：%v", err)
	}
	class, err := registerBubbleClass(instance)
	if err != nil {
		return nil, err
	}
	x, y, size := bubbleRect(opts.X, opts.Y, opts.Scale)
	hwnd, _, callErr := procBubbleCreateWindow.Call(
		wsExTopmost|wsExToolWindow|wsExLayered|wsExNoActivate,
		uintptr(unsafe.Pointer(class)), 0, wsPopup,
		uintptr(int32(x)), uintptr(int32(y)), uintptr(size), uintptr(size), 0, 0, instance, 0)
	if hwnd == 0 {
		return nil, fmt.Errorf("建窗失败：%v", callErr)
	}
	run := newBubbleRun(opts, hwnd, size)
	if run.brush == 0 || run.numFont == 0 || (run.hasCap && run.capFont == 0) {
		what := "字体"
		if run.brush == 0 {
			what = "画刷"
		}
		run.release()
		destroyUnshownBubble(hwnd)
		return nil, fmt.Errorf("建%s失败", what)
	}
	bubblePut(hwnd, run)
	// 整窗就是一个圆形区域：命中与绘制都按圆来，不用自己算。
	if region, _, _ := procBubbleCreateEllipticRgn.Call(0, 0, uintptr(size), uintptr(size)); region != 0 {
		if ok, _, _ := procBubbleSetWindowRgn.Call(hwnd, region, 1); ok == 0 {
			procBubbleDeleteObject.Call(region) // 系统没接管：自己删，别漏一个区域句柄
		}
	}
	procBubbleSetLayeredAttributes.Call(hwnd, 0, bubbleAlpha, lwaAlpha)
	procBubbleSetWindowPos.Call(hwnd, hwndTopmost, 0, 0, 0, 0, swpNoMove|swpNoSize|swpNoActivate|swpShowWindow)
	if timer, _, timerErr := procBubbleSetTimer.Call(hwnd, 1, bubbleTick, 0); timer == 0 {
		// 没有定时器就永远不会倒数：按建窗失败处理，别在屏幕上留一枚不动的气泡。
		destroyUnshownBubble(hwnd)
		return nil, fmt.Errorf("设定时器失败：%v", timerErr)
	}
	return run, nil
}

// destroyUnshownBubble 建窗半途失败时用：销毁窗口（WM_DESTROY 里会摘表、释放 GDI 对象），并把
// WM_DESTROY 顺手投出的 WM_QUIT 从本线程的消息队列里拿掉——这条 OS 线程会回到 Go 的线程池被复用，
// 留着它，下一个在这条线程上建的窗口一进消息循环就会「收到退出」。
func destroyUnshownBubble(hwnd uintptr) {
	procBubbleDestroyWindow.Call(hwnd)
	var msg bubbleMsg
	procBubblePeekMessage.Call(uintptr(unsafe.Pointer(&msg)), 0, wmQuit, wmQuit, pmRemove)
}

func newBubbleRun(opts CountdownOptions, hwnd uintptr, size int) *bubbleRun {
	scale := bubbleScale(opts.Scale)
	run := &bubbleRun{opts: opts, hwnd: hwnd, left: max(opts.Seconds, 1), size: size, hasCap: opts.Caption != ""}
	run.brush, _, _ = procBubbleCreateBrush.Call(bubbleBackColor)
	// 字高取负 = 按字符高度的逻辑单位（这里是物理像素）定字号。
	run.numFont = createBubbleFont(int32(-math.Round(46*scale)), fwSemibold, "Segoe UI")
	if run.hasCap {
		run.capFont = createBubbleFont(int32(-math.Round(13*scale)), fwNormal, "Microsoft YaHei UI")
	}
	return run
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
func (run *bubbleRun) release() {
	for _, obj := range []uintptr{run.brush, run.numFont, run.capFont} {
		if obj != 0 {
			procBubbleDeleteObject.Call(obj)
		}
	}
	run.brush, run.numFont, run.capFont = 0, 0, 0
}

// ---- 窗口 → 状态 ----

var (
	bubbleMu  sync.Mutex
	bubbleLut map[uintptr]*bubbleRun
)

func bubblePut(hwnd uintptr, run *bubbleRun) {
	bubbleMu.Lock()
	defer bubbleMu.Unlock()
	if bubbleLut == nil {
		bubbleLut = map[uintptr]*bubbleRun{}
	}
	bubbleLut[hwnd] = run
}

// bubbleTake 摘掉一枚气泡的状态（窗口正在销毁）。
func bubbleTake(hwnd uintptr) *bubbleRun {
	bubbleMu.Lock()
	defer bubbleMu.Unlock()
	run := bubbleLut[hwnd]
	delete(bubbleLut, hwnd)
	return run
}

func bubbleGet(hwnd uintptr) *bubbleRun {
	bubbleMu.Lock()
	defer bubbleMu.Unlock()
	return bubbleLut[hwnd]
}

// ---- 窗口过程 ----

// bubbleWndProc 气泡的窗口过程：画数字、每秒减一、被点一下取消。它只记结局、销毁窗口，不通知调用方
// （通知在消息循环退出之后由窗口线程自己发）。
func bubbleWndProc(hwnd, msg, wparam, lparam uintptr) (result uintptr) {
	// 窗口过程里不能让 panic 穿过 syscall 回调边界（那是运行时的 fatal error，整个进程就没了）：
	// 兜住，按「这条消息没处理」回去。
	defer func() {
		if recover() != nil {
			result = 0
		}
	}()
	switch msg {
	case wmPaint:
		if run := bubbleGet(hwnd); run != nil {
			paintBubble(hwnd, run)
		}
		return 0
	case wmTimer:
		if run := bubbleGet(hwnd); run != nil && run.left > 0 {
			run.left--
			if run.left <= 0 {
				run.outcome = bubbleEnded
				procBubbleDestroyWindow.Call(hwnd)
			} else {
				procBubbleInvalidateRect.Call(hwnd, 0, 1)
			}
		}
		return 0
	case wmLButtonDown, wmRButtonDown:
		if run := bubbleGet(hwnd); run != nil {
			run.outcome = bubbleCancelled
		}
		procBubbleDestroyWindow.Call(hwnd)
		return 0
	case wmMouseActivate:
		return maNoActivate
	case wmBubbleClose:
		if run := bubbleGet(hwnd); run != nil {
			run.outcome = bubbleClosed
		}
		procBubbleDestroyWindow.Call(hwnd)
		return 0
	case wmDestroy:
		if run := bubbleTake(hwnd); run != nil {
			run.release()
		}
		procBubblePostQuitMessage.Call(0)
		return 0
	}
	result, _, _ = procBubbleDefWindowProc.Call(hwnd, msg, wparam, lparam)
	return result
}

// paintBubble 画一枚气泡：深色圆底 + 居中的数字 + 可选的一行小字。
func paintBubble(hwnd uintptr, run *bubbleRun) {
	var ps bubblePaintStruct
	hdc, _, _ := procBubbleBeginPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))
	if hdc == 0 {
		return
	}
	defer procBubbleEndPaint.Call(hwnd, uintptr(unsafe.Pointer(&ps)))
	full := bubbleRectR{Right: int32(run.size), Bottom: int32(run.size)}
	procBubbleFillRect.Call(hdc, uintptr(unsafe.Pointer(&full)), run.brush)
	procBubbleSetBkMode.Call(hdc, transparentBk)
	if !run.hasCap {
		drawBubbleText(hdc, strconv.Itoa(run.left), run.numFont, bubbleNumColor, full)
		return
	}
	// 带小字时数字占上面约六成，小字在它下面那条带子里居中。
	num := bubbleRectR{Right: int32(run.size), Bottom: int32(float64(run.size) * 0.64)}
	caption := bubbleRectR{Top: int32(float64(run.size) * 0.64), Right: int32(run.size), Bottom: int32(float64(run.size) * 0.86)}
	drawBubbleText(hdc, strconv.Itoa(run.left), run.numFont, bubbleNumColor, num)
	drawBubbleText(hdc, run.opts.Caption, run.capFont, bubbleCapColor, caption)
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

	wmQuit          = 0x12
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
	pmRemove         = 0x1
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
// hInstance 紧跟在两个 int 之后——多塞一个填充就把 cbSize 报大，RegisterClassExW 直接报参数错误；
// MSG 的 wParam 在 x64 下靠编译器自动补的填充对齐到 8，在 32 位下紧跟着 message，手工塞填充反而错位。
// 尺寸由 TestWin32StructLayout 钉住。
type bubbleRectR struct{ Left, Top, Right, Bottom int32 }

type bubbleMsg struct {
	Hwnd    uintptr
	Message uint32
	Wparam  uintptr
	Lparam  uintptr
	Time    uint32
	Pt      [2]int32
	// lPrivate：只有新一点的 SDK 才有这一格，多留一个字节槽，GetMessage 写不写都行。
	_ uint32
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
	procBubbleIsWindow             = bubbleUser32.NewProc("IsWindow")
	procBubbleDefWindowProc        = bubbleUser32.NewProc("DefWindowProcW")
	procBubbleSetWindowRgn         = bubbleUser32.NewProc("SetWindowRgn")
	procBubbleSetLayeredAttributes = bubbleUser32.NewProc("SetLayeredWindowAttributes")
	procBubbleSetWindowPos         = bubbleUser32.NewProc("SetWindowPos")
	procBubbleSetTimer             = bubbleUser32.NewProc("SetTimer")
	procBubbleInvalidateRect       = bubbleUser32.NewProc("InvalidateRect")
	procBubbleGetMessage           = bubbleUser32.NewProc("GetMessageW")
	procBubblePeekMessage          = bubbleUser32.NewProc("PeekMessageW")
	procBubbleTranslateMessage     = bubbleUser32.NewProc("TranslateMessage")
	procBubbleDispatchMessage      = bubbleUser32.NewProc("DispatchMessageW")
	procBubblePostMessage          = bubbleUser32.NewProc("PostMessageW")
	procBubblePostQuitMessage      = bubbleUser32.NewProc("PostQuitMessage")
	procBubbleBeginPaint           = bubbleUser32.NewProc("BeginPaint")
	procBubbleEndPaint             = bubbleUser32.NewProc("EndPaint")
	procBubbleFillRect             = bubbleUser32.NewProc("FillRect")
	procBubbleLoadCursor           = bubbleUser32.NewProc("LoadCursorW")
	procBubbleDrawText             = bubbleUser32.NewProc("DrawTextW")
	procBubbleSetBkMode            = bubbleGdi32.NewProc("SetBkMode")
	procBubbleSetTextColor         = bubbleGdi32.NewProc("SetTextColor")
	procBubbleSelectObject         = bubbleGdi32.NewProc("SelectObject")
	procBubbleCreateBrush          = bubbleGdi32.NewProc("CreateSolidBrush")
	procBubbleCreateFont           = bubbleGdi32.NewProc("CreateFontW")
	procBubbleCreateEllipticRgn    = bubbleGdi32.NewProc("CreateEllipticRgn")
	procBubbleDeleteObject         = bubbleGdi32.NewProc("DeleteObject")
	procBubbleGetModuleHandle      = bubbleKernel.NewProc("GetModuleHandleW")
)
