package main

// window_factory.go：一进程多窗口的窗口工厂与投递助手（P2）。
//
// 九种窗口形态的尺寸及展示策略见 internal/windowreg.PolicyFor。
// 所有窗口共用同一个 App 服务实例；窗口级状态经 windowState 归属（见 window_host.go）。

import (
	"net/url"
	"strings"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"
	"github.com/wailsapp/wails/v3/pkg/events"

	"datalens/internal/agentcli"
	"datalens/internal/launchargs"
	"datalens/internal/terminal"
	"datalens/internal/windowgeom"
	"datalens/internal/windowreg"
)

// createWindow 创建并登记窗口，随后 app.Run 会跑它。
func (a *App) createWindow(spec windowSpec) *application.WebviewWindow {
	if spec.Name == "" {
		spec.Name = a.winReg.NextName(spec.Mode)
	}
	if !memoCloseMode(spec.Mode) {
		return a.createRegisteredWindow(a.winReg.Add(spec))
	}
	var state *windowState
	if !a.gracefulQuit.MemoClose.AdmitWriter(func() {
		if !a.quitRequested.Load() && !a.settingsSaveReview.Active() {
			state = a.winReg.AddMemoWriter(spec)
		}
	}) || state == nil {
		writeAppLog("info", "正在确认退出，未打开新的可写窗口")
		return nil
	}
	return a.createRegisteredWindow(state)
}

// 仅跳过初次导航时框架的重复显隐，窗口仍按各自的就绪条件显示。
func useIndependentPaint(spec windowSpec) bool {
	if spec.StartHidden {
		return false
	}
	switch spec.Mode {
	case windowreg.ModeSettings, windowreg.ModeFloat, windowreg.ModeMemo,
		windowreg.ModeTerminal, windowreg.ModeLightEdit, windowreg.ModeOcr,
		windowreg.ModeLight, windowreg.ModePreview, windowreg.ModeDiff,
		windowreg.ModeCapture, windowreg.ModePin:
		return true
	case windowreg.ModeMonitor:
		return windowreg.UseStandaloneMonitorEntry()
	default:
		return false
	}
}

// The terminal factory may already have reserved this registration atomically.
func (a *App) createRegisteredWindow(st *windowState) *application.WebviewWindow {
	spec := st.Startup()
	if spec.Mode == windowModeMain || spec.Mode == windowreg.ModeLightEdit {
		a.light.Launches.Await(st.Name())
	}
	if spec.Mode == windowModeMain {
		// 冷启动/新开主窗口：配置里开着就把本窗口的 mailbox 监听补上（§5.4）。
		a.ensureBridgeOwner(spec.Name)
	}
	policy := windowreg.PolicyFor(spec.Mode)
	initialRect, hasInitialRect := a.geom.initialGeometry(a.winReg, spec, policy.Width, policy.Height, policy.MinWidth, policy.MinHeight)
	st.SetInitialGeometry(initialRect, hasInitialRect)
	win := wailsApp.Window.NewWithOptions(windowOptionsFor(spec, initialRect, hasInitialRect))
	st.SetWindow(win)
	// 应用窗口一律取消 WebView2 下载，不分窗口形态：WebView2 默认会把附件响应直接写进用户的下载目录，
	// 而应用没有任何依赖浏览器下载的功能。见 platform_windows.go 的 attachDownloadGuard。
	attachDownloadGuard(win, spec.Name)
	// 只在动态创建、默认隐藏的独立窗使用。主窗、托盘及复用窗口保留原有显示策略。
	if useIndependentPaint(spec) {
		prepareIndependentPaint(win)
	}
	if spec.StartHidden {
		// File/memo handoffs and other activation routes can reveal this window
		// without going through the tray. Consume the saved maximisation once.
		win.OnWindowEvent(events.Common.WindowShow, func(_ *application.WindowEvent) {
			if win.IsVisible() {
				a.applyTrayGeometry(win)
			}
		})
	}
	if spec.Mode == windowModeMain {
		a.light.Adopt(st.Name())
	}
	// 窗口激活后把焦点重新送回网页：修 WebView2 在激活过程中被同步 MoveFocus 打坏的
	// TSF 输入状态（输入法候选框飘到屏幕左上角）。只给有网页输入区的主窗口 / AI 浮窗 / 轻量编辑窗 /
	// 设置窗 / 截图遮罩（文字标注）挂；终端、调试台、预览、对比等窗口没有这个场景，挂上只是多余动作。
	if spec.Mode == windowModeMain || spec.Mode == windowModeFloat || spec.Mode == windowreg.ModeLightEdit || spec.Mode == windowreg.ModeSettings || spec.Mode == windowreg.ModeCapture {
		attachIMEFocusRepair(win)
	}
	installGeometryHooks(a.winReg, a.geom, win, st)
	// v3 的文件拖放只回调 Go 侧监听（不会发回 JS 事件），这里收下后转成本窗口事件；
	// 前端经事件桥按 sender 过滤消费（修复迁移期 OnFileDrop 收不到事件的回归）。
	// 连同落点信息一起送出（见本文件末的 fileDropEventPayload）：前端按
	// data-file-drop-target 分流到文件树复制 / 数据库导入 / 编辑区打开 / AI 附件，
	// 不再一律当「打开文件」。
	win.OnWindowEvent(events.Common.WindowFilesDropped, func(ev *application.WindowEvent) {
		ctx := ev.Context()
		files := ctx.DroppedFiles()
		if len(files) == 0 {
			return
		}
		if spec.Mode == windowreg.ModeLightEdit {
			a.light.Dropped(st.Name(), files)
			emitWindowEventTo(st.Window(), "light-editor-drop", len(files))
			return
		}
		win.EmitEvent("app-file-drop", fileDropEventPayload(files, ctx.DropTargetDetails()))
	})
	if spec.Mode == windowModeMain {
		if currentWindow() == nil {
			setMainWindow(win)
		}
		a.startAppServices()
		a.showTray()
	}

	// 关窗钩子必须挂在 Common.WindowClosing：两条关窗路径在这里汇合——
	//   原生 WM_CLOSE/Alt+F4 → Windows.WindowClosing →（默认事件映射）→ Common
	//   JS WindowClose()（标题栏 X / 终端窗口收回）→ 直接发 Common
	// 挂在 Windows.* 上会让 JS 关窗路径完全绕过 beforeCloseWindow（X 不弹确认、
	// 终端窗口收回不发交还事件，用户实测）。钩子先于 v3 内部关闭
	// 监听器执行，e.Cancel() 可以同时拦住两条路径。
	win.RegisterHook(events.Common.WindowClosing, func(e *application.WindowEvent) {
		hookStart := time.Now()
		writeAppLog("info", "WindowClosing 钩子触发：%s", st.Name())
		// 关窗前采集一次并同步落盘：拖拽刚结束就关窗时防抖计时器可能还没到点。
		a.geom.capture(st, nil, "closing")
		a.geom.flush()
		cancelled := a.beforeCloseWindow(st)
		writeAppLog("info", "退出诊断：WindowClosing 决策：%s cancel=%v force=%v quit=%v elapsed=%dms", st.Name(), cancelled, st.ForceClosed(), a.quitRequested.Load(), time.Since(hookStart).Milliseconds())
		if cancelled {
			e.Cancel()
			return
		}
		if spec.Mode == windowreg.ModeCapture && a.screenCap != nil {
			// 遮罩窗真的关掉了（显示器拔掉 / 空闲到点 / 应用退出）：从引擎的花名册摘除。
			a.screenCap.Detach(st.Name())
		}
		if spec.Mode == windowreg.ModePin && a.screenCap != nil {
			// 贴图窗关掉：放掉它那张图（没有别的窗口还在用的话）。
			a.screenCap.DetachPin(st.Name())
		}
		// Retire before publishing handback: a stale registration from this
		// incarnation is rejected and the live receiver can register at once.
		if spec.Mode == windowModeTerminal {
			a.winReg.Remove(st.Name())
		}
		// 终端独立窗口关闭：把还活着的会话交还原窗口（退出流程除外）。
		if !a.quitRequested.Load() && !systemShuttingDown() {
			a.emitTerminalPopoutClosed(st)
		}
		if spec.Mode != windowModeTerminal {
			a.winReg.Remove(st.Name())
		}
		if spec.Mode == windowreg.ModeSettings {
			a.invalidateSettingsOwnerActions(st, nil, "设置窗口已关闭，已取消本轮会话操作")
		} else if spec.Mode == windowModeMain {
			a.invalidateSettingsOwnerActions(nil, st, "来源窗口已关闭，已取消本轮会话操作")
		}
		if spec.Mode == windowreg.ModeSettings && !st.SettingsHidden() {
			emitAppEvent("settings-window-closed")
		}
		a.light.Remove(st.Name())
		// 窗口名下的一切按归属收口：工作区/资源监听槽、memo 写权租约、浏览器标签页
		// （该窗口的前端已死，不回收会顶掉别的窗口的监听、泄漏 WebView2 进程）。
		a.releaseWindowOwnedState(st.Name())
		if p := win.NativeWindow(); p != nil {
			a.BrowserCloseByOwner(uintptr(p))
		}
		if currentWindow() == win {
			if primary := a.winReg.Primary(); primary != nil {
				setMainWindow(primary.Window())
			} else {
				setMainWindow(nil)
			}
		}
		writeAppLog("info", "退出诊断：WindowClosing 处理完成：%s elapsed=%dms", st.Name(), time.Since(hookStart).Milliseconds())
	})
	if spec.Mode == windowreg.ModeCapture && a.screenCap != nil {
		// 遮罩被最小化（Win+D / Win+M）= 取消截图：屏幕已经解冻而引擎还以为在进行中，工具窗又
		// 不进 Alt+Tab，用户找不回它。系统随后还原「显示桌面」收起的窗口（Win+D 再按一次）时可能
		// 把已经收起的遮罩重新露出来：没有进行中的截图就再藏回去。这里的窗口动作都是 InvokeSync，
		// 钩子里一律另起 goroutine（同上面 WindowClosing 的截图分支）。
		win.RegisterHook(events.Windows.WindowMinimise, func(*application.WindowEvent) {
			go func() { _ = a.screenCap.Dismiss() }()
		})
		win.RegisterHook(events.Windows.WindowRestore, func(*application.WindowEvent) {
			if a.screenCap.Idle() {
				go win.Hide()
			}
		})
	}
	win.RegisterHook(events.Windows.WebViewNavigationCompleted, func(_ *application.WindowEvent) {
		a.windowReady(st)
	})
	// v2 有 8 秒兜底显示（ensureWindowShown）：WebView2 初始化/导航卡死时进程活着
	// 但没有任何窗口。这里补回同语义：导航迟迟不完成就强制露出窗口（审查 P2-4）。
	// 托盘隐藏需要先有关窗确认流程，8 秒内不可能发生，不会误弹托盘窗口。
	time.AfterFunc(8*time.Second, func() {
		if spec.Mode == windowreg.ModeSettings {
			a.settingsOpenMu.Lock()
			defer a.settingsOpenMu.Unlock()
			if !a.allowSettingsReveal(st, win) {
				return
			}
		}
		// 正在退出（hideWindowsBeforeTeardown 把窗口藏了）：别再把窗口塞回屏幕。
		if a.teardownDone.Load() || st.ForceClosed() {
			return
		}
		// 窗口已经被普通关闭（非最后窗口时 teardownDone / ForceClosed 都不会置位）：
		// 设置窗关闭后可立即同名重建，旧计时器不能再 Show 已销毁的实例。
		// ManualShow 的窗口（截图遮罩）显示时机归宿主：保活期间被兜底强显就是一次「全屏突然变黑」。
		if spec.StartHidden || windowreg.PolicyFor(spec.Mode).ManualShow || a.winReg.Get(spec.Name) != st || st.SettingsHidden() {
			return
		}
		if !win.IsVisible() {
			writeAppLog("warn", "窗口 %s 导航 8s 未完成，兜底显示", win.Name())
			win.Show()
		}
	})
	writeAppLog("info", "窗口已创建：%s（mode=%s workspace=%q）", spec.Name, spec.Mode, spec.Workspace)
	return win
}

// windowOptionsFor 按窗口类型给出 v3 窗口参数。
func windowOptionsFor(spec windowSpec, initialRect windowgeom.Rect, hasInitialRect bool) application.WebviewWindowOptions {
	policy := windowreg.PolicyFor(spec.Mode)
	opts := application.WebviewWindowOptions{
		Name:               spec.Name,
		Title:              policy.Title,
		Width:              policy.Width,
		Height:             policy.Height,
		MinWidth:           policy.MinWidth,
		MinHeight:          policy.MinHeight,
		Frameless:          true,
		Hidden:             true,
		AlwaysOnTop:        policy.AlwaysOnTop,
		BackgroundColour:   application.NewRGB(30, 31, 36),
		URL:                "/",
		EnableFileDrop:     true,
		ZoomControlEnabled: false,
		Zoom:               1.0,
	}
	switch spec.Mode {
	case windowreg.ModeLightEdit:
		opts.URL = "/light-edit.html"
	case windowreg.ModeLight:
		opts.URL = "/light-view.html"
	case windowreg.ModePreview:
		opts.URL = "/preview.html"
	case windowreg.ModeDiff:
		opts.URL = "/diff.html"
	case windowreg.ModeMemo:
		if windowreg.UseStandaloneMemoEntry() {
			opts.URL = "/memo.html"
		}
	case windowreg.ModeMonitor:
		if windowreg.UseStandaloneMonitorEntry() {
			opts.URL = "/monitor.html"
		}
	case windowreg.ModeTerminal:
		opts.URL = "/terminal.html"
	case windowreg.ModeDebug:
		opts.URL = "/debug-console.html"
	case windowreg.ModeSettings:
		opts.URL = windowreg.SettingsBootURL()
		// 主题由首屏 HTML 同步解析。合成第一帧前不铺宿主的深灰底，避免浅色主题闪黑。
		opts.BackgroundType = application.BackgroundTypeTransparent
	case windowreg.ModeCapture:
		opts.URL = "/capture.html"
	case windowreg.ModePin:
		// 贴图页按 token 取图（与帧同一条 /__capture/<token>.png 路由）；token 是十六进制随机串，
		// 转义只是不让它有机会带上别的查询参数。
		opts.URL = "/pin.html?t=" + url.QueryEscape(strings.TrimSpace(spec.PinImage))
	case windowreg.ModeOcr:
		// 文字识别结果窗按 token 经绑定取文本（与贴图同一个转义口径）。
		opts.URL = "/ocr.html?t=" + url.QueryEscape(strings.TrimSpace(spec.OcrToken))
	}
	if spec.Mode == windowreg.ModeCapture || spec.Mode == windowreg.ModePin {
		// 透明窗口背景：这两类窗都「等页面把图取到 / 画好」再显示，而隐藏着的 WebView2 不出帧——
		// 实心的窗口背景会先露出背景色再出画面（遮罩窗整块屏幕先黑一下就是这么来的）。
		// 透明背景在首帧之前什么都不画：遮罩窗透出的就是它自己截下的那块桌面，贴图窗则不会闪空窗。
		opts.BackgroundType = application.BackgroundTypeTransparent
	}
	if policy.HiddenOnTaskbar {
		// Windows 的任务栏隐藏在嵌套选项里（options.Windows.HiddenOnTaskbar）。
		opts.Windows = application.WindowsWindow{HiddenOnTaskbar: true}
	}
	if policy.ManualShow {
		// 显示时机归宿主的窗口（截图遮罩）：尺寸由宿主按显示器原生贴屏，页面右键菜单、
		// 缩放与文件拖放都没有意义。
		opts.DisableResize = true
		opts.DefaultContextMenuDisabled = true
		opts.EnableFileDrop = false
	}
	// 记住的位置/尺寸（window-state.json）：按当前显示器布局收敛后再交给 v3。
	// 首个窗口在 Run 之前创建，此时 v3 尚未缓存显示器列表，windowReady 会再收敛一次。
	if hasInitialRect {
		opts.InitialPosition = application.WindowXY
		opts.X, opts.Y = initialRect.X, initialRect.Y
		opts.Width, opts.Height = initialRect.Width, initialRect.Height
	}
	return opts
}

// 与复用分开：只有首次静态文档导航可以主动显示窗口，不能用重载打断用户。
func (a *App) claimSettingsBoot(st *windowState, win *application.WebviewWindow) bool {
	return a.allowSettingsReveal(st, win) && st.MarkShownOnce()
}

// windowReady 在首屏导航完成后显示窗口（v2 OnDomReady 的等价时机）。
func (a *App) windowReady(st *windowState) {
	if a.convert != nil || agentcli.Active(a.agentService) {
		// 无头形态（--convert / agent）：首屏就绪后不显示窗口。
		return
	}
	win := st.Window()
	if win == nil {
		return
	}
	spec := st.Startup()
	maximised := false
	if rect, ok := st.TakeInitialGeometry(); ok {
		// 首个窗口创建于 Run 之前，v3 那时还没枚举显示器；这里按当前屏幕布局
		// 再收敛一次（窗口仍隐藏，用户看不到跳动）。后续导航重载不重复应用。
		policy := windowreg.PolicyFor(spec.Mode)
		areas, primary := screenWorkAreas()
		rect = windowgeom.Normalize(rect, policy.MinWidth, policy.MinHeight, areas, primary)
		if !spec.StartHidden || !win.IsMaximised() {
			win.SetPosition(rect.X, rect.Y)
			win.SetSize(rect.Width, rect.Height)
		}
		maximised = rect.Maximised
	}
	// 静态设置骨架已带主题，无需等待主模块、设置数据和目标面板装配。
	// 与隐藏串行，避免导航完成恰好落在关闭后；重载不重复抢焦点。
	if spec.Mode == windowreg.ModeSettings {
		a.settingsOpenMu.Lock()
		defer a.settingsOpenMu.Unlock()
		if !a.claimSettingsBoot(st, win) {
			return
		}
	} else if !st.MarkShownOnce() {
		return
	}
	// 托盘隐藏的窗口遇到 reload（HMR / location.reload）时不能被重新弹出。
	if !spec.StartHidden && !windowreg.PolicyFor(spec.Mode).ManualShow {
		if spec.Mode == windowModeMain {
			showWindowWhenReady(win, maximised)
		} else if maximised {
			// 同上：最大化后必须补 Show() 联动 WebView2 可见性。
			win.Maximise()
			win.Show()
		} else {
			win.Show()
		}
	}
}

// ensureFloatWindow 打开（或聚焦）AI 浮窗；targets 非空时作为该窗口的启动目标
// （新建窗口走启动上下文，已存在的窗口直接投 open-targets 事件）。
func (a *App) ensureFloatWindow(targets ...launchargs.OpenTarget) *application.WebviewWindow {
	if st := a.winReg.Get("float"); st != nil {
		if w := st.Window(); w != nil {
			if len(targets) > 0 {
				w.EmitEvent("open-targets", targets)
			}
			activateWindow(w)
			return w
		}
	}
	return a.createWindow(windowSpec{Name: "float", Mode: windowModeFloat, Targets: targets})
}

// ensureDebugWindow 打开（或聚焦）独立调试控制台窗口。
func (a *App) ensureDebugWindow() *application.WebviewWindow {
	if st := a.winReg.Get("debug"); st != nil {
		if w := st.Window(); w != nil {
			activateWindow(w)
			return w
		}
	}
	win := a.createWindow(windowSpec{Name: "debug", Mode: windowModeDebug})
	// 仅已运行的动态窗有 WebView。--debug-console 首窗在 Run 前创建，沿用框架流程。
	prepareIndependentPaint(win)
	return win
}

// ensureTerminalWindow 打开（或聚焦）承载指定终端会话的独立窗口。
// ConPTY 会话留在进程里不动，事件归属由新窗口装载后自行接管。
func (a *App) ensureTerminalWindow(termID, origin string) *application.WebviewWindow {
	st, create := a.winReg.ReserveTerminal(termID, origin)
	if !create {
		if w := st.Window(); w != nil {
			activateWindow(w)
			return w
		}
		// The elected caller is already constructing the one native window.
		return nil
	}
	return a.createRegisteredWindow(st)
}

// emitTerminalPopoutClosed 终端独立窗口关闭：会话还活着就广播交还事件，
// 原窗口（不在了就当前主窗口）收到后把页签接回去。退出流程不投递。
func (a *App) emitTerminalPopoutClosed(st *windowState) {
	spec := st.Startup()
	if spec.Mode != windowModeTerminal || spec.TermID == "" {
		return
	}
	// 应用收尾（最后一个主窗口退出 / ForceQuitAll）已经 teardown：一律不投递，
	// 避免往正在关闭的窗口里塞页签（quitRequested 只覆盖显式退出路径）。
	if a.teardownDone.Load() {
		return
	}
	var info terminal.TermInfo
	found := false
	for _, it := range a.TermList() {
		if it.ID == spec.TermID {
			info = it
			found = true
			break
		}
	}
	target := spec.Origin
	if target == "" || a.winReg.Get(target) == nil {
		if p := a.winReg.Primary(); p != nil {
			target = p.Name()
		} else {
			target = ""
		}
	}
	if target == "" {
		writeAppLog("warn", "终端交还中止：无存活主窗口可接回（id=%s）", info.ID)
		return
	}
	if !found || info.Exited {
		// Inform the origin that its name-only receipt can be released; never
		// mount or revive a closed PTY. Also handles natural exit in a popout.
		emitAppEvent("term-popout-closed", map[string]string{"id": spec.TermID, "target": target, "status": "ended"})
		return
	}
	writeAppLog("info", "终端交还：id=%s shell=%s origin=%s target=%s", info.ID, info.Shell, spec.Origin, target)
	emitAppEvent("term-popout-closed", map[string]string{
		"id": info.ID, "shell": info.Shell, "target": target,
	})
}

// activateWindow 把窗口显示并前置（最小化时先恢复，不用 Restore 以免还原最大化）。
func activateWindow(w *application.WebviewWindow) {
	if w == nil {
		return
	}
	w.Show()
	if w.IsMinimised() {
		w.UnMinimise()
	}
	w.Focus()
}

// showCaptureOverlay 把截图遮罩按它的显示器贴屏并显示。坐标是物理像素的虚拟桌面坐标（副屏在
// 主屏左侧 / 上方时为负）。
//
// 为什么必须走 SetPhysicalBounds，而不是 SetPosition / SetSize（DIP）或原生 SetWindowPos：
// 它在 UI 线程执行，并且调用期间置起 Wails 的 ignoreDPIChangeResizing——否则窗口跨到另一块
// 缩放比不同的显示器时，Wails 对 WM_DPICHANGED 的处理会按「保持逻辑尺寸」再改一次大小，
// 遮罩就盖不满那块屏（混合 DPI 的多屏必错）。这里只显示、不聚焦：一屏一窗，Show 本身会
// 激活窗口，焦点由调用方在全部显示之后统一给光标所在的那一扇。别在窗口事件钩子里调用——
// 里面是 InvokeSync。
func showCaptureOverlay(w *application.WebviewWindow, x, y, width, height int) {
	if w == nil {
		return
	}
	w.SetPhysicalBounds(application.Rect{X: x, Y: y, Width: width, Height: height})
	w.Show()
}

// deliverOpenTargets 把打开目标事件投给指定窗口（sender 由 v3 填窗口名）。
func deliverOpenTargets(st *windowState, targets []any) {
	w := st.Window()
	if w == nil {
		return
	}
	w.EmitEvent("open-targets", targets)
	activateWindow(w)
}

// deliverOpenSession 把「打开某个 AI 会话」投给指定窗口（替代 v2 的文件信箱）；
// reqID 由投递方生成，目标窗口处理完经 WindowReuseResult 回执。
func deliverOpenSession(st *windowState, reqID, workspace, sessionID string) {
	w := st.Window()
	if w == nil {
		return
	}
	w.EmitEvent("app-open-ai-session", map[string]string{
		"reqId":     reqID,
		"workspace": workspace,
		"sessionId": sessionID,
	})
	activateWindow(w)
}

// openMainWindow 新建一个主窗口（--new-window / 新目录 / 软切换）。
// 同一工作区禁止双开（v3 会话/监听/租约按「一个工作区一个打开者」设计
// 用户裁定）：目标工作区已有存活窗口时，前置该窗口并投递启动上下文（含会话 id），
// 不再新建。
func (a *App) openMainWindow(spec windowSpec) *application.WebviewWindow {
	spec.Mode = windowModeMain
	if spec.Workspace != "" {
		if st := a.winReg.FindByWorkspace(spec.Workspace, ""); st != nil {
			activateWindow(st.Window())
			if spec.SessionID != "" {
				emitWindowEventTo(st.Window(), "app-open-ai-session", map[string]string{
					"workspace": spec.Workspace,
					"sessionId": spec.SessionID,
				})
			}
			return st.Window()
		}
	}
	return a.createWindow(spec)
}

// windowShowDelay 是 UI 线程从导航初始化松手的等待（v2 的图标占位问题）。
const windowShowDelay = 120 * time.Millisecond

// ---- 外部拖放载荷（原 window_drop.go）----
//
// Wails v3 在 Windows 上把 OS 拖放转成两跳：JS drop → chrome.webview.postMessage(坐标) →
// Go → JS handlePlatformFileDrop(找 [data-file-drop-target] 祖先) → Go 的 WindowFilesDropped。
// 事件自带的 DropTargetDetails 是「落点在哪」的唯一可靠来源（坐标 + 元素属性），
// 丢了这个信息前端就只能靠「刚才谁被 dragover 过」猜，历史的 5 秒 pending hack 就是猜法的产物。
//
// 纪律：只透传 data-drop-* 前缀的属性——落点元素可能是 body 或整块面板，别的属性
// （style / class / 业务 data-*）没有理由进 WebView，也没必要让前端看到一个元素的全部底细。

// dropAttrPrefix 允许透传给前端的落点属性前缀（data-drop-dir 等）。
const dropAttrPrefix = "data-drop-"

// dropTargetAttr 是 Wails 约定的落点属性名（runtime 用 closest('[data-file-drop-target]') 匹配）。
const dropTargetAttr = "data-file-drop-target"

// fileDropEventPayload 把一次外部拖放收敛成前端可路由的载荷：
//
//	{filenames:[...], x, y, target:'files'|'editor'|'db'|'ai'|'', attrs:{"data-drop-dir":"..."}}
//
// details 为 nil（非 Windows / 无落点元素）时只给 filenames，前端按「无落点」处理。
func fileDropEventPayload(files []string, details *application.DropTargetDetails) map[string]any {
	payload := map[string]any{"filenames": append([]string(nil), files...)}
	if details == nil {
		return payload
	}
	attrs := make(map[string]string, len(details.Attributes))
	for key, value := range details.Attributes {
		if strings.HasPrefix(key, dropAttrPrefix) {
			attrs[key] = value
		}
	}
	payload["x"] = details.X
	payload["y"] = details.Y
	payload["target"] = details.Attributes[dropTargetAttr]
	payload["attrs"] = attrs
	return payload
}
