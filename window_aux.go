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
	"strings"
	"sync"
	"time"

	"datalens/internal/launchargs"
	"datalens/internal/lightedit"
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
	owner := stateForCaller(a.winReg, ctx)
	origin, ws := "", ""
	if owner != nil && owner.Startup().Mode == windowModeMain {
		origin, ws = owner.Name(), owner.Workspace()
	} else if p := a.winReg.Primary(); p != nil {
		origin, ws = p.Name(), p.Workspace()
	}
	if st := a.winReg.Get("settings"); st != nil {
		st.SetSettingsRoute(origin, ws, pane, row)
		if w := st.Window(); w != nil {
			emitWindowEventTo(w, "settings-window-navigate", nil)
			activateWindow(w)
		}
		return nil
	}
	a.createWindow(windowSpec{Name: "settings", Mode: windowreg.ModeSettings, Origin: origin, Workspace: ws, SettingsPane: pane, SettingsRow: row})
	return nil
}

// OpenSettingsOwnerPage delivers a fixed UI request to the originating editor, never to an arbitrary window.
func (a *App) OpenSettingsOwnerPage(ctx context.Context, page string) error {
	if !windowreg.SettingsKey(page) {
		return errors.New("无效页面")
	}
	st := stateForCaller(a.winReg, ctx)
	if st == nil || st.Startup().Mode != windowreg.ModeSettings {
		return errors.New("仅设置窗口可跳转")
	}
	owner := a.winReg.Get(st.Startup().Origin)
	if owner == nil || owner.Startup().Mode != windowModeMain {
		owner = a.winReg.Primary()
	}
	if owner == nil || owner.Window() == nil {
		return errors.New("没有可接收此页面的编辑窗口")
	}
	emitWindowEventTo(owner.Window(), "settings-owner-page", page)
	activateWindow(owner.Window())
	return nil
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
	hotkeys := []struct {
		accel string
		desc  string
		fn    func()
	}{
		{"Ctrl+Alt+A", "AI 浮窗", func() { a.ensureFloatWindow() }},
		{"Ctrl+Alt+T", "主窗口终端面板", a.focusPrimaryTerminal},
		{"Ctrl+Alt+D", "调试控制台", func() { a.ensureDebugWindow() }},
	}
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
		for _, idx := range pending {
			hk := hotkeys[idx]
			if !register(hk.accel, hk.desc, hk.fn) {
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
	if st := a.winReg.FindMemo(scope, workspace); st != nil {
		activateWindow(st.Window())
		return nil
	}
	a.createWindow(windowSpec{Mode: windowModeMemo, MemoScope: scope, Workspace: workspace})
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
		Quit:  a.forceQuitNow,
		Warn:  func(format string, args ...any) { writeAppLog("warn", format, args...) },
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
