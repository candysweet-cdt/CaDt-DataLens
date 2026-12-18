package main

// window_close.go：窗口关闭、托盘和应用退出流程。
// 托盘模式下主窗口共用一个图标，附属窗口走各自的关闭流程。
// 应用级服务在最后一个主窗口或最后一个窗口退出时收尾。

import (
	"context"

	"github.com/wailsapp/wails/v3/pkg/application"

	"datalens/internal/agentcli"
	"datalens/internal/appconfig"
	"datalens/internal/cmdbridge"
	"datalens/internal/tray"
	"datalens/internal/windowreg"
	"datalens/internal/winutil"
)

// shouldHideOnClose 是「点 X 时藏进托盘而不是退出」的唯一判定。
//   - 系统关机时必须 false：否则 Windows 等不到进程退出，用户看到的是「关不掉」。
//   - 托盘模式下主窗口一律藏：多主窗共用同一个托盘图标（单例），恢复时全部找回。
//     旧口径「只有最后一个主窗口才藏」在多窗口下会出现「点 X 弹确认框」的反直觉
//     行为（用户实测裁定废弃）；附属窗口（浮窗/调试台/终端窗）从不藏，
//     由调用方的 isMain 判定承担。
func shouldHideOnClose(action string, portable bool, force, quitRequested, shuttingDown bool) bool {
	if action != appconfig.CloseActionTray {
		return false
	}
	if !portable || force || quitRequested || shuttingDown {
		return false
	}
	return true
}

// GetCloseAction 返回当前关闭行为（exit / tray），设置页用它回显。
func (a *App) GetCloseAction() string {
	a.settingsMu.Lock()
	defer a.settingsMu.Unlock()
	if a.closeAction == "" {
		return appconfig.CloseActionExit
	}
	return a.closeAction
}

// SetCloseAction 设置关闭行为并落盘（config.json），下次启动沿用。
func (a *App) SetCloseAction(action string) error {
	normalized := appconfig.NormalizeCloseAction(action)
	a.settingsMu.Lock()
	err := appconfig.SaveCloseAction(normalized)
	if err == nil {
		a.closeAction = normalized
	}
	a.settingsMu.Unlock()
	if err != nil {
		return err
	}
	// 改回「直接退出」时若托盘图标还挂着（理论上窗口可见时不会），顺手撤掉
	if normalized != appconfig.CloseActionTray && a.tray != nil {
		a.tray.Hide()
	}
	return nil
}

// MinimizeToTray 前端三选一确认框「最小化到托盘」按钮的落点：把调用方窗口藏起来，
// 进程与 AI 回合、终端、后台命令全部照旧跑。只处理主窗口且有托盘能力的情形，
// 其余（附属窗口 / 非 Windows）返回 false，前端据此可提示用户。
func (a *App) MinimizeToTray(ctx context.Context) bool {
	if a.convert != nil || agentcli.Active(a.agentService) || !traySupported() {
		return false
	}
	st := stateForCaller(a.winReg, ctx)
	if st == nil || st.Startup().Mode != windowModeMain {
		return false
	}
	w := st.Window()
	if w == nil {
		return false
	}
	setMainWindow(w)
	a.hideToTray(w)
	return true
}

// 仅在有主窗负责应用退出时保留设置窗。单独启动的浮窗关闭后不能留下隐藏进程。
func (a *App) hideSettingsOnClose(st *windowState) bool {
	a.settingsOpenMu.Lock()
	defer a.settingsOpenMu.Unlock()
	if a.quitRequested.Load() || a.teardownDone.Load() || systemShuttingDown() || a.winReg.CountMain() == 0 {
		return false
	}
	w := st.Window()
	if w == nil || !st.HideSettings() {
		return false
	}
	w.Hide()
	// 引导页依赖逻辑关闭通知恢复显示。
	emitAppEvent("settings-window-closed")
	return true
}

// beforeCloseWindow 是单个窗口的关窗确认（v2 OnBeforeClose 的等价物）。
func (a *App) beforeCloseWindow(st *windowState) bool {
	if st == nil {
		return false
	}
	mode := st.Startup().Mode
	if mode == windowreg.ModeSettings && a.hideSettingsOnClose(st) {
		return true
	}
	isMain := mode == windowModeMain
	closeAction := a.GetCloseAction()
	// 设置里选了「最小化到托盘」：点 X 只是把窗口藏起来，进程与后台任务全部照旧跑。
	// 主窗口共用托盘图标，恢复时一起找回。
	if a.convert == nil && !agentcli.Active(a.agentService) && isMain && traySupported() &&
		shouldHideOnClose(closeAction, true, st.ForceClosed(), a.quitRequested.Load(), systemShuttingDown()) {
		setMainWindow(st.Window())
		a.hideToTray(st.Window())
		return true
	}
	// 设置里选了「每次询问」（默认值）：点 X 弹三选一确认框（取消 / 退出应用 / 最小化到托盘）。
	// 仅主窗口参与；非 Windows 无托盘能力时回落下面的 exit 逻辑（避免「最小化到托盘」藏了找不回）。
	// 系统关机 / 显式退出 / 强制关闭时不能弹框卡住，直接走下面的放行分支。
	if a.convert == nil && !agentcli.Active(a.agentService) && isMain && traySupported() && closeAction == appconfig.CloseActionAsk &&
		!st.ForceClosed() && !a.quitRequested.Load() && !systemShuttingDown() {
		if w := st.Window(); w != nil {
			// 风险快照按「退出应用」口径（弹窗的「退出应用」走 ForceQuitAll，带走全部窗口与进程级任务）。
			w.EmitEvent("close-choice", a.appQuitReasonSnapshot())
			return true
		}
	}
	scope := a.windowCloseScope(st)
	if st.Startup().Mode == windowreg.ModeLightEdit && !st.ForceClosed() {
		return a.pendingLightReview(st)
	}
	// 应用退出会终止进程级的终端会话和后台命令，把它们计入确认。
	terms, bgJobs := 0, 0
	if scope.exitsApp {
		terms = a.Terminal.RunningSessionCount()
		bgJobs = cmdbridge.RunningAIJobCount()
	}
	dirty, aiRunning := st.IsDirty(), st.IsAIRunning()
	if scope.lastMain {
		// 退出应用会带走附属窗口：它们的未保存/AI 状态也要算进这次确认。
		dirty = dirty || a.winReg.AnyDirty()
		aiRunning = aiRunning || a.winReg.AnyAIRunning()
	}
	if st.ForceClosed() || (!dirty && !aiRunning && terms == 0 && bgJobs == 0) {
		if !st.ForceClosed() && a.pendingLightReview(st) {
			return true
		}
		a.teardownForWindowClose(st, scope)
		return false
	}
	if w := st.Window(); w != nil {
		w.EmitEvent("confirm-close", map[string]interface{}{
			"dirty": dirty, "aiRunning": aiRunning, "terms": terms, "bgJobs": bgJobs,
		})
	}
	return true
}

func (a *App) ForceClose(ctx context.Context) {
	st := stateForCaller(a.winReg, ctx)
	if st == nil {
		return
	}
	if a.pendingLightReview(st) {
		return
	}
	st.MarkForceClose()
	st.SetDirty(false)
	st.SetAIRunning(false)
	a.teardownForWindowClose(st, a.windowCloseScope(st))
	closeWindow(st.Window())
}

type windowCloseScope struct {
	lastMain bool
	exitsApp bool
}

// windowCloseScope 区分单窗关闭、最后一个主窗口关闭及独立辅助窗口退出。
func (a *App) windowCloseScope(st *windowState) windowCloseScope {
	lastMain := st.Startup().Mode == windowModeMain && a.winReg.CountMain() <= 1
	return windowCloseScope{lastMain: lastMain, exitsApp: lastMain || a.winReg.Count() <= 1}
}

func (a *App) teardownForWindowClose(st *windowState, scope windowCloseScope) {
	if scope.exitsApp {
		hideWindowsBeforeTeardown(a.winReg)
		a.teardownAppServices()
	}
	if scope.lastMain {
		closeOtherWindows(a.winReg, st)
	}
}

// closeWindow 关闭指定窗口并触发它的 WindowClosing 钩子。
func closeWindow(w *application.WebviewWindow) {
	if w != nil {
		w.Close()
	}
}

// closeOtherWindows 关闭除 except 外的全部窗口（最后一个主窗口退出时带走浮窗/调试台）。
// 先置 forceClose：这些窗口的 AI 回合/未保存状态已经算进主窗口的退出确认，不再逐个弹框。
func closeOtherWindows(reg *windowreg.Registry[*application.WebviewWindow], except *windowState) {
	for _, st := range reg.List() {
		if st == except {
			continue
		}
		st.MarkForceClose()
		st.SetDirty(false)
		st.SetAIRunning(false)
		closeWindow(st.Window())
	}
}

// QuitApp 显式退出（菜单「退出」/ 托盘右键「退出」）。与点 X 不同，它不受
// 「最小化到托盘」影响，但未保存 / 任务进行中的确认照旧要走。
//
// v3 的 Application.Quit 不经过 WindowClosing（v2 的 runtime.Quit 会先调
// OnBeforeClose），所以不能直接把窗口关掉再 quitApp：没风险时直接关闭全部窗口；
// 有风险时把汇总结果发给一个窗口，前端复用关窗确认框，确认后调 ForceQuitAll。
func (a *App) QuitApp() {
	if a.ctx == nil {
		return
	}
	reasons := a.appQuitReasonSnapshot()
	if reasons.empty() {
		a.ForceQuitAll()
		return
	}
	st := a.winReg.Primary()
	if st == nil {
		for _, cand := range a.winReg.List() {
			st = cand
			break
		}
	}
	if st == nil {
		a.ForceQuitAll()
		return
	}
	emitWindowEventTo(st.Window(), "app-quit-request", reasons)
	activateWindow(st.Window())
}

// ForceQuitAll 前端确认退出后调用：关闭全部窗口。应用级服务在这里先收口一次
// （幂等），不依赖最后一个窗口的钩子跑在前面。
func (a *App) ForceQuitAll() {
	if !a.lightHost().ReviewClose(nil, true) {
		a.forceQuitNow()
	}
}

func (a *App) forceQuitNow() {
	a.quitRequested.Store(true)
	states := a.winReg.List()
	if len(states) == 0 {
		quitApp()
		return
	}
	hideWindowsBeforeTeardown(a.winReg)
	a.teardownAppServices()
	for _, st := range states {
		st.MarkForceClose()
		st.SetDirty(false)
		st.SetAIRunning(false)
		closeWindow(st.Window())
	}
}

// appQuitReasons 是显式退出前汇总的「有风险」状态（跨全部窗口 + 进程级任务）。
type appQuitReasons struct {
	Dirty     bool `json:"dirty"`
	AIRunning bool `json:"aiRunning"`
	Terms     int  `json:"terms"`
	BgJobs    int  `json:"bgJobs"`
}

func (r appQuitReasons) empty() bool {
	return !r.Dirty && !r.AIRunning && r.Terms == 0 && r.BgJobs == 0
}

func (a *App) appQuitReasonSnapshot() appQuitReasons {
	var r appQuitReasons
	for _, st := range a.winReg.List() {
		if st.IsDirty() {
			r.Dirty = true
		}
		if st.IsAIRunning() {
			r.AIRunning = true
		}
	}
	r.Terms = a.Terminal.RunningSessionCount()
	r.BgJobs = cmdbridge.RunningAIJobCount()
	return r
}

// beginGracefulQuit 外部优雅退出（`datalens.exe --quit` 经单实例转发到这里）：
// 与 QuitApp 的区别是绕开一切确认框——先广播 app-graceful-quit 让每个窗口结算
// 自己的 AI 回合（工具卡标中断、终态落盘、释放回合租约），收齐 ack（或超时）
// 再 ForceQuitAll。重建脚本在替换 exe 前调它，跑着的回合就不会再「莫名陪葬」。
func (a *App) beginGracefulQuit() {
	if a.ctx == nil {
		return
	}
	targets := a.winReg.List()
	names := make([]string, 0, len(targets))
	for _, st := range targets {
		names = append(names, st.Name())
	}
	if !a.gracefulQuit.Begin(names) {
		return // 重复 --quit：退出已在路上
	}
	if len(names) == 0 {
		a.ForceQuitAll()
		return
	}
	emitAppEvent("app-graceful-quit")
	// 结算通常 1-2 秒（stopGeneration 的兜底 finishStream 在 1.2s 定时器上）；
	// 超时兜底：某个窗口 JS 卡死也保证进程最终退出。
	go func() {
		a.gracefulQuit.Wait()
		a.forceQuitNow()
	}()
}

// AppGracefulQuitAck 前端窗口结算完成后的确认（app-graceful-quit 处理器收尾时调用）；
// 按窗口名去重，重复 ack 无害。
func (a *App) AppGracefulQuitAck(ctx context.Context) {
	a.gracefulQuit.Ack(callerWindowName(ctx))
}

// hideWindowsBeforeTeardown 退出收尾前先把全部窗口从屏幕上摘掉。
//
// teardownAppServices 里有需要等外部进程的步骤：MCP server 关 stdin 后要等子进程
// 自己退出（整批预算 8s，超时才杀进程树），插件后台服务要杀整棵进程树。这些等待
// 如果在窗口还挂着的时候做，用户看到的就是「点了 X，窗口愣一下才消失」。
//
// 隐藏走 winutil.HideWindowAsync（ShowWindowAsync）而不是 WebviewWindow.Hide()：
// 钩子跑在 v3 的事件 goroutine 上，Hide() 的 InvokeSync 会去等主线程（互锁风险见
// internal/winutil/windowhide_windows.go）。异步隐藏只投递消息，视觉上同样等于立刻关闭；钩子返回后
// v3 照常销毁窗口，进程与子进程的收口顺序完全不变——只改看得见的时序。
func hideWindowsBeforeTeardown(reg *windowreg.Registry[*application.WebviewWindow]) {
	for _, st := range reg.List() {
		if w := st.Window(); w != nil {
			winutil.HideWindowAsync(w.NativeWindow())
		}
	}
}

// teardownAppServices 应用级服务收口（托盘 / MCP / 插件服务 / 工作区监听）。
// 只在应用退出时调用一次；普通关掉一个窗口不能走这里。
func (a *App) teardownAppServices() {
	if !a.teardownDone.CompareAndSwap(false, true) {
		return
	}
	a.stopTray()
	// 应用级服务按启动的逆序收口（表在 app_lifecycle.go：MCP 子进程先关，
	// 编排引擎最后停）。此前这里是手写的五行，与启动侧各写各的。
	a.stopAppServices()
	if a.bridgeBox != nil {
		a.bridgeBox.Close()
	}
	a.Watcher.UnwatchAll() // 全部工作区监听槽（按窗口键控，退出时统一收口）
}

// hideToTray 隐藏指定窗口并把图标挂到通知区。
func (a *App) hideToTray(w *application.WebviewWindow) {
	a.showTray()
	if w != nil {
		w.Hide()
	}
	if !a.trayHintShown {
		a.trayHintShown = true
		// 第一次隐藏给条系统通知：窗口和任务栏按钮一起消失，不说一声用户会以为程序已经退出。
		go func() {
			if a.Notifier == nil {
				return
			}
			_ = a.NotifySystemToast("已最小化到托盘",
				"程序仍在后台运行，AI 任务不受影响；点击通知区图标可重新打开，右键图标可以退出。", "", true)
		}()
	}
}

// showTray 懒创建托盘对象并挂图标。
func (a *App) showTray() {
	if a.tray == nil {
		a.tray = tray.New(tray.Options{
			Logf:    writeAppLog,
			IconID:  appTrayIconID(),
			Tooltip: "CaDt-DataLens",
			OnShow:  func() { a.restoreFromTray() },
			OnQuit:  func() { a.quitFromTray() },
		})
	}
	a.tray.Show()
}

// stopTray 撤图标并结束托盘线程（真正退出时调用）。
func (a *App) stopTray() {
	if a.tray == nil {
		return
	}
	a.tray.Close()
	a.tray = nil
	// 注意：这里不能清 quitRequested——ForceQuitAll 先置位再走 teardown→stopTray，
	// 清掉会让退出流程里的窗口钩子丢失退出标记（审查 P1-2）。
	// 重置只属于 restoreFromTray / secondInstanceShow（窗口回到前台语义）。
}

// restoreFromTray 从托盘回到前台（托盘图标同时撤掉：窗口在时别继续占通知区）。
// 托盘模式下可能藏了多个主窗口：全部找回（Show 对已可见窗口是幂等 no-op）。
func (a *App) restoreFromTray() {
	if a.ctx == nil {
		return
	}
	a.quitRequested.Store(false)
	if a.tray != nil {
		a.tray.Hide()
	}
	for _, st := range a.winReg.List() {
		if st.Startup().Mode != windowModeMain {
			continue
		}
		if w := st.Window(); w != nil {
			w.Show()
			if w.IsMinimised() {
				w.UnMinimise()
			}
		}
	}
}

// quitFromTray 托盘右键「退出」：先把窗口露出来（未保存 / 任务进行中的确认框得看得见），
// 再走与菜单「退出」同一条退出请求流程（v3 不能直接 Application.Quit，会绕过关窗确认）。
func (a *App) quitFromTray() {
	if a.ctx == nil {
		return
	}
	if a.tray != nil {
		a.tray.Hide()
	}
	showMainWindow()
	a.QuitApp()
}

// clearTrayState 第二实例/恢复路径的托盘态清理（v2 secondInstanceShow 每个分支都做）：
// 复位退出标记并撤掉通知区图标——窗口已经被拉出来了，图标残留会让人误以为还在托盘。
func (a *App) clearTrayState() {
	a.quitRequested.Store(false)
	if a.tray != nil {
		a.tray.Hide()
	}
}

// secondInstanceShow 是「又点了一次桌面图标 / 系统通知被点击」时把窗口找回来的路径：
// 顺手把托盘态清掉，否则图标会留在通知区而窗口已经在前台。
func (a *App) secondInstanceShow() {
	if a.ctx == nil {
		return
	}
	a.quitRequested.Store(false)
	if a.tray != nil {
		a.tray.Hide()
	}
	showMainWindow()
}

func (a *App) pendingLightReview(st *windowState) bool {
	if st.Startup().Mode != windowreg.ModeMain && st.Startup().Mode != windowreg.ModeLightEdit {
		return false
	}
	return a.lightHost().ReviewClose(st, a.windowCloseScope(st).lastMain)
}
