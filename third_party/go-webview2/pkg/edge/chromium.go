//go:build windows
// +build windows

package edge

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"github.com/wailsapp/go-webview2/internal/w32"
	"github.com/wailsapp/go-webview2/webviewloader"
	"golang.org/x/sys/windows"
)

type Rect = w32.Rect

func globalErrorHandler(err error) {
	if err == nil {
		return
	}

	fmt.Printf("[WebView2 Error] %v\n", err)

	stackBuf := make([]uintptr, 64)
	stackSize := runtime.Callers(2, stackBuf)
	frames := runtime.CallersFrames(stackBuf[:stackSize])

	fmt.Println("\nStack trace:")
	stackIndex := 1
	for {
		frame, more := frames.Next()
		if !more {
			break
		}
		log.Printf("%d: %s\n\t%s:%d\n", stackIndex, frame.Function, frame.File, frame.Line)
		stackIndex++
	}
}

type Chromium struct {
	hwnd    uintptr
	padding struct {
		Left   int32
		Top    int32
		Right  int32
		Bottom int32
	}

	controller *ICoreWebView2Controller
	webview    *ICoreWebView2
	inited     uintptr
	// 本地补丁：创建期的放弃标志与失败原因，见 Embed。
	createFailed                     uint32 // 创建期已有失败（原子）：Embed 的等待循环据此立即返回
	embedAborted                     uint32 // Embed 已放弃返回（原子）：迟到的完成回调据此收尾，不再往下建控制器
	embedErr                         error  // 最近一次创建期失败的原因（只在 Embed 所在线程读写）
	envCompleted                     *iCoreWebView2CreateCoreWebView2EnvironmentCompletedHandler
	controllerCompleted              *iCoreWebView2CreateCoreWebView2ControllerCompletedHandler
	webMessageReceived               *iCoreWebView2WebMessageReceivedEventHandler
	containsFullScreenElementChanged *ICoreWebView2ContainsFullScreenElementChangedEventHandler
	permissionRequested              *iCoreWebView2PermissionRequestedEventHandler
	webResourceRequested             *iCoreWebView2WebResourceRequestedEventHandler
	acceleratorKeyPressed            *ICoreWebView2AcceleratorKeyPressedEventHandler
	navigationCompleted              *ICoreWebView2NavigationCompletedEventHandler
	processFailed                    *ICoreWebView2ProcessFailedEventHandler

	environment            *ICoreWebView2Environment
	webview2RuntimeVersion string

	// Settings
	Debug                 bool
	DataPath              string
	BrowserPath           string
	AdditionalBrowserArgs []string
	// EmbedTimeout 是 Embed 等环境 / 控制器创建完成的上限（0 = embedDefaultTimeout）。
	// 本地补丁：上游的等待没有上限，见 Embed。
	EmbedTimeout time.Duration

	// permissions
	permissions      map[CoreWebView2PermissionKind]CoreWebView2PermissionState
	globalPermission *CoreWebView2PermissionState

	// Callbacks
	MessageCallback                          func(message string, sender *ICoreWebView2, args *ICoreWebView2WebMessageReceivedEventArgs)
	MessageWithAdditionalObjectsCallback     func(message string, sender *ICoreWebView2, args *ICoreWebView2WebMessageReceivedEventArgs)
	WebResourceRequestedCallback             func(request *ICoreWebView2WebResourceRequest, args *ICoreWebView2WebResourceRequestedEventArgs)
	NavigationCompletedCallback              func(sender *ICoreWebView2, args *ICoreWebView2NavigationCompletedEventArgs)
	ProcessFailedCallback                    func(sender *ICoreWebView2, args *ICoreWebView2ProcessFailedEventArgs)
	ContainsFullScreenElementChangedCallback func(sender *ICoreWebView2, args *ICoreWebView2ContainsFullScreenElementChangedEventArgs)
	AcceleratorKeyCallback                   func(uint) bool

	// Error handling
	globalErrorCallback func(error)

	shuttingDown bool

	// Resize debouncing
	lastBounds  *w32.Rect
	resizeTimer *time.Timer
}

func NewChromium() *Chromium {
	e := &Chromium{}
	/*
	 All these handlers are passed to native code through syscalls with 'uintptr(unsafe.Pointer(handler))' and we know
	 that a pointer to those will be kept in the native code. Furthermore these handlers als contain pointer to other Go
	 structs like the vtable.
	 This violates the unsafe.Pointer rule '(4) Conversion of a Pointer to a uintptr when calling syscall.Syscall.' because
	 theres no guarantee that Go doesn't move these objects.
	 AFAIK currently the Go runtime doesn't move HEAP objects, so we should be safe with these handlers. But they don't
	 guarantee it, because in the future Go might use a compacting GC.
	 There's a proposal to add a runtime.Pin function, to prevent moving pinned objects, which would allow to easily fix
	 this issue by just pinning the handlers. The https://go-review.googlesource.com/c/go/+/367296/ should land in Go 1.19.
	*/
	e.envCompleted = newICoreWebView2CreateCoreWebView2EnvironmentCompletedHandler(e)
	e.controllerCompleted = newICoreWebView2CreateCoreWebView2ControllerCompletedHandler(e)
	e.webMessageReceived = newICoreWebView2WebMessageReceivedEventHandler(e)
	e.permissionRequested = newICoreWebView2PermissionRequestedEventHandler(e)
	e.webResourceRequested = newICoreWebView2WebResourceRequestedEventHandler(e)
	e.acceleratorKeyPressed = newICoreWebView2AcceleratorKeyPressedEventHandler(e)
	e.navigationCompleted = newICoreWebView2NavigationCompletedEventHandler(e)
	e.processFailed = newICoreWebView2ProcessFailedEventHandler(e)
	e.containsFullScreenElementChanged = newICoreWebView2ContainsFullScreenElementChangedEventHandler(e)
	/*
		// Pinner seems to panic in some cases as reported on Discord, maybe during shutdown when GC detects pinned objects
		// to be released that have not been unpinned.
		// It would also be better to use our ComBridge for this event handlers implementation instead of pinning them.
		// So all COM Implementations on the go-side use the same code.
		var pinner runtime.Pinner
		pinner.Pin(e.envCompleted)
		pinner.Pin(e.controllerCompleted)
		pinner.Pin(e.webMessageReceived)
		pinner.Pin(e.permissionRequested)
		pinner.Pin(e.webResourceRequested)
		pinner.Pin(e.acceleratorKeyPressed)
		pinner.Pin(e.navigationCompleted)
		pinner.Pin(e.processFailed)
		pinner.Pin(e.containsFullScreenElementChanged)
	*/
	e.permissions = make(map[CoreWebView2PermissionKind]CoreWebView2PermissionState)
	e.globalErrorCallback = globalErrorHandler
	return e
}

// MarkShuttingDown quiesces event dispatch without claiming ownership of Close.
// Embedded browser hosts use this before closing their own controller.
func (e *Chromium) MarkShuttingDown() {
	e.shuttingDown = true
}

// ShuttingDown is called by the Wails WM_CLOSE handler on the WebView owner STA.
// 本地补丁：HWND destruction alone need not break the controller/event COM cycle.
// Initiate the documented synchronous Close while the owner can still service it;
// browser process reaping remains asynchronous. Do not kill or poll other apps.
func (e *Chromium) ShuttingDown() {
	if e.shuttingDown {
		return
	}
	e.MarkShuttingDown()
	// A re-entrant native callback observes shutdown before we close. The late
	// Embed completion path releases an unclaimed controller rather than opening it.
	atomic.StoreUint32(&e.embedAborted, 1)
	controller, view, env := e.controller, e.webview, e.environment
	e.controller, e.webview, e.environment = nil, nil, nil
	atomic.StoreUintptr(&e.inited, 0)
	if controller != nil {
		if err := e.closeController(controller); err != nil {
			log.Printf("[WebView2] controller close failed: %v", err)
		}
	}
	if view != nil {
		view.Release()
	}
	if controller != nil {
		controller.Release()
	}
	if env != nil {
		env.vtbl.Release.Call(uintptr(unsafe.Pointer(env)))
	}
}

func (e *Chromium) errorCallback(err error) {
	// 本地补丁：上游在这里回调后无条件 os.Exit(1)。本仓把内嵌 WebView2
	// 跑在独立宿主线程上，页面 postMessage 非字符串等可恢复错误会走到这里，
	// 直接退进程等于整个应用闪退。改为只通知回调方，由调用方隔离故障实例。
	e.globalErrorCallback(err)
}

// guardCallback 统一兜住 COM 回调里的 panic：回调跑在原生派发帧上，Go panic 穿不过
// 原生栈，会直接终止整个进程（无日志、无 WER，表现为「网页一开程序就没了」）。
// 捕获后转给 errorCallback，由宿主隔离出错的实例，进程继续存活。
func (e *Chromium) guardCallback(name string, fn func()) {
	defer func() {
		if r := recover(); r != nil {
			e.errorCallback(fmt.Errorf("webview2 回调 %s 崩溃：%v\n%s", name, r, debug.Stack()))
		}
	}()
	fn()
}

// Runtime events already queued during Close must never resume application work.
func (e *Chromium) guardRuntimeCallback(name string, fn func()) {
	if !e.shuttingDown {
		e.guardCallback(name, fn)
	}
}

func (e *Chromium) SetErrorCallback(callback func(error)) {
	if callback != nil {
		e.globalErrorCallback = callback
	}
}

func (e *Chromium) Embed(hwnd uintptr) bool {

	var err error

	e.hwnd = hwnd

	dataPath := e.DataPath
	if dataPath == "" {
		currentExePath := make([]uint16, windows.MAX_PATH)
		_, err = windows.GetModuleFileName(windows.Handle(0), &currentExePath[0], windows.MAX_PATH)
		if err != nil {
			e.errorCallback(err)
		}
		currentExeName := filepath.Base(windows.UTF16ToString(currentExePath))
		dataPath = filepath.Join(os.Getenv("AppData"), currentExeName)
	}

	if e.BrowserPath != "" {
		if _, err = os.Stat(e.BrowserPath); errors.Is(err, os.ErrNotExist) {
			// 本地补丁：路径不存在就到此为止——上游记下失败后仍然继续建环境
			e.embedFail(fmt.Errorf("browser path '%s' does not exist", e.BrowserPath))
			return false
		}
	}

	browserArgs := strings.Join(e.AdditionalBrowserArgs, " ")
	// 本地补丁：创建在途期间把 e 登记保活——原生侧握着 e.controllerCompleted 的裸指针，
	// Embed 超时返回、调用方放手之后它不能被 GC 回收（否则迟到的回调就是释放后使用）
	embedKeepAlive(e, true)
	if err := createCoreWebView2EnvironmentWithOptions(e.BrowserPath, dataPath, e.envCompleted, browserArgs); err != nil {
		e.embedFail(fmt.Errorf("error calling Webview2Loader: %s", err.Error()))
		embedKeepAlive(e, false)
		return false
	}

	if e.webview2RuntimeVersion, err = webviewloader.GetAvailableCoreWebView2BrowserVersionString(e.BrowserPath); err != nil {
		e.embedFail(fmt.Errorf("error getting Webview2 runtime version: %s", err.Error()))
		// 环境创建已经发出去了：置「已放弃」并留在登记表里，迟到的环境回调自己收尾后撤登记
		atomic.StoreUint32(&e.embedAborted, 1)
		e.releasePartial()
		return false
	}

	// 本地补丁：等待加上限。上游在 GetMessageW 里无界等待完成回调；环境或
	// 控制器创建失败时 inited 永不置位，Embed 永不返回，调用线程从此卡在这个循环里
	// （故障注入实测：DataPath 建不出来 / BrowserPath 不存在，30s 后仍未返回）。本仓把
	// WebView2 跑在唯一的宿主线程上，卡死一次就没有第二次。现在：创建期的失败立即结束
	// 等待，超过 EmbedTimeout 也结束并报超时，两条路都释放半成品引用后返回 false。
	// 等待改成 MsgWaitForMultipleObjects + PeekMessage 轮询（与宿主线程同一个泵形态）。
	waitLimit := e.EmbedTimeout
	if waitLimit <= 0 {
		waitLimit = embedDefaultTimeout
	}
	deadline := time.Now().Add(waitLimit)
	var msg w32.Msg
	for atomic.LoadUintptr(&e.inited) == 0 {
		if atomic.LoadUint32(&e.createFailed) != 0 {
			// 失败是从完成回调里报出来的：不会再有迟到的回调，登记可以撤
			e.releasePartial()
			embedKeepAlive(e, false)
			return false
		}
		remaining := time.Until(deadline)
		if remaining <= 0 {
			err := fmt.Errorf("WebView2 创建超时（%.0fs 内环境 / 控制器未就绪）", waitLimit.Seconds())
			e.embedErr = err
			e.errorCallback(err)
			// 置「已放弃」：迟到的完成回调自己收尾（不建控制器 / 关掉迟到的控制器），到齐后撤登记
			atomic.StoreUint32(&e.embedAborted, 1)
			e.releasePartial()
			return false
		}
		if remaining > embedPollInterval {
			remaining = embedPollInterval
		}
		user32MsgWaitForMultipleObjects.Call(0, 0, 0, uintptr(remaining.Milliseconds()), qsAllInput)
		for {
			r, _, _ := user32PeekMessageW.Call(
				uintptr(unsafe.Pointer(&msg)),
				0,
				0,
				0,
				1, // PM_REMOVE
			)
			if r == 0 {
				break
			}
			w32.User32TranslateMessage.Call(uintptr(unsafe.Pointer(&msg)))
			w32.User32DispatchMessageW.Call(uintptr(unsafe.Pointer(&msg)))
		}
	}
	embedKeepAlive(e, false)
	e.Init("window.external={invoke:s=>window.chrome.webview.postMessage(s)}")
	return true
}

const (
	// embedDefaultTimeout 是 Embed 等待创建完成的默认上限（本地补丁）。实测创建最长约 20s
	// （首启 / 慢盘），留三倍余量；超时意味着运行时已经出了问题，再等也不会好。
	embedDefaultTimeout = 60 * time.Second
	// embedPollInterval 是等待循环的单次阻塞时长：回调经窗口消息到达，轮询只为兜超时。
	embedPollInterval = 50 * time.Millisecond
	// qsAllInput = QS_ALLINPUT：任何输入消息（含已投递的消息）都唤醒等待。
	qsAllInput = 0x04FF
)

// 本地补丁：创建在途的 Chromium 对象登记表。原生侧握着完成回调对象的裸指针，
// 调用方（Embed 的调用者）可能已经放手，这里留一份引用直到迟到的回调到齐。
var (
	embedPendingMu sync.Mutex
	embedPending   = map[*Chromium]struct{}{}
)

var (
	user32Embed                     = windows.NewLazySystemDLL("user32.dll")
	user32MsgWaitForMultipleObjects = user32Embed.NewProc("MsgWaitForMultipleObjects")
	user32PeekMessageW              = user32Embed.NewProc("PeekMessageW")
)

func embedKeepAlive(e *Chromium, add bool) {
	embedPendingMu.Lock()
	defer embedPendingMu.Unlock()
	if add {
		embedPending[e] = struct{}{}
		return
	}
	delete(embedPending, e)
}

// EmbedErr 返回最近一次 Embed 失败的原因（没有失败过返回 nil）。本地补丁：
// Embed 只返回 bool，具体原因以前只进 errorCallback 的日志，调用方没法把它报给用户。
func (e *Chromium) EmbedErr() error { return e.embedErr }

// embedFail 记下「创建期的失败」并通知调用方：Embed 的等待循环据此立即返回。
// 创建期跑在调用线程自己的泵上，这里的读写与等待循环同线程，不需要额外同步。
// 本地补丁。
func (e *Chromium) embedFail(err error) {
	atomic.StoreUint32(&e.createFailed, 1)
	e.embedErr = err
	e.errorCallback(err)
}

// closeController calls the named Close slot from the controller's IDL layout.
func (e *Chromium) closeController(controller *ICoreWebView2Controller) error {
	hr, _, _ := controller.vtbl.Close.Call(uintptr(unsafe.Pointer(controller)))
	if int32(hr) < 0 {
		return syscall.Errno(hr)
	}
	return nil
}

// releasePartial 释放创建半途留下的引用：环境已建、控制器没建成时，不还掉环境的引用，
// 浏览器进程会按这个用户数据目录常驻（锁目录、占内存）。成品的关闭走调用方的 Close，不在这里。
// 本地补丁。
func (e *Chromium) releasePartial() {
	if e.webview != nil {
		e.webview.Release()
		e.webview = nil
	}
	if e.controller != nil {
		e.closeController(e.controller)
		e.controller.Release()
		e.controller = nil
	}
	if e.environment != nil {
		e.environment.vtbl.Release.Call(uintptr(unsafe.Pointer(e.environment)))
		e.environment = nil
	}
	atomic.StoreUint32(&e.createFailed, 0)
}

func (e *Chromium) SetPadding(padding Rect) {
	if e.padding.Left == padding.Left && e.padding.Top == padding.Top &&
		e.padding.Right == padding.Right && e.padding.Bottom == padding.Bottom {

		return
	}

	e.padding.Left = padding.Left
	e.padding.Top = padding.Top
	e.padding.Right = padding.Right
	e.padding.Bottom = padding.Bottom
	e.Resize()
}

func (e *Chromium) ResizeWithBounds(bounds *Rect) {
	if e.hwnd == 0 {
		return
	}

	bounds.Top += e.padding.Top
	bounds.Bottom -= e.padding.Bottom
	bounds.Left += e.padding.Left
	bounds.Right -= e.padding.Right

	e.SetSize(*bounds)
}

func (e *Chromium) Resize() {
	if e.hwnd == 0 || e.shuttingDown {
		return
	}

	bounds, err := w32.GetClientRect(e.hwnd)
	if err != nil {
		e.errorCallback(err)
		return
	}

	e.ResizeWithBounds(&bounds)
}

func (e *Chromium) Navigate(url string) {
	err := e.webview.Navigate(url)
	if err != nil {
		e.errorCallback(err)
	}
}

func (e *Chromium) NavigateToString(content string) {
	err := e.webview.NavigateToString(content)
	if err != nil {
		e.errorCallback(err)
	}
}

func (e *Chromium) Init(script string) {
	err := e.webview.AddScriptToExecuteOnDocumentCreated(script, nil)
	if err != nil {
		e.errorCallback(err)
	}
}

func (e *Chromium) Eval(script string) {
	if e.webview == nil || e.shuttingDown {
		return
	}

	err := e.webview.ExecuteScript(script, nil)
	if err != nil && !errors.Is(err, windows.ERROR_IO_PENDING) {
		e.errorCallback(err)
	}
}

func (e *Chromium) Show() error { return e.setVisible(true) }

func (e *Chromium) Hide() error { return e.setVisible(false) }

func (e *Chromium) setVisible(visible bool) error {
	if e.controller == nil {
		// 本地补丁：Wails 的延迟显示计时器可能在 HWND 已关闭后才调 Show。
		// 只把真正停机后的旧请求当作空操作；未建成的控件仍回报错误。
		if e.shuttingDown {
			return nil
		}
		return errors.New("WebView2 controller is not available")
	}
	return e.controller.PutIsVisible(visible)
}

func (e *Chromium) QueryInterface(_, _ uintptr) uintptr {
	return 0
}

func (e *Chromium) AddRef() uintptr {
	return 1
}

func (e *Chromium) Release() uintptr {
	return 1
}

func (e *Chromium) EnvironmentCompleted(res uintptr, env *ICoreWebView2Environment) uintptr {
	e.guardCallback("EnvironmentCompleted", func() {
		// 本地补丁：Embed 已经放弃（超时返回）——这次回调的引用由装载层在返回后放掉，
		// 这里不接管、不建控制器，撤掉保活登记就结束。往下建的话，控制器没人持有引用、关不掉。
		if atomic.LoadUint32(&e.embedAborted) != 0 {
			embedKeepAlive(e, false)
			return
		}
		if env == nil {
			err := syscall.Errno(res)
			log.Printf("[WebView2] Environment creation failed with error code %v: %v\n", res, err)
			if e.globalErrorCallback != nil {
				e.embedFail(fmt.Errorf("failed to create WebView2 environment: %w", err))
			}
			return
		}

		log.Printf("[WebView2] Environment created successfully\n")

		env.vtbl.AddRef.Call(uintptr(unsafe.Pointer(env)))
		e.environment = env

		err := env.CreateCoreWebView2Controller(e.hwnd, e.controllerCompleted)
		if err != nil {
			e.embedFail(err)
		}
	})
	return 0
}

func (e *Chromium) CreateCoreWebView2ControllerCompleted(res uintptr, controller *ICoreWebView2Controller) uintptr {
	e.guardCallback("CreateCoreWebView2ControllerCompleted", func() {
		e.createControllerCompleted(res, controller)
	})
	return 0
}

func (e *Chromium) createControllerCompleted(res uintptr, controller *ICoreWebView2Controller) {
	// 本地补丁：迟到的控制器——Embed 已经超时返回，调用方那边再没有人会持有它。
	// 就地关掉并放掉这次回调给的引用，否则它连同整组浏览器进程留在那个用户数据目录上。
	if atomic.LoadUint32(&e.embedAborted) != 0 {
		if controller != nil && int32(res) >= 0 {
			e.closeController(controller)
		}
		embedKeepAlive(e, false)
		return
	}
	if int32(res) < 0 {
		e.embedFail(fmt.Errorf("error creating controller with %08x: %s", res, syscall.Errno(res)))
		return
	}
	// 本地补丁：上游在失败后继续 controller.vtbl.AddRef，nil 解引用发生在
	// COM 回调帧里，panic 穿不过原生栈 → 整个应用瞬间消失（无日志）。这里直接放弃初始化。
	if controller == nil {
		e.embedFail(errors.New("WebView2 controller 为空"))
		return
	}

	var err error

	controller.vtbl.AddRef.Call(uintptr(unsafe.Pointer(controller)))
	e.controller = controller

	// Try to get ICoreWebView2Controller3 interface for better performance
	if controller3 := e.controller.GetICoreWebView2Controller3(); controller3 != nil {
		// Use raw pixels mode for better performance during resize
		if err := controller3.PutBoundsMode(COREWEBVIEW2_BOUNDS_MODE_USE_RAW_PIXELS); err != nil {
			e.errorCallback(err)
		}

		// Disable monitor scale changes since we're using raw pixels
		if err := controller3.PutShouldDetectMonitorScaleChanges(false); err != nil {
			e.errorCallback(err)
		}
	}
	var token _EventRegistrationToken
	e.webview, err = e.controller.GetCoreWebView2()
	if err != nil || e.webview == nil {
		if err == nil {
			err = errors.New("WebView2 内核为空")
		}
		e.embedFail(err)
		return
	}

	// GetCoreWebView2 already transfers one COM reference to this owner.
	err = e.webview.AddWebMessageReceived(e.webMessageReceived, &token)
	if err != nil {
		e.errorCallback(err)
	}
	err = e.webview.AddPermissionRequested(e.permissionRequested, &token)
	if err != nil {
		e.errorCallback(err)
	}
	err = e.webview.AddWebResourceRequested(e.webResourceRequested, &token)
	if err != nil {
		e.errorCallback(err)
	}
	err = e.webview.AddNavigationCompleted(e.navigationCompleted, &token)
	if err != nil {
		e.errorCallback(err)
	}
	err = e.webview.AddProcessFailed(e.processFailed, &token)
	if err != nil {
		e.errorCallback(err)
	}
	err = e.webview.AddContainsFullScreenElementChanged(e.containsFullScreenElementChanged, &token)
	if err != nil {
		e.errorCallback(err)
	}

	err = e.controller.AddAcceleratorKeyPressed(e.acceleratorKeyPressed, &token)
	if err != nil {
		e.errorCallback(err)
	}

	atomic.StoreUintptr(&e.inited, 1)
}

func (e *Chromium) ContainsFullScreenElementChanged(sender *ICoreWebView2, args *ICoreWebView2ContainsFullScreenElementChangedEventArgs) uintptr {
	e.guardRuntimeCallback("ContainsFullScreenElementChanged", func() {
		if e.ContainsFullScreenElementChangedCallback != nil {
			e.ContainsFullScreenElementChangedCallback(sender, args)
		}
	})
	return 0
}

func (e *Chromium) MessageReceived(sender *ICoreWebView2, args *ICoreWebView2WebMessageReceivedEventArgs) uintptr {
	e.guardRuntimeCallback("MessageReceived", func() {
		message, err := args.TryGetWebMessageAsString()
		if err != nil {
			e.errorCallback(err)
			// 本地补丁：非字符串消息取不到内容，继续往下会用空消息回显，
			// 直接丢弃这条派发（上游在这里只记录、不返回）。
			return
		}

		if HasCapability(e.webview2RuntimeVersion, GetAdditionalObjects) {
			obj, err := args.GetAdditionalObjects()
			if err != nil {
				e.errorCallback(err)
			}

			if obj != nil && e.MessageWithAdditionalObjectsCallback != nil {
				defer obj.Release()
				e.MessageWithAdditionalObjectsCallback(message, sender, args)
			} else if e.MessageCallback != nil {
				e.MessageCallback(message, sender, args)
			}
		} else if e.MessageCallback != nil {
			e.MessageCallback(message, sender, args)
		}

		err = sender.PostWebMessageAsString(message)
		if err != nil && !errors.Is(err, windows.ERROR_IO_PENDING) {
			e.errorCallback(err)
		}
	})
	return 0
}

func (e *Chromium) SetPermission(kind CoreWebView2PermissionKind, state CoreWebView2PermissionState) {
	e.permissions[kind] = state
}

func (e *Chromium) SetBackgroundColour(R, G, B, A uint8) {
	controller := e.GetController()
	controller2 := controller.GetICoreWebView2Controller2()

	backgroundCol := COREWEBVIEW2_COLOR{
		A: A,
		R: R,
		G: G,
		B: B,
	}

	// WebView2 only has 0 and 255 as valid values.
	if backgroundCol.A > 0 && backgroundCol.A < 255 {
		backgroundCol.A = 255
	}

	err := controller2.PutDefaultBackgroundColor(backgroundCol)
	if err != nil {
		e.errorCallback(err)
	}
}

func (e *Chromium) SetGlobalPermission(state CoreWebView2PermissionState) {
	e.globalPermission = &state
}

func (e *Chromium) PermissionRequested(_ *ICoreWebView2, args *iCoreWebView2PermissionRequestedEventArgs) uintptr {
	e.guardRuntimeCallback("PermissionRequested", func() {
		kind, err := args.GetPermissionKind()
		if err != nil {
			e.errorCallback(err)
		}
		var result CoreWebView2PermissionState
		if e.globalPermission != nil {
			result = *e.globalPermission
		} else {
			var ok bool
			result, ok = e.permissions[kind]
			if !ok {
				result = CoreWebView2PermissionStateDefault
			}
		}
		err = args.PutState(result)
		if err != nil {
			e.errorCallback(err)
		}
	})
	return 0
}

func (e *Chromium) WebResourceRequested(sender *ICoreWebView2, args *ICoreWebView2WebResourceRequestedEventArgs) uintptr {
	e.guardRuntimeCallback("WebResourceRequested", func() {
		req, err := args.GetRequest()
		if err != nil {
			// 本地补丁：上游这里是 log.Fatal(err)，直接 os.Exit(1)——
			// 任一次资源请求取不到就整个应用静默退出。改为只报告错误。
			e.errorCallback(err)
			return
		}
		defer req.Release()

		if e.WebResourceRequestedCallback != nil {
			e.WebResourceRequestedCallback(req, args)
		}
	})
	return 0
}

func (e *Chromium) AddWebResourceRequestedFilter(filter string, ctx COREWEBVIEW2_WEB_RESOURCE_CONTEXT) {
	err := e.webview.AddWebResourceRequestedFilter(filter, ctx)
	if err != nil {
		e.errorCallback(err)
	}
}

func (e *Chromium) Environment() *ICoreWebView2Environment {
	return e.environment
}

// AcceleratorKeyPressed is called when an accelerator key is pressed.
// If the AcceleratorKeyCallback method has been set, it will defer handling of the keypress
// to the callback. That callback returns a bool indicating if the event was handled.
func (e *Chromium) AcceleratorKeyPressed(sender *ICoreWebView2Controller, args *ICoreWebView2AcceleratorKeyPressedEventArgs) uintptr {
	if e.AcceleratorKeyCallback == nil {
		return 0
	}
	e.guardRuntimeCallback("AcceleratorKeyPressed", func() {
		eventKind, _ := args.GetKeyEventKind()
		if eventKind == COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN ||
			eventKind == COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN {
			virtualKey, _ := args.GetVirtualKey()
			status, _ := args.GetPhysicalKeyStatus()
			if !status.WasKeyDown {
				err := args.PutHandled(e.AcceleratorKeyCallback(virtualKey))
				if err != nil {
					e.errorCallback(err)
				}
			} else {
				return
			}
		}
		err := args.PutHandled(false)
		if err != nil {
			e.errorCallback(err)
		}
	})
	return 0
}

func (e *Chromium) GetSettings() (*ICoreWebViewSettings, error) {
	return e.webview.GetSettings()
}

func (e *Chromium) GetController() *ICoreWebView2Controller {
	return e.controller
}

func boolToInt(input bool) int {
	if input {
		return 1
	}
	return 0
}

func (e *Chromium) NavigationCompleted(sender *ICoreWebView2, args *ICoreWebView2NavigationCompletedEventArgs) uintptr {
	e.guardRuntimeCallback("NavigationCompleted", func() {
		if e.NavigationCompletedCallback != nil {
			e.NavigationCompletedCallback(sender, args)
		}
	})
	return 0
}

func (e *Chromium) ProcessFailed(sender *ICoreWebView2, args *ICoreWebView2ProcessFailedEventArgs) uintptr {
	e.guardRuntimeCallback("ProcessFailed", func() {
		if e.ProcessFailedCallback != nil {
			e.ProcessFailedCallback(sender, args)
		}
	})
	return 0
}

func (e *Chromium) NotifyParentWindowPositionChanged() error {
	//It looks like the wndproc function is called before the controller initialization is complete.
	//Because of this the controller is nil
	if e.controller == nil {
		return nil
	}
	return e.controller.NotifyParentWindowPositionChanged()
}

func (e *Chromium) Focus() {
	if e.controller == nil {
		return
	}
	err := e.controller.MoveFocus(COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC)
	if err != nil {
		e.errorCallback(err)
	}
}

func (e *Chromium) PutZoomFactor(zoomFactor float64) {
	if e.controller == nil {
		return
	}
	err := e.controller.PutZoomFactor(zoomFactor)
	if err != nil {
		e.errorCallback(err)
	}
}

func (e *Chromium) OpenDevToolsWindow() {
	err := e.webview.OpenDevToolsWindow()
	if err != nil {
		e.errorCallback(err)
	}
}

func (e *Chromium) HasCapability(c Capability) bool {
	return HasCapability(e.webview2RuntimeVersion, c)
}

func (e *Chromium) GetIsSwipeNavigationEnabled() (bool, error) {
	if !HasCapability(e.webview2RuntimeVersion, SwipeNavigation) {
		return false, UnsupportedCapabilityError
	}
	webview2Settings, err := e.webview.GetSettings()
	if err != nil {
		return false, err
	}
	webview2Settings6 := webview2Settings.GetICoreWebView2Settings6()
	var result bool
	result, err = webview2Settings6.GetIsSwipeNavigationEnabled()
	if err != nil {
		return false, err
	}
	return result, nil
}

// PutIsGeneralAutofillEnabled controls whether autofill for information
// like names, street and email addresses, phone numbers, and arbitrary input
// is enabled. This excludes password and credit card information. When
// IsGeneralAutofillEnabled is false, no suggestions appear, and no new information
// is saved. When IsGeneralAutofillEnabled is true, information is saved, suggestions
// appear and clicking on one will populate the form fields.
// It will take effect immediately after setting.
// The default value is `FALSE`.
func (e *Chromium) PutIsGeneralAutofillEnabled(value bool) error {
	if !HasCapability(e.webview2RuntimeVersion, GeneralAutofillEnabled) {
		return UnsupportedCapabilityError
	}
	webview2Settings, err := e.webview.GetSettings()
	if err != nil {
		return err
	}
	webview2Settings4 := webview2Settings.GetICoreWebView2Settings4()
	return webview2Settings4.PutIsGeneralAutofillEnabled(value)
}

// PutIsPasswordAutosaveEnabled sets whether the browser should offer to save passwords and other
// identifying information entered into forms automatically.
// The default value is `FALSE`.
func (e *Chromium) PutIsPasswordAutosaveEnabled(value bool) error {
	if !HasCapability(e.webview2RuntimeVersion, PasswordAutosaveEnabled) {
		return UnsupportedCapabilityError
	}
	webview2Settings, err := e.webview.GetSettings()
	if err != nil {
		return err
	}
	webview2Settings4 := webview2Settings.GetICoreWebView2Settings4()
	return webview2Settings4.PutIsPasswordAutosaveEnabled(value)
}

func (e *Chromium) PutIsSwipeNavigationEnabled(enabled bool) error {
	if !HasCapability(e.webview2RuntimeVersion, SwipeNavigation) {
		return UnsupportedCapabilityError
	}
	webview2Settings, err := e.webview.GetSettings()
	if err != nil {
		return err
	}
	webview2Settings6 := webview2Settings.GetICoreWebView2Settings6()
	err = webview2Settings6.PutIsSwipeNavigationEnabled(enabled)
	if err != nil {
		return err
	}
	return nil
}

func (e *Chromium) AllowExternalDrag(allow bool) error {
	if !HasCapability(e.webview2RuntimeVersion, AllowExternalDrop) {
		return UnsupportedCapabilityError
	}
	controller := e.GetController()
	controller4 := controller.GetICoreWebView2Controller4()
	err := controller4.PutAllowExternalDrop(allow)
	if err != nil {
		return err
	}
	return nil
}

func (e *Chromium) GetAllowExternalDrag() (bool, error) {
	if !HasCapability(e.webview2RuntimeVersion, AllowExternalDrop) {
		return false, UnsupportedCapabilityError
	}
	controller := e.GetController()
	controller4 := controller.GetICoreWebView2Controller4()
	result, err := controller4.GetAllowExternalDrop()
	if err != nil {
		return false, err
	}
	return result, nil
}

func (e *Chromium) GetCookieManager() (*ICoreWebView2CookieManager, error) {
	if e.webview == nil {
		return nil, errors.New("webview not initialized")
	}

	// Check WebView2 version
	if e.webview2RuntimeVersion == "" {
		return nil, errors.New("WebView2 runtime version not available")
	}

	// Get ICoreWebView2_2 interface
	webview2, err := e.webview.QueryInterface2()
	if err != nil {
		return nil, fmt.Errorf("failed to get ICoreWebView2_2: %w\nThis functionality requires WebView2 Runtime version 89.0.721.0 or later. Current version: %s", err, e.webview2RuntimeVersion)
	}
	defer webview2.Release()

	// Get cookie manager
	cookieManager, err := webview2.GetCookieManager()
	if err != nil {
		return nil, fmt.Errorf("failed to get cookie manager: %w", err)
	}

	// Note: The caller is responsible for calling Release() on the returned cookieManager
	return cookieManager, nil
}
