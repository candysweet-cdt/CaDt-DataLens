//go:build windows

package browser

// 浏览器使用标签页内核：宿主线程（STA + 消息泵）上创建/操作嵌入式 WebView2，
// 绑定方法从 Wails goroutine 封送任务到宿主线程执行。
// CDP 槽位调用见 browser_com_windows.go。

import (
	"context"
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"runtime"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unsafe"

	"datalens/internal/appdata"

	"github.com/wailsapp/go-webview2/pkg/edge"
)

const (
	browserDispatchMsg = 0xBACC // 消息窗口私有任务派发消息
	browserCDPTimeout  = 30 * time.Second
	browserJobTimeout  = 60 * time.Second // 单任务看门狗（Embed 创建最长约 20s）
)

var (
	browserUser32                        = syscall.NewLazyDLL("user32.dll")
	procBrowserRegisterClassW            = browserUser32.NewProc("RegisterClassExW")
	procBrowserCreateWindowEx            = browserUser32.NewProc("CreateWindowExW")
	procBrowserDefWindowProcW            = browserUser32.NewProc("DefWindowProcW")
	procBrowserTranslateMsg              = browserUser32.NewProc("TranslateMessage")
	procBrowserDispatchMsg               = browserUser32.NewProc("DispatchMessageW")
	procBrowserPostMessageW              = browserUser32.NewProc("PostMessageW")
	procBrowserShowWindow                = browserUser32.NewProc("ShowWindow")
	procBrowserDestroyWindow             = browserUser32.NewProc("DestroyWindow")
	procBrowserPeekMessageW              = browserUser32.NewProc("PeekMessageW")
	procBrowserMsgWaitForMultipleObjects = browserUser32.NewProc("MsgWaitForMultipleObjects")
	procBrowserEnumChildWindows          = browserUser32.NewProc("EnumChildWindows")
	procBrowserGetClassNameW             = browserUser32.NewProc("GetClassNameW")
	procBrowserSetWindowPos              = browserUser32.NewProc("SetWindowPos")
	procBrowserGetWindow                 = browserUser32.NewProc("GetWindow")
	procBrowserIsWindowVisible           = browserUser32.NewProc("IsWindowVisible")
	procBrowserGetDpiForWindow           = browserUser32.NewProc("GetDpiForWindow")

	browserOle32Host          = syscall.NewLazyDLL("ole32.dll")
	procBrowserCoInitializeEx = browserOle32Host.NewProc("CoInitializeEx")
	procBrowserCoUninitialize = browserOle32Host.NewProc("CoUninitialize")

	browserKernel32Host        = syscall.NewLazyDLL("kernel32.dll")
	procBrowserGetModuleHandle = browserKernel32Host.NewProc("GetModuleHandleW")
)

type browserMsg struct {
	hwnd     uintptr
	message  uint32
	wParam   uintptr
	lParam   uintptr
	time     uint32
	ptX, ptY int32
}

// ---- 宿主线程 ----

var (
	browserHostOnce  sync.Once
	browserHostTasks chan func()
	browserHostHWND  uintptr
	browserHostReady chan struct{}
	browserHostErr   error
)

// browserInitCOM 在当前线程把 COM 公寓初始化为 STA（WebView2 的硬要求）。Go 的 OS 线程会被复用：系统通知等库可能已在线程上残留 MTA 初始化（RoInitialize），此时 CoInitializeEx(STA) 返回 RPC_E_CHANGED_MODE。宿主线程已经 LockOSThread 独占，这里把残留的 MTA 初始化逐个撤销后重试 STA。
func browserInitCOM() error {
	for attempt := 0; attempt < 8; attempt++ {
		hr, _, _ := procBrowserCoInitializeEx.Call(0, 2) // COINIT_APARTMENTTHREADED
		switch hr {
		case 0, 1: // S_OK / S_FALSE（已是 STA）
			return nil
		case 0x80010106: // RPC_E_CHANGED_MODE
			procBrowserCoUninitialize.Call()
		default:
			return fmt.Errorf("浏览器宿主线程 COM 初始化失败 0x%08x", hr)
		}
	}
	return fmt.Errorf("浏览器宿主线程无法进入 STA 公寓（残留 MTA 初始化过多）")
}

func browserHostWndProc(hwnd, msg, wParam, lParam uintptr) uintptr {
	if msg == browserDispatchMsg {
		for {
			select {
			case task := <-browserHostTasks:
				task()
			default:
				return 0
			}
		}
	}
	r, _, _ := procBrowserDefWindowProcW.Call(hwnd, msg, wParam, lParam)
	return r
}

func browserHostFail(format string, args ...interface{}) {
	// 错误存进 browserHostErr，由 browserHostRun 回传给调用方记录；
	// 这里不再记日志（引擎没有日志出口）。
	browserHostErr = fmt.Errorf(format, args...)
	close(browserHostReady)
}

func browserHostLoop() {
	runtime.LockOSThread()
	if err := browserInitCOM(); err != nil {
		browserHostFail("%v", err)
		return
	}
	defer procBrowserCoUninitialize.Call()

	hinst, _, _ := procBrowserGetModuleHandle.Call(0)
	classPtr, _ := syscall.UTF16PtrFromString("CaDtBrowserHost")
	var wc struct {
		cbSize, style               uint32
		lpfnWndProc                 uintptr
		cbClsExtra, cbWndExtra      int32
		hInstance, hIcon, hCursor   uintptr
		hbrBackground, lpszMenuName uintptr
		lpszClassName, hIconSm      uintptr
	}
	wc.cbSize = uint32(unsafe.Sizeof(wc))
	wc.lpfnWndProc = syscall.NewCallback(browserHostWndProc)
	wc.hInstance = hinst
	wc.lpszClassName = uintptr(unsafe.Pointer(classPtr))
	if r, _, _ := procBrowserRegisterClassW.Call(uintptr(unsafe.Pointer(&wc))); r == 0 {
		browserHostFail("浏览器宿主注册窗口类失败")
		return
	}
	// HWND_MESSAGE = -3（message-only 窗口）
	browserHostHWND, _, _ = procBrowserCreateWindowEx.Call(
		0, uintptr(unsafe.Pointer(classPtr)), 0, 0,
		0, 0, 0, 0, ^uintptr(2), 0, hinst, 0)
	if browserHostHWND == 0 {
		browserHostFail("浏览器宿主创建窗口失败")
		return
	}
	close(browserHostReady)

	// COM STA 标准泵：MsgWaitForMultipleObjects + PeekMessage（阻塞 GetMessage 下
	// WebView2 的回调派发会异常终止进程，见调试记录）
	var msg browserMsg
	for {
		for {
			select {
			case task := <-browserHostTasks:
				task()
			default:
				goto pump
			}
		}
	pump:
		for {
			r, _, _ := procBrowserPeekMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0, 1) // PM_REMOVE
			if r == 0 || int32(r) == -1 {
				break
			}
			procBrowserTranslateMsg.Call(uintptr(unsafe.Pointer(&msg)))
			procBrowserDispatchMsg.Call(uintptr(unsafe.Pointer(&msg)))
		}
		procBrowserMsgWaitForMultipleObjects.Call(0, 0, 0, 50, 0x4FF) // QS_ALLINPUT，最多等 50ms
	}
}

// browserHostRun 在宿主线程上执行任务并等待完成；任务内错误经闭包变量传递。
// 带看门狗：宿主线程卡死（如 WebView2 controller 创建失败时库的内联泵不会解除阻塞）时返回超时错误，不拖死调用方。
// errBrowserHostStuck 是「宿主线程没有在消费任务」的哨兵：调用方据此判定实例失联
// （隐藏浏览器的回收流程靠它区分「页面慢」与「宿主卡住」）。文案与以前完全一致。
var errBrowserHostStuck = errors.New("宿主线程可能已卡住")

func browserHostRun(task func()) error { return browserHostRunWith(browserJobTimeout, task) }

// browserHostRunWith 是 browserHostRun 的带超时版本：看门狗上限由调用方给。
// 隐藏浏览器的每一步（创建 / 导航 / 探针 / 关闭）各有自己的预算，到期就走回收流程。
func browserHostRunWith(limit time.Duration, task func()) error {
	browserHostOnce.Do(func() {
		browserHostTasks = make(chan func(), 64)
		browserHostReady = make(chan struct{})
		go browserHostLoop()
	})
	<-browserHostReady
	// 宿主初始化失败要立刻报错，不能把任务排进无人消费的队列干等看门狗超时
	if browserHostErr != nil {
		return browserHostErr
	}
	if browserHostHWND == 0 {
		return fmt.Errorf("浏览器宿主窗口未就绪")
	}
	done := make(chan error, 1)
	// 入队也要有超时：宿主线程真卡死时队列（64 槽）会填满，裸 `<-` 会让调用方
	// 永远停在发送上，连后面那只看门狗都到不了（Wails 绑定 goroutine 悬挂、
	// 前端 Promise 永不 resolve）。队列满 ⇒ 同一条「宿主卡住」的诊断。
	select {
	case browserHostTasks <- func() {
		defer func() {
			if r := recover(); r != nil {
				select {
				case done <- fmt.Errorf("任务异常：%v", r):
				default:
				}
			}
		}()
		task()
		select {
		case done <- nil:
		default:
		}
	}:
	case <-time.After(limit):
		return fmt.Errorf("浏览器宿主任务队列已满（%.0fs 未出队），%w", limit.Seconds(), errBrowserHostStuck)
	}
	r, _, _ := procBrowserPostMessageW.Call(browserHostHWND, browserDispatchMsg, 0, 0)
	if r == 0 {
		return fmt.Errorf("浏览器宿主调度失败")
	}
	select {
	case err := <-done:
		return err
	case <-time.After(limit):
		return fmt.Errorf("浏览器任务超时（%.0fs），%w", limit.Seconds(), errBrowserHostStuck)
	}
}

// ---- 实例管理 ----

// 控件呈现状态（宿主线程读写）。内容区标签是否在前台与实例是否在渲染是两件事：
// 不在前台的标签停靠到父窗口客户区之外并保持 Show，页面照常渲染（定时器/动画不暂停），
// AI 的导航 / 求值 / 截图都直接作用在这个常驻实例上；只有用户激活标签时才挂回内容区。
const (
	browserPlaceDetached = "detached" // 控件隐藏（异常路径 / 显式 Hide）
	browserPlaceStowed   = "stowed"   // 离屏停靠：Show 但整块在客户区之外
	browserPlaceAttached = "attached" // 挂进内容区（编辑器 BrowserSetBounds 摆位）
)

// 离屏停靠时的默认页面尺寸（CSS px，按窗口 DPI 换成物理尺寸）。
// 已有编辑器摆位历史时沿用那次物理尺寸；固定视口则按视口换算。
const (
	browserStowViewportW = 1280
	browserStowViewportH = 800
)

type browserInstance struct {
	ops        browserOperations
	deps       Deps
	id         string
	profileKey string
	chromium   *edge.Chromium
	controller *edge.ICoreWebView2Controller
	webview    *edge.ICoreWebView2
	hwndCtl    uintptr // WebView2 控件自己的 HWND（z 序调整用）
	ownerHWND  uintptr // 宿主父窗口（= 发起打开的窗口）：关窗时按它回收实例
	url        string
	title      string
	canGoBack  bool
	canGoFwd   bool
	loading    bool
	visible    bool   // 控件当前是否 Show（离屏停靠也是 true）
	place      string // browserPlaceDetached / Stowed / Attached
	placement  uint64 // 宿主线程上的摆位代次，每次挂载都会作废上一代的延迟重绘
	// 固定视口（与页面缩放）运行态，均只在宿主线程读写：vpWidth/vpHeight 为页面 CSS 视口，0 表示自适应；physWidth/physHeight 是最近一次摆位的物理尺寸，导航后要按它重放缩放；zoom 是当前生效的 ZoomFactor（0 表示还没设过——页面缩放恒 > 0，用它当哨兵即可）。
	vpWidth    int
	vpHeight   int
	physWidth  int
	physHeight int
	zoom       float64
	dead       atomic.Bool // 内核错误后隔离：该实例不再接受操作，只等关闭
	// 页面元素拾取态（宿主线程读写）：picking 为真时页面发来的 cadt-pick: 消息才会上报；
	// pickScriptID 是 AddScriptToExecuteOnDocumentCreated 完成回调送回的脚本 id
	//（撤销时原样交给 RemoveScriptToExecuteOnDocumentCreated），收尾时必须撤掉。
	picking      bool
	pickScriptID string
	emit         func(event string, data interface{})
	// persist：模型显式要求持久化的浏览器（工具参数 persist=true）——不占可见标签的
	// browserMaxInstances 名额，也不会被满额淘汰。
	persist bool
	// attached：控件当前是否挂进内容区（宿主线程写、其它线程 atomic 读）。false = 后台
	// 离屏态（stowed/detached），满额淘汰只动这种实例。
	attached atomic.Bool
	// lastUsedMs：最近一次页面操作（导航 / 求值 / 点击 / 截图）的 unix 毫秒，满额淘汰
	// 按它挑最久未用的后台实例。BrowserState 这类探活不刷新它（否则 HUD 轮询会让
	// 每个会话的浏览器永远「刚刚用过」）。
	lastUsedMs atomic.Int64
}

// markUsed 记一次页面操作时间（满额淘汰的 LRU 依据）。
func (i *browserInstance) markUsed() {
	if i != nil {
		i.lastUsedMs.Store(time.Now().UnixMilli())
	}
}

// setPlace 更新控件的呈现状态，并同步跨线程可读的 attached 标记（只在宿主线程调用）。
func (i *browserInstance) setPlace(place string) {
	i.place = place
	i.attached.Store(place == browserPlaceAttached)
}

func (i *browserInstance) logf(level, format string, args ...any) {
	i.deps.logf(level, format, args...)
}

// profileDir 可见实例的 WebView2 用户数据目录：Deps.VisibleProfileRoot 非空时用它
// （测试换临时目录），否则 <应用数据根>/ProfileRoot。此前无条件拼真实 AppData，
// 手动探针与可见浏览器测试把 t-*_test profile 写进了真实目录（463MB 残留）。
func (i *browserInstance) profileDir() string {
	root := i.deps.VisibleProfileRoot
	if root == "" {
		root = filepath.Join(appdata.Root(), ProfileRoot)
	}
	return filepath.Join(root, sanitizeBrowserProfileKey(i.id+"_"+i.profileKey))
}

var (
	browserMu        sync.Mutex
	browserInstances = map[string]*browserInstance{}
)

// ---- 子窗口 z 序：主 WebView 占满客户区，内嵌控件默认会被它盖住 ----

const (
	browserHwndTop       = 0
	browserSwpNoSize     = 0x0001
	browserSwpNoMove     = 0x0002
	browserSwpNoActivate = 0x0010
	// GetWindow 方向：GW_HWNDPREV 往 z 序**上方**、GW_HWNDNEXT 往**下方**。
	// z 序自检找「谁压在我上面」只能用 PREV（上一版用了 NEXT，方向反了）。
	browserGwHwndPrev = 3
)

var browserChildHwnds []uintptr

var browserEnumChildProc = syscall.NewCallback(func(hwnd, _ uintptr) uintptr {
	var buf [64]uint16
	n, _, _ := procBrowserGetClassNameW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	if n > 0 && syscall.UTF16ToString(buf[:n]) == "Chrome_WidgetWin_0" {
		browserChildHwnds = append(browserChildHwnds, hwnd)
	}
	return 1
})

// browserWebviewChildren 列出父窗口下所有 WebView2 顶层控件（宿主线程调用）。
func browserWebviewChildren(parent uintptr) map[uintptr]bool {
	browserChildHwnds = browserChildHwnds[:0]
	procBrowserEnumChildWindows.Call(parent, browserEnumChildProc, 0)
	out := make(map[uintptr]bool, len(browserChildHwnds))
	for _, h := range browserChildHwnds {
		out[h] = true
	}
	return out
}

// browserRaiseControl 把内嵌控件提到主 WebView 之上（否则原生控件被盖住，页面看着像空白）。
func browserRaiseControl(inst *browserInstance) {
	if inst.hwndCtl == 0 {
		return
	}
	procBrowserSetWindowPos.Call(inst.hwndCtl, browserHwndTop, 0, 0, 0, 0,
		browserSwpNoMove|browserSwpNoSize|browserSwpNoActivate)
}

// errBrowserNeedsRelayout 表示「前端认为控件挂在内容区，Go 侧却还停在停靠 / 隐藏态」。
// 前端据它作废自己的摆位缓存，下一轮同步会按当前矩形重新挂载（BrowserEnsureZ 用）。
var errBrowserNeedsRelayout = errors.New("浏览器控件不在内容区，需要重新摆位")

// BrowserEnsureZ z 序幂等自检：主 WebView 重建/重排控件窗口时会重新抢占子窗口 z 顶，把内嵌控件盖回下面——用户看到内容区「黑屏」，点一下（触发重新同步 / 一次 SetBounds）才恢复（实测）。前端 250ms 兜底轮询无条件调用本方法；控件已在 z 顶（或上方只有隐藏兄弟）时零副作用。
func (h *Host) BrowserEnsureZ(id string) error {
	var taskErr error
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		if inst == nil {
			return
		}
		// 前端只在自己记录为可见时才调本方法：走到这里说明它认为控件已挂在内容区，
		// 而 Go 侧还停在停靠 / 隐藏态（stow 晚到、宿主超时后重试错序、跨窗切换等）。
		// 不纠正的话用户面对的是一块永远空白的网页区——前端比对的矩形没变，永远走
		// 「状态没变」分支，再没有别的路径会挂回去。报错让前端作废缓存、重新摆位。
		if !inst.visible || inst.place != browserPlaceAttached {
			taskErr = errBrowserNeedsRelayout
			return
		}
		if inst.hwndCtl == 0 {
			return
		}
		// 沿 GW_HWNDPREV 往 z 序**上方**找：上方还有可见兄弟（主 WebView 抢回了 z 顶）才提顶。方向必须是 PREV——GW_HWNDNEXT 是往下方走，控件被压到最底时 GetWindow 立刻返回 0，上一版据此判成「已在最顶」，自愈其实一次都没提过顶（复查：症状复发即此故）。
		for h := inst.hwndCtl; ; {
			above, _, _ := procBrowserGetWindow.Call(h, browserGwHwndPrev)
			if above == 0 {
				return // 上方没有兄弟：已经在最顶
			}
			h = above
			if vis, _, _ := procBrowserIsWindowVisible.Call(h); vis != 0 {
				browserRaiseControl(inst)
				return
			}
		}
	})
	if jobErr != nil {
		return jobErr
	}
	return taskErr
}

// browserParentHWND 是测试替换点：非 nil 时优先返回它；生产路径保持 nil，兜底解析走 Deps.FindParent（不再读包级钩子）。
var browserParentHWND func() uintptr

// browserParentFor 解析浏览器控件的宿主父窗口：优先绑定调用方窗口（v3 一进程多窗口，控件归属发起它的窗口——此前按 Z 序找「第一个 WailsWebviewWindow」，永远挂上当前最前台的窗口，后台窗口的浏览器就渲染到前台去了）；拿不到（测试 / 非绑定路径）回退 FindParent。
func (h *Host) parentFor(ctx context.Context) uintptr {
	if h.deps.ParentForCall != nil {
		if hwnd := h.deps.ParentForCall(ctx); hwnd != 0 {
			return hwnd
		}
	}
	if browserParentHWND != nil {
		return browserParentHWND()
	}
	if h.deps.FindParent != nil {
		return h.deps.FindParent()
	}
	return 0
}

func browserGet(id string) *browserInstance {
	browserMu.Lock()
	defer browserMu.Unlock()
	inst := browserInstances[id]
	if inst != nil && inst.dead.Load() {
		return nil // 已隔离实例：按不存在报错，前端提示关标签页重开
	}
	return inst
}

// browserGetRaw 不做失效过滤：关闭路径要能触达 dead 实例，完成资源清理。
func browserGetRaw(id string) *browserInstance {
	browserMu.Lock()
	defer browserMu.Unlock()
	return browserInstances[id]
}

// ActiveProfileDirs 列出仍然存活的实例各自占用的配置目录名。
// 「存储与清理」清除内嵌浏览器数据时按它跳过在用实例——
// 删了既会被 WebView2 进程拒绝，又会让正开着的标签页当场失联。
func ActiveProfileDirs() map[string]bool {
	browserMu.Lock()
	defer browserMu.Unlock()
	out := make(map[string]bool, len(browserInstances))
	for _, inst := range browserInstances {
		if inst == nil {
			continue
		}
		out[sanitizeBrowserProfileKey(inst.id+"_"+inst.profileKey)] = true
	}
	// 隐藏实例的 profile 也在同一个根目录下：存活期间同样不能被清。按名额登记，关闭中（held）与
	// 创建中的名额一起算——名额一旦建出来，它的目录就迟早会被进程占住，删了会让创建当场失败
	hiddenMu.Lock()
	for _, slot := range hiddenLive {
		out[filepath.Base(slot.profileDir)] = true
	}
	for slot := range hiddenHeld {
		out[filepath.Base(slot.profileDir)] = true
	}
	hiddenMu.Unlock()
	return out
}

// browserKillInstance 隔离一个出错的内核实例：记日志 + 通知前端，进程存活。
// 只在宿主线程（含 COM 回调上下文）调用。
func browserKillInstance(inst *browserInstance, source string, err error) {
	first := !inst.dead.Swap(true)
	inst.logf("ERROR", "browser-%s 内核错误（%s，实例已隔离，请关闭标签页后重开）：%v\n%s",
		inst.id, source, err, debug.Stack())
	if first && inst.emit != nil {
		inst.emit("browser-error", map[string]interface{}{"id": inst.id})
	}
}

// browserCallbackGuard 包住库回调入口：回调跑在 COM 派发帧上，Go panic 穿不过
// 原生栈会直接击穿整个进程，这里兜住并隔离实例。
func browserCallbackGuard(inst *browserInstance, name string, fn func()) {
	defer func() {
		if r := recover(); r != nil {
			browserKillInstance(inst, name, fmt.Errorf("%v", r))
		}
	}()
	fn()
}

// browserRefreshState 导航状态刷新（宿主线程调用），并向前端发 browser-nav 事件。
func browserRefreshState(inst *browserInstance) {
	if inst.webview == nil {
		return
	}
	if url, err := inst.webview.GetSource(); err == nil {
		inst.url = url
	}
	if title, err := wvStringOut(inst.webview, wvSlotGetDocumentTitle); err == nil {
		inst.title = title
	}
	if back, err := wvInt32Out(inst.webview, wvSlotGetCanGoBack); err == nil {
		inst.canGoBack = back != 0
	}
	if fwd, err := wvInt32Out(inst.webview, wvSlotGetCanGoForward); err == nil {
		inst.canGoFwd = fwd != 0
	}
	if inst.emit != nil {
		inst.emit("browser-nav", map[string]interface{}{
			"id": inst.id, "url": inst.url, "title": inst.title,
			"canGoBack": inst.canGoBack, "canGoForward": inst.canGoFwd, "loading": inst.loading,
		})
	}
}

// browserNotifyLoading 只广播 loading 状态（导航刚开始时页面还是旧 URL，
// 不能走 browserRefreshState 把地址栏覆盖回去）。
func browserNotifyLoading(inst *browserInstance) {
	if inst.emit == nil {
		return
	}
	inst.emit("browser-nav", map[string]interface{}{"id": inst.id, "loading": inst.loading})
}

// browserCreateOnHost 在宿主线程上创建实例（Embed 自带消息泵，同步等到 controller 就绪）。
func browserCreateOnHost(inst *browserInstance, hwnd uintptr) error {
	c := edge.NewChromium()
	// 库的 errorCallback 已本地补丁为「只回调、不退出」；这里把出错实例隔离掉，
	// 绝不再 panic——panic 无法穿过 COM 回调的原生帧，以前表现为整个应用瞬间闪退
	// （定位：切视口预设 → 页面走 window.external/invoke →
	// MessageReceived 解消息失败 → 回调里 panic → 进程直接没了）。
	c.SetErrorCallback(func(err error) {
		browserKillInstance(inst, "errorCallback", err)
	})
	c.DataPath = inst.profileDir()
	c.NavigationCompletedCallback = func(sender *edge.ICoreWebView2, args *edge.ICoreWebView2NavigationCompletedEventArgs) {
		browserCallbackGuard(inst, "NavigationCompleted", func() {
			if inst.ops.navID != 0 {
				if id, err := wvNavCompletedID(args); err == nil && id != inst.ops.navID {
					return // A 的迟到完成事件不能解除 B 的导航屏障。
				}
			}
			inst.ops.epoch++
			inst.loading = false
			if ok, status := wvNavCompletedStatus(args); !ok {
				inst.logf("WARN", "browser-%s：页面加载失败（WebErrorStatus=%d）", inst.id, status)
			}
			browserRefreshState(inst)
			// 导航会重置页面缩放，固定视口必须重放一次，否则新页面回到 100% 后被可视框裁掉
			inst.zoom = 0
			browserApplyViewportZoom(inst, inst.physWidth, inst.physHeight, inst.vpWidth, inst.vpHeight)
		})
	}
	c.ProcessFailedCallback = func(sender *edge.ICoreWebView2, args *edge.ICoreWebView2ProcessFailedEventArgs) {
		browserCallbackGuard(inst, "ProcessFailed", func() {
			inst.loading = false
			if inst.emit != nil {
				inst.emit("browser-error", map[string]interface{}{"id": inst.id})
			}
		})
	}
	// 页面 → 宿主的实时通道：拾取脚本与 iframe 子帧都用 chrome.webview.postMessage 回传。
	// 库会把每条消息原样回显给页面（chromium.go 的 MessageReceived 末尾 PostWebMessageAsString），
	// 因此这里必须自己按前缀 + 拾取态过滤，页面普通 postMessage 一律丢弃。
	c.MessageCallback = func(message string, _ *edge.ICoreWebView2, _ *edge.ICoreWebView2WebMessageReceivedEventArgs) {
		browserCallbackGuard(inst, "MessageReceived", func() {
			browserPageMessage(inst, message)
		})
	}
	inst.chromium = c
	// 常驻实例在标签切到后台后仍要出帧（页面定时器 / 截图）：关掉 Chromium 的后台节流。
	// 与隐藏读取实例同一组参数（那边另有代理 / 静音等专属参数）；不加的话主窗口最小化
	// 或被完全遮挡时渲染进程会被降级，截图 / 定时器在后台不再可靠。
	c.AdditionalBrowserArgs = []string{
		"--disable-background-timer-throttling",
		"--disable-backgrounding-occluded-windows",
		"--disable-renderer-backgrounding",
	}
	before := browserWebviewChildren(hwnd)
	if !c.Embed(hwnd) {
		// EmbedErr 是本地补丁：具体失败原因（超时 / 运行时缺失 / 用户数据目录建不出来）以前只进日志
		return fmt.Errorf("创建浏览器控件失败：%w", c.EmbedErr())
	}
	inst.logf("INFO", "browser-%s：实例已创建（profile=%s）", inst.id, inst.profileKey)
	// Embed 会新建一个 Chrome_WidgetWin_0 子窗口；找出来记住，后面调 z 序用
	for h := range browserWebviewChildren(hwnd) {
		if !before[h] {
			inst.hwndCtl = h
			break
		}
	}
	if inst.hwndCtl == 0 {
		inst.logf("WARN", "browser-%s：未找到 WebView2 控件窗口，页面可能被主界面遮挡", inst.id)
	}
	ctrl := c.GetController()
	wv, err := ctrl.GetCoreWebView2()
	if err != nil {
		return fmt.Errorf("获取浏览器内核失败：%w", err)
	}
	inst.controller = ctrl
	inst.webview = wv
	installBrowserOperations(inst)
	if err := wvInitScript(wv, `window.__cadtHost = 'datalens';`); err != nil {
		return err
	}
	// 拦截 target=_blank / window.open：改为当前标签页内跳转，避免弹出脱离应用 UI 的原生浮动窗口
	if err := wvInitScript(wv, browserNewWindowGuardScript); err != nil {
		return err
	}
	// 创建即离屏停靠（而不是隐藏）：控件从第一帧起保持 Show 且整块落在客户区之外，
	// 页面持续渲染——标签页不在前台、AI 也能直接导航 / 求值 / 截图。编辑器第一次
	// BrowserSetBounds 再把控件挂回内容区。相比旧「先 Hide、首次 SetBounds 再 Show」，
	// 这里也不会有库默认矩形裸露的黑屏窗口。
	browserStowControl(inst, 0, 0)
	if inst.url != "" && inst.url != "about:blank" {
		if err := wvNavigate(wv, inst.url); err != nil {
			return err
		}
		inst.loading = true
	}
	return nil
}

// ---- App 绑定方法 ----

// browserVisibleCountLocked 当前占用可见标签名额的实例数（persist 实例不占名额）。
func browserVisibleCountLocked() int {
	n := 0
	for _, inst := range browserInstances {
		if inst != nil && !inst.persist {
			n++
		}
	}
	return n
}

// browserAttachedCountLocked 非持久实例里挂在内容区（attached）的个数。
func browserAttachedCountLocked() int {
	n := 0
	for _, inst := range browserInstances {
		if inst != nil && !inst.persist && inst.attached.Load() {
			n++
		}
	}
	return n
}

// browserReclaimVictimLocked 满额时挑一个可自动回收的后台实例：非持久、没挂进内容区
// （stowed / detached）、且 lastUsedMs 距今不少于 browserReclaimGraceMs（宽限期内不淘汰：
// 正在使用的后台实例留着）。最久未用的优先；一个都没有返回 nil。
func browserReclaimVictimLocked(nowMs int64) *browserInstance {
	var victim *browserInstance
	for _, inst := range browserInstances {
		if inst == nil || inst.persist || inst.attached.Load() {
			continue
		}
		used := inst.lastUsedMs.Load()
		if used > 0 && nowMs-used < browserReclaimGraceMs {
			continue // 宽限期：刚被操作过（可能正在一轮 AI 里用着）
		}
		if victim == nil || used < victim.lastUsedMs.Load() {
			victim = inst
		}
	}
	return victim
}

func (h *Host) BrowserOpen(ctx context.Context, id, url, profileKey string, persist bool) (map[string]string, error) {
	id = strings.TrimSpace(id)
	if id == "" {
		return nil, fmt.Errorf("id 不能为空")
	}
	profileKey = strings.TrimSpace(profileKey)
	// Retired private profiles cannot be opened or rebound by an old renderer.
	if strings.HasPrefix(strings.ToLower(profileKey), "steward-") {
		return nil, fmt.Errorf("此浏览器分区已停用")
	}
	if profileKey == "" {
		profileKey = "default"
	}
	if strings.TrimSpace(url) == "" {
		url = "about:blank"
	}
	// hidden- 前缀保留给隐藏式只读浏览器：可见标签页不得使用（两套实例表互不可达，前缀也不许撞）。
	// 不分大小写：Windows 目录不分，HIDDEN-x_h 与隐藏会话 x 的 profile 目录是同一个，回收时会互相误杀
	if strings.HasPrefix(strings.ToLower(id), hiddenIDPrefix) {
		return nil, fmt.Errorf("实例 id 前缀 %s 保留给后台浏览器", hiddenIDPrefix)
	}
	var inst *browserInstance
	for {
		browserMu.Lock()
		// persist 实例不占名额：只有普通实例超限时才需要腾地方 / 拒绝。
		if !persist && browserVisibleCountLocked() >= browserMaxInstances {
			visible := browserVisibleCountLocked()
			nowMs := time.Now().UnixMilli()
			victim := browserReclaimVictimLocked(nowMs)
			if victim == nil {
				attached := browserAttachedCountLocked()
				browserMu.Unlock()
				if attached >= visible {
					return nil, fmt.Errorf("浏览器标签页最多同时 %d 个（当前 %d 个都在内容区里打开着，没有可自动回收的后台实例）：请先关闭一个浏览器标签，或用 persist=true 创建不占名额的持久化浏览器", browserMaxInstances, visible)
				}
				return nil, fmt.Errorf("浏览器标签页最多同时 %d 个：后台的 %d 个实例最近 %d 秒内刚被使用过，暂不自动回收；请稍后再试，或关闭一个不需要的浏览器标签、用 persist=true 创建不占名额的持久化浏览器", browserMaxInstances, visible-attached, browserReclaimGraceMs/1000)
			}
			delete(browserInstances, victim.id)
			browserMu.Unlock()
			h.logf("INFO", "浏览器满额：自动回收最久未用的后台实例 browser-%s（闲置 %ds），为新实例 %s 腾名额",
				victim.id, (nowMs-victim.lastUsedMs.Load())/1000, id)
			_ = browserHostRun(func() { browserDestroyOnHost(victim) })
			victim.emit("browser-closed", map[string]interface{}{"id": victim.id, "reason": "capacity"})
			continue
		}
		if browserInstances[id] != nil {
			browserMu.Unlock()
			return nil, fmt.Errorf("浏览器标签页 %s 已存在", id)
		}
		// 不同 id 经目录字符清洗、截断、大小写折叠后也可能共享一份登录态。
		collide := false
		for _, existing := range browserInstances {
			if strings.EqualFold(sanitizeBrowserProfileKey(id+"_"+profileKey), sanitizeBrowserProfileKey(existing.id+"_"+existing.profileKey)) {
				collide = true
				break
			}
		}
		if collide {
			browserMu.Unlock()
			return nil, fmt.Errorf("浏览器分区已占用，请重新创建标签页")
		}
		inst = &browserInstance{deps: h.deps, id: id, profileKey: profileKey, url: url, emit: h.emit, persist: persist}
		inst.markUsed()
		browserInstances[id] = inst
		browserMu.Unlock()
		break
	}

	hwnd := h.parentFor(ctx)
	if hwnd == 0 {
		browserMu.Lock()
		delete(browserInstances, id)
		browserMu.Unlock()
		return nil, fmt.Errorf("找不到主窗口")
	}
	inst.ownerHWND = hwnd // 控件归属发起窗口：关窗时按它回收（BrowserCloseByOwner）
	var createErr error
	jobErr := browserHostRun(func() {
		createErr = browserCreateOnHost(inst, hwnd)
	})
	if jobErr != nil || createErr != nil || inst.dead.Load() {
		browserMu.Lock()
		delete(browserInstances, id)
		browserMu.Unlock()
		// 失败也必须在宿主线程销毁已嵌入的控件：Create 与 Hide 之间控件以库默认
		// 矩形裸露（用户看到整块黑屏盖住界面），不 Close 控制器还会让 WebView2
		// 渲染进程按用户数据目录常驻。
		_ = browserHostRun(func() { browserDestroyOnHost(inst) })
		if jobErr != nil {
			return nil, jobErr
		}
		if createErr != nil {
			return nil, createErr
		}
		return nil, fmt.Errorf("创建浏览器控件失败：内核错误（详情见运行日志）")
	}
	return map[string]string{"id": inst.id, "url": inst.url, "title": inst.title}, nil
}

func browserWrapErr(id string, err error) error {
	if err != nil {
		return err
	}
	return fmt.Errorf("浏览器标签页未就绪：%s", id)
}

func (h *Host) BrowserNavigate(id string, url string) error {
	var taskErr error
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		// webview 在 browserCreateOnHost 里晚于 chromium 赋值（355/376 行），
		// 异步创建窗口期调导航会对 nil 解引用 panic——首次导航必崩、重试即过
		// 的初始化竞态。守卫与 BrowserGoBack 对齐查 webview。
		if inst == nil || inst.webview == nil || inst.chromium == nil {
			taskErr = fmt.Errorf("浏览器标签页不存在或未就绪：%s", id)
			return
		}
		inst.markUsed()
		inst.loading = true
		if taskErr = wvNavigate(inst.webview, url); taskErr != nil {
			return
		}
		inst.logf("INFO", "browser-%s：发起导航", id)
		// 让前端立刻拿到 loading=true（「停止加载」可用），完成回调会再发一次 loading=false
		browserNotifyLoading(inst)
		// 任务内泵等导航完成（回调依赖宿主线程泵）；超时不视为错误，状态事件照发
		deadline := time.Now().Add(3 * time.Second)
		var msg browserMsg
		for time.Now().Before(deadline) && inst.loading {
			r, _, _ := procBrowserPeekMessageW.Call(uintptr(unsafe.Pointer(&msg)), 0, 0, 0, 1)
			if r != 0 && int32(r) != -1 {
				procBrowserTranslateMsg.Call(uintptr(unsafe.Pointer(&msg)))
				procBrowserDispatchMsg.Call(uintptr(unsafe.Pointer(&msg)))
			}
			time.Sleep(10 * time.Millisecond)
		}
	})
	if jobErr != nil {
		return jobErr
	}
	return taskErr
}

func (h *Host) BrowserGoBack(id string) error {
	var taskErr error
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		if inst == nil || inst.webview == nil {
			taskErr = browserWrapErr(id, nil)
			return
		}
		inst.markUsed()
		taskErr = wvGoBack(inst.webview)
	})
	if jobErr != nil {
		return jobErr
	}
	return taskErr
}

func (h *Host) BrowserGoForward(id string) error {
	var taskErr error
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		if inst == nil || inst.webview == nil {
			taskErr = browserWrapErr(id, nil)
			return
		}
		inst.markUsed()
		taskErr = wvGoForward(inst.webview)
	})
	if jobErr != nil {
		return jobErr
	}
	return taskErr
}

func (h *Host) BrowserReload(id string) error {
	var taskErr error
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		if inst == nil || inst.webview == nil {
			taskErr = browserWrapErr(id, nil)
			return
		}
		inst.markUsed()
		inst.loading = true
		taskErr = wvReload(inst.webview)
		if taskErr == nil {
			browserNotifyLoading(inst)
		}
	})
	if jobErr != nil {
		return jobErr
	}
	return taskErr
}

func (h *Host) BrowserStop(id string) error {
	var taskErr error
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		if inst == nil || inst.webview == nil {
			taskErr = browserWrapErr(id, nil)
			return
		}
		taskErr = wvStop(inst.webview)
		if taskErr == nil {
			inst.loading = false
			browserNotifyLoading(inst)
		}
	})
	if jobErr != nil {
		return jobErr
	}
	return taskErr
}

func (h *Host) BrowserState(id string) (map[string]interface{}, error) {
	var state map[string]interface{}
	var taskErr error
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		if inst == nil {
			taskErr = fmt.Errorf("浏览器标签页不存在：%s", id)
			return
		}
		browserRefreshState(inst)
		state = map[string]interface{}{
			"id": inst.id, "url": inst.url, "title": inst.title,
			"canGoBack": inst.canGoBack, "canGoForward": inst.canGoFwd, "loading": inst.loading,
			// 呈现状态：attached=挂在当前内容区 / stowed=后台离屏渲染 / detached=隐藏。
			// HUD「终端」弹层据此显示「后台运行 / 你正在查看」。
			"place": inst.place, "visible": inst.visible,
			"persist": inst.persist,
			"pageEpoch": inst.ops.version(), "picking": inst.picking,
			"batchEnabled": !inst.ops.disableBatch, "actionCursor": inst.ops.cursor,
		}
	})
	if jobErr != nil {
		return nil, jobErr
	}
	return state, taskErr
}

func (h *Host) BrowserEval(id string, script string) (string, error) {
	var result string
	var handler *browserCDPHandler
	var taskErr error
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		if inst == nil || inst.webview == nil {
			taskErr = browserWrapErr(id, nil)
			return
		}
		inst.markUsed()
		handler, taskErr = wvCallExecScriptStart(inst.webview, script)
		if taskErr != nil {
			return
		}
		result, taskErr = handler.waitPump(browserCDPTimeout)
	})
	if jobErr != nil {
		return "", jobErr
	}
	return result, taskErr
}

// BrowserCallCDP 直连 DevTools Protocol 通道。CallDevToolsProtocolMethod（槽位 36）
// 在部分 WebView2 环境调用即崩溃（调试记录，与 handler 实现无关），暂不开放；
// 截图走 BrowserCaptureScreenshot（CapturePreview），页面脚本走 BrowserEval（ExecuteScript）。
func (h *Host) BrowserCallCDP(id string, method string, paramsJSON string) (string, error) {
	if browserGet(id) == nil {
		return "", fmt.Errorf("浏览器标签页不存在：%s", id)
	}
	return "", fmt.Errorf("CDP 通道暂不可用（%s）", method)
}

// BrowserCaptureScreenshot 抓取当前页面为 PNG，返回 base64。
//
// 标签页不在前台时控件处于「离屏停靠」态（Show 但整块在客户区之外），页面持续渲染，
// 直接 CapturePreview 即可——不再像旧实现那样临时 Show 到内容区（会盖住当前前台标签）。
// 只有控件确实被隐藏（异常路径 / 旧绑定 Hide）时才先停靠再等一帧，绝不挂进内容区。
func (h *Host) BrowserCaptureScreenshot(id string) (string, error) {
	var result string
	var taskErr error
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		if inst == nil || inst.webview == nil {
			taskErr = browserWrapErr(id, nil)
			return
		}
		inst.markUsed()
		if inst.ops.capturing {
			taskErr = fmt.Errorf("页面正在抓取")
			return
		}
		inst.ops.capturing = true
		defer func() { inst.ops.capturing = false }()
		if !clearBrowserCue(inst, true) || browserGet(id) != inst {
			taskErr = fmt.Errorf("页面尚未完成干净重绘，请稍后重新截图")
			return
		}
		wasHidden := !inst.visible
		if wasHidden {
			// 保留当前固定视口，只把控件挪到屏外并 Show
			browserStowControl(inst, inst.vpWidth, inst.vpHeight)
			// Show() 之后的第一帧还没提交，此时抓图会拿到整幅白图——先等它合成一帧再抓
			wvWaitForPaint(inst.webview, browserCapturePaintTimeout)
		}
		result, taskErr = browserCaptureWithRetry(
			func() (string, error) { return wvCaptureScreenshot(inst.webview, browserCDPTimeout) },
			func() { wvWaitForPaint(inst.webview, browserCapturePaintTimeout) },
			browserCaptureAttempts)
		if taskErr != nil && wasHidden {
			taskErr = fmt.Errorf("%w（抓图前该标签页为隐藏态，已停靠到后台后重试；标签页=%s）", taskErr, id)
		}
	})
	if jobErr != nil {
		return "", jobErr
	}
	return result, taskErr
}

// browserSnapshotTimeout 定格帧抓图的硬上限：浮层打开时必须尽快隐藏原生控件，
// 这里只允许一次 CapturePreview、最多等 300ms，绝不把宿主线程拖进 30s 超时。
const browserSnapshotTimeout = 300 * time.Millisecond

// BrowserSnapshot 抓当前可见网页的一帧（PNG base64），供浮层遮挡时的定格占位图使用。
// 与 BrowserCaptureScreenshot（AI 的 browser_screenshot 工具）的区别：
//   - 只在控件挂在内容区时抓；离屏停靠 / 隐藏态直接返回空串（定格帧是给用户看的，
//     后台标签没有「被浮层盖住」的问题，也不需要为它额外花宿主线程时间）；
//   - 单次尝试、短超时、不等帧、不重试，失败或空白帧一律返回空串（前端沿用上一张或留白）。
func (h *Host) BrowserSnapshot(id string) (string, error) {
	var result string
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		if inst == nil || inst.webview == nil || !inst.visible || inst.place != browserPlaceAttached {
			return
		}
		if inst.ops.capturing {
			return
		}
		inst.ops.capturing = true
		defer func() { inst.ops.capturing = false }()
		deadline := time.Now().Add(browserSnapshotTimeout)
		if !clearBrowserCue(inst, true) || browserGet(id) != inst || time.Now().After(deadline) {
			return
		}
		shot, err := wvCaptureScreenshot(inst.webview, time.Until(deadline))
		if err != nil || browserCaptureLooksBlank(shot) {
			return
		}
		result = shot
	})
	return result, jobErr
}

// BrowserSetBounds 摆位并显示内嵌控件；x/y/w/h 为父窗口客户区物理像素。
//
// viewportWidth/viewportHeight > 0 时把页面的 CSS 视口固定为该逻辑尺寸，并让整页
// 等比缩进 w×h 的可视框：分辨率（CSS 视口）与显示比例彻底分开，改分辨率页面自己
// 触发 resize/media query，改显示比例只缩放画面（对齐 zcode 内置浏览器的做法）。
// 传 0 表示自适应容器：缩放复位为 1，CSS 视口随控件尺寸变化。
//
// 实现用页面缩放（ZoomFactor）：WebView2 的 CSS 视口 = 物理宽 /(窗口 DPI 比例 ×
// ZoomFactor)，所以 ZoomFactor = 物理宽 /(DPI 比例 × 视口宽) 恰好让逻辑视口等于
// 用户设定的宽高，同时画面按「物理宽 / 视口宽」缩小。**不要**改用
// RasterizationScale：它只影响栅格化密度、不参与布局（实测
// innerWidth/devicePixelRatio 完全不变），旧实现用它做缩放，所以在真机上
// 「选了分辨率却什么都没变」。
func (*Host) BrowserSetBounds(id string, x int, y int, w int, h int, viewportWidth int, viewportHeight int) error {
	var taskErr error
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		if inst == nil {
			taskErr = fmt.Errorf("浏览器标签页不存在或未就绪：%s", id)
			return
		}
		if inst.chromium == nil {
			return
		}
		if w <= 0 || h <= 0 {
			// 内容区没有可用矩形：停靠到客户区外继续渲染（旧实现直接 Hide，
			// 页面的定时器/动画会一起暂停——后台标签页必须保持可用）。视口保持不变。
			browserStowControl(inst, inst.vpWidth, inst.vpHeight)
			return
		}
		browserAttachControl(inst, x, y, w, h, viewportWidth, viewportHeight)
	})
	if jobErr != nil {
		return jobErr
	}
	return taskErr
}

// browserPlaceOffscreen 把嵌入式 WebView2 控件摆到父窗口客户区之外（Left=-w、Right=0），
// 并把 z 序压到 zAnchor 之下。可见浏览器与隐藏读取浏览器共用这一层停靠原语；
// 调用方负责 Show/Hide（隐藏读取只在读取期间 Show，可见标签停靠态保持 Show）。
func browserPlaceOffscreen(chromium *edge.Chromium, hwndCtl uintptr, zAnchor uintptr, physicalWidth int, physicalHeight int) {
	if chromium == nil || physicalWidth <= 0 || physicalHeight <= 0 {
		return
	}
	// 左边界取 -宽、右边界取 0：整块落在客户区左侧之外，一条像素都不进屏
	chromium.ResizeWithBounds(&edge.Rect{
		Left: int32(-physicalWidth), Top: 0, Right: 0, Bottom: int32(physicalHeight),
	})
	if hwndCtl != 0 && zAnchor != 0 {
		// hWndInsertAfter = 主 WebView：控件排在它之下
		procBrowserSetWindowPos.Call(hwndCtl, zAnchor, 0, 0, 0, 0,
			browserSwpNoMove|browserSwpNoSize|browserSwpNoActivate)
	}
}

// browserPickZAnchor 给停靠挑一个 z 序锚点：父窗口下除本控件以外的第一个 WebView2 控件。
// 必须排除其它可见标签页 / 隐藏读取实例的控件——Embed 之前枚举到的「既有子窗口」里，
// 主 WebView 只是其中一个，map 顺序随机；拿别的实例当锚点会在它关闭后留下失效句柄。
// 找不到（测试窗口 / 主 WebView 还没建）就返回 0，此时只摆位、不调 z 序。
func browserPickZAnchor(inst *browserInstance) uintptr {
	if inst == nil || inst.ownerHWND == 0 {
		return 0
	}
	known := map[uintptr]bool{}
	browserMu.Lock()
	for _, other := range browserInstances {
		if other != nil && other.hwndCtl != 0 {
			known[other.hwndCtl] = true
		}
	}
	browserMu.Unlock()
	// 隐藏读取实例也登记在独立表里：先快照名额，再逐个读实例（不在 hiddenMu 内等 slot.mu）。
	hiddenMu.Lock()
	slots := make([]*hiddenSlot, 0, len(hiddenLive))
	for _, slot := range hiddenLive {
		slots = append(slots, slot)
	}
	hiddenMu.Unlock()
	for _, slot := range slots {
		slot.mu.Lock()
		hiddenCtl := uintptr(0)
		if slot.inst != nil {
			hiddenCtl = slot.inst.hwndCtl
		}
		slot.mu.Unlock()
		if hiddenCtl != 0 {
			known[hiddenCtl] = true
		}
	}
	// 只遍历**直接子窗口**（GW_CHILD → GW_HWNDNEXT）：EnumChildWindows 会递归到别的实例
	// 控件内部的嵌套窗口，那些不是本控件的兄弟，拿来做 hWndInsertAfter 无效。
	child, _, _ := procBrowserGetWindow.Call(inst.ownerHWND, 5) // GW_CHILD
	for ; child != 0; child, _, _ = procBrowserGetWindow.Call(child, 2) {
		if child == inst.hwndCtl || known[child] {
			continue
		}
		var buf [64]uint16
		n, _, _ := procBrowserGetClassNameW.Call(child, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
		if n > 0 && syscall.UTF16ToString(buf[:n]) == "Chrome_WidgetWin_0" {
			return child
		}
	}
	return 0
}

// browserStowControl 停靠一个可见浏览器控件（宿主线程调用）：计算离屏物理尺寸、
// 重放页面缩放、摆到客户区外并 Show。viewportWidth/Height > 0 时把页面 CSS 视口
// 固定为该尺寸；传 0 / 负数表示自适应（清除固定视口，ZoomFactor 复位为 1），
// 物理尺寸沿用最近一次摆位，没有历史尺寸时用默认 1280×800。
func browserStowControl(inst *browserInstance, viewportWidth int, viewportHeight int) {
	clearBrowserCue(inst, false)
	if inst == nil || inst.chromium == nil || inst.controller == nil {
		return
	}
	scale := browserWindowDpiScale(inst)
	vpW, vpH := 0, 0
	if viewportWidth > 0 && viewportHeight > 0 {
		vpW, vpH = viewportWidth, viewportHeight
	}
	physW, physH := inst.physWidth, inst.physHeight
	if vpW > 0 && vpH > 0 {
		// 固定视口：物理尺寸按视口换算，离屏页面的 CSS 视口与前台完全一致
		physW = int(math.Round(float64(vpW) * scale))
		physH = int(math.Round(float64(vpH) * scale))
	}
	if physW <= 0 || physH <= 0 {
		physW = int(math.Round(float64(browserStowViewportW) * scale))
		physH = int(math.Round(float64(browserStowViewportH) * scale))
	}
	browserApplyViewportZoom(inst, physW, physH, vpW, vpH)
	// 每次停靠重新挑锚点：控件窗口会随标签关闭 / 主 WebView 重建而失效，缓存句柄不可靠。
	browserPlaceOffscreen(inst.chromium, inst.hwndCtl, browserPickZAnchor(inst), physW, physH)
	if !inst.visible {
		_ = inst.chromium.Show()
		inst.visible = true
	}
	inst.setPlace(browserPlaceStowed)
}

// browserAttachControl 把控件挂进内容区（宿主线程调用）。
func browserAttachControl(inst *browserInstance, x int, y int, w int, h int, viewportWidth int, viewportHeight int) {
	bounds := edge.Rect{Left: int32(x), Top: int32(y), Right: int32(x + w), Bottom: int32(y + h)}
	inst.placement++
	resumed := browserNeedsRepaintOnAttach(inst.place, inst.visible)
	if resumed {
		inst.logf("INFO", "browser-%s：挂进内容区 (%d,%d %dx%d)，来源 %s", inst.id, x, y, w, h, inst.place)
	}
	initial := bounds
	inst.chromium.ResizeWithBounds(&initial)
	browserApplyViewportZoom(inst, w, h, viewportWidth, viewportHeight)
	if !inst.visible {
		_ = inst.chromium.Show()
		inst.visible = true
	}
	inst.setPlace(browserPlaceAttached)
	browserRaiseControl(inst)
	if resumed {
		browserRepaintOnResume(inst, bounds)
	}
}

// browserNeedsRepaintOnAttach 这次挂载是否需要补一次重绘：只有「从停靠 / 隐藏态回到
// 内容区」才算恢复。拖着面板分隔条时 SetBounds 会连续到来（place 恒为 attached），
// 每次都重放可见性会让画面闪，所以同态挂载一律不补。
func browserNeedsRepaintOnAttach(place string, visible bool) bool {
	return place != browserPlaceAttached || !visible
}

// browserRepaintOnResume 挂回内容区时通知 WebView2 和页面，并安排一次延迟重绘。
func browserRepaintOnResume(inst *browserInstance, bounds edge.Rect) {
	if inst == nil || inst.chromium == nil || inst.controller == nil {
		return
	}
	if err := inst.chromium.NotifyParentWindowPositionChanged(); err != nil {
		inst.logf("debug", "browser-%s：挂回后通知父窗口位置变化失败：%v", inst.id, err)
	}
	// Eval 内部对 webview 未就绪自保护：实例刚创建、webview 还没赋值时静默跳过。
	inst.chromium.Eval("window.dispatchEvent(new Event('resize'))")
	browserResizeNudge(inst, inst.placement, bounds, true)
}

// browserResizeNudge 分两次把高度撑开 1px 再还原。每一步都在宿主线程上核对摆位代次，
// 即使新矩形宽高没变，或控件已切走再挂回，旧任务也不能覆写新摆位。
func browserResizeNudge(inst *browserInstance, placement uint64, bounds edge.Rect, stretch bool) {
	time.AfterFunc(browserResizeNudgeDelay, func() {
		err := browserHostRun(func() {
			if inst.dead.Load() || !inst.visible || inst.place != browserPlaceAttached ||
				inst.placement != placement || inst.chromium == nil || inst.controller == nil {
				return
			}
			target := bounds
			if stretch {
				target.Bottom++
			}
			inst.chromium.ResizeWithBounds(&target)
			if stretch {
				// 在尺寸真正写入后安排还原，调用方等宿主超时也不会丢掉这一步。
				browserResizeNudge(inst, placement, bounds, false)
			}
		})
		if err != nil {
			inst.logf("debug", "browser-%s：挂回后重摆位失败：%v", inst.id, err)
		}
	})
}

const browserResizeNudgeDelay = 120 * time.Millisecond

// browserDetachControl 显式隐藏控件（异常路径 / 兼容旧 BrowserSetVisible 绑定）。
// 后台标签不走这里——它们停在客户区外继续渲染。
func browserDetachControl(inst *browserInstance) {
	clearBrowserCue(inst, false)
	if inst == nil || inst.chromium == nil {
		return
	}
	if inst.visible {
		_ = inst.chromium.Hide()
		inst.visible = false
	}
	inst.setPlace(browserPlaceDetached)
}

// BrowserStow 把标签页的原生控件停靠到父窗口客户区之外并保持 Show（页面继续渲染）。
// 标签页不在前台、或 AI 在后台操作时走这里；挂回内容区仍由 BrowserSetBounds 负责。
// viewportWidth/viewportHeight > 0 时同时把页面 CSS 视口固定为该尺寸；传 0 表示自适应
// （清除固定视口），供后台标签页切回「自适应容器」。
func (h *Host) BrowserStow(id string, viewportWidth int, viewportHeight int) error {
	var taskErr error
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		if inst == nil {
			taskErr = fmt.Errorf("浏览器标签页不存在或未就绪：%s", id)
			return
		}
		if inst.chromium == nil {
			taskErr = browserWrapErr(id, nil)
			return
		}
		browserStowControl(inst, viewportWidth, viewportHeight)
	})
	if jobErr != nil {
		return jobErr
	}
	return taskErr
}

// BrowserSetViewport 调整后台标签页（还没有编辑器 DOM）的页面视口：固定视口时控件物理
// 尺寸直接按「视口×DPI」换算，media query / innerWidth 看到的就是该分辨率。挂在前台时
// 物理尺寸仍由编辑器 BrowserSetBounds 决定，这里只重放页面缩放。传 0 / 负数表示恢复自适应。
func (h *Host) BrowserSetViewport(id string, width int, height int) error {
	var taskErr error
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		if inst == nil || inst.controller == nil {
			taskErr = browserWrapErr(id, nil)
			return
		}
		if width <= 0 || height <= 0 {
			// 恢复自适应：固定视口清空、ZoomFactor 复位；挂载态只改缩放，停靠态重新摆位
			if inst.place == browserPlaceAttached && inst.visible {
				browserApplyViewportZoom(inst, inst.physWidth, inst.physHeight, 0, 0)
				return
			}
			browserStowControl(inst, 0, 0)
			return
		}
		if inst.place == browserPlaceAttached && inst.visible {
			browserApplyViewportZoom(inst, inst.physWidth, inst.physHeight, width, height)
			return
		}
		browserStowControl(inst, width, height)
	})
	if jobErr != nil {
		return jobErr
	}
	return taskErr
}

// browserApplyViewportZoom 按固定视口重算页面缩放（宿主线程调用）。
// vpWidth <= 0 表示自适应：缩放复位为 1，CSS 视口随控件尺寸走。
// WebView2 的 ZoomFactor 合法区间是 0.25–5，超出会被原生侧钳制，所以这里也钳一遍，
// 保持 inst.zoom 与真实生效值一致（否则幂等判断会一直认为「没变」）。
func browserApplyViewportZoom(inst *browserInstance, physicalWidth int, physicalHeight int, vpWidth int, vpHeight int) {
	if inst.controller == nil {
		return
	}
	inst.physWidth = physicalWidth
	inst.physHeight = physicalHeight
	inst.vpWidth = vpWidth
	inst.vpHeight = vpHeight
	scale := 1.0
	if vpWidth > 0 && vpHeight > 0 && physicalWidth > 0 && physicalHeight > 0 {
		dpiScale := browserWindowDpiScale(inst)
		// 宽高各算一次取小值：两个维度都不许超出设定视口，否则整页会多出一条
		// 1px 滚动条；舍入误差只让画面差零点几像素，肉眼不可见。
		scale = math.Min(
			float64(physicalWidth)/(dpiScale*float64(vpWidth)),
			float64(physicalHeight)/(dpiScale*float64(vpHeight)))
	}
	if scale < 0.25 {
		scale = 0.25
	} else if scale > 5 {
		scale = 5
	}
	if inst.zoom == scale {
		return
	}
	if err := inst.controller.PutZoomFactor(scale); err != nil {
		inst.logf("WARN", "browser-%s：设置页面缩放 %.4f 失败：%v", inst.id, scale, err)
		return
	}
	inst.zoom = scale
}

// browserWindowDpiScale 取控件所属内容区的 DPI 比例（96 DPI = 1）。
// WebView2 的 CSS 像素即 DIP，视口宽 = 物理宽 /(DPI 比例 × ZoomFactor)，所以
// 缩放公式必须带上它，否则 125%/150% 缩放的屏幕上分辨率会整体偏小一圈。
// 优先宿主父窗口：停靠会把控件移到客户区之外（可能落到另一块显示器），控件窗口的
// DPI 不再代表内容区；物理尺寸与缩放必须始终按主窗口 / 内容区的 DPI 计算。
func browserWindowDpiScale(inst *browserInstance) float64 {
	hwnd := inst.ownerHWND
	if hwnd == 0 {
		hwnd = inst.hwndCtl
	}
	return browserHwndDpiScale(hwnd)
}

// browserHwndDpiScale 取窗口的 DPI 比例（96 DPI = 1）；句柄无效或读出离谱的值时按 1。
func browserHwndDpiScale(hwnd uintptr) float64 {
	if hwnd == 0 {
		return 1
	}
	dpi, _, _ := procBrowserGetDpiForWindow.Call(hwnd)
	scale := float64(dpi) / 96
	if scale < 0.5 || scale > 4 {
		return 1
	}
	return scale
}

func (h *Host) BrowserSetVisible(id string, visible bool) error {
	var taskErr error
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		if inst == nil {
			taskErr = fmt.Errorf("浏览器标签页不存在：%s", id)
			return
		}
		if inst.chromium == nil || inst.visible == visible {
			return
		}
		if visible {
			// 不知道正确矩形时就停靠（后台渲染），别把控件 Show 在库默认矩形上；视口保持不变
			browserStowControl(inst, inst.vpWidth, inst.vpHeight)
		} else {
			browserDetachControl(inst)
		}
	})
	if jobErr != nil {
		return jobErr
	}
	return taskErr
}

func (h *Host) BrowserFocus(id string) error {
	var taskErr error
	jobErr := browserHostRun(func() {
		inst := browserGet(id)
		if inst == nil {
			taskErr = fmt.Errorf("浏览器标签页不存在：%s", id)
			return
		}
		if inst.chromium != nil {
			inst.chromium.Focus()
			_ = inst.chromium.Show()
			browserRaiseControl(inst)
		}
	})
	if jobErr != nil {
		return jobErr
	}
	return taskErr
}

// browserDestroyOnHost 销毁实例的 WebView2 控件（必须在宿主线程调用）。
// 正常关闭与创建失败共用同一收口，避免两条路径行为不一致。
func browserDestroyOnHost(inst *browserInstance) {
	if inst == nil {
		return
	}
	if inst.chromium != nil {
		inst.chromium.MarkShuttingDown()
		// Embed 就没成功的实例没有控制器（库里已置空），库的 Hide() 会对它空指针
		if inst.chromium.GetController() != nil {
			_ = inst.chromium.Hide()
		}
	}
	if inst.controller != nil {
		if err := wvControllerClose(inst.controller); err != nil {
			inst.logf("WARN", "浏览器控制器关闭失败：%v", err)
		}
		inst.controller = nil
		inst.webview = nil
	}
	if inst.ops.nav != nil {
		browserHandlerReleaseAll([]*browserEventHandler{inst.ops.nav})
		inst.ops.nav = nil
	}
}

func (h *Host) BrowserClose(id string) error {
	jobErr := browserHostRun(func() {
		inst := browserGetRaw(id) // 失效实例也要能关掉并清出注册表
		if inst == nil {
			return // 已不存在视为成功
		}
		browserDestroyOnHost(inst)
		browserMu.Lock()
		delete(browserInstances, inst.id)
		browserMu.Unlock()
		inst.logf("INFO", "browser-%s：已关闭", inst.id)
	})
	return jobErr
}

// BrowserCloseByOwner 关闭归属指定宿主窗口的全部浏览器实例（窗口关闭时回收：
// 该窗口的前端已死，标签页跟着走），返回关闭数。0 = 该窗口没有开浏览器。
func (h *Host) BrowserCloseByOwner(hwnd uintptr) int {
	if hwnd == 0 {
		return 0
	}
	browserMu.Lock()
	ids := make([]string, 0, 2)
	for id, inst := range browserInstances {
		if inst.ownerHWND == hwnd {
			ids = append(ids, id)
		}
	}
	browserMu.Unlock()
	// 该窗口名下的隐藏式只读浏览器一并回收（在后台进行，不拖关窗）。放在「没有可见标签」的提前返回
	// 之前：窗口没开浏览器标签是最常见的情形，放在后面的话这种情形反而回收不到
	h.hiddenReleaseByOwner(hwnd)
	if len(ids) == 0 {
		return 0
	}
	closed := 0
	for _, id := range ids {
		if err := h.BrowserClose(id); err == nil {
			closed++
		}
	}
	h.logf("INFO", "窗口关闭回收浏览器标签页：owner=%#x closed=%d", hwnd, closed)
	return closed
}
