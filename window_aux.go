package main

// window_aux.go：辅助窗口的绑定与打开动作（终端弹窗 / AI 浮窗 / 全局热键 / 五类辅助窗 /
// 调试控制台窗）。
//
// 多个来源合并而来：terminal_window.go + ai_float.go + global_hotkey.go，
// 其后 window_aux_bindings.go（便签 / 监控 / 对比 / 轻量查看 / 实时预览）与
// app_debugconsole.go（调试控制台）也并入（同属辅助窗域）。
// 共同点：都是「把某个已有资源换成独立窗口渲染」以及「窗口归属判定」，
// 且都只是打开动作与启动上下文，不含窗口创建逻辑（在 window_factory.go）。
//
// 五类窗口都不注册为工作区打开者（FindByWorkspace 只认 ModeMain），不会撞
// 「同工作区防双开」守卫：
//   - 便签窗：数据磁盘共享，写权走 memo 租约（后开的窗口只读，租约模型不变）；
//   - 监控窗：只读镜像——会话归属与其回合租约留在原窗口，这里只订阅广播事件
//     渲染时间线（aichat.Emit 是应用级广播，所有窗口都收得到）；
//   - 对比窗：读完即渲染，无常驻状态，关窗即消失；
//   - 轻量查看 / 实时预览：只读，磁盘真源。
//
// 「同条件窗口已存在就前置」的查找逻辑与作用域归一都在 internal/windowreg
// （纯 Spec 读取，零 Wails 依赖）；启动参数查询也由该包的 StartupBindings 提供。

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"

	"datalens/internal/appconfig"
	"datalens/internal/launchargs"
	"datalens/internal/lightedit"
	"datalens/internal/screencap"
	"datalens/internal/windowreg"
)

// ---- 终端独立窗口 ----

// PopOutTerminal 把终端会话弹出为独立窗口。调用方窗口记为来源（Origin）：
// 弹出窗口关闭时会话交还给它。已退出的会话没有弹出价值，直接报错。
//
// ConPTY 会话留在进程内（internal/terminal），弹窗只是换一个窗口渲染；
// 事件归属在窗口装载时经 RegisterEventOwner 切到新窗口，关窗时经
// term-popout-closed 交还原窗口（见 window_factory.go）。
func (a *App) PopOutTerminal(ctx context.Context, termID string) error {
	termID = strings.TrimSpace(termID)
	if termID == "" {
		return fmt.Errorf("缺少终端 id")
	}
	for _, info := range a.TermList() {
		if info.ID == termID {
			if info.Exited {
				return fmt.Errorf("终端已退出")
			}
			a.ensureTerminalWindow(termID, callerWindowName(ctx))
			return nil
		}
	}
	return fmt.Errorf("终端会话不存在：%s", termID)
}

// ---- AI 浮窗 ----

// OpenAIFloatWindow 打开（或聚焦）AI 浮窗；root 非空时把该工作区作为打开目标。
// P2 起浮窗是同一进程里的独立窗口（不再是独立进程），窗口名固定 float。
func (a *App) OpenAIFloatWindow(root string) error {
	root = strings.TrimSpace(root)
	var targets []launchargs.OpenTarget
	if root != "" {
		targets = []launchargs.OpenTarget{{Path: root}}
	}
	a.ensureFloatWindow(targets...)
	return nil
}

// OpenSettingsInMainWindow 保留旧浮窗绑定名；入口统一落在独立设置窗。
func (a *App) OpenSettingsInMainWindow(pane string) error {
	if pane == "" {
		pane = "models"
	}
	return a.OpenSettingsWindow(nil, pane, "")
}

// OpenSettingsWindow 只接受普通 DOM 路由键；调用方与工作区从窗口登记表取，不信任 JS 传路径。
func (a *App) OpenSettingsWindow(ctx context.Context, pane, row string) error {
	if wailsApp == nil {
		return errors.New("窗口服务尚未就绪")
	}
	if pane == "" {
		pane = "general"
	}
	if !windowreg.SettingsKey(pane) || row != "" && !windowreg.SettingsKey(row) {
		return errors.New("无效的设置页或设置项")
	}
	a.settingsOpenMu.Lock()
	defer a.settingsOpenMu.Unlock()
	if a.settingsSaveReview.Active() || a.quitRequested.Load() {
		return errors.New("应用正在结算设置，暂不能切换设置窗口")
	}
	// Only genuine native menu invocations may choose the primary window. A lost/auxiliary
	// sender can open general settings, but must not acquire a different editor's workspace.
	var owner *windowState
	if ctx == nil {
		owner = a.winReg.Primary()
	} else if w := callerWindow(ctx); w != nil {
		candidate := a.winReg.Get(w.Name())
		if candidate != nil && candidate.Window() == w && candidate.Startup().Mode == windowModeMain {
			owner = candidate
		}
	}
	origin, ws := "", ""
	if owner != nil {
		origin, ws = owner.Name(), owner.Workspace()
	}
	if st := a.winReg.Get("settings"); st != nil {
		st.SetSettingsRoute(origin, ws, pane, row, a.winReg.Get(origin))
		if w := st.Window(); w != nil {
			emitWindowEventTo(w, "settings-window-navigate", nil)
			activateWindow(w)
		}
		return nil
	}
	a.createWindow(windowSpec{Name: "settings", Mode: windowreg.ModeSettings, Origin: origin, Workspace: ws, SettingsPane: pane, SettingsRow: row})
	return nil
}

// OpenSettingsOwnerPage delivers a fixed UI destination to the originating editor.
// The binding signature is unchanged. New callers send destination:generation.
func (a *App) OpenSettingsOwnerPage(ctx context.Context, page string) error {
	if request, ok := strings.CutPrefix(page, "directory/"); ok {
		t, err := a.prepareSettingsDirectory(ctx, request, time.Now())
		if err != nil {
			return err
		}
		emitWindowEventTo(t.ownerView, "settings-directory-open", map[string]string{"id": t.id, "page": t.page, "workspace": t.workspace})
		return nil // dispatch only; the editor must authorize each subsequent stage
	}
	a.settingsOpenMu.Lock()
	defer a.settingsOpenMu.Unlock()
	owner, destination, err := a.resolveSettingsOwnerDestination(ctx, page)
	if err != nil {
		return err
	}
	w := owner.Window()
	if w == nil {
		return errors.New("没有可接收此页面的编辑窗口")
	}
	emitWindowEventTo(w, "settings-owner-page", destination)
	activateWindow(w)
	return nil
}

// Directory tickets contain no caller-provided window, workspace or command.
// Only the originating builtin page may complete the one active ticket.
type settingsDirectoryTransaction struct {
	seq    uint64
	active *settingsDirectoryTicket
	timer  *time.Timer
}
type settingsDirectoryTicket struct {
	id, page, workspace        string
	generation                 uint64
	settings, owner            *windowState
	settingsView, ownerView    *application.WebviewWindow
	expires                    time.Time
	claimed, confirmed, hidden bool
}

const directoryTicketTTL = 8 * time.Second

func (s *settingsDirectoryTransaction) clear() {
	if s.timer != nil {
		s.timer.Stop()
		s.timer = nil
	}
	s.active = nil
}

func (a *App) reserveSettingsDirectoryExpiry(t *settingsDirectoryTicket, now time.Time) {
	if a.settingsDirectory.timer != nil {
		a.settingsDirectory.timer.Stop()
	}
	deadline := now.Add(directoryTicketTTL)
	t.expires = deadline
	a.settingsDirectory.timer = time.AfterFunc(directoryTicketTTL, func() { a.expireSettingsDirectory(t, deadline) })
}

func (a *App) expireSettingsDirectory(t *settingsDirectoryTicket, deadline time.Time) {
	a.settingsOpenMu.Lock()
	defer a.settingsOpenMu.Unlock()
	if a.settingsDirectory.active == t && t.expires.Equal(deadline) {
		a.settingsDirectory.clear()
	}
}

func settingsDirectoryDestination(page string) bool {
	switch page {
	case "orchestration", "external-tools", "agents", "cognition", "plugins", "http-client",
		"codec-toolbox", "usage-stats", "schedules", "activity", "patches":
		return true
	}
	return false
}

func (a *App) prepareSettingsDirectory(ctx context.Context, request string, now time.Time) (*settingsDirectoryTicket, error) {
	a.settingsOpenMu.Lock()
	defer a.settingsOpenMu.Unlock()
	owner, page, err := a.resolveSettingsOwnerDestination(ctx, request)
	if err != nil {
		return nil, err
	}
	if !settingsDirectoryDestination(page) {
		return nil, errors.New("不支持通过应用目录打开此页面")
	}
	w := callerWindow(ctx)
	st, view := a.winReg.Get(w.Name()), owner.Window()
	if st == nil || st.Window() != w || view == nil {
		return nil, errors.New("设置来源已改变")
	}
	spec := st.Startup()
	if spec.Workspace == "" && (page == "orchestration" || page == "cognition" || page == "patches") {
		return nil, errors.New("请先在来源编辑窗口打开具体工作区")
	}
	t := &settingsDirectoryTicket{
		page: page, workspace: spec.Workspace, generation: spec.SettingsGeneration,
		settings: st, owner: owner, settingsView: w, ownerView: view, expires: now.Add(directoryTicketTTL),
	}
	if !a.validSettingsDirectoryLocked(t, now) {
		return nil, errors.New("设置窗口正在切换或退出，请稍后再试")
	}
	// Prevent repeated clicks from queuing more than one operation on the same route.
	if pending := a.settingsDirectory.active; a.validSettingsDirectoryLocked(pending, now) {
		return nil, errors.New("正在打开应用页面，请稍后重试")
	}
	a.settingsDirectory.seq++
	t.id = strconv.FormatUint(a.settingsDirectory.seq, 10)
	a.settingsDirectory.clear()
	a.settingsDirectory.active = t
	// No periodic listener and no retry; only release expired window references.
	a.reserveSettingsDirectoryExpiry(t, now)
	return t, nil
}

func (a *App) validSettingsDirectoryLocked(t *settingsDirectoryTicket, now time.Time) bool {
	if t == nil || !now.Before(t.expires) || a.settingsSaveReview.Active() || a.quitRequested.Load() || a.teardownDone.Load() ||
		systemShuttingDown() || a.winReg.CountMain() == 0 {
		return false
	}
	if a.winReg.Get(t.settings.Name()) != t.settings || a.winReg.Get(t.owner.Name()) != t.owner ||
		t.settings.Window() != t.settingsView || t.owner.Window() != t.ownerView || t.settings.SettingsHidden() ||
		t.owner.ForceClosed() || t.settings.ForceClosed() {
		return false
	}
	spec := t.settings.Startup()
	return spec.Mode == windowreg.ModeSettings && t.owner.Startup().Mode == windowModeMain &&
		spec.Origin == t.owner.Name() && t.settings.SettingsOwner() == t.owner &&
		spec.SettingsGeneration == t.generation && spec.Workspace == t.workspace && t.owner.Workspace() == t.workspace
}

// A target must claim before mounting. The event sender on its own is just a
// name; a replaced window with that name must not start the old work.
func (a *App) acceptSettingsDirectoryReceipt(ctx context.Context, id, stage string, now time.Time) *settingsDirectoryTicket {
	a.settingsOpenMu.Lock()
	defer a.settingsOpenMu.Unlock()
	t := a.settingsDirectory.active
	if t == nil || t.id != id || callerWindow(ctx) != t.ownerView || !now.Before(t.expires) {
		return nil
	}
	if stage == "hidden" {
		// Only the authentic editor can confirm that the specific directory hide
		// has not already been superseded by a new settings presentation.
		if !t.hidden || a.quitRequested.Load() || a.teardownDone.Load() || t.owner.ForceClosed() || t.settings.ForceClosed() ||
			a.winReg.Get(t.settings.Name()) != t.settings || a.winReg.Get(t.owner.Name()) != t.owner ||
			t.owner.Window() != t.ownerView || t.owner.Workspace() != t.workspace || t.settings.Window() != t.settingsView ||
			t.settings.Startup().SettingsGeneration != t.generation+1 || !t.settings.SettingsHidden() {
			return nil
		}
		a.settingsDirectory.clear()
		return t
	}
	if !a.validSettingsDirectoryLocked(t, now) {
		return nil
	}
	switch stage {
	case "claim":
		if t.claimed {
			return nil
		}
		t.claimed = true
	case "failed", "mounted":
		if !t.claimed || t.confirmed {
			return nil
		}
		if stage == "failed" {
			a.settingsDirectory.clear()
		} else {
			t.confirmed = true
		}
	default:
		return nil
	}
	return t
}

// A native open/rebind can be waiting for the GUI thread with settingsOpenMu
// held. Lose and keep the window open rather than waiting or retrying a stale hide.
func (a *App) commitSettingsDirectoryHide(t *settingsDirectoryTicket, now time.Time, hide func(*application.WebviewWindow) bool) bool {
	if !a.settingsOpenMu.TryLock() {
		return false
	}
	defer a.settingsOpenMu.Unlock()
	if t == nil || a.settingsDirectory.active != t || !t.confirmed || t.hidden || hide == nil {
		return false
	}
	if !a.validSettingsDirectoryLocked(t, now) {
		a.settingsDirectory.clear()
		return false
	}
	spec := t.settings.Startup()
	if !t.settings.HideSettings() {
		a.settingsDirectory.clear()
		return false
	}
	if hide(t.settingsView) {
		t.hidden = true
		a.reserveSettingsDirectoryExpiry(t, now)
		return true
	}
	a.settingsDirectory.clear()
	// A failed physical hide is not a close receipt. Restore the same route with
	// a fresh generation; caller refreshes that generation before the next click.
	t.settings.SetSettingsRoute(spec.Origin, spec.Workspace, spec.SettingsPane, spec.SettingsRow, t.owner)
	return false
}

// SettingsDirectoryReceipt verifies a one-shot claim/result from the authenticated
// editor WebView. true acknowledges a stage, not a completed native hide.
func (a *App) SettingsDirectoryReceipt(ctx context.Context, id, stage string) bool {
	if wailsApp == nil {
		return false
	}
	t := a.acceptSettingsDirectoryReceipt(ctx, id, stage, time.Now())
	if t == nil {
		return false
	}
	if stage == "mounted" {
		application.InvokeAsync(func() {
			failedHide := false
			if a.commitSettingsDirectoryHide(t, time.Now(), func(w *application.WebviewWindow) bool {
				w.Hide()
				if w.IsVisible() {
					failedHide = true
					return false
				}
				activateWindow(t.ownerView)
				return true
			}) {
				go emitWindowEventTo(t.ownerView, "settings-directory-hidden", t.id)
			} else if failedHide {
				go emitWindowEventTo(t.settingsView, "settings-window-navigate", nil)
			}
		})
	}
	return true
}

// Only fixed internal destinations; never accept URLs, selectors, shell arguments,
// plugin IDs or an arbitrary target window/workspace from a renderer.
func (a *App) resolveSettingsOwnerDestination(ctx context.Context, request string) (*windowState, string, error) {
	w := callerWindow(ctx)
	if w == nil || a.winReg == nil {
		return nil, "", errors.New("仅设置窗口可跳转")
	}
	st := a.winReg.Get(w.Name())
	if st == nil || st.Window() != w || st.SettingsHidden() {
		return nil, "", errors.New("设置窗口已关闭")
	}
	spec := st.Startup()
	if spec.Mode != windowreg.ModeSettings {
		return nil, "", errors.New("仅设置窗口可跳转")
	}
	destination, version, hasVersion := strings.Cut(request, ":")
	switch destination {
	case "onboarding", "orchestration", "external-tools", "agents", "cognition", "plugins", "http-client",
		"codec-toolbox", "usage-stats", "schedules", "activity", "patches":
		// Fixed built-in destinations, always bound to their displayed generation.
	case "run-selftest-py", "run-selftest-js", "run-selftest-ts", "run-selftest-go", "run-selftest-java",
		"run-selftest-c", "run-selftest-cpp", "run-selftest-rs", "run-selftest-php", "run-selftest-rb",
		"run-selftest-lua", "run-selftest-bat", "run-selftest-ps1", "run-selftest-sh",
		"plugins-market", "plugins-market-offline-voice-input", "plugins-market-onnx", "plugins-market-dataset",
		"external-tools-voice-mcp", "external-tools-voice-caps":
		if !hasVersion {
			return nil, "", errors.New("设置页位置已变化，请重试")
		}
	default:
		return nil, "", errors.New("无效页面")
	}
	if !hasVersion || version != strconv.FormatUint(spec.SettingsGeneration, 10) {
		return nil, "", errors.New("设置页位置已变化，请重试")
	}
	owner := a.winReg.Get(spec.Origin)
	if owner == nil || owner != st.SettingsOwner() || owner.Startup().Mode != windowModeMain || owner.Window() == nil || owner.Workspace() != spec.Workspace {
		return nil, "", errors.New("没有可接收此页面的编辑窗口")
	}
	return owner, destination, nil
}

// ---- 全局热键 ----

// registerGlobalHotkeys 注册全局热键（v3 GlobalShortcutManager，Windows 走 RegisterHotKey）。
// Run 之前注册的项由 v3 排队，消息循环起来后生效；退出时 v3 的 cleanup 会 UnregisterAll。
//
// 组合键被别的程序占用时注册必然失败，代码抢不回来——能做的是**别让它静默失效**：
// 启动瞬间的冲突多半是瞬时的（上一个实例刚退出 / 系统助手正好在抢），1.5s 后重试一次，
// 仍失败才给一条系统通知，用户至少知道「按了没反应」不是程序坏了（实机走查：
// 两条热键长期被占，用户只能在启动日志里看到 ERROR）。
func (a *App) registerGlobalHotkeys() {
	if wailsApp == nil || wailsApp.GlobalShortcut == nil {
		return
	}
	hotkeys := []globalHotkey{
		{accel: hotkeyAIFloat, desc: "AI 浮窗", fn: func() { a.ensureFloatWindow() }},
		{accel: hotkeyTerminal, desc: "主窗口终端面板", fn: a.focusPrimaryTerminal},
		{accel: hotkeyDebug, desc: "调试控制台", fn: func() { a.ensureDebugWindow() }},
	}
	// 屏幕截图热键（可经 config.json 的 capture 段改键 / 关闭）。
	if a.screenCap.Enabled() {
		hotkeys = append(hotkeys, globalHotkey{accel: a.screenCap.Hotkey(), desc: "屏幕截图", fn: a.startScreenCapture})
	}
	defer a.verifyCaptureHotkey() // 登记时的返回值说明不了截图热键的真实状态，见该函数注释
	var mu sync.Mutex
	register := func(accel, desc string, fn func()) bool {
		if err := wailsApp.GlobalShortcut.Register(accel, fn); err != nil {
			writeAppLog("warn", "全局热键注册失败 %s（%s）：%v", accel, desc, err)
			return false
		}
		writeAppLog("info", "全局热键：%s → %s", accel, desc)
		return true
	}
	var pending []int
	for idx, hk := range hotkeys {
		if !register(hk.accel, hk.desc, hk.fn) {
			pending = append(pending, idx)
		}
	}
	if len(pending) == 0 {
		return
	}
	mu.Lock()
	time.AfterFunc(1500*time.Millisecond, func() {
		var still []string
		stillPending := []int{}
		for _, idx := range pending {
			hk := hotkeys[idx]
			if !register(hk.accel, hk.desc, hk.fn) {
				stillPending = append(stillPending, idx)
				still = append(still, hk.accel+"（"+hk.desc+"）")
			}
		}
		if len(still) == 0 || a.Notifier == nil {
			return
		}
		_ = a.Notifier.NotifySystemToast("全局热键不可用",
			strings.Join(still, "、")+" 已被其他程序占用，请改用托盘菜单或任务栏入口；结束占用方后重启本程序可恢复。", "", false)
	})
	mu.Unlock()
}

// captureHotkeyRegistered 报告截图热键此刻是否真的注册在系统上：问 Wails 的实时登记表，不看登记
// 那一刻的返回值。没开启截图（或不支持的平台）为假。
func (a *App) captureHotkeyRegistered() bool {
	if wailsApp == nil || wailsApp.GlobalShortcut == nil || a.screenCap == nil || !a.screenCap.Enabled() {
		return false
	}
	return wailsApp.GlobalShortcut.IsRegistered(a.screenCap.Hotkey())
}

// verifyCaptureHotkey 启动后核对一次截图热键的真实登记状态。热键在应用运行前登记，那时 Register
// 只把绑定排进 Wails 的待处理队列（恒返回 nil），被别的程序占用要到启动流程里才暴露——所以
// 登记时的失败清单永远是空的，上一段的重试与提示对截图热键并不生效。P0 没有设置页，这条
// 通知是用户唯一能知道「按键为什么没反应」的渠道。
func (a *App) verifyCaptureHotkey() {
	time.AfterFunc(captureHotkeyCheckDelay, func() {
		// 没开截图、或正在退出（Wails 收尾时 UnregisterAll 会让登记表变空）都不算数。
		if a.screenCap == nil || !a.screenCap.Enabled() || a.quitRequested.Load() || a.teardownDone.Load() || systemShuttingDown() {
			return
		}
		if a.captureHotkeyRegistered() {
			return
		}
		hotkey := a.screenCap.Hotkey()
		writeAppLog("warn", "截图热键 %s 未能注册（多半已被其他程序占用）", hotkey)
		a.notifyCapture("截图热键不可用", hotkey+" 已被其他程序占用，屏幕截图暂时无法用热键唤起；可在 config.json 的 capture 段换一个热键后重启。")
	})
}

// focusPrimaryTerminal 把主窗口带到前台并打开终端面板；没有主窗口（浮窗/终端独立
// 窗口单独运行）时退化为开一个主窗口——热键语义是「给我一个能干活的终端」。
func (a *App) focusPrimaryTerminal() {
	st := a.winReg.Primary()
	if st == nil {
		a.openMainWindow(windowSpec{})
		return
	}
	activateWindow(st.Window())
	emitWindowEventTo(st.Window(), "app-open-terminal", nil)
}

// ---- 屏幕截图 ----
//
// 引擎在 internal/screencap：抓帧、帧仓与资产路由、遮罩握手、导出都是纯状态机；这里只有窗口
// 动作与热键——建窗、贴屏、统一显示、隐藏保活、空闲销毁。一屏一扇遮罩窗（混合 DPI 下只有
// 逐屏窗口能像素对齐），所以下面说的都是「一套遮罩」而不是「一扇」。方案与取舍见
// docs/unfinished-plans/screen-capture.md。

// 本应用其余全局热键：热键登记表与截图热键的撞车检查共用同一份常量。
const (
	hotkeyAIFloat  = "Ctrl+Alt+A"
	hotkeyTerminal = "Ctrl+Alt+T"
	hotkeyDebug    = "Ctrl+Alt+D"

	// captureShowWait 是「等全部遮罩把冻结帧画好」的上限：某扇窗的页面起不来（渲染进程崩溃、
	// 导航卡死）时不能让这一轮永远悬着——到点收起并提示。
	captureShowWait = 12 * time.Second
	// captureHotkeyCheckDelay 是启动后核对截图热键真实登记状态的延时：要晚于 Wails 启动流程里
	// 给待处理热键做系统登记的那一步（ServiceStartup 之后紧接着，毫秒级）。
	captureHotkeyCheckDelay = 1500 * time.Millisecond
)

// globalHotkey 是一条全局热键的登记项。
type globalHotkey struct {
	accel, desc string
	fn          func()
}

// captureKeeper 是截图宿主的运行态，随 App 走。
type captureKeeper struct {
	// awaiting：本轮已开始、还没统一显示。它同时是三件事的依据——超时看护的判定、触发入口的
	// 闸（startScreenCapture）、看护收起与统一显示之间的互斥（谁先把 awaiting 清掉谁先手）。
	awaiting  atomic.Bool
	seq       atomic.Int64 // 轮次：上一轮的看护计时器不能误伤下一轮
	cursorMon atomic.Int32 // 鼠标所在显示器的序号：那一扇遮罩取焦点
	idleMu    sync.Mutex
	idle      *time.Timer // 空闲销毁计时
}

// captureSettings 读 config.json 的 capture 段并归一；与本应用其它全局热键撞车的键回落默认。
func captureSettings() screencap.Settings {
	settings := screencap.DefaultSettings()
	if c := appconfig.Read().Capture; c != nil {
		settings = screencap.Settings{
			Enabled: c.Enabled == nil || *c.Enabled, // 没写 enabled = 开启
			Hotkey:  c.Hotkey, SaveDir: c.SaveDir, CopyOnSave: c.CopyOnSave,
		}
	}
	return screencap.NormalizeSettings(settings, hotkeyAIFloat, hotkeyTerminal, hotkeyDebug)
}

// isCaptureOverlay 判定一个原生窗口句柄是不是截图遮罩：选区的自动识别要跳过遮罩自己，
// 本应用的普通窗口照常识别。
func (a *App) isCaptureOverlay(hwnd uintptr) bool {
	for _, st := range a.winReg.List() {
		if st.Startup().Mode != windowreg.ModeCapture {
			continue
		}
		if w := st.Window(); w != nil {
			if p := w.NativeWindow(); p != nil && uintptr(p) == hwnd {
				return true
			}
		}
	}
	return false
}

// ScreenCaptureStart 由菜单 / 命令面板触发一轮截图，与热键走同一条链路。
func (a *App) ScreenCaptureStart() error {
	if a.screenCap == nil || !a.screenCap.Supported() {
		return screencap.ErrUnsupported
	}
	if !a.screenCap.Idle() {
		return screencap.ErrBusy
	}
	a.startScreenCapture()
	return nil
}

// startScreenCapture 开始一轮截图：后台先抓帧（遮罩出现之前的屏幕），再同步遮罩窗并投帧。
// 抓屏与建窗都不占热键回调的线程。
func (a *App) startScreenCapture() {
	if a.screenCap == nil {
		return
	}
	// 入口闸：上一轮还在抓帧 / 等统一显示（awaiting）或还在进行（引擎有会话）就忽略这次触发。
	// 必须在动轮次之前判——连按时第二下会改掉 seq，再被 Begin 的 ErrBusy 把 awaiting 清掉，
	// 等于把第一下的看护关了；之后某扇页面起不来就永远悬着，热键与菜单从此只报 ErrBusy。
	if !a.screenCap.Idle() || !a.capture.awaiting.CompareAndSwap(false, true) {
		return
	}
	a.stopCaptureIdle()
	seq := a.capture.seq.Add(1)
	// 与后面的「抓帧完成 / 截图遮罩已显示」两条日志配合，可以从应用日志读出端到端时延。
	writeAppLog("info", "截图：开始抓帧")
	go func() {
		res, err := a.screenCap.Begin()
		if err != nil {
			a.capture.awaiting.Store(false)
			a.armCaptureIdle() // 这轮开头停掉的空闲计时要重新武装，保活窗不能就此无限期留着
			if errors.Is(err, screencap.ErrBusy) || errors.Is(err, screencap.ErrUnsupported) {
				return
			}
			writeAppLog("warn", "截图启动失败：%v", err)
			a.notifyCapture("截图失败", "没能抓到屏幕画面："+err.Error())
			return
		}
		a.syncCaptureWindows(res)
	}()
	time.AfterFunc(captureShowWait, func() {
		if !a.capture.awaiting.Load() || a.capture.seq.Load() != seq {
			return
		}
		writeAppLog("warn", "截图遮罩未在 %v 内就绪，本轮收起", captureShowWait)
		_ = a.screenCap.Dismiss()
		a.notifyCapture("截图失败", "截图遮罩没能及时显示，请重试。")
	})
}

// syncCaptureWindows 让遮罩窗与显示器清单对齐（该建的建、该销的销），再把帧投给已启动的
// 页面。页面还没启动的窗口，会在它回报 booted 时由引擎投帧（ScreenCaptureProgress）。
func (a *App) syncCaptureWindows(res screencap.CaptureBegin) {
	for _, name := range res.Destroy {
		a.destroyCaptureWindow(name)
	}
	for _, m := range res.Create {
		name := a.winReg.NextName(windowreg.ModeCapture)
		a.screenCap.Attach(name, m.Device, m)
		a.createWindow(windowSpec{Name: name, Mode: windowreg.ModeCapture})
	}
	cursor := res.CursorMonitor
	if cursor < 0 {
		cursor = 0 // 鼠标不在任何屏上（很少见）：焦点给主屏那扇
	}
	a.capture.cursorMon.Store(int32(cursor))
	a.screenCap.Pump()
}

// captureOverlaysReady 全部遮罩都把冻结帧画好了：按各自的显示器原生贴屏并统一显示（不会
// 出现「主屏已冻结、副屏还在跳」）。光标所在那扇取焦点，键盘落在它上面；其余只显示不抢焦点。
func (a *App) captureOverlaysReady() {
	// 与看护计时器前后脚的互斥：看护已经收起本轮（SessionEnded 清了 awaiting）就不再显示，
	// 否则会留下一扇没有会话的置顶遮罩。
	if !a.capture.awaiting.CompareAndSwap(true, false) {
		return
	}
	cursor := a.capture.cursorMon.Load()
	var focus *windowState
	overlays := a.screenCap.Overlays()
	for _, ov := range overlays {
		st := a.winReg.Get(ov.Name)
		if st == nil || st.Window() == nil {
			continue
		}
		// 先在隐藏状态下按物理像素贴屏（窗口不会以建窗时的占位尺寸闪一帧），再显示；
		// 为什么必须走 Wails 的 SetPhysicalBounds 见 showCaptureOverlay。
		showCaptureOverlay(st.Window(), ov.Monitor.X, ov.Monitor.Y, ov.Monitor.Width, ov.Monitor.Height)
		if int32(ov.Monitor.Index) == cursor {
			focus = st
		}
	}
	// 全部显示完再聚焦光标所在屏的那一扇。Show 本身会激活窗口——循环里边显示边聚焦的话，
	// 后显示的遮罩会把前台抢走，键盘（Enter / Ctrl+C、工具键）落到没有选区的另一屏页面上。
	if focus != nil {
		focus.Window().Focus()
	}
	writeAppLog("info", "截图遮罩已显示：%d 扇", len(overlays))
}

// captureSessionEnded 一轮截图收起：遮罩全部隐藏（保活，下一次截图免冷启动）并起空闲计时。
func (a *App) captureSessionEnded() {
	a.capture.awaiting.Store(false)
	for _, ov := range a.screenCap.Overlays() {
		if st := a.winReg.Get(ov.Name); st != nil && st.Window() != nil {
			st.Window().Hide()
		}
	}
	writeAppLog("info", "截图遮罩已收起")
	a.armCaptureIdle()
}

// stopCaptureIdle 取消空闲销毁计时（新一轮截图开始时）。
func (a *App) stopCaptureIdle() {
	a.capture.idleMu.Lock()
	defer a.capture.idleMu.Unlock()
	if a.capture.idle != nil {
		a.capture.idle.Stop()
		a.capture.idle = nil
	}
}

// armCaptureIdle 起空闲计时：到点还闲着就把遮罩窗全部销毁，把渲染进程和帧缓冲还回去。
func (a *App) armCaptureIdle() {
	a.capture.idleMu.Lock()
	defer a.capture.idleMu.Unlock()
	if a.capture.idle != nil {
		a.capture.idle.Stop()
	}
	a.capture.idle = time.AfterFunc(screencap.DefaultIdle, a.destroyIdleCaptureWindows)
}

// destroyIdleCaptureWindows 空闲到点：关掉全部遮罩窗。持锁执行——刚好撞上一轮新截图时
// （它会先来抢这把锁停计时），等这里关完再对账，不会往一扇正在关的窗里投帧。
func (a *App) destroyIdleCaptureWindows() {
	a.capture.idleMu.Lock()
	defer a.capture.idleMu.Unlock()
	a.capture.idle = nil
	if a.screenCap == nil || !a.screenCap.Idle() || a.quitRequested.Load() || a.teardownDone.Load() || systemShuttingDown() {
		return
	}
	for _, ov := range a.screenCap.Overlays() {
		a.destroyCaptureWindow(ov.Name)
	}
	writeAppLog("info", "截图遮罩空闲 %v，已销毁", screencap.DefaultIdle)
}

// destroyCaptureWindow 关掉一扇遮罩窗（显示器已消失，或空闲到点）；窗口已经不在就只摘花名册。
// 先摘花名册再关窗：Close 的关窗钩子是异步跑的，这里不等它——紧接着开的新一轮会按花名册对账，
// 不能对上一扇正在关的窗投帧。
func (a *App) destroyCaptureWindow(name string) {
	a.screenCap.Detach(name)
	st := a.winReg.Get(name)
	if st == nil || st.Startup().Mode != windowreg.ModeCapture || st.Window() == nil {
		return
	}
	st.MarkForceClose()
	closeWindow(st.Window()) // 钩子里那次 Detach 是幂等的
}

// notifyCapture 截图失败时给一条系统通知：遮罩没出现，页内提示无从谈起。
func (a *App) notifyCapture(title, msg string) {
	if a.Notifier == nil {
		return
	}
	_ = a.Notifier.NotifySystemToast(title, msg, "", false)
}

// ---- 便签 / 会话监控 / 文件对比 / 轻量查看 / 实时预览五类辅助窗口 ----
//
// 原 window_aux_bindings.go（更早的名字是 aux_windows.go）。**别把文件改回
// aux_windows.go / window_aux_windows.go**：Go 把 `_windows` 后缀当作 GOOS=windows
// 构建约束，一旦带上后缀，这些绑定在 linux/darwin 构建里会整块消失，只有交叉编译的
// vet 才报 undefined（二期结构化时据此修复）。
// 与终端独立窗口同构：数据源在进程内或磁盘，弹窗只是换一个窗口渲染。

// PopOutMemo 把便签面板弹出为独立窗口。scope=workspace 时 workspace 必须给出
// （前端从面板状态取，与主窗口便签数据同源）；已有同作用域窗口直接前置。
func (a *App) PopOutMemo(ctx context.Context, scope, workspace string) error {
	if a.gracefulQuit.MemoClose.Active() || a.settingsSaveReview.Active() || a.quitRequested.Load() {
		return fmt.Errorf("正在确认便签是否可以关闭，请稍后重试")
	}
	scope = windowreg.NormalizeMemoScope(scope)
	workspace = strings.TrimSpace(workspace)
	if scope == "workspace" && workspace == "" {
		if st := stateForCaller(a.winReg, ctx); st != nil {
			workspace = strings.TrimSpace(st.Workspace())
		}
		if workspace == "" {
			return fmt.Errorf("工作区便签需要先打开一个工作区")
		}
	}
	if scope == "workspace" && windowreg.UseStandaloneMemoEntry() {
		w := callerWindow(ctx)
		var src *windowState
		if w != nil {
			src = a.winReg.Get(w.Name())
		}
		if src == nil || src.Window() != w || (src.Startup().Mode != windowModeMain && src.Startup().Mode != windowModeFloat) ||
			pathKeyForCompare(src.Workspace()) != pathKeyForCompare(workspace) {
			return fmt.Errorf("工作区便签只允许打开当前窗口绑定的工作区")
		}
		workspace = src.Workspace()
	}
	if st := a.winReg.FindMemo(scope, workspace); st != nil {
		activateWindow(st.Window())
		return nil
	}
	if a.createWindow(windowSpec{Mode: windowModeMemo, MemoScope: scope, Workspace: workspace}) == nil {
		return fmt.Errorf("正在确认便签是否可以关闭，请稍后重试")
	}
	return nil
}

// PopOutSession 把一个 AI 会话/群聊弹为监控窗（只读镜像，不改归属）。
// Origin 记发起窗口：监控窗头部的「回到主窗口」按钮按它前置；同会话已有监控窗直接前置。
func (a *App) PopOutSession(ctx context.Context, sessionID, kind, workspace string) error {
	sessionID = strings.TrimSpace(sessionID)
	if sessionID == "" {
		return fmt.Errorf("缺少会话 id")
	}
	kind = windowreg.NormalizeSessionKind(kind)
	if st := a.winReg.FindMonitor(sessionID); st != nil {
		activateWindow(st.Window())
		return nil
	}
	origin := ""
	if cw := callerWindow(ctx); cw != nil {
		origin = cw.Name()
	}
	a.createWindow(windowSpec{
		Mode:        windowModeMonitor,
		SessionID:   sessionID,
		SessionKind: kind,
		Workspace:   strings.TrimSpace(workspace),
		Origin:      origin,
	})
	return nil
}

// OpenDiffWindow 打开两个文件的对比窗；已存在同对窗口直接前置。
func (a *App) OpenDiffWindow(ctx context.Context, pathA, pathB string) error {
	pathA, pathB = strings.TrimSpace(pathA), strings.TrimSpace(pathB)
	if pathA == "" || pathB == "" {
		return fmt.Errorf("需要两个文件路径")
	}
	if strings.EqualFold(pathA, pathB) {
		return fmt.Errorf("两个路径相同，无需比较")
	}
	if st := a.winReg.FindDiff(pathA, pathB); st != nil {
		activateWindow(st.Window())
		return nil
	}
	a.createWindow(windowSpec{Mode: windowModeDiff, DiffLeft: pathA, DiffRight: pathB})
	return nil
}

// OpenLightView 把文件弹成轻量查看窗（只读，磁盘真源，不占工作区归属）。
// 同文件已有查看窗直接前置；文件存在性由前端 OpenFile 读取时校验。
func (a *App) OpenLightView(ctx context.Context, path string) error {
	path = strings.TrimSpace(path)
	if path == "" {
		return fmt.Errorf("缺少文件路径")
	}
	if st := a.winReg.FindLight(path); st != nil {
		activateWindow(st.Window())
		return nil
	}
	a.createWindow(windowSpec{Mode: windowModeLight, LightPath: path})
	return nil
}

// OpenLivePreview 打开源文件的实时预览窗（只读镜像：轮询磁盘 mtime 跟随保存）。
// Origin 记发起窗口供头部「回到主窗口」；一个源文件一个预览位，重复打开前置。
func (a *App) OpenLivePreview(ctx context.Context, path string) error {
	path = strings.TrimSpace(path)
	if path == "" {
		return fmt.Errorf("缺少文件路径")
	}
	if st := a.winReg.FindPreview(path); st != nil {
		activateWindow(st.Window())
		return nil
	}
	origin := ""
	if cw := callerWindow(ctx); cw != nil {
		origin = cw.Name()
	}
	a.createWindow(windowSpec{Mode: windowModePreview, PreviewPath: path, Origin: origin})
	return nil
}

// ---- 调试控制台窗（原 app_debugconsole.go）----
//
// 日志追加与增量读取在 internal/debugconsole；窗口创建在 window_factory.go
// （ensureDebugWindow），热键注册在本文件上方（Ctrl+Alt+D）。

// ExportDebugConsoleLog 弹出保存对话框并写出调试控制台日志文本；
// 用户取消时返回空路径且不写文件。
func (a *App) ExportDebugConsoleLog(defaultName, content string) (string, error) {
	name := strings.TrimSpace(defaultName)
	if name == "" {
		name = "debug-console.log"
	}
	path, err := a.ShowSaveFileDialog(nil, "导出调试控制台日志", name, "log")
	if err != nil {
		return "", err
	}
	if path == "" {
		return "", nil
	}
	if err := a.SaveFile(path, content, "lf", false, "utf-8"); err != nil {
		return "", err
	}
	return path, nil
}

// OpenDebugConsoleWindow 打开（或聚焦）调试控制台窗口（P2：同进程窗口）。
func (a *App) OpenDebugConsoleWindow() error {
	a.ensureDebugWindow()
	return nil
}

// 轻量编辑窗：Wails 只负责可信调用方、原生选择器和窗口适配。切换与关闭状态机在 internal/lightedit。
func (a *App) lightHost() lightedit.Host {
	return lightedit.Host{
		Windows: &a.light,
		Get: func(name string) lightedit.View {
			if st := a.winReg.Get(name); st != nil {
				return st
			}
			return nil
		},
		Exiting:  func() bool { return systemShuttingDown() || a.quitRequested.Load() || a.teardownDone.Load() },
		NextName: func() string { return a.winReg.NextName(windowreg.ModeLightEdit) },
		Create: func(name, owner string) {
			a.createWindow(windowSpec{Name: name, Mode: windowreg.ModeLightEdit, Origin: owner})
		},
		Activate: func(st lightedit.View) { activateWindow(st.(*windowState).Window()) },
		Emit: func(st lightedit.View, event, token string) {
			emitWindowEventTo(st.(*windowState).Window(), event, token)
		},
		Close: func(st lightedit.View) { closeWindow(st.(*windowState).Window()) },
		BeforeCommitClose: func(target lightedit.View, all bool) (func(), bool) {
			var st *windowState
			if target != nil {
				st = target.(*windowState)
			}
			if !all {
				return a.prepareMemoClose(st, all)
			}
			return a.prepareSettingsThenMemo(st, true)
		},
		Quit: a.forceQuitNow,
		Warn: func(format string, args ...any) { writeAppLog("warn", format, args...) },
		Deliver: func(st lightedit.View, path string, line, col int) {
			t := launchargs.OpenTarget{Path: path, Line: line, Column: col}
			if st == nil {
				a.openMainWindow(windowSpec{Targets: []launchargs.OpenTarget{t}})
				return
			}
			deliverOpenTargets(st.(*windowState), []any{t})
		},
	}
}

func (a *App) lightCaller(ctx context.Context, modes ...windowreg.Mode) (*windowState, error) {
	w := callerWindow(ctx)
	if w != nil && a.winReg != nil {
		if st := a.winReg.Get(w.Name()); st != nil && st.Window() == w && slices.Contains(modes, st.Startup().Mode) && !st.ForceClosed() {
			return st, nil
		}
	}
	return nil, errors.New("当前窗口不允许执行此操作")
}

func (a *App) OpenLightEditor(ctx context.Context, path string) error {
	parent, err := a.lightCaller(ctx, windowreg.ModeMain)
	if err != nil {
		return err
	}
	return a.lightHost().Open(ctx, parent, filepath.Join(a.GetAppDataDir(), "light-edit-drafts"), pathKeyForCompare(parent.Workspace()), path)
}

// LightEditor dispatches a deliberately closed set of operations. An empty
// caller, another kind of window, or a prior page generation never inherits
// the primary window's file capabilities.
func (a *App) LightEditor(ctx context.Context, command string, generation, revision int, text string) (*lightedit.Reply, error) {
	st, err := a.lightCaller(ctx, windowreg.ModeLightEdit)
	if err != nil {
		return nil, err
	}
	var picked string
	if command == "choose" {
		picked, err = a.ShowOpenFileDialog(ctx, "在此轻量窗口打开", "")
	} else if command == "copy" {
		picked, err = a.ShowSaveFileDialog(ctx, "保存 UTF-8 副本（仅新文件）", "副本.txt", "")
	}
	if err != nil {
		return nil, err
	}
	return a.lightHost().Command(st, command, generation, revision, text, picked)
}

// External cold/hot launches are not Wails bindings. Match the most specific
// main workspace; only an actual absence of main windows permits host ownership.
func (a *App) externalLightEditor(t launchargs.OpenTarget) error {
	st := a.winReg.Get(a.winReg.RouteWindowForPath(t.Path))
	if st == nil {
		st = a.winReg.Primary()
	}
	var parent lightedit.View
	owner := ""
	if st != nil {
		parent = st
		owner = pathKeyForCompare(st.Workspace())
	}
	_, err := a.lightHost().Launch(context.Background(), parent, filepath.Join(a.GetAppDataDir(), "light-edit-drafts"), owner, t.Path, t.Line, t.Column, false)
	return err
}

// Signal only after the main renderer has installed its directed command listeners.
func (a *App) WindowRoutesReady(ctx context.Context) error {
	st, err := a.lightCaller(ctx, windowreg.ModeMain)
	if err != nil {
		return err
	}
	a.light.Launches.Ready(st.Name())
	return nil
}

// ManageLightEditor is main-window scoped. The AI controller separately applies
// the current session's path, mode and approval policy to every action.
func (a *App) ManageLightEditor(ctx context.Context, action, windowID, path string, line, column, expectedDocument int) (*lightedit.Result, error) {
	parent, err := a.lightCaller(ctx, windowreg.ModeMain)
	if err != nil {
		return nil, err
	}
	return a.lightHost().Manage(ctx, parent, filepath.Join(a.GetAppDataDir(), "light-edit-drafts"), pathKeyForCompare(parent.Workspace()), action, windowID, path, line, column, expectedDocument), nil
}
