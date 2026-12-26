package main

// window_close.go：窗口关闭、托盘和应用退出流程。
// 托盘模式下主窗口共用一个图标，附属窗口走各自的关闭流程。
// 应用级服务在最后一个主窗口或最后一个窗口退出时收尾。

import (
	"context"
	"errors"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"

	"datalens/internal/agentcli"
	"datalens/internal/appconfig"
	"datalens/internal/cmdbridge"
	"datalens/internal/hotkeys"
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
	if a.settingsSaveReview.Active() || a.quitRequested.Load() || a.teardownDone.Load() || systemShuttingDown() || a.winReg.CountMain() == 0 {
		return false
	}
	w := st.Window()
	if w == nil || !st.HideSettings() {
		return false
	}
	a.invalidateSettingsOwnerActions(st, nil, "设置窗口已隐藏，已取消本轮会话操作")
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
	if mode == windowreg.ModeSettings && !st.ForceClosed() && !systemShuttingDown() {
		// 审查期间不能把设置窗藏走：失败需要原窗可见可重试，成功则由收尾统一关闭。
		if a.settingsSaveReview.Active() || a.hideSettingsOnClose(st) {
			return true
		}
	}
	// 截图遮罩收到关闭请求（Alt+F4）：按「取消截图」处理，窗口留着保活；强制关闭与应用退出
	// 路径照常销毁。收起动作另起 goroutine——这里跑在 WindowClosing 钩子上，直接 Hide()
	// 会与主线程互锁（见 internal/winutil 的 HideWindowAsync 说明）。
	if mode == windowreg.ModeCapture && a.screenCap != nil && !st.ForceClosed() &&
		!a.quitRequested.Load() && !a.teardownDone.Load() && !systemShuttingDown() {
		go func() { _ = a.screenCap.Dismiss() }()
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
	if st.Startup().Mode == windowModeMemo {
		if claim, valid := a.gracefulQuit.MemoClose.UseDiscardInHook(st.Name(), scope.exitsApp); claim != nil {
			defer a.gracefulQuit.MemoClose.End(claim, false)
			if !valid || a.winReg.Get(st.Name()) != st {
				return true
			}
			st.MarkForceClose()
		}
	}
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
		if !st.ForceClosed() && (a.pendingLightReview(st) || a.deferMemoWindowClose(st)) {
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
	if a.deferMemoWindowClose(st) {
		return
	}
	a.closeReviewedWindow(st)
}

func (a *App) closeReviewedWindow(st *windowState) {
	st.MarkForceClose()
	st.SetDirty(false)
	st.SetAIRunning(false)
	scope := a.windowCloseScope(st)
	if scope.exitsApp {
		a.quitRequested.Store(true)
	}
	a.teardownForWindowClose(st, scope)
	closeWindow(st.Window())
}

type windowCloseScope struct {
	lastMain bool
	exitsApp bool
}

// windowCloseScope 区分单窗关闭、最后一个主窗口关闭及独立辅助窗口退出。
// 保活的截图遮罩不计入「还剩几扇窗」：它平时隐藏，只是为了让下一次截图快一点才留着，
// 不能让进程看起来还有窗口（否则单独运行的浮窗关掉后会留下一个既无窗口又无托盘图标的
// 隐藏进程）。最后一个主窗口退出时遮罩仍由 closeOtherWindows 一并带走。
func (a *App) windowCloseScope(st *windowState) windowCloseScope {
	// 关的就是遮罩自己（空闲到点 / 显示器拔掉）：只是收一扇保活窗，剩下的主窗口 / 浮窗不是
	// 「最后一扇」。不先拦下的话，单主窗口下每次空闲销毁都会走应用级收尾——主窗口被藏、
	// 服务全停，而窗口还在、进程既不退出也没有入口。
	if st.Startup().Mode == windowreg.ModeCapture {
		return windowCloseScope{}
	}
	lastMain := st.Startup().Mode == windowModeMain && a.winReg.CountMain() <= 1
	return windowCloseScope{lastMain: lastMain, exitsApp: lastMain || a.winReg.CountExcept(windowreg.ModeCapture) <= 1}
}

func (a *App) teardownForWindowClose(st *windowState, scope windowCloseScope) {
	if !scope.exitsApp {
		return
	}
	hideWindowsBeforeTeardown(a.winReg)
	a.teardownAppServices()
	// 应用退出带走其余窗口：主窗口退出时的浮窗 / 调试台，以及无主窗口形态（浮窗 / 终端独立窗
	// 单独运行）下保活的截图遮罩——它不计入「还剩几扇窗」，但只要还活着 Wails 就不会结束进程。
	closeOtherWindows(a.winReg, st)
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
			// 保活的截图遮罩不处理 app-quit-request：选中它只会把一扇全屏置顶窗弹出来，退还是退不掉。
			if cand.Startup().Mode == windowreg.ModeCapture {
				continue
			}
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

// windowDiagSummary 生成退出诊断用的窗口清单：只含窗口名、形态、实例键与强关标记，
// 不含工作区路径、正文或密钥。排序保证日志可比。
func windowDiagSummary(reg *windowreg.Registry[*application.WebviewWindow]) string {
	if reg == nil {
		return "[]"
	}
	states := reg.List()
	parts := make([]string, 0, len(states))
	for _, st := range states {
		parts = append(parts, fmt.Sprintf("%s(%s,%s,force=%v)", st.Name(), st.Startup().Mode, gracefulQuitKey(st), st.ForceClosed()))
	}
	sort.Strings(parts)
	return "[" + strings.Join(parts, " ") + "]"
}

// ForceQuitAll 前端确认退出后调用：关闭全部窗口。应用级服务在这里先收口一次
// （幂等），不依赖最后一个窗口的钩子跑在前面。
func (a *App) ForceQuitAll() {
	seq := a.exitDiagSeq.Add(1)
	start := time.Now()
	writeAppLog("info", "退出诊断：ForceQuitAll 请求 #%d 窗口=%s quitRequested=%v", seq, windowDiagSummary(a.winReg), a.quitRequested.Load())
	reviewed := a.lightHost().ReviewClose(nil, true)
	writeAppLog("info", "退出诊断：ForceQuitAll #%d lightReview=%v 用时=%dms", seq, reviewed, time.Since(start).Milliseconds())
	if !reviewed {
		go a.runSettingsThenMemoClose(nil, true, func() bool { a.forceQuitNow(); return true })
	}
}

func (a *App) forceQuitNow() {
	start := time.Now()
	a.quitRequested.Store(true)
	states := a.winReg.List()
	writeAppLog("info", "退出诊断：forceQuitNow 开始 窗口=%s", windowDiagSummary(a.winReg))
	if len(states) == 0 {
		writeAppLog("info", "退出诊断：forceQuitNow 无窗口，调用 quitApp")
		quitApp()
		return
	}
	hideWindowsBeforeTeardown(a.winReg)
	a.teardownAppServices()
	writeAppLog("info", "退出诊断：forceQuitNow 收尾完成 用时=%dms，开始请求关闭 %d 个窗口", time.Since(start).Milliseconds(), len(states))
	for _, st := range states {
		st.MarkForceClose()
		st.SetDirty(false)
		st.SetAIRunning(false)
		writeAppLog("info", "退出诊断：请求关闭窗口 %s（%s）", st.Name(), gracefulQuitKey(st))
		closeWindow(st.Window())
	}
	writeAppLog("info", "退出诊断：forceQuitNow 请求发送完成 用时=%dms", time.Since(start).Milliseconds())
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

// beginGracefulQuit 保留旧方法名作为兼容入口，实际与 --quit 共用同一套设置/便签预检。
func (a *App) beginGracefulQuit() { a.beginSettingsReviewedQuit() }

// beginSettingsReviewedQuit 是用户显式 --quit 与更新器交接的入口：先设置与便签预检，
// 再走原有 app-graceful-quit 收尾；最终 ACK 超时取消正常退出并可重试。
func (a *App) beginSettingsReviewedQuit() {
	if a.ctx == nil {
		return
	}
	go a.runSettingsThenMemoClose(nil, true, a.finishGracefulQuit)
}

// installUpdateAfterReview 把既有安装启动动作放到设置与便签联合预检成功、且最终
// 退出确认（app-graceful-quit 全部窗口按轮次与实例回执）通过之后才启动。预检否决、
// 最终确认超时或启动失败都不启动或解冻保留原窗并可重试；成功只交接一次，不再开
// 第二轮确认。重复点击、延迟回调与 --quit 重入由 single-flight 与仍活动的票据挡住。
func (a *App) installUpdateAfterReview(start func() error) error {
	if start == nil {
		return errors.New("缺少安装启动动作")
	}
	a.installMu.Lock()
	if a.installLaunched || a.installHandoffActive {
		a.installMu.Unlock()
		return errors.New("安装程序正在启动或已启动，请勿重复操作")
	}
	if a.quitRequested.Load() {
		a.installMu.Unlock()
		return errors.New("应用正在退出，未启动安装程序")
	}
	a.installHandoffActive = true
	a.installMu.Unlock()
	clearActive := func() {
		a.installMu.Lock()
		a.installHandoffActive = false
		a.installMu.Unlock()
	}
	hold, ok := a.prepareSettingsThenMemoHeld(nil, true)
	if !ok {
		clearActive()
		return errors.New("设置或便签退出预检未通过，未启动安装程序")
	}
	delay := a.installQuitDelay
	if delay <= 0 {
		delay = 1200 * time.Millisecond
	}
	err := a.finishGracefulQuitHandoff(func() error {
		if err := start(); err != nil {
			return err
		}
		// 安装程序已启动；保留原延迟再收尾，但不再发起第二轮确认。
		time.Sleep(delay)
		return nil
	})
	if err != nil {
		hold.cancelCanceled()
		clearActive()
		return err
	}
	hold.release()
	a.installMu.Lock()
	a.installLaunched = true
	a.installHandoffActive = false
	a.installMu.Unlock()
	return nil
}

func (a *App) emitWindowEventTo(w *application.WebviewWindow, name string, data ...any) {
	if a.closeEventSink != nil {
		a.closeEventSink(w, name, data...)
		return
	}
	emitWindowEventTo(w, name, data...)
}

func (a *App) closeActivate(w *application.WebviewWindow) {
	if a.closeFocusSink != nil {
		a.closeFocusSink(w)
		return
	}
	activateWindow(w)
}

// gracefulQuitKey 给退出确认一个按真实窗口实例派生的键：同名窗关闭重开是新实例，
// 隐藏复用仍是同一实例。未挂载窗口（测试/准入占位）退回状态指针。
func gracefulQuitKey(st *windowState) string {
	if st == nil {
		return ""
	}
	if w := st.Window(); w != nil {
		return fmt.Sprintf("window:%p", w)
	}
	return fmt.Sprintf("state:%p", st)
}

func (a *App) emitAppEvent(name string, payload map[string]any) {
	if a.appEventSink != nil {
		a.appEventSink(name, payload)
		return
	}
	emitAppEvent(name, payload)
}

func (a *App) finishGracefulQuit() bool {
	return a.finishGracefulQuitHandoff(nil) == nil
}

// finishGracefulQuitHandoff 开始一轮最终退出确认：广播带轮次的 app-graceful-quit，
// 等所有当前窗口实例按轮次回执；超时取消本轮并广播匹配的 canceled，不强行退出。
// handoff 只在全部回执收齐后调用（应用内更新在此时才启动安装器），失败会撤销本轮、
// 解冻窗口并返回错误以便重试。
func (a *App) finishGracefulQuitHandoff(handoff func() error) error {
	start := time.Now()
	targets := a.winReg.List()
	quitTargets := make([]windowreg.GracefulQuitTarget, 0, len(targets))
	for _, st := range targets {
		quitTargets = append(quitTargets, windowreg.GracefulQuitTarget{Name: st.Name(), Key: gracefulQuitKey(st)})
	}
	round, ok := a.gracefulQuit.Begin(quitTargets)
	if !ok {
		writeAppLog("info", "退出诊断：最终确认拒绝（已有活动轮次）")
		return errors.New("已有退出流程正在进行")
	}
	writeAppLog("info", "退出诊断：最终确认开始 round=%s targets=%v", round, windowDiagSummary(a.winReg))
	if len(quitTargets) > 0 {
		a.emitAppEvent("app-graceful-quit", map[string]any{"round": round})
		if a.closeTestHook != nil {
			a.closeTestHook("graceful-quit-wait")
		}
		// Memo and settings prechecks already settled and remain frozen for the handoff.
		// An ACK timeout cancels this normal exit instead of force-closing windows.
		if !a.waitGracefulQuit() {
			writeAppLog("info", "退出诊断：最终确认超时 round=%s 用时=%dms", round, time.Since(start).Milliseconds())
			a.emitAppEvent("app-graceful-quit-canceled", map[string]any{"round": round})
			return errors.New("等待窗口退出确认超时，已取消本次退出")
		}
		writeAppLog("info", "退出诊断：最终确认收齐 round=%s 用时=%dms", round, time.Since(start).Milliseconds())
	}
	if handoff != nil {
		if err := handoff(); err != nil {
			writeAppLog("info", "退出诊断：交接失败 round=%s err=%v", round, err)
			a.gracefulQuit.Reset(round)
			a.emitAppEvent("app-graceful-quit-canceled", map[string]any{"round": round})
			return err
		}
	}
	writeAppLog("info", "退出诊断：最终确认进入 forceQuitNow round=%s 用时=%dms", round, time.Since(start).Milliseconds())
	a.forceQuitNow()
	return nil
}

func (a *App) waitGracefulQuit() bool {
	if a.closeWaitBudget > 0 {
		return a.gracefulQuit.WaitFor(a.closeWaitBudget)
	}
	return a.gracefulQuit.Wait()
}

func memoCloseParticipant(st *windowState) bool {
	if st == nil || st.ForceClosed() {
		return false
	}
	// An admitted writer may still be between registry insertion and native attach.
	// Spec-only bookkeeping is not a participant; never skip a real pending writer.
	return memoCloseMode(st.Startup().Mode) && (st.Window() != nil || st.MemoWriterAdmitted())
}

func memoCloseMode(mode windowreg.Mode) bool {
	switch mode {
	case windowModeMain, windowModeMemo, windowModeFloat:
		return true
	default:
		return false
	}
}

func (a *App) memoCloseTargets(st *windowState, all bool) []*windowState {
	if !all {
		if memoCloseParticipant(st) {
			return []*windowState{st}
		}
		return nil
	}
	var out []*windowState
	for _, candidate := range a.winReg.List() {
		if memoCloseParticipant(candidate) {
			out = append(out, candidate)
		}
	}
	return out
}

// Return true from WindowClosing while the review runs outside the native hook.
func (a *App) deferMemoWindowClose(st *windowState) bool {
	if st.ForceClosed() || a.quitRequested.Load() || systemShuttingDown() {
		return false
	}
	all := a.windowCloseScope(st).exitsApp
	if len(a.memoCloseTargets(st, all)) == 0 && len(a.settingsReviewTarget(st, all)) == 0 {
		return false
	}
	writeAppLog("info", "退出诊断：窗口关闭延后审查 %s all=%v 窗口=%s", st.Name(), all, windowDiagSummary(a.winReg))
	go a.runSettingsThenMemoClose(st, all, func() bool { a.closeReviewedWindow(st); return true })
	return true
}

func (a *App) runSettingsThenMemoClose(st *windowState, all bool, finish func() bool) {
	seq := a.exitDiagSeq.Add(1)
	start := time.Now()
	window := ""
	if st != nil {
		window = st.Name()
	}
	writeAppLog("info", "退出诊断：联合预检开始 #%d all=%v window=%q quitRequested=%v", seq, all, window, a.quitRequested.Load())
	if a.quitRequested.Load() {
		writeAppLog("info", "退出诊断：联合预检跳过 #%d（quitRequested 已置位）", seq)
		return
	}
	if !all && len(a.settingsReviewTarget(st, all)) == 0 {
		a.runMemoReviewedClose(st, all, finish)
		return
	}
	hold, ok := a.prepareSettingsThenMemoHeld(st, all)
	if !ok {
		writeAppLog("info", "退出诊断：联合预检未通过 #%d 用时=%dms", seq, time.Since(start).Milliseconds())
		return
	}
	writeAppLog("info", "退出诊断：联合预检通过 #%d 用时=%dms，进入提交", seq, time.Since(start).Milliseconds())
	if finish() {
		hold.release()
		writeAppLog("info", "退出诊断：提交完成 #%d 用时=%dms", seq, time.Since(start).Milliseconds())
		return
	}
	hold.cancelCanceled()
	writeAppLog("info", "退出诊断：提交失败已取消 #%d 用时=%dms", seq, time.Since(start).Milliseconds())
}

func (a *App) runMemoReviewedClose(st *windowState, all bool, finish func() bool) {
	seq := a.exitDiagSeq.Add(1)
	start := time.Now()
	window := ""
	if st != nil {
		window = st.Name()
	}
	writeAppLog("info", "退出诊断：便签单窗预检开始 #%d all=%v window=%q", seq, all, window)
	if a.quitRequested.Load() {
		writeAppLog("info", "退出诊断：便签单窗预检跳过 #%d（quitRequested）", seq)
		return
	}
	attempt, ok := a.beginMemoReview(st, all)
	if !ok {
		writeAppLog("info", "退出诊断：便签单窗预检未通过 #%d 用时=%dms", seq, time.Since(start).Milliseconds())
		return
	}
	if finish() {
		attempt.release()
		writeAppLog("info", "退出诊断：便签单窗提交完成 #%d 用时=%dms", seq, time.Since(start).Milliseconds())
		return
	}
	attempt.allowDiscard = false
	attempt.abort()
	writeAppLog("info", "退出诊断：便签单窗提交失败已取消 #%d 用时=%dms", seq, time.Since(start).Milliseconds())
}

type memoCloseAttempt struct {
	app          *App
	st           *windowState
	all          bool
	targets      []*windowState
	review       *windowreg.MemoCloseReview
	allowDiscard bool
	released     bool
}

func (m *memoCloseAttempt) release() {
	if m == nil || m.released {
		return
	}
	m.released = true
	if m.review != nil {
		m.app.gracefulQuit.MemoClose.End(m.review, false)
	}
}

// abort 在释放本轮便签票据的同时，向仍然冻结的原窗口投递匹配的取消回执。
func (m *memoCloseAttempt) abort() {
	if m == nil || m.released {
		return
	}
	m.released = true
	if m.review == nil {
		return
	}
	for _, target := range m.targets {
		m.app.emitWindowEventTo(target.Window(), "memo-close-abort", m.review.ID)
	}
	m.app.gracefulQuit.MemoClose.End(m.review, m.allowDiscard)
}

// Hold successful participants frozen until the real closing callback; cancelled
// attempts thaw all of them. No teardown or lease release happens before this gate.
func (a *App) beginMemoReview(st *windowState, all bool) (*memoCloseAttempt, bool) {
	targets := a.memoCloseTargets(st, all)
	if len(targets) == 0 && !all {
		return &memoCloseAttempt{app: a, st: st, all: all}, true
	}
	var names []string
	for _, candidate := range targets {
		names = append(names, candidate.Name())
	}
	single := ""
	if st != nil && st.Startup().Mode == windowModeMemo && len(names) == 1 && names[0] == st.Name() {
		single = st.Name()
	}
	gate := &a.gracefulQuit.MemoClose
	review, ok := gate.Begin(names, single, all)
	if !ok {
		writeAppLog("info", "退出诊断：便签预检拒绝（已有活动便签审查） targets=%v single=%q all=%v", names, single, all)
		return nil, false
	}
	writeAppLog("info", "退出诊断：便签预检开始 id=%s targets=%v single=%q all=%v", review.ID, names, single, all)
	attempt := &memoCloseAttempt{app: a, st: st, all: all, targets: targets, review: review}
	for _, target := range targets {
		a.emitWindowEventTo(target.Window(), "memo-close-review", map[string]any{"id": review.ID, "canDiscard": target.Name() == single})
	}
	waitStart := time.Now()
	voted := a.waitMemoReview(review)
	if voted && a.memoAttemptUnchanged(attempt) {
		writeAppLog("info", "退出诊断：便签预检通过 id=%s 用时=%dms", review.ID, time.Since(waitStart).Milliseconds())
		return attempt, true
	}
	writeAppLog("info", "退出诊断：便签预检未通过 id=%s voted=%v unchanged=%v 用时=%dms", review.ID, voted, voted && a.memoAttemptUnchanged(attempt), time.Since(waitStart).Milliseconds())
	attempt.allowDiscard = !voted
	attempt.abort()
	return nil, false
}

func (a *App) memoAttemptUnchanged(attempt *memoCloseAttempt) bool {
	current := a.memoCloseTargets(attempt.st, attempt.all)
	if len(current) != len(attempt.targets) {
		return false
	}
	checked := make(map[*windowState]struct{}, len(attempt.targets))
	for _, target := range attempt.targets {
		checked[target] = struct{}{}
	}
	for _, target := range current {
		if _, ok := checked[target]; !ok {
			return false
		}
	}
	if attempt.st != nil {
		if a.winReg.Get(attempt.st.Name()) != attempt.st {
			return false
		}
		if !attempt.all && a.windowCloseScope(attempt.st).exitsApp {
			return false // a single-window review cannot authorize a newly wider exit
		}
	}
	return true
}

func (a *App) prepareMemoClose(st *windowState, all bool) (func(), bool) {
	attempt, ok := a.beginMemoReview(st, all)
	if !ok {
		return nil, false
	}
	return attempt.release, true
}

func (a *App) waitSettingsReview(review *windowreg.SettingsSaveReview[*windowState]) bool {
	if a.closeWaitBudget > 0 {
		return a.settingsSaveReview.WaitFor(review, a.closeWaitBudget)
	}
	return a.settingsSaveReview.Wait(review)
}

func (a *App) waitMemoReview(review *windowreg.MemoCloseReview) bool {
	if a.closeWaitBudget > 0 {
		return a.gracefulQuit.MemoClose.WaitFor(review, a.closeWaitBudget)
	}
	return a.gracefulQuit.MemoClose.Wait(review)
}

type settingsReviewTarget struct {
	state      *windowState
	window     *application.WebviewWindow
	generation uint64
	ledger     windowreg.SettingsCloseLedger
}

type settingsCloseTicket struct {
	review  *windowreg.SettingsSaveReview[*windowState]
	targets []*settingsReviewTarget
	scope   windowCloseScope
}

type settingsMemoHold struct {
	app      *App
	ticket   *settingsCloseTicket
	attempt  *memoCloseAttempt
	released bool
}

func (h *settingsMemoHold) release() {
	if h == nil || h.released {
		return
	}
	h.released = true
	if h.attempt != nil {
		h.attempt.release()
	}
	if h.ticket != nil && h.app != nil {
		h.app.endSettingsTicket(h.ticket)
	}
}

// cancelCanceled 在预检通过后交接失败或最终 ACK 超时时撤销本轮冻结：
// 原实例静默解冻，不把已保存的窗口误报为失败，也不抢焦点。
func (h *settingsMemoHold) cancelCanceled() {
	if h == nil || h.released {
		return
	}
	h.released = true
	if h.attempt != nil {
		h.attempt.allowDiscard = false
		h.attempt.abort()
	}
	if h.ticket != nil && h.app != nil {
		h.app.finishSettingsAbortReason(h.ticket, "canceled")
	}
}

func settingsCloseParticipant(st *windowState) bool {
	return st != nil && st.Startup().Mode == windowreg.ModeSettings && !st.ForceClosed() && st.Window() != nil
}

func settingsLedgerMode(mode windowreg.Mode) bool {
	return mode == windowreg.ModeSettings || mode == windowModeMain || mode == windowModeFloat
}

// settingsTargetEligible 判断窗口是否参与设置预检：设置窗、主窗与浮窗一律参与。
// 即使页面曾确认 Present=false，之后仍可能新登记写入域而其上报失败/迟到；只有让所有
// 设置域形态窗口参与预检，才能由本窗 settle() 覆盖新写。空闲窗 settle() 立即 true。
func (a *App) settingsTargetEligible(st *windowState) bool {
	if st == nil || st.ForceClosed() || st.Window() == nil {
		return false
	}
	spec := st.Startup()
	return settingsLedgerMode(spec.Mode)
}

func (a *App) settingsReviewTarget(st *windowState, all bool) []*windowState {
	if !all {
		if a.settingsTargetEligible(st) {
			return []*windowState{st}
		}
		return nil
	}
	var out []*windowState
	for _, candidate := range a.winReg.List() {
		if a.settingsTargetEligible(candidate) {
			out = append(out, candidate)
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name() < out[j].Name() })
	return out
}

func (a *App) captureSettingsTarget(st *windowState) *settingsReviewTarget {
	if !a.settingsTargetEligible(st) {
		return nil
	}
	spec := st.Startup()
	window := st.Window()
	if window == nil {
		return nil
	}
	return &settingsReviewTarget{
		state: st, window: window, generation: spec.SettingsGeneration,
		ledger: st.SettingsLedger(),
	}
}

// settingsTargetValid 复核窗口实例、设置代次和账本修订；任何参与者变化都使本轮不可提交。
func (a *App) settingsTargetValid(target *settingsReviewTarget) bool {
	if target == nil || target.state == nil || target.window == nil {
		return false
	}
	st := target.state
	if a.winReg.Get(st.Name()) != st || st.ForceClosed() || st.Window() != target.window {
		return false
	}
	spec := st.Startup()
	if !settingsLedgerMode(spec.Mode) {
		return false
	}
	if spec.Mode == windowreg.ModeSettings && spec.SettingsGeneration != target.generation {
		return false
	}
	// 账本指纹（代次 + 修订 + 是否存在登记）只要发生变化就说明页面重载、写入域修订
	// 或登记状态变化，本轮不能提交；旧代次已被 State 拒绝，无法覆盖新代次。
	return st.SettingsLedger() == target.ledger
}

// settingsTargetVoteable 在投票时校验窗口实例、设置代次与页面代次；同一页面在结算
// 期间因真实写入推进的修订可以刷新到票据指纹（投票即确认本窗 settle 已看到它），
// 但页面换代/重载仍拒绝，投票之后的任何修订变化由提交前复核拦截。
func (a *App) settingsTargetVoteable(target *settingsReviewTarget) bool {
	if target == nil || target.state == nil || target.window == nil {
		return false
	}
	st := target.state
	if a.winReg.Get(st.Name()) != st || st.ForceClosed() || st.Window() != target.window {
		return false
	}
	spec := st.Startup()
	if !settingsLedgerMode(spec.Mode) {
		return false
	}
	if spec.Mode == windowreg.ModeSettings && spec.SettingsGeneration != target.generation {
		return false
	}
	current := st.SettingsLedger()
	return target.ledger.Generation == "" || current.Generation == target.ledger.Generation
}

func (a *App) settingsRosterMatches(ticket *settingsCloseTicket, st *windowState, all bool) bool {
	if ticket == nil {
		return false
	}
	current := a.settingsReviewTarget(st, all)
	if len(current) != len(ticket.targets) {
		return false
	}
	byState := make(map[*windowState]*settingsReviewTarget, len(ticket.targets))
	for _, target := range ticket.targets {
		byState[target.state] = target
	}
	for _, candidate := range current {
		target := byState[candidate]
		if target == nil || !a.settingsTargetValid(target) {
			return false
		}
	}
	return true
}

func (a *App) settingsTargetAliveSame(target *settingsReviewTarget) bool {
	if target == nil || target.state == nil || target.window == nil || target.state.ForceClosed() {
		return false
	}
	return a.winReg.Get(target.state.Name()) == target.state && target.state.Window() == target.window
}

func (a *App) closeScopeFor(st *windowState, all bool) windowCloseScope {
	if st == nil {
		return windowCloseScope{exitsApp: all, lastMain: all}
	}
	return a.windowCloseScope(st)
}

func (a *App) prepareSettingsClose(st *windowState, all bool) (*settingsCloseTicket, bool) {
	if !a.prepareSettingsOwnerActionsForExit(st, all) {
		writeAppLog("info", "退出诊断：设置预检拒绝（会话一次性操作未决或结果待核对） all=%v", all)
		return nil, false
	}
	start := time.Now()
	scope := a.closeScopeFor(st, all)
	a.settingsOpenMu.Lock()
	states := a.settingsReviewTarget(st, all)
	targets := make([]*settingsReviewTarget, 0, len(states))
	owners := make([]*windowState, 0, len(states))
	for _, candidate := range states {
		target := a.captureSettingsTarget(candidate)
		if target == nil {
			continue
		}
		targets = append(targets, target)
		owners = append(owners, candidate)
	}
	review, ok := a.settingsSaveReview.BeginOwners(owners)
	if !ok {
		a.settingsOpenMu.Unlock()
		writeAppLog("info", "退出诊断：设置预检拒绝（已有活动设置审查或不可开始） all=%v targets=%d", all, len(targets))
		return nil, false
	}
	a.settingsOpenMu.Unlock()
	ticket := &settingsCloseTicket{review: review, targets: targets, scope: scope}
	a.setSettingsRound(ticket)
	if len(targets) == 0 {
		writeAppLog("info", "退出诊断：设置预检无需等待 id=%s all=%v 用时=%dms", review.ID, all, time.Since(start).Milliseconds())
		return ticket, true
	}
	names := make([]string, 0, len(targets))
	for _, target := range targets {
		names = append(names, fmt.Sprintf("%s(gen=%d)", target.state.Name(), target.generation))
	}
	writeAppLog("info", "退出诊断：设置预检开始 id=%s all=%v targets=%v", review.ID, all, names)
	for _, target := range targets {
		a.emitWindowEventTo(target.window, "settings-save-review", review.ID)
	}
	saved := a.waitSettingsReview(review)
	roster := a.settingsRosterMatches(ticket, st, all)
	writeAppLog("info", "退出诊断：设置预检结果 id=%s saved=%v roster=%v 用时=%dms", review.ID, saved, roster, time.Since(start).Milliseconds())
	if saved && roster {
		return ticket, true
	}
	a.finishSettingsAbort(ticket, a.settingsAbortReasons(ticket, saved))
	return nil, false
}

// settingsAbortReasons 只把明确失败（或超时未应答）的窗口标为需要唤起；已保存的其余
// 冻结原实例只静默解冻，不抢焦点也不误报失败。
func (a *App) settingsAbortReasons(ticket *settingsCloseTicket, saved bool) map[*windowState]string {
	reasons := make(map[*windowState]string, len(ticket.targets))
	failedOwner, hasFailed := a.settingsSaveReview.FailedOwner(ticket.review)
	pending := a.settingsSaveReview.PendingOwners(ticket.review)
	for _, target := range ticket.targets {
		switch {
		case hasFailed && target.state == failedOwner:
			reasons[target.state] = "failed"
		case hasFailed:
			reasons[target.state] = "canceled"
		case !saved && pending[target.state]:
			reasons[target.state] = "timeout"
		default:
			reasons[target.state] = "canceled"
		}
	}
	return reasons
}

// finishSettingsAbort 释放本轮设置票据并向原冻结实例发送匹配回执；只唤起真正失败的窗口。
func (a *App) finishSettingsAbort(ticket *settingsCloseTicket, reasons map[*windowState]string) {
	if ticket == nil {
		return
	}
	if ticket.review != nil {
		for _, target := range ticket.targets {
			if target.window == nil {
				continue
			}
			reason := reasons[target.state]
			if reason == "" {
				reason = "canceled"
			}
			writeAppLog("info", "退出诊断：设置预检否决 id=%s window=%s reason=%s", ticket.review.ID, target.state.Name(), reason)
			a.emitWindowEventTo(target.window, "settings-save-abort", map[string]string{
				"id":         ticket.review.ID,
				"generation": strconv.FormatUint(target.generation, 10),
				"reason":     reason,
			})
			if reason != "failed" && reason != "timeout" {
				continue
			}
			if !a.settingsTargetAliveSame(target) {
				continue
			}
			if target.state.Startup().Mode == windowreg.ModeSettings {
				target.state.RevealSettingsAfterSaveFailure()
			}
			a.closeActivate(target.window)
		}
	}
	a.endSettingsTicket(ticket)
}

func (a *App) finishSettingsAbortReason(ticket *settingsCloseTicket, reason string) {
	if ticket == nil {
		return
	}
	reasons := make(map[*windowState]string, len(ticket.targets))
	for _, target := range ticket.targets {
		reasons[target.state] = reason
	}
	a.finishSettingsAbort(ticket, reasons)
}

func (a *App) setSettingsRound(ticket *settingsCloseTicket) {
	a.settingsRoundMu.Lock()
	a.settingsRound = ticket
	a.settingsRoundMu.Unlock()
}

func (a *App) endSettingsTicket(ticket *settingsCloseTicket) {
	if ticket == nil {
		return
	}
	a.settingsRoundMu.Lock()
	if a.settingsRound == ticket {
		a.settingsRound = nil
	}
	a.settingsRoundMu.Unlock()
	if ticket.review != nil {
		a.settingsSaveReview.End(ticket.review)
	}
}

func (a *App) validateCloseCommit(st *windowState, all bool, ticket *settingsCloseTicket, attempt *memoCloseAttempt) bool {
	if ticket == nil || attempt == nil {
		return false
	}
	if !a.settingsRosterMatches(ticket, st, all) {
		writeAppLog("info", "退出诊断：提交前复核失败（设置目标名单/实例/代次/账本变化） all=%v", all)
		return false
	}
	if st != nil {
		if a.winReg.Get(st.Name()) != st {
			writeAppLog("info", "退出诊断：提交前复核失败（窗口实例已被替换） window=%s", st.Name())
			return false
		}
		if a.windowCloseScope(st) != ticket.scope {
			writeAppLog("info", "退出诊断：提交前复核失败（关闭作用域变化） window=%s", st.Name())
			return false
		}
	} else if !all {
		return false
	}
	current := a.memoCloseTargets(st, all)
	if len(current) != len(attempt.targets) {
		writeAppLog("info", "退出诊断：提交前复核失败（便签目标数量变化） %d→%d", len(attempt.targets), len(current))
		return false
	}
	checked := make(map[*windowState]struct{}, len(attempt.targets))
	for _, target := range attempt.targets {
		checked[target] = struct{}{}
	}
	for _, target := range current {
		if _, ok := checked[target]; !ok {
			writeAppLog("info", "退出诊断：提交前复核失败（便签目标实例变化） window=%s", target.Name())
			return false
		}
	}
	return true
}

func (a *App) prepareSettingsThenMemoHeld(st *windowState, all bool) (*settingsMemoHold, bool) {
	ticket, ok := a.prepareSettingsClose(st, all)
	if !ok {
		return nil, false
	}
	if a.closeTestHook != nil {
		a.closeTestHook("after-settings-pass")
	}
	attempt, ok := a.beginMemoReview(st, all)
	if !ok {
		a.finishSettingsAbortReason(ticket, "canceled")
		return nil, false
	}
	if a.closeTestHook != nil {
		a.closeTestHook("after-memo-pass")
	}
	if !a.validateCloseCommit(st, all, ticket, attempt) {
		attempt.allowDiscard = false
		attempt.abort()
		a.finishSettingsAbortReason(ticket, "canceled")
		return nil, false
	}
	return &settingsMemoHold{app: a, ticket: ticket, attempt: attempt}, true
}

func (a *App) prepareSettingsThenMemo(st *windowState, all bool) (func(), bool) {
	hold, ok := a.prepareSettingsThenMemoHeld(st, all)
	if !ok {
		return nil, false
	}
	return hold.release, true
}

// SettingsSaveVote 只接受本轮实际持有人窗口实例的 saved/failed 回执；
// 核验窗口实例、设置代次与账本修订；不带路径、值或舍弃能力，旧 id/错窗/无 sender 全拒绝。
func (a *App) SettingsSaveVote(ctx context.Context, id, status string) bool {
	if status != "saved" && status != "failed" {
		writeAppLog("info", "退出诊断：设置回执拒绝（状态非法） id=%s", id)
		return false
	}
	w := callerWindow(ctx)
	if w == nil {
		writeAppLog("info", "退出诊断：设置回执拒绝（无 sender） id=%s", id)
		return false
	}
	return a.settingsSaveVoteFromLocked(w, id, status)
}

func (a *App) settingsSaveVoteFromLocked(w *application.WebviewWindow, id, status string) bool {
	a.settingsRoundMu.Lock()
	defer a.settingsRoundMu.Unlock()
	ticket := a.settingsRound
	if ticket == nil || ticket.review == nil || ticket.review.ID != id {
		writeAppLog("info", "退出诊断：设置回执拒绝（轮次不匹配或已结束） window=%s id=%s", w.Name(), id)
		return false
	}
	var owner *settingsReviewTarget
	for _, target := range ticket.targets {
		if target.state == nil || target.window != w || target.state.Window() != w || target.state.Name() != w.Name() {
			continue
		}
		if !a.settingsTargetVoteable(target) {
			continue
		}
		owner = target
		break
	}
	if owner == nil {
		writeAppLog("info", "退出诊断：设置回执拒绝（窗口/代次/账本不可投票） window=%s id=%s", w.Name(), id)
		return false
	}
	// 投票即确认本窗 settle 已覆盖当前页面账本；之后的写入会继续推进修订并由提交前复核拒绝。
	owner.ledger = owner.state.SettingsLedger()
	accepted := a.settingsSaveReview.Vote(owner.state, id, status == "saved")
	writeAppLog("info", "退出诊断：设置回执 window=%s id=%s status=%s accepted=%v", w.Name(), id, status, accepted)
	return accepted
}

func validSettingsLedgerGeneration(value string) bool {
	if len(value) == 0 || len(value) > 128 {
		return false
	}
	for i := 0; i < len(value); i++ {
		if value[i] < 0x21 || value[i] > 0x7e {
			return false
		}
	}
	return true
}

// SettingsCloseLedger 由真实窗口页面在设置结算账本建立或修订时上报；按调用方原生
// 窗口实例归属，仅设置窗/主窗/浮窗可持有设置写入域，其他形态或无 sender 拒绝。
func (a *App) SettingsCloseLedger(ctx context.Context, generation string, revision int, present bool) bool {
	if revision < 0 || !validSettingsLedgerGeneration(generation) {
		return false
	}
	w := callerWindow(ctx)
	if w == nil || a.winReg == nil {
		return false
	}
	st := a.winReg.Get(w.Name())
	if st == nil || st.Window() != w || st.ForceClosed() {
		return false
	}
	if !settingsLedgerMode(st.Startup().Mode) {
		return false
	}
	return st.SetSettingsLedger(generation, uint64(revision), present)
}

// MemoCloseVote is scoped to the actual Wails caller; status cannot claim a
// different owner or a previous generation. Discard is single-window only.
func (a *App) MemoCloseVote(ctx context.Context, id, status string) bool {
	caller := callerWindow(ctx)
	if caller == nil {
		writeAppLog("info", "退出诊断：便签回执拒绝（无 sender） id=%s", id)
		return false
	}
	st := a.winReg.Get(caller.Name())
	if !memoCloseParticipant(st) || st.Window() != caller {
		writeAppLog("info", "退出诊断：便签回执拒绝（窗口不可投票/已强关） window=%s id=%s", caller.Name(), id)
		return false
	}
	gate := &a.gracefulQuit.MemoClose
	switch status {
	case "saved", "failed":
		accepted := gate.Vote(st.Name(), id, status == "saved")
		writeAppLog("info", "退出诊断：便签回执 window=%s id=%s status=%s accepted=%v", st.Name(), id, status, accepted)
		return accepted
	case "discard":
		if st.Startup().Mode != windowModeMemo {
			return false
		}
		claim, ok := gate.ClaimDiscard(id, st.Name())
		if !ok {
			writeAppLog("info", "退出诊断：便签舍弃拒绝（无匹配授权或已有活动审查） window=%s id=%s", st.Name(), id)
			return false
		}
		_, sameScope := gate.DiscardForClose(st.Name(), a.windowCloseScope(st).exitsApp)
		if !sameScope || a.winReg.Get(st.Name()) != st {
			gate.End(claim, false)
			writeAppLog("info", "退出诊断：便签舍弃拒绝（作用域或窗口实例已变） window=%s id=%s", st.Name(), id)
			return false
		}
		// Keep the reserved grant until the async Windows hook actually consumes
		// it. If it never arrives, the unchanged budget expires the reservation.
		writeAppLog("info", "退出诊断：便签舍弃授权 window=%s id=%s", st.Name(), id)
		go closeWindow(st.Window())
		return true
	default:
		return false
	}
}

// AppGracefulQuitAck 前端窗口结算完成后的确认（app-graceful-quit 处理器收尾时调用）；
// 只接受本轮轮次且调用方是票据登记的真实窗口实例，迟到/重复/换实例回执无效。
func (a *App) AppGracefulQuitAck(ctx context.Context, round string) {
	w := callerWindow(ctx)
	if w == nil || a.winReg == nil {
		writeAppLog("info", "退出诊断：最终 ACK 拒绝（无 sender） round=%s", round)
		return
	}
	st := a.winReg.Get(w.Name())
	if st == nil || st.Window() != w || st.ForceClosed() {
		writeAppLog("info", "退出诊断：最终 ACK 拒绝（窗口实例不符或已强关） window=%s round=%s", w.Name(), round)
		return
	}
	accepted := a.gracefulQuit.Ack(round, w.Name(), gracefulQuitKey(st))
	writeAppLog("info", "退出诊断：最终 ACK window=%s round=%s accepted=%v", w.Name(), round, accepted)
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
	a.closeCaptureDelay() // 还在等的延迟截图气泡：应用都要退了，别把它留在屏幕上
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
		options := tray.Options{
			Logf:    writeAppLog,
			IconID:  appTrayIconID(),
			Tooltip: "CaDt-DataLens",
			OnShow:  func() { a.restoreFromTray() },
			OnQuit:  func() { a.quitFromTray() },
		}
		// 托盘菜单里的「屏幕截图」：主窗口藏在托盘时它是热键之外最顺手的入口。平台不支持截图时
		// 不给回调，菜单里就不出这一项。
		if actionAvailable(hotkeys.ActionCapture) {
			options.OnCapture = func() {
				writeAppLog("info", "截图：托盘菜单触发")
				a.startScreenCapture()
			}
		}
		a.tray = tray.New(options)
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

// Restore the saved maximisation once, at presentation time (never at hidden login).
func (a *App) applyTrayGeometry(w *application.WebviewWindow) {
	if w == nil {
		return
	}
	if st := a.winReg.Get(w.Name()); st != nil && st.Window() == w && st.TakeTrayMaximise() {
		w.Maximise()
	}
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
			a.applyTrayGeometry(w)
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
	a.applyTrayGeometry(currentWindow())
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
	a.applyTrayGeometry(currentWindow())
	showMainWindow()
}

func (a *App) pendingLightReview(st *windowState) bool {
	if st.Startup().Mode != windowreg.ModeMain && st.Startup().Mode != windowreg.ModeLightEdit {
		return false
	}
	// 最后轻量编辑窗真正让整个应用退出时，也要把设置与便签纳入同一轮意见收集。
	return a.lightHost().ReviewClose(st, a.windowCloseScope(st).exitsApp)
}
