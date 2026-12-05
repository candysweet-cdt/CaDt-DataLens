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
// （纯 Spec 读取，零 Wails 依赖）；这里只剩窗口创建与绑定方法。

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"time"

	"datalens/internal/launchargs"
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

// IsTerminalWindow 当前调用窗口是否是终端独立窗口。
func (a *App) IsTerminalWindow(ctx context.Context) bool {
	st := stateForCaller(a.winReg, ctx)
	return st != nil && st.Startup().Mode == windowModeTerminal
}

// GetStartupTermID 终端独立窗口的启动会话 id；其他窗口返回空串。
func (a *App) GetStartupTermID(ctx context.Context) string {
	st := stateForCaller(a.winReg, ctx)
	if st == nil || st.Startup().Mode != windowModeTerminal {
		return ""
	}
	return st.Startup().TermID
}

// ---- AI 浮窗 ----

// IsAIFloatWindow 当前调用窗口是不是 AI 悬浮窗；无窗口上下文时看首个窗口形态。
func (a *App) IsAIFloatWindow(ctx context.Context) bool {
	st := stateForCaller(a.winReg, ctx)
	return st != nil && st.Startup().Mode == windowModeFloat
}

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

// OpenSettingsInMainWindow 请求主窗口打开设置页（悬浮窗使用）。
// 无主窗口（浮窗单独运行）时回退发到浮窗自身——设置对话框在浮窗形态可见
// （与 v2 的单实例转发等价，审查 P2-1）；前端 flash 文案由调用窗口自己出。
func (a *App) OpenSettingsInMainWindow(pane string) error {
	if strings.TrimSpace(pane) == "" {
		pane = "models"
	}
	st := a.winReg.Primary()
	if st == nil {
		st = a.winReg.Get("float")
	}
	if st == nil {
		return nil
	}
	emitWindowEventTo(st.Window(), "app-open-settings", pane)
	activateWindow(st.Window())
	return nil
}

// ---- 全局热键 ----

// registerGlobalHotkeys 注册全局热键（v3 GlobalShortcutManager，Windows 走 RegisterHotKey）。
// Run 之前注册的项由 v3 排队，消息循环起来后生效；退出时 v3 的 cleanup 会 UnregisterAll。
//
// 组合键被别的程序占用时注册必然失败，代码抢不回来——能做的是**别让它静默失效**：
// 启动瞬间的冲突多半是瞬时的（上一个实例刚退出 / 系统助手正好在抢），1.5s 后重试一次，
// 仍失败才给一条系统通知，用户至少知道「按了没反应」不是程序坏了（2026-12-05 实机走查：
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

// GetAuxWindowKind 当前调用窗口的辅助窗类型（memo|monitor|diff|light|preview）；其他窗口空串。
// 终端窗不在这里（沿用 IsTerminalWindow，避免碰已验证的启动分支）。
func (a *App) GetAuxWindowKind(ctx context.Context) string {
	st := stateForCaller(a.winReg, ctx)
	if st == nil {
		return ""
	}
	switch st.Startup().Mode {
	case windowModeMemo:
		return "memo"
	case windowModeMonitor:
		return "monitor"
	case windowModeDiff:
		return "diff"
	case windowModeLight:
		return "light"
	case windowModePreview:
		return "preview"
	}
	return ""
}

// GetStartupLight 轻量查看窗的启动上下文：文件路径。
func (a *App) GetStartupLight(ctx context.Context) map[string]string {
	st := stateForCaller(a.winReg, ctx)
	if st == nil || st.Startup().Mode != windowModeLight {
		return nil
	}
	return map[string]string{"path": st.Startup().LightPath}
}

// GetStartupPreview 实时预览窗的启动上下文：源文件路径与发起窗口名。
func (a *App) GetStartupPreview(ctx context.Context) map[string]string {
	st := stateForCaller(a.winReg, ctx)
	if st == nil || st.Startup().Mode != windowModePreview {
		return nil
	}
	spec := st.Startup()
	return map[string]string{
		"path":   spec.PreviewPath,
		"origin": spec.Origin,
	}
}

// GetStartupMemo 便签独立窗口的启动上下文：scope + workspace（global 时 workspace 空）。
func (a *App) GetStartupMemo(ctx context.Context) map[string]string {
	st := stateForCaller(a.winReg, ctx)
	if st == nil || st.Startup().Mode != windowModeMemo {
		return nil
	}
	spec := st.Startup()
	return map[string]string{
		"scope":     spec.MemoScope,
		"workspace": spec.Workspace,
	}
}

// GetStartupMonitorSession 监控窗的启动上下文：会话 id、类型、工作区与发起窗口名。
func (a *App) GetStartupMonitorSession(ctx context.Context) map[string]string {
	st := stateForCaller(a.winReg, ctx)
	if st == nil || st.Startup().Mode != windowModeMonitor {
		return nil
	}
	spec := st.Startup()
	return map[string]string{
		"sessionId": spec.SessionID,
		"kind":      spec.SessionKind,
		"workspace": spec.Workspace,
		"origin":    spec.Origin,
	}
}

// GetStartupDiff 对比窗的启动上下文：两个文件路径。
func (a *App) GetStartupDiff(ctx context.Context) map[string]string {
	st := stateForCaller(a.winReg, ctx)
	if st == nil || st.Startup().Mode != windowModeDiff {
		return nil
	}
	spec := st.Startup()
	return map[string]string{
		"left":  spec.DiffLeft,
		"right": spec.DiffRight,
	}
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

// IsDebugConsoleWindow 当前调用窗口是否是独立调试控制台窗口。
func (a *App) IsDebugConsoleWindow(ctx context.Context) bool {
	st := stateForCaller(a.winReg, ctx)
	return st != nil && st.Startup().Mode == windowModeDebug
}

// OpenDebugConsoleWindow 打开（或聚焦）调试控制台窗口（P2：同进程窗口）。
func (a *App) OpenDebugConsoleWindow() error {
	a.ensureDebugWindow()
	return nil
}
