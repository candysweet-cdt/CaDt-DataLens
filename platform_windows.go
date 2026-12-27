//go:build windows

package main

// platform_windows.go：所有依赖 Wails 窗口对象 / Win32 的宿主平台 glue。
//
// 由 5 个同 build tag 的文件合并而来：
// windowicon_windows.go（任务栏图标 + findWailsWindow）· trayhost_windows.go（托盘图标号
// + 关机探测）· devtools_windows.go（反射打开 WebView2 DevTools）· browser_app_windows.go
// （浏览器窗口归属注入）· screenshot_app_windows.go（截图窗口归属注入）。
//
// 为什么能合并：Go 的 //go:build 是文件级的，这 5 个文件 tag 完全相同（windows），
// 合成一个不改变任何编译语义；而它们共享 appIconID / findWailsWindow 等符号，放一起
// 反而让依赖关系更清楚。非 Windows 对应实现在 platform_other.go。
//
// ⚠️ 文件名后缀必须是 _windows.go（或带 //go:build windows），否则这些 Win32 代码会
// 被编进其它平台。同理 platform_other.go 必须带 //go:build !windows。

import (
	"context"
	"fmt"
	"os"
	"reflect"
	"runtime/debug"
	"sync"
	"syscall"
	"time"
	"unsafe"

	"github.com/wailsapp/go-webview2/pkg/edge"
	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"

	"datalens/internal/applog"
	"datalens/internal/browser"
	"datalens/internal/tray"
	"datalens/internal/winutil"
)

// ==================== 任务栏图标 + 本进程 Wails 窗口解析（原 windowicon_windows.go） ====================

const (
	wmSetIcon = 0x0080
	iconSmall = 0
	iconBig   = 1
	imageIcon = 1 // IMAGE_ICON
	// appIconID 与 wails 的 pkg/options/windows.AppIconID 一致，即 rsrc 里的图标组编号。
	// 托盘图标与系统通知图标都复用它（notify.IconID 已随 Deps 在 NewApp 注入）。
	appIconID = 3
)

var (
	user32                       = syscall.NewLazyDLL("user32.dll")
	kernel32                     = syscall.NewLazyDLL("kernel32.dll")
	procEnumWindows              = user32.NewProc("EnumWindows")
	procGetWindowThreadProcessID = user32.NewProc("GetWindowThreadProcessId")
	procGetClassNameW            = user32.NewProc("GetClassNameW")
	procSendMessageW             = user32.NewProc("SendMessageW")
	procSetClassLongPtrW         = user32.NewProc("SetClassLongPtrW")
	procLoadImageW               = user32.NewProc("LoadImageW")
	procGetSystemMetrics         = user32.NewProc("GetSystemMetrics")
	procGetModuleHandleW         = kernel32.NewProc("GetModuleHandleW")
)

func init() {
	// 系统通知用的 exe 内嵌图标组编号与任务栏图标同一个。
	// 托盘日志随 tray.Options.Logf 注入（window_close.go 的 showTray）。
	// 浏览器控件归属发起调用的窗口（原 browser_app_windows.go）。
	// 浏览器的窗口解析（FindParent / ParentForCall）已随 browser.Deps 在 NewApp 注入。
	// 截图目标归属发起调用的窗口（原 screenshot_app_windows.go，与浏览器同批，
	// 审查第 3 项）。
}

// parentForCall 从绑定 ctx 取调用方窗口的原生句柄（browser / screenshot 共用）。
func parentForCall(ctx context.Context) uintptr {
	w := callerWindow(ctx)
	if w == nil {
		return 0
	}
	p := w.NativeWindow()
	if p == nil {
		return 0
	}
	return uintptr(p)
}

// applyTaskbarIconTo 给指定窗口补上 ICON_BIG（逐窗补打：v3 一进程多窗口后按
// Z 序找「第一个主窗口」会把图标补到别的窗口头上——第二主窗口的任务栏占位
// 图标不再被换掉，审查第 3 项）。
// wails 只设置了 ICON_SMALL，而 Windows 11 任务栏按钮按 ICON_BIG 绘制，
// 不补会先显示系统默认的空白占位图标，几十秒后才被替换成真实图标。
func applyTaskbarIconTo(hwnd uintptr) {
	if hwnd == 0 {
		return
	}
	hinst, _, _ := procGetModuleHandleW.Call(0)
	cx, _, _ := procGetSystemMetrics.Call(11)      // SM_CXICON
	cy, _, _ := procGetSystemMetrics.Call(12)      // SM_CYICON
	cxSmall, _, _ := procGetSystemMetrics.Call(49) // SM_CXSMICON
	cySmall, _, _ := procGetSystemMetrics.Call(50) // SM_CYSMICON
	big, _, _ := procLoadImageW.Call(hinst, appIconID, imageIcon, cx, cy, 0)
	small, _, _ := procLoadImageW.Call(hinst, appIconID, imageIcon, cxSmall, cySmall, 0)
	if big != 0 {
		procSendMessageW.Call(hwnd, wmSetIcon, iconBig, big)
		procSetClassLongPtrW.Call(hwnd, ^uintptr(13), big) // GCLP_HICON = -14
	}
	if small != 0 {
		procSendMessageW.Call(hwnd, wmSetIcon, iconSmall, small)
		procSetClassLongPtrW.Call(hwnd, ^uintptr(33), small) // GCLP_HICONSM = -34
	}
}

// showWindowWhenReady 等窗口线程从导航初始化里松手后再显示窗口。
// wails 在 webview 导航完成时就显示窗口，但此时 UI 线程还会被初始化工作占住约 1 秒，
// Explorer 查询窗口图标会超时，任务栏只能先画占位图标。等一小段再显示并补图标。
// maximised 为真时走最大化（ShowWindow(SW_MAXIMIZE) 本身就会显示窗口）。
func showWindowWhenReady(win *application.WebviewWindow, maximised bool) {
	if win == nil {
		return
	}
	// 归属句柄先解析：这个 goroutine 只补「本窗口」的图标，不按 Z 序猜。
	var hwnd uintptr
	if p := win.NativeWindow(); p != nil {
		hwnd = uintptr(p)
	}
	go func() {
		time.Sleep(windowShowDelay)
		applyTaskbarIconTo(hwnd)
		if maximised {
			// 先最大化再 Show：Show() 才会把 WebView2 控制器置可见（Maximise 是裸
			// ShowWindow，从隐藏窗口直接最大化会得到窗口可见但 WebView 隐藏的空白窗）。
			win.Maximise()
			win.Show()
		} else {
			win.Show()
		}
		// 任务栏按钮出现后再补两次，确保 Explorer 刷新到窗口图标。
		time.Sleep(60 * time.Millisecond)
		applyTaskbarIconTo(hwnd)
		time.Sleep(300 * time.Millisecond)
		applyTaskbarIconTo(hwnd)
	}()
}

// findWailsWindow 枚举本进程窗口，找 Wails 窗口类名的句柄（browser / screenshot 的兜底）。
//
// 回调必须是包级变量：syscall.NewCallback 每调用一次就永久占一个 Go 回调槽（上限约
// 2000），而这里是截图/内嵌浏览器拿不到调用方窗口时的兜底路径，调用频度高，
// 槽满后 runtime 直接 throw。同仓 browser/tray 的回调都是包级写法。
var (
	findWindowMu     sync.Mutex
	findWindowPID    uint32
	findWindowResult uintptr
)

var findWailsWindowCallback = syscall.NewCallback(func(hwnd uintptr, _ uintptr) uintptr {
	var wpid uint32
	procGetWindowThreadProcessID.Call(hwnd, uintptr(unsafe.Pointer(&wpid)))
	if wpid != findWindowPID {
		return 1
	}
	var buf [64]uint16
	n, _, _ := procGetClassNameW.Call(hwnd, uintptr(unsafe.Pointer(&buf[0])), uintptr(len(buf)))
	class := syscall.UTF16ToString(buf[:n])
	if class == "WailsWebviewWindow" || class == "wailsWindow" {
		findWindowResult = hwnd
		return 0
	}
	return 1
})

func findWailsWindow() uintptr {
	findWindowMu.Lock()
	defer findWindowMu.Unlock()
	findWindowPID = uint32(os.Getpid())
	findWindowResult = 0
	procEnumWindows.Call(findWailsWindowCallback, 0)
	return findWindowResult
}

// ==================== 托盘接缝（原 trayhost_windows.go） ====================

// appTrayIconID 返回托盘图标用的 exe 图标组编号（与任务栏同一个）。
func appTrayIconID() uintptr { return appIconID }

// traySupported 报告当前平台能否真的挂托盘图标。
func traySupported() bool { return tray.Supported() }

var procShutdownProbe = syscall.NewLazyDLL("user32.dll").NewProc("GetSystemMetrics")

// smShuttingDown 是 GetSystemMetrics 的 SM_SHUTTINGDOWN：非 0 表示系统正在关机/重启。
const smShuttingDown = 0x2000

// systemShuttingDown 报告系统是否正在关机/重启。
// 这时点 X 不能藏进托盘——Windows 在等进程退出，藏起来就等于「关不掉」。
func systemShuttingDown() bool {
	v, _, _ := procShutdownProbe.Call(smShuttingDown)
	return v != 0
}

// ==================== 开发者工具（原 devtools_windows.go） ====================

// OpenDevTools 在开发者模式下打开 WebView2 开发者工具。
// v3 有公开 API `(*WebviewWindow).OpenDevTools()`；旧实现反射 v2 的
// windows.Frontend 私有字段（chromium / mainWindow），在 v3 上取
// ctx.Value("frontend") 恒为 nil，必然返回"无法访问界面实例"。窗口优先取
// 调用方（多窗口各自开各自的工具），无窗口上下文时回退主窗口。
func (a *App) OpenDevTools(ctx context.Context) error {
	if !applog.DevMode() {
		return fmt.Errorf("请先在设置中开启开发者模式")
	}
	if !devToolsSupported {
		// production && !devtools 构建下 Wails 的 OpenDevTools 是空操作：
		// 不在这里拦住的话，点击调试台按钮会静默无反应、也不报错。
		return fmt.Errorf("当前构建未启用开发者工具（需以 devtools 标签构建，如 tools\\rebuild-exe-dev.cmd）")
	}
	win := callerWindow(ctx)
	if win == nil {
		win = currentWindow()
	}
	if win == nil {
		return fmt.Errorf("无法访问界面实例")
	}
	win.OpenDevTools()
	writeAppLog("info", "已打开开发者工具")
	return nil
}

// IME 焦点修复：窗口重新激活后把焦点重新送回网页，修复输入法候选框飘到屏幕左上角。
//
// 现象：微软拼音等走系统 TSF 的输入法，在本应用窗口「失活 → 重新激活」之后，候选框/组词窗
// 画在屏幕左上角，而文字仍正确上屏。前提是焦点原本停在输入框上、且激活时焦点被「自动/隐式」
// 还给了该输入框（把别的窗口最小化即可复现，记事本规模即可；与全屏、窗口大小、是否正在组词
// 都无关，也不需要第二个本应用窗口）。此时点输入框无效——焦点本来就在它身上，点击不产生
// focus 变化；必须先点软件其他位置让输入框真正失焦、再点回来才能恢复。Esc 取消组词同样无效。
//
// 根因：Wails 在 WM_ACTIVATE(WA_ACTIVE/WA_CLICKACTIVE) 与 WM_SETFOCUS 里**同步**调用
// ICoreWebView2Controller::MoveFocus(PROGRAMMATIC)，此刻 Windows 仍在激活窗口的过程中，
// WebView2 的 TSF 输入状态因此被破坏（text store 返回过期布局 / TS_E_NOLAYOUT），输入法只能
// 把候选窗画到屏幕原点。上游同款分析见 https://github.com/wailsapp/wails/issues/6595 与
// PR #6596；同一缺陷在 tauri-apps/wry#1908 / #1924 有独立复现与修复。
//
// 本文件是应用层的缓解：激活完成之后**再送一次**焦点，让 TSF 重新登记输入上下文。
//
// 时序安全性：动作用 application.InvokeAsync 投到 UI 线程，必然排在触发它的窗口过程之后，
// 所以不存在「抢在激活结束之前」的可能；imeRepairDelay 只是留给原生焦点消息铺开的时间。
//
// 已知代价：每次激活多一次 MoveFocus（输入法内部状态被重置一次）。属症状级缓解而非根治，
// 上游修复随依赖版本落地后，可移除本节、非 Windows 桩及对应测试。

const (
	// imeRepairDelay 是激活事件到「重新送焦点」之间的余量。实测：60ms 有效；
	// 250ms 会打断正在进行的组词（候选框闪一下即消失），故取中间值。
	imeRepairDelay = 50 * time.Millisecond
	// gaRoot 是 GetAncestor 的 GA_ROOT。
	gaRoot = 2
)

var (
	imeUser32           = syscall.NewLazyDLL("user32.dll")
	procImeGetFgWnd     = imeUser32.NewProc("GetForegroundWindow")
	procImeGetFocus     = imeUser32.NewProc("GetFocus")
	procImeGetAncestor  = imeUser32.NewProc("GetAncestor")
	procImeGetThreadPID = imeUser32.NewProc("GetWindowThreadProcessId")
)

// attachIMEFocusRepair 给一个窗口挂上修复，返回解绑函数。
func attachIMEFocusRepair(w *application.WebviewWindow) func() {
	if w == nil {
		return func() {}
	}
	state := &winutil.IMERepairState{}
	schedule := func(source string) {
		if !state.Claim(time.Now()) {
			writeAppLog("debug", "ime-focus: 防抖跳过（来源=%s）", source)
			return
		}
		time.AfterFunc(imeRepairDelay, func() {
			// 用 InvokeAsync 而不是 InvokeSync：窗口/应用在 50ms 内被关掉时，
			// 同步等待会因为没有主循环派发而永久挂住一个 goroutine。
			application.InvokeAsync(func() {
				defer func() {
					if r := recover(); r != nil {
						state.Settle(false, time.Now())
						writeAppLog("warn", "ime-focus: 修复过程 panic：%v", r)
					}
				}()
				ok := repairIMEFocus(w, source)
				state.Settle(ok, time.Now())
			})
		})
	}

	// 三条激活路径分别订阅：WA_ACTIVE / WA_CLICKACTIVE / WM_SETFOCUS。
	offs := []func(){
		w.OnWindowEvent(events.Windows.WindowActive, func(*application.WindowEvent) { schedule("activate") }),
		w.OnWindowEvent(events.Windows.WindowClickActive, func(*application.WindowEvent) { schedule("click-activate") }),
		w.OnWindowEvent(events.Windows.WindowSetFocus, func(*application.WindowEvent) { schedule("set-focus") }),
	}
	return func() {
		for _, off := range offs {
			if off != nil {
				off()
			}
		}
	}
}

// repairIMEFocus 必须在 UI 线程执行；返回是否真的动作了（供防抖记账）。
func repairIMEFocus(w *application.WebviewWindow, source string) bool {
	hwnd := uintptr(w.NativeWindow())
	foreground, _, _ := procImeGetFgWnd.Call()
	focus, _, _ := procImeGetFocus.Call()
	var root uintptr
	var focusPid uint32
	if focus != 0 {
		root, _, _ = procImeGetAncestor.Call(focus, gaRoot)
		_, _, _ = procImeGetThreadPID.Call(focus, uintptr(unsafe.Pointer(&focusPid)))
	}
	in := winutil.IMERepairInput{
		Foreground:  foreground,
		Focus:       focus,
		Hwnd:        hwnd,
		RootOfFocus: root,
		FocusPid:    focusPid,
		SelfPid:     uint32(os.Getpid()),
	}
	if kind := winutil.DecideIMERepair(in); kind != winutil.IMERepairOK {
		writeAppLog("debug", "ime-focus: 跳过(%s) 来源=%s foreground=%#x focus=%#x hwnd=%#x",
			kind, source, foreground, focus, hwnd)
		return false
	}
	ch, err := chromiumOf(w)
	if err != nil {
		writeAppLog("debug", "ime-focus: 取 chromium 失败：%v", err)
		return false
	}
	ctrl := ch.GetController()
	if ctrl == nil {
		writeAppLog("debug", "ime-focus: controller 未就绪（来源=%s）", source)
		return false
	}
	if err := ctrl.MoveFocus(edge.COREWEBVIEW2_MOVE_FOCUS_REASON_PROGRAMMATIC); err != nil {
		writeAppLog("warn", "ime-focus: MoveFocus 失败：%v", err)
		return false
	}
	writeAppLog("debug", "ime-focus: 已重新送焦点（来源=%s focus=%#x pid=%d）", source, focus, focusPid)
	return true
}

// ==================== 下载一律取消 ====================

// attachDownloadGuard 给应用窗口挂「下载一律取消」闸。WebView2 默认会把带
// Content-Disposition: attachment 的响应直接写进用户的下载目录；应用没有任何依赖浏览器下载的功能
// （导出一律走文件对话框），窗口里的页面内容——AI 回答、预览、分屏 HTML——没有理由往磁盘上落文件。
// 闸本身在 internal/browser，与内置浏览器的隐藏实例共用同一个 DownloadStarting 处理器。
// 对活卡它是兜底：实测 WebView2 143 上不带 allow-downloads 的沙箱里，脚本发起的下载（导航到附件地址、
// <a download>、嵌套 iframe、表单提交）根本不产生 DownloadStarting——但那是浏览器行为、随版本变；
// 非沙箱来源（右键菜单的「另存为」、渲染内容里被点到的附件链接）只有这一道闸。
//
// 挂在两处，缺一不可：
//   - 建窗后立刻试挂：运行期动态建的窗口此时 WebView2 已就绪、首屏导航还没发出（它排在一次 CDP 往返
//     之后）。启动期窗口的这一下会先排进 Wails 的早排队列、等应用 Run 才执行，通常也赶在首屏导航之前，
//     但先后没有保证，不能只靠它。
//   - 每次导航完成后补挂：兜住启动期窗口没赶上的情况，也兜住 Wails 在浏览器进程崩溃后重建控制器——
//     新核心必须重新挂（GuardDownloads 按实例幂等，重复调用是空操作）。
//
// 两处都经 InvokeAsync 跳到 UI 线程：里面是 COM 调用。不用 InvokeSync——应用 Run 之前它会永远等下去。
// 挂不上只记日志、不拦建窗：一次登记失败不该把窗口一起带走，导航完成那一处会接着重试。
func attachDownloadGuard(w *application.WebviewWindow, name string) {
	install := func() {
		ch, err := chromiumOf(w)
		if err != nil {
			writeAppLog("debug", "download-guard: 窗口 %s 的 WebView2 尚未就绪：%v", name, err)
			return
		}
		logf := func(level, format string, args ...any) {
			writeAppLog(level, "窗口 %s："+format, append([]any{name}, args...)...)
		}
		if err := browser.GuardDownloads(ch, logf); err != nil {
			writeAppLog("warn", "download-guard: 窗口 %s 挂下载闸失败：%v", name, err)
		}
	}
	application.InvokeAsync(install)
	w.RegisterHook(events.Windows.WebViewNavigationCompleted, func(*application.WindowEvent) { application.InvokeAsync(install) })
}

// prepareIndependentPaint 适配 Wails v3.1.0 的 windowsWebviewWindow.navigationCompleted。
// 初次导航先注入 runtime、发送完成事件，再 Hide/Show/Hide 控制器。后者会让
// WebView2 的首帧等近一秒。独立窗仍由 windowReady 显示，跳过这段重复显隐。
// 框架升级、替换或结构变化时保留默认行为，复核后才能重新启用。
func prepareIndependentPaint(win *application.WebviewWindow) {
	if win == nil || !supportsIndependentPaint() {
		return
	}
	application.InvokeSync(func() {
		field := reflect.ValueOf(win).Elem().FieldByName("impl")
		if field.Kind() != reflect.Interface || field.IsNil() || !field.CanAddr() {
			return
		}
		impl := reflect.NewAt(field.Type(), field.Addr().UnsafePointer()).Elem().Elem()
		if impl.Kind() != reflect.Pointer || impl.IsNil() {
			return
		}
		t := impl.Elem().Type()
		if t.PkgPath() != "github.com/wailsapp/wails/v3/pkg/application" || t.Name() != "windowsWebviewWindow" {
			return
		}
		if !skipInitialVisibilityPulse(impl.Elem()) {
			writeAppLog("debug", "独立窗保留框架默认显示流程")
		}
	})
}

func supportsIndependentPaint() bool {
	info, ok := debug.ReadBuildInfo()
	if !ok {
		return false
	}
	for _, dep := range info.Deps {
		if dep.Path == "github.com/wailsapp/wails/v3" {
			return dep.Version == "v3.1.0" && dep.Replace == nil
		}
	}
	return false
}

// 在 UI 线程安装一次性回调，保留原始函数类型，不把内置控制器强转为外部包类型。
// Wails 在派发导航事件之后才读此标记。只在实际完成回调内置位，绝不提前报告完成。
func skipInitialVisibilityPulse(impl reflect.Value) bool {
	if impl.Kind() != reflect.Struct {
		return false
	}
	completed := impl.FieldByName("webviewNavigationCompleted")
	browser := impl.FieldByName("chromium")
	requested := impl.FieldByName("showRequested")
	if completed.Kind() != reflect.Bool || !completed.CanAddr() || completed.Bool() ||
		requested.Kind() != reflect.Bool || requested.Bool() ||
		browser.Kind() != reflect.Pointer || browser.IsNil() || browser.Elem().Kind() != reflect.Struct {
		return false
	}
	ch := reflect.NewAt(browser.Type().Elem(), browser.UnsafePointer()).Elem()
	hook := ch.FieldByName("NavigationCompletedCallback")
	if hook.Kind() != reflect.Func || hook.IsNil() || !hook.CanSet() ||
		hook.Type().NumIn() != 2 || hook.Type().NumOut() != 0 || hook.Type().IsVariadic() {
		return false
	}
	original := reflect.ValueOf(hook.Interface())
	hook.Set(reflect.MakeFunc(hook.Type(), func(args []reflect.Value) []reflect.Value {
		hook.Set(original)
		// 已经有人请求显示时保留 Wails 的可见性超时处理。重载和恢复也走原回调。
		if !requested.Bool() && !completed.Bool() {
			reflect.NewAt(completed.Type(), completed.Addr().UnsafePointer()).Elem().SetBool(true)
		}
		return original.Call(args)
	}))
	return true
}

// Wails Hide 同时隐藏 HWND 和控制器，Show 却先露出 HWND。复用设置窗或截图遮罩时先恢复
// 控制器，让页面在外窗仍隐藏时合成新帧。适配失败则保留正常的 Show 路径。
func resumeCachedWindowPaint(w *application.WebviewWindow) {
	if w == nil || !supportsIndependentPaint() {
		return
	}
	application.InvokeSync(func() {
		if w.NativeWindow() == nil {
			return
		}
		impl := reflect.ValueOf(w).Elem().FieldByName("impl")
		if impl.Kind() != reflect.Interface || impl.IsNil() {
			return
		}
		browser := impl.Elem()
		if browser.Kind() != reflect.Pointer || browser.IsNil() || browser.Elem().Kind() != reflect.Struct {
			return
		}
		if err := resumeCachedController(browser.Elem().FieldByName("chromium")); err != nil {
			writeAppLog("debug", "窗口 %s 恢复绘制失败：%v", w.Name(), err)
		}
	})
}

func resumeCachedController(field reflect.Value) error {
	if field.Kind() != reflect.Pointer || field.IsNil() || !field.CanAddr() {
		return fmt.Errorf("WebView2 尚未就绪")
	}
	// 调用 Wails 内置 Chromium 自己的 Show，不依赖其内部字段布局。
	ch, ok := reflect.NewAt(field.Type(), field.Addr().UnsafePointer()).Elem().Interface().(interface{ Show() error })
	if !ok {
		return fmt.Errorf("WebView2 不支持恢复显示")
	}
	return ch.Show()
}

// chromiumOf 反射取窗口内部持有的 WebView2 封装。
// 路径：*application.WebviewWindow → impl 接口 → *windowsWebviewWindow → chromium。
// Wails 未公开 WebView2 controller，因此由宿主适配层读取 Chromium 实例。
func chromiumOf(w *application.WebviewWindow) (ch *edge.Chromium, err error) {
	defer func() {
		if r := recover(); r != nil {
			ch, err = nil, fmt.Errorf("反射 panic：%v", r)
		}
	}()
	v := reflect.ValueOf(w)
	if v.Kind() != reflect.Ptr || v.IsNil() {
		return nil, fmt.Errorf("窗口类型异常")
	}
	v = v.Elem()
	implField := v.FieldByName("impl")
	if !implField.IsValid() {
		return nil, fmt.Errorf("无 impl 字段")
	}
	implPtr := reflect.NewAt(implField.Type(), unsafe.Pointer(implField.UnsafeAddr())).Elem()
	concrete := implPtr.Elem()
	if concrete.Kind() != reflect.Ptr || concrete.IsNil() {
		return nil, fmt.Errorf("impl 为空")
	}
	chromiumField := concrete.Elem().FieldByName("chromium")
	if !chromiumField.IsValid() {
		return nil, fmt.Errorf("无 chromium 字段")
	}
	ptr := reflect.NewAt(chromiumField.Type(), unsafe.Pointer(chromiumField.UnsafeAddr())).Elem().UnsafePointer()
	if ptr == nil {
		return nil, fmt.Errorf("chromium 未初始化")
	}
	return (*edge.Chromium)(ptr), nil
}
