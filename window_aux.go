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
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/wailsapp/wails/v3/pkg/application"

	"datalens/internal/aiconfig"
	"datalens/internal/aimemory"
	"datalens/internal/appconfig"
	"datalens/internal/capability"
	"datalens/internal/hotkeys"
	"datalens/internal/launchargs"
	"datalens/internal/lightedit"
	"datalens/internal/screencap"
	"datalens/internal/toolconfig"
	"datalens/internal/windowreg"
	"datalens/internal/winutil"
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
		wasHidden := st.SettingsHidden()
		st.SetSettingsRoute(origin, ws, pane, row, a.winReg.Get(origin))
		a.invalidateSettingsOwnerActions(st, nil, "设置窗口路由已变化，已取消本轮会话操作")
		if w := st.Window(); w != nil {
			needsPaint := wasHidden || !w.IsVisible()
			if wasHidden {
				resumeCachedWindowPaint(w)
			} else if !needsPaint {
				activateWindow(w)
			}
			// 缓存窗先合成骨架或新页面再显示，不能露出上一次的工作区。
			emitWindowEventTo(w, "settings-window-navigate", needsPaint)
		}
		return nil
	}
	a.createWindow(windowSpec{Name: "settings", Mode: windowreg.ModeSettings, Origin: origin, Workspace: ws, SettingsPane: pane, SettingsRow: row})
	return nil
}

// 调用方持 settingsOpenMu。首开、复用和超时兜底都不能唤醒已隐藏或已换代的窗口。
func (a *App) allowSettingsReveal(st *windowState, w *application.WebviewWindow) bool {
	return st != nil && st.Window() == w && a.winReg.Get(w.Name()) == st &&
		st.Startup().Mode == windowreg.ModeSettings && !st.SettingsHidden() && !st.ForceClosed() &&
		!a.settingsSaveReview.Active() && !a.quitRequested.Load() && !a.teardownDone.Load()
}

// SettingsWindowFirstPaint 复用窗口时由前端在首个安全画面就绪后请求激活。
func (a *App) SettingsWindowFirstPaint(ctx context.Context) {
	if a.winReg == nil {
		return
	}
	w := callerWindow(ctx)
	if w == nil {
		return
	}
	a.settingsOpenMu.Lock()
	defer a.settingsOpenMu.Unlock()
	if a.allowSettingsReveal(a.winReg.Get(w.Name()), w) && !w.IsVisible() {
		activateWindow(w)
	}
}

// OpenSettingsOwnerPage delivers a fixed UI destination to the originating editor.
// It returns success only after the live owner window confirms the matching
// destination actually opened; timeout, rejection, stale generation or a
// replaced same-name window keeps the settings window open.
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
	t, err := a.reserveSettingsOwnerPageLocked(ctx, page, time.Now())
	if err != nil {
		a.settingsOpenMu.Unlock()
		return err
	}
	emitWindowEventTo(t.ownerView, "settings-owner-page", map[string]string{"id": t.id, "page": t.destination})
	activateWindow(t.ownerView)
	a.settingsOpenMu.Unlock()
	timer := time.NewTimer(settingsOwnerPageWait)
	defer timer.Stop()
	status := ""
	select {
	case status = <-t.done:
	case <-timer.C:
		status = "timeout"
	}
	a.clearSettingsOwnerPageTicket(t)
	switch status {
	case "opened":
		return nil
	case "timeout":
		return errors.New("等待来源窗口打开页面超时，设置窗口仍保留")
	case "failed":
		return errors.New("来源窗口未能打开此页面")
	default:
		return errors.New("来源窗口拒绝打开此页面")
	}
}

const settingsOwnerPageWait = 10 * time.Second

type settingsOwnerPageTx struct {
	seq    uint64
	active *settingsOwnerPageTicket
}

type settingsOwnerPageTicket struct {
	id, destination         string
	generation              uint64
	workspace               string
	settings, owner         *windowState
	settingsView, ownerView *application.WebviewWindow
	expires                 time.Time
	completed               bool
	done                    chan string
}

func (a *App) reserveSettingsOwnerPageLocked(ctx context.Context, request string, now time.Time) (*settingsOwnerPageTicket, error) {
	owner, destination, err := a.resolveSettingsOwnerDestination(ctx, request)
	if err != nil {
		return nil, err
	}
	w := callerWindow(ctx)
	st := a.winReg.Get(w.Name())
	if st == nil || st.Window() != w || owner.Window() == nil {
		return nil, errors.New("设置来源已改变")
	}
	spec := st.Startup()
	if active := a.settingsOwnerPage.active; active != nil && !active.completed && now.Before(active.expires) {
		return nil, errors.New("正在打开页面，请稍后重试")
	}
	a.settingsOwnerPage.seq++
	t := &settingsOwnerPageTicket{
		id:           strconv.FormatUint(a.settingsOwnerPage.seq, 10),
		destination:  destination,
		generation:   spec.SettingsGeneration,
		workspace:    spec.Workspace,
		settings:     st,
		owner:        owner,
		settingsView: w,
		ownerView:    owner.Window(),
		expires:      now.Add(settingsOwnerPageWait),
		done:         make(chan string, 1),
	}
	a.settingsOwnerPage.active = t
	return t, nil
}

func (a *App) clearSettingsOwnerPageTicket(t *settingsOwnerPageTicket) {
	a.settingsOpenMu.Lock()
	defer a.settingsOpenMu.Unlock()
	if a.settingsOwnerPage.active == t {
		a.settingsOwnerPage.active = nil
	}
}

// acceptSettingsOwnerPageReceipt verifies a one-shot opened/failed receipt
// from the authenticated live owner window for the current settings route.
func (a *App) acceptSettingsOwnerPageReceipt(ctx context.Context, id, status string, now time.Time) *settingsOwnerPageTicket {
	if status != "opened" && status != "failed" {
		return nil
	}
	a.settingsOpenMu.Lock()
	defer a.settingsOpenMu.Unlock()
	t := a.settingsOwnerPage.active
	if t == nil || t.id != id || t.completed || !now.Before(t.expires) || callerWindow(ctx) != t.ownerView {
		return nil
	}
	if a.quitRequested.Load() || a.teardownDone.Load() || systemShuttingDown() {
		return nil
	}
	owner := a.winReg.Get(t.owner.Name())
	settings := a.winReg.Get(t.settings.Name())
	if owner != t.owner || settings != t.settings || t.owner.Window() != t.ownerView || t.settings.Window() != t.settingsView ||
		t.owner.ForceClosed() || t.settings.ForceClosed() || t.owner.Startup().Mode != windowModeMain ||
		t.owner.Workspace() != t.workspace || t.settings.SettingsOwner() != t.owner {
		return nil
	}
	spec := t.settings.Startup()
	if spec.Mode != windowreg.ModeSettings || spec.SettingsGeneration != t.generation || spec.Workspace != t.workspace || t.settings.SettingsHidden() {
		return nil
	}
	t.completed = true
	a.settingsOwnerPage.active = nil
	select {
	case t.done <- status:
	default:
	}
	return t
}

// SettingsOwnerPageReceipt records whether the authentic editor actually
// opened the requested destination. Duplicate, stale or wrong-window receipts
// are rejected.
func (a *App) SettingsOwnerPageReceipt(ctx context.Context, id, status string) bool {
	if wailsApp == nil {
		return false
	}
	return a.acceptSettingsOwnerPageReceipt(ctx, id, status, time.Now()) != nil
}

const (
	settingsOwnerActionWait     = 45 * time.Second
	settingsOwnerActionExecWait = 2 * time.Minute
	settingsOwnerActionRetain   = 2 * time.Minute
	settingsOwnerActionMaxMsg   = 200
)

const (
	settingsOwnerActionPending   = "pending"
	settingsOwnerActionExecuting = "executing"
	settingsOwnerActionDone      = "done"
)

// SettingsOwnerActionResult is returned only to the requesting settings window.
type SettingsOwnerActionResult struct {
	Status  string `json:"status"`
	Message string `json:"message"`
}

// SettingsOwnerActionClaimResult is the atomic pending->executing decision for
// a single owner action ticket. Only Status=="claimed" permits execution.
type SettingsOwnerActionClaimResult struct {
	Status  string `json:"status"`
	Message string `json:"message"`
	Claim   string `json:"claim,omitempty"`
}

type settingsOwnerActionTx struct {
	mu    sync.Mutex
	seq   uint64
	byKey map[string]*settingsOwnerActionRecord
	byID  map[string]*settingsOwnerActionRecord
}

type settingsOwnerActionRecord struct {
	id, key, action, requestID string
	generation                 uint64
	workspace                  string
	settingsIdentity           string
	settings, owner            *windowState
	settingsView, ownerView    *application.WebviewWindow
	expires                    time.Time
	dispatched                 bool
	state                      string
	claimID                    string
	sessionID, sessionRoot     string
	result                     SettingsOwnerActionResult
	done                       chan struct{}
	execTimer                  *time.Timer
}

func validSettingsOwnerAction(action string) bool {
	switch action {
	case "session-clear-grants", "turn-review-clear":
		return true
	}
	return false
}

func validSettingsOwnerRequestID(id string) bool {
	if len(id) == 0 || len(id) > 64 {
		return false
	}
	for i := 0; i < len(id); i++ {
		c := id[i]
		if !(c >= 'a' && c <= 'z' || c >= 'A' && c <= 'Z' || c >= '0' && c <= '9' || c == '-' || c == '_') {
			return false
		}
	}
	return true
}

func validSettingsOwnerSessionIdentity(id, root string) bool {
	if id == "" || len(id) > 128 || strings.TrimSpace(id) != id {
		return false
	}
	if len(root) > 1024 || strings.TrimSpace(root) != root {
		return false
	}
	for _, r := range id + root {
		if r < 0x20 || r == 0x7f {
			return false
		}
	}
	return true
}

func sanitizeSettingsOwnerActionMessage(message string) string {
	message = strings.TrimSpace(strings.Map(func(r rune) rune {
		if r == '\n' || r == '\r' || r == '\t' {
			return ' '
		}
		if r < 0x20 {
			return -1
		}
		return r
	}, message))
	runes := []rune(message)
	if len(runes) > settingsOwnerActionMaxMsg {
		message = string(runes[:settingsOwnerActionMaxMsg]) + "…"
	}
	return message
}

func settingsOwnerActionResultMessage(status, message string) string {
	msg := sanitizeSettingsOwnerActionMessage(message)
	if msg != "" {
		return msg
	}
	switch status {
	case "ok":
		return "操作已完成"
	case "rejected", "canceled":
		return "已在来源窗口取消操作"
	case "busy":
		return "来源窗口正忙，请稍后重试"
	case "partial":
		return "操作仅部分完成，请核对结果"
	case "timeout":
		return "等待来源窗口确认超时，已取消本轮会话操作"
	case "unknown":
		return "操作结果待核对，请核对实际状态后再重试"
	default:
		return "来源窗口未能完成操作"
	}
}

type settingsOwnerActionNotice struct {
	view                    *application.WebviewWindow
	ticket, reason, message string
}

func (a *App) emitSettingsOwnerActionNotice(notice *settingsOwnerActionNotice) {
	if notice == nil || notice.view == nil {
		return
	}
	payload := map[string]string{
		"ticket": notice.ticket, "reason": notice.reason, "message": notice.message,
	}
	if a.closeEventSink != nil {
		a.closeEventSink(notice.view, "settings-owner-action-invalidated", payload)
		return
	}
	if wailsApp == nil {
		return
	}
	a.emitWindowEventTo(notice.view, "settings-owner-action-invalidated", payload)
}

// finishSettingsOwnerActionLocked moves a record to its single terminal state,
// closes waiters exactly once, releases any execution timer and optionally
// returns an invalidation notice for the original owner window. Caller holds
// tx.mu; notices must be emitted after unlocking.
func (a *App) finishSettingsOwnerActionLocked(rec *settingsOwnerActionRecord, status, message string, now time.Time, notify bool) *settingsOwnerActionNotice {
	if rec == nil || rec.state == settingsOwnerActionDone {
		return nil
	}
	rec.state = settingsOwnerActionDone
	rec.result = SettingsOwnerActionResult{Status: status, Message: settingsOwnerActionResultMessage(status, message)}
	rec.expires = now.Add(settingsOwnerActionRetain)
	if rec.execTimer != nil {
		rec.execTimer.Stop()
		rec.execTimer = nil
	}
	close(rec.done)
	if !notify {
		return nil
	}
	return &settingsOwnerActionNotice{view: rec.ownerView, ticket: rec.id, reason: status, message: rec.result.Message}
}

// settingsOwnerActionPendingTargetValid re-checks that the pending request
// still belongs to the live matching settings and owner window instances, same
// workspace, generation, visibility and owner binding.
func (a *App) settingsOwnerActionPendingTargetValid(rec *settingsOwnerActionRecord) bool {
	if rec == nil || rec.settings == nil || rec.owner == nil || rec.settingsView == nil || rec.ownerView == nil {
		return false
	}
	if a.teardownDone.Load() || systemShuttingDown() {
		return false
	}
	owner := a.winReg.Get(rec.owner.Name())
	settings := a.winReg.Get(rec.settings.Name())
	if owner != rec.owner || settings != rec.settings || rec.owner.Window() != rec.ownerView ||
		rec.settings.Window() != rec.settingsView || rec.owner.ForceClosed() || rec.settings.ForceClosed() ||
		rec.owner.Startup().Mode != windowModeMain || rec.owner.Workspace() != rec.workspace ||
		rec.settings.SettingsOwner() != rec.owner {
		return false
	}
	spec := rec.settings.Startup()
	if spec.Mode != windowreg.ModeSettings || spec.SettingsGeneration != rec.generation ||
		spec.Workspace != rec.workspace || rec.settings.SettingsHidden() {
		return false
	}
	return true
}

// settingsOwnerActionExecutingOwnerValid checks that an admitted action still
// reports through its original live owner window instance. A later settings
// route change never cancels an already admitted action.
func (a *App) settingsOwnerActionExecutingOwnerValid(rec *settingsOwnerActionRecord) bool {
	if rec == nil || rec.owner == nil || rec.ownerView == nil {
		return false
	}
	if a.teardownDone.Load() || systemShuttingDown() {
		return false
	}
	owner := a.winReg.Get(rec.owner.Name())
	return owner == rec.owner && rec.owner.Window() == rec.ownerView && !rec.owner.ForceClosed() &&
		rec.owner.Startup().Mode == windowModeMain && rec.owner.Workspace() == rec.workspace
}

func (a *App) cleanupSettingsOwnerActionsLocked(now time.Time) []*settingsOwnerActionNotice {
	tx := &a.settingsOwnerActions
	var notices []*settingsOwnerActionNotice
	for key, rec := range tx.byKey {
		switch rec.state {
		case settingsOwnerActionPending:
			if !now.Before(rec.expires) {
				if n := a.finishSettingsOwnerActionLocked(rec, "timeout", "", now, true); n != nil {
					notices = append(notices, n)
				}
			}
		case settingsOwnerActionExecuting:
			if !now.Before(rec.expires) {
				if n := a.finishSettingsOwnerActionLocked(rec, "unknown",
					"会话操作结果待核对：来源窗口未在时限内回报结果，请核对实际状态后重试", now, true); n != nil {
					notices = append(notices, n)
				}
			}
		default:
			if !now.Before(rec.expires) {
				delete(tx.byKey, key)
				delete(tx.byID, rec.id)
			}
		}
	}
	return notices
}

func (a *App) emitSettingsOwnerActionNotices(notices []*settingsOwnerActionNotice) {
	for _, n := range notices {
		a.emitSettingsOwnerActionNotice(n)
	}
}

func (a *App) reserveSettingsOwnerAction(ctx context.Context, action, generation, requestID string, now time.Time) (*settingsOwnerActionRecord, error) {
	if !validSettingsOwnerAction(action) {
		return nil, errors.New("不支持的会话操作")
	}
	if !validSettingsOwnerRequestID(requestID) {
		return nil, errors.New("请求标识无效")
	}
	if a.quitRequested.Load() {
		return nil, errors.New("应用正在退出，不能发起会话操作")
	}
	target, err := a.resolveSettingsReadTarget(ctx, generation)
	if err != nil {
		return nil, err
	}
	owner := a.winReg.Get(target.Spec.Origin)
	settings := a.winReg.Get(callerWindowName(ctx))
	if owner == nil || settings == nil || owner.Window() == nil || settings.Window() == nil ||
		owner != settings.SettingsOwner() || owner.Workspace() != target.Spec.Workspace {
		return nil, errors.New("设置窗来源已变化，请重新打开")
	}
	key := target.Identity + "|" + generation + "|" + action + "|" + requestID
	tx := &a.settingsOwnerActions
	tx.mu.Lock()
	notices := a.cleanupSettingsOwnerActionsLocked(now)
	if rec := tx.byKey[key]; rec != nil {
		tx.mu.Unlock()
		a.emitSettingsOwnerActionNotices(notices)
		return rec, nil
	}
	for _, existing := range tx.byID {
		if existing.state != settingsOwnerActionDone && existing.settingsIdentity == target.Identity && now.Before(existing.expires) {
			tx.mu.Unlock()
			a.emitSettingsOwnerActionNotices(notices)
			return nil, errors.New("已有会话操作等待确认或正在执行，请稍后重试")
		}
	}
	if tx.byKey == nil {
		tx.byKey = make(map[string]*settingsOwnerActionRecord)
		tx.byID = make(map[string]*settingsOwnerActionRecord)
	}
	tx.seq++
	rec := &settingsOwnerActionRecord{
		id:               strconv.FormatUint(tx.seq, 10),
		key:              key,
		action:           action,
		requestID:        requestID,
		generation:       target.Spec.SettingsGeneration,
		workspace:        target.Spec.Workspace,
		settingsIdentity: target.Identity,
		settings:         settings,
		owner:            owner,
		settingsView:     settings.Window(),
		ownerView:        owner.Window(),
		expires:          now.Add(settingsOwnerActionWait),
		state:            settingsOwnerActionPending,
		done:             make(chan struct{}),
	}
	tx.byKey[key] = rec
	tx.byID[rec.id] = rec
	tx.mu.Unlock()
	a.emitSettingsOwnerActionNotices(notices)
	return rec, nil
}

// expireSettingsOwnerAction enforces the single host-side deadline: a pending
// ticket times out after 45s, an admitted executing action after its longer
// execution bound. Both transitions happen under tx.mu before notifying.
func (a *App) expireSettingsOwnerAction(id string, now time.Time) {
	tx := &a.settingsOwnerActions
	tx.mu.Lock()
	rec := tx.byID[id]
	if rec == nil || rec.state == settingsOwnerActionDone || now.Before(rec.expires) {
		tx.mu.Unlock()
		return
	}
	var notice *settingsOwnerActionNotice
	switch rec.state {
	case settingsOwnerActionPending:
		notice = a.finishSettingsOwnerActionLocked(rec, "timeout", "", now, true)
	case settingsOwnerActionExecuting:
		notice = a.finishSettingsOwnerActionLocked(rec, "unknown",
			"会话操作结果待核对：来源窗口未在时限内回报结果，请核对实际状态后重试", now, true)
	}
	tx.mu.Unlock()
	a.emitSettingsOwnerActionNotice(notice)
}

func (a *App) armSettingsOwnerActionExecTimer(rec *settingsOwnerActionRecord) {
	if rec == nil {
		return
	}
	deadline := rec.expires
	timer := time.AfterFunc(settingsOwnerActionExecWait, func() {
		a.expireSettingsOwnerAction(rec.id, time.Now())
	})
	tx := &a.settingsOwnerActions
	tx.mu.Lock()
	if rec.state == settingsOwnerActionExecuting && rec.expires.Equal(deadline) {
		rec.execTimer = timer
		tx.mu.Unlock()
		return
	}
	tx.mu.Unlock()
	timer.Stop()
}

// claimSettingsOwnerAction atomically moves a matching, unexpired, uncancelled
// and unclaimed pending ticket into executing and binds the authoritative
// source window's captured session identity. Any failure is terminal for the
// pending ticket; no side effect may run without Status=="claimed".
func (a *App) claimSettingsOwnerAction(ctx context.Context, ticket, sessionID, sessionRoot string, now time.Time) (SettingsOwnerActionClaimResult, *settingsOwnerActionRecord) {
	ticket = strings.TrimSpace(ticket)
	tx := &a.settingsOwnerActions
	tx.mu.Lock()
	// 生产调用在拿到锁后再取时间，等待锁期间也可能跨过确认截止点。
	if now.IsZero() {
		now = time.Now()
	}
	rec := tx.byID[ticket]
	if rec == nil {
		tx.mu.Unlock()
		return SettingsOwnerActionClaimResult{Status: "failed", Message: "操作请求不存在或已失效"}, nil
	}
	if callerWindow(ctx) != rec.ownerView {
		tx.mu.Unlock()
		return SettingsOwnerActionClaimResult{Status: "rejected", Message: "无权确认该会话操作"}, nil
	}
	if rec.state == settingsOwnerActionDone {
		res := rec.result
		tx.mu.Unlock()
		return SettingsOwnerActionClaimResult{Status: res.Status, Message: res.Message}, rec
	}
	if rec.state == settingsOwnerActionExecuting {
		tx.mu.Unlock()
		return SettingsOwnerActionClaimResult{Status: "busy", Message: "该操作正在执行，请勿重复确认"}, rec
	}
	if !now.Before(rec.expires) {
		notice := a.finishSettingsOwnerActionLocked(rec, "timeout", "", now, true)
		msg := rec.result.Message
		tx.mu.Unlock()
		a.emitSettingsOwnerActionNotice(notice)
		return SettingsOwnerActionClaimResult{Status: "timeout", Message: msg}, rec
	}
	if a.quitRequested.Load() || !a.settingsOwnerActionPendingTargetValid(rec) {
		notice := a.finishSettingsOwnerActionLocked(rec, "canceled", "来源窗口或设置窗口已变化，已取消本轮会话操作", now, true)
		msg := rec.result.Message
		tx.mu.Unlock()
		a.emitSettingsOwnerActionNotice(notice)
		return SettingsOwnerActionClaimResult{Status: "canceled", Message: msg}, rec
	}
	if !validSettingsOwnerSessionIdentity(sessionID, sessionRoot) {
		notice := a.finishSettingsOwnerActionLocked(rec, "failed", "来源窗口未提供有效的当前会话身份，未能执行操作", now, true)
		msg := rec.result.Message
		tx.mu.Unlock()
		a.emitSettingsOwnerActionNotice(notice)
		return SettingsOwnerActionClaimResult{Status: "failed", Message: msg}, rec
	}
	rec.state = settingsOwnerActionExecuting
	rec.dispatched = true
	rec.claimID = rec.id + "-c1"
	rec.sessionID = sessionID
	rec.sessionRoot = sessionRoot
	rec.expires = now.Add(settingsOwnerActionExecWait)
	claimID := rec.claimID
	tx.mu.Unlock()
	a.armSettingsOwnerActionExecTimer(rec)
	return SettingsOwnerActionClaimResult{Status: "claimed", Claim: claimID}, rec
}

// SettingsOwnerActionClaim is the owner window's only permission to execute a
// delegated one-shot session action.
func (a *App) SettingsOwnerActionClaim(ctx context.Context, ticket, sessionID, sessionRoot string) (SettingsOwnerActionClaimResult, error) {
	if wailsApp == nil {
		return SettingsOwnerActionClaimResult{}, errors.New("窗口服务尚未就绪")
	}
	result, _ := a.claimSettingsOwnerAction(ctx, ticket, sessionID, sessionRoot, time.Time{})
	return result, nil
}

// SettingsOwnerAction delegates only two current-session actions to the
// authentic originating editor. The settings page carries no session id, path
// or scope; the owner displays its real current session and confirms there.
func (a *App) SettingsOwnerAction(ctx context.Context, action, generation, requestID string) (SettingsOwnerActionResult, error) {
	if wailsApp == nil {
		return SettingsOwnerActionResult{}, errors.New("窗口服务尚未就绪")
	}
	now := time.Now()
	rec, err := a.reserveSettingsOwnerAction(ctx, action, generation, requestID, now)
	if err != nil {
		return SettingsOwnerActionResult{}, err
	}
	tx := &a.settingsOwnerActions
	tx.mu.Lock()
	if rec.state == settingsOwnerActionDone {
		res := rec.result
		tx.mu.Unlock()
		return res, nil
	}
	created := !rec.dispatched
	if created {
		rec.dispatched = true
	}
	ownerView := rec.ownerView
	tx.mu.Unlock()
	if created {
		a.emitWindowEventTo(ownerView, "settings-owner-action", map[string]string{
			"ticket": rec.id, "action": action, "requestId": requestID,
		})
		activateWindow(ownerView)
	}
	for {
		tx.mu.Lock()
		if rec.state == settingsOwnerActionDone {
			res := rec.result
			tx.mu.Unlock()
			return res, nil
		}
		wait := time.Until(rec.expires)
		tx.mu.Unlock()
		if wait <= 0 {
			a.expireSettingsOwnerAction(rec.id, time.Now())
			continue
		}
		timer := time.NewTimer(wait)
		select {
		case <-rec.done:
			timer.Stop()
			tx.mu.Lock()
			res := rec.result
			tx.mu.Unlock()
			return res, nil
		case <-timer.C:
			a.expireSettingsOwnerAction(rec.id, time.Now())
		}
	}
}

// SettingsClassifierStatus is the restricted summary of local classifier
// learning data (no samples or commands are returned).
type SettingsClassifierStatus struct {
	Exists     bool  `json:"exists"`
	FileCount  int   `json:"fileCount"`
	Bytes      int64 `json:"bytes"`
	HasWeights bool  `json:"hasWeights"`
	HasSamples bool  `json:"hasSamples"`
	UpdatedAt  int64 `json:"updatedAt"`
}

func readClassifierStatus(appRoot string) (SettingsClassifierStatus, error) {
	result := SettingsClassifierStatus{}
	if appRoot == "" || !filepath.IsAbs(appRoot) {
		return result, errors.New("无法定位应用数据目录")
	}
	appRoot = filepath.Clean(appRoot)
	dir := filepath.Join(appRoot, "local-classifier")
	if err := confineDir(dir, appRoot); err != nil {
		return result, err
	}
	info, err := os.Lstat(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return result, nil
		}
		return result, fmt.Errorf("读取分类器学习数据失败：%w", err)
	}
	if info.Mode()&os.ModeSymlink != 0 || !info.IsDir() {
		return result, errors.New("分类器学习数据目录不可用")
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return result, fmt.Errorf("读取分类器学习数据失败：%w", err)
	}
	result.Exists = true
	for _, entry := range entries {
		name := entry.Name()
		if name != "weights.json" && name != "samples.jsonl" {
			continue
		}
		fi, lerr := os.Lstat(filepath.Join(dir, name))
		if lerr != nil {
			if errors.Is(lerr, os.ErrNotExist) {
				continue
			}
			return result, fmt.Errorf("读取分类器学习数据失败：%w", lerr)
		}
		if fi.Mode()&os.ModeSymlink != 0 || !fi.Mode().IsRegular() {
			continue
		}
		result.FileCount++
		result.Bytes += fi.Size()
		if name == "weights.json" {
			result.HasWeights = true
		} else {
			result.HasSamples = true
		}
		if ms := fi.ModTime().UnixMilli(); ms > result.UpdatedAt {
			result.UpdatedAt = ms
		}
	}
	return result, nil
}

// AISettingsClassifierStatus returns a restricted, read-only status summary of
// the app-data local-classifier directory for the real settings window route.
func (a *App) AISettingsClassifierStatus(ctx context.Context, generation string) (SettingsClassifierStatus, error) {
	if _, err := a.resolveSettingsReadTarget(ctx, generation); err != nil {
		return SettingsClassifierStatus{}, err
	}
	return readClassifierStatus(strings.TrimSpace(a.GetAppDataDir()))
}

// acceptSettingsOwnerActionReceipt validates an at-most-once terminal receipt
// from the live owner window instance. A pending ticket may only be cancelled
// or fail before claiming; an "ok" or "partial" result requires a granted claim.
func (a *App) acceptSettingsOwnerActionReceipt(ctx context.Context, ticket, status, message string, now time.Time) *settingsOwnerActionRecord {
	switch status {
	case "ok", "rejected", "busy", "failed", "partial":
	default:
		return nil
	}
	ticket = strings.TrimSpace(ticket)
	tx := &a.settingsOwnerActions
	tx.mu.Lock()
	rec := tx.byID[ticket]
	if rec == nil || rec.state == settingsOwnerActionDone || callerWindow(ctx) != rec.ownerView {
		tx.mu.Unlock()
		return nil
	}
	if a.teardownDone.Load() || systemShuttingDown() {
		tx.mu.Unlock()
		return nil
	}
	if !now.Before(rec.expires) {
		var notice *settingsOwnerActionNotice
		if rec.state == settingsOwnerActionPending {
			notice = a.finishSettingsOwnerActionLocked(rec, "timeout", "", now, true)
		} else {
			notice = a.finishSettingsOwnerActionLocked(rec, "unknown",
				"会话操作结果待核对：来源窗口未在时限内回报结果，请核对实际状态后重试", now, true)
		}
		tx.mu.Unlock()
		a.emitSettingsOwnerActionNotice(notice)
		return nil
	}
	if rec.state == settingsOwnerActionPending {
		if !a.settingsOwnerActionPendingTargetValid(rec) {
			notice := a.finishSettingsOwnerActionLocked(rec, "canceled", "来源窗口或设置窗口已变化，已取消本轮会话操作", now, true)
			tx.mu.Unlock()
			a.emitSettingsOwnerActionNotice(notice)
			return nil
		}
		if status == "ok" || status == "partial" {
			tx.mu.Unlock()
			return nil
		}
	} else if rec.state == settingsOwnerActionExecuting {
		if !a.settingsOwnerActionExecutingOwnerValid(rec) {
			tx.mu.Unlock()
			return nil
		}
	} else {
		tx.mu.Unlock()
		return nil
	}
	rec.state = settingsOwnerActionDone
	rec.result = SettingsOwnerActionResult{Status: status, Message: settingsOwnerActionResultMessage(status, message)}
	rec.expires = now.Add(settingsOwnerActionRetain)
	if rec.execTimer != nil {
		rec.execTimer.Stop()
		rec.execTimer = nil
	}
	close(rec.done)
	out := rec
	tx.mu.Unlock()
	return out
}

// SettingsOwnerActionResult records the owner window's one-shot result.
func (a *App) SettingsOwnerActionResult(ctx context.Context, ticket, status, message string) bool {
	if wailsApp == nil {
		return false
	}
	return a.acceptSettingsOwnerActionReceipt(ctx, ticket, status, message, time.Now()) != nil
}

const settingsOwnerActionExitWait = 6 * time.Second

// prepareSettingsOwnerActionsForExit integrates one-shot owner actions with
// the existing exit precheck: pending confirmations are invalidated (so they
// can never execute) and admitted executing actions are only awaited, never
// triggered, retried or replayed. Unknown results block this normal exit once
// and remain recoverable for the next attempt.
func (a *App) prepareSettingsOwnerActionsForExit(st *windowState, all bool) bool {
	tx := &a.settingsOwnerActions
	now := time.Now()
	var notices []*settingsOwnerActionNotice
	var waitIDs []string
	blockedUnknown := false
	tx.mu.Lock()
	for _, rec := range tx.byID {
		if !all && st != nil && rec.settings != st && rec.owner != st {
			continue
		}
		switch rec.state {
		case settingsOwnerActionPending:
			if !now.Before(rec.expires) {
				if n := a.finishSettingsOwnerActionLocked(rec, "timeout", "", now, true); n != nil {
					notices = append(notices, n)
				}
			} else if n := a.finishSettingsOwnerActionLocked(rec, "canceled",
				"应用正在退出，已取消尚未确认的会话操作", now, true); n != nil {
				notices = append(notices, n)
			}
		case settingsOwnerActionExecuting:
			if !now.Before(rec.expires) {
				if n := a.finishSettingsOwnerActionLocked(rec, "unknown",
					"会话操作结果待核对：来源窗口未在时限内回报结果，请核对实际状态后重试", now, true); n != nil {
					notices = append(notices, n)
				}
				blockedUnknown = true
			} else if !a.settingsOwnerActionExecutingOwnerValid(rec) {
				if n := a.finishSettingsOwnerActionLocked(rec, "unknown",
					"会话操作结果待核对：来源窗口已关闭，未能取得操作结果，请核对后重试", now, true); n != nil {
					notices = append(notices, n)
				}
				blockedUnknown = true
			} else {
				waitIDs = append(waitIDs, rec.id)
			}
		}
	}
	tx.mu.Unlock()
	a.emitSettingsOwnerActionNotices(notices)
	if blockedUnknown {
		writeAppLog("info", "退出诊断：会话操作结果不明，已阻止本次正常退出，请核对")
		return false
	}
	if len(waitIDs) == 0 {
		return true
	}
	budget := a.closeWaitBudget
	if budget <= 0 {
		budget = settingsOwnerActionExitWait
	}
	deadline := time.Now().Add(budget)
	for {
		var waitCh chan struct{}
		tx.mu.Lock()
		for _, id := range waitIDs {
			if rec := tx.byID[id]; rec != nil && rec.state == settingsOwnerActionExecuting {
				waitCh = rec.done
				break
			}
		}
		tx.mu.Unlock()
		if waitCh == nil {
			return true
		}
		wait := time.Until(deadline)
		if wait <= 0 {
			break
		}
		timer := time.NewTimer(wait)
		select {
		case <-waitCh:
			timer.Stop()
		case <-timer.C:
		}
	}
	// Budget exhausted while action is still executing. Same-round unknown
	// cases were already finalized above; live but unresolved ones stay in
	// flight and block only this exit attempt.
	var blockedNotices []*settingsOwnerActionNotice
	var views []*application.WebviewWindow
	tx.mu.Lock()
	for _, id := range waitIDs {
		rec := tx.byID[id]
		if rec == nil || rec.state != settingsOwnerActionExecuting {
			continue
		}
		if !time.Now().Before(rec.expires) {
			if n := a.finishSettingsOwnerActionLocked(rec, "unknown",
				"会话操作结果待核对：来源窗口未在时限内回报结果，请核对实际状态后重试", time.Now(), true); n != nil {
				blockedNotices = append(blockedNotices, n)
			}
			continue
		}
		if !a.settingsOwnerActionExecutingOwnerValid(rec) {
			if n := a.finishSettingsOwnerActionLocked(rec, "unknown",
				"会话操作结果待核对：来源窗口已关闭，未能取得操作结果，请核对后重试", time.Now(), true); n != nil {
				blockedNotices = append(blockedNotices, n)
			}
			continue
		}
		if rec.settingsView != nil {
			views = append(views, rec.settingsView)
		}
		if rec.ownerView != nil && rec.ownerView != rec.settingsView {
			views = append(views, rec.ownerView)
		}
	}
	tx.mu.Unlock()
	a.emitSettingsOwnerActionNotices(blockedNotices)
	for _, view := range views {
		payload := map[string]string{
			"message": "会话操作仍在执行，本次退出已取消，请等待结果或核对后再重试",
		}
		if a.closeEventSink != nil {
			a.closeEventSink(view, "settings-owner-action-blocked", payload)
		} else if wailsApp != nil {
			a.emitWindowEventTo(view, "settings-owner-action-blocked", payload)
		}
	}
	writeAppLog("info", "退出诊断：会话操作仍在执行且结果未决，已阻止本次正常退出")
	return false
}

// invalidateSettingsOwnerActions cancels pending confirmations whose settings
// or owner window instance/route became invalid, then notifies the original
// owner window to close the matching dialog. Admitted executing actions are
// left to finish independently.
func (a *App) invalidateSettingsOwnerActions(settings, owner *windowState, reason string) {
	tx := &a.settingsOwnerActions
	var notices []*settingsOwnerActionNotice
	now := time.Now()
	tx.mu.Lock()
	for _, rec := range tx.byID {
		if rec.state != settingsOwnerActionPending {
			continue
		}
		if settings != nil && rec.settings != settings {
			continue
		}
		if owner != nil && rec.owner != owner {
			continue
		}
		if n := a.finishSettingsOwnerActionLocked(rec, "canceled", reason, now, true); n != nil {
			notices = append(notices, n)
		}
	}
	tx.mu.Unlock()
	a.emitSettingsOwnerActionNotices(notices)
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
		a.invalidateSettingsOwnerActions(t.settings, nil, "设置窗口已隐藏，已取消本轮会话操作")
		a.reserveSettingsDirectoryExpiry(t, now)
		return true
	}
	a.settingsDirectory.clear()
	// A failed physical hide is not a close receipt. Restore the same route with
	// a fresh generation; caller refreshes that generation before the next click.
	t.settings.SetSettingsRoute(spec.Origin, spec.Workspace, spec.SettingsPane, spec.SettingsRow, t.owner)
	a.invalidateSettingsOwnerActions(t.settings, nil, "设置窗口已变化，已取消本轮会话操作")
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
	case "control-ai-opt-display-mode", "control-ai-opt-chatfont-en", "control-ai-opt-chatfont-cjk",
		"control-ai-opt-chatfont-code", "control-ai-opt-long-paste-host", "control-ai-opt-open-memory",
		"control-ai-opt-open-skills", "control-ai-opt-open-logs", "control-ai-opt-notify-test",
		"control-ai-opt-export-keys", "control-ai-opt-export-persona", "control-ai-opt-export",
		"control-ai-opt-import", "control-ai-opt-preset", "control-ai-opt-preset-add",
		"control-ai-model-export", "control-ai-model-import", "control-ai-opt-default-desktop",
		"control-ai-opt-perm-add-kind", "control-ai-opt-perm-add-behavior", "control-ai-opt-perm-add-pattern",
		"control-ai-opt-perm-add-btn", "control-ai-opt-perm-allow", "control-ai-opt-perm-ask",
		"control-ai-opt-perm-deny", "control-ai-opt-sandbox-scan", "control-ai-opt-sandbox-revoke",
		"control-ai-opt-approved-clear", "control-ai-opt-local-semantic", "control-ai-opt-local-refresh",
		"control-ai-opt-local-market", "control-ai-opt-local-test", "control-ai-opt-local-reset",
		"control-ai-opt-local-clear", "control-ai-opt-local-export":
		// Navigation only: fixed settings controls, never selector or action input.
	case "onboarding", "memory-manager", "classifier-manager", "inject-preview", "project-rules-editor",
		"orchestration", "external-tools", "agents", "cognition", "plugins", "http-client",
		"codec-toolbox", "usage-stats", "schedules", "activity", "patches":
		// Fixed built-in destinations, always bound to their displayed generation.
	case "run-selftest-py", "run-selftest-js", "run-selftest-ts", "run-selftest-go", "run-selftest-java",
		"run-selftest-c", "run-selftest-cpp", "run-selftest-rs", "run-selftest-php", "run-selftest-rb",
		"run-selftest-lua", "run-selftest-bat", "run-selftest-ps1", "run-selftest-sh",
		"plugins-market", "plugins-market-offline-voice-input", "plugins-market-onnx", "plugins-market-dataset",
		"external-tools-voice-mcp", "external-tools-voice-caps", "external-tools-gen-models":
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

// settingsReadTarget is the validated identity of a live settings window route.
type settingsReadTarget struct {
	Spec     windowSpec
	Identity string
}

// resolveSettingsReadTarget validates the real calling window instance, the
// settings route generation and the pinned originating editor/workspace.
func (a *App) resolveSettingsReadTarget(ctx context.Context, generation string) (settingsReadTarget, error) {
	if a == nil || a.winReg == nil {
		return settingsReadTarget{}, errors.New("窗口服务尚未就绪")
	}
	w := callerWindow(ctx)
	if w == nil {
		return settingsReadTarget{}, errors.New("仅设置窗口可读取此数据")
	}
	st := a.winReg.Get(w.Name())
	if st == nil || st.Window() != w || st.SettingsHidden() || st.ForceClosed() {
		return settingsReadTarget{}, errors.New("设置窗口已关闭")
	}
	spec := st.Startup()
	if spec.Mode != windowreg.ModeSettings {
		return settingsReadTarget{}, errors.New("仅设置窗口可读取此数据")
	}
	if generation == "" || len(generation) > 20 {
		return settingsReadTarget{}, errors.New("设置页位置已变化，请重试")
	}
	for i := 0; i < len(generation); i++ {
		if generation[i] < '0' || generation[i] > '9' {
			return settingsReadTarget{}, errors.New("设置页位置已变化，请重试")
		}
	}
	want, err := strconv.ParseUint(generation, 10, 64)
	if err != nil || want != spec.SettingsGeneration {
		return settingsReadTarget{}, errors.New("设置页位置已变化，请重试")
	}
	owner := st.SettingsOwner()
	if owner == nil || owner != a.winReg.Get(spec.Origin) || owner.Startup().Mode != windowModeMain ||
		owner.Window() == nil || owner.ForceClosed() || owner.Workspace() != spec.Workspace {
		return settingsReadTarget{}, errors.New("设置窗来源已变化，请重新打开")
	}
	if a.quitRequested.Load() || a.teardownDone.Load() || systemShuttingDown() {
		return settingsReadTarget{}, errors.New("应用正在退出，暂不能读取设置数据")
	}
	return settingsReadTarget{Spec: spec, Identity: callerWindowIdentity(ctx)}, nil
}

func (a *App) settingsProjectRulesRoot(ctx context.Context, generation string) (string, error) {
	target, err := a.resolveSettingsReadTarget(ctx, generation)
	if err != nil {
		return "", err
	}
	workspace := strings.TrimSpace(target.Spec.Workspace)
	if workspace == "" || !filepath.IsAbs(workspace) {
		return "", errors.New("当前设置窗没有绑定工作区，无法读取项目规则")
	}
	return filepath.Clean(workspace), nil
}

// settingsMemoryMode reads the AI config memoryMode without exposing secrets.
func (a *App) settingsMemoryMode() (string, error) {
	text, err := aiconfig.Read()
	if err != nil {
		return "", fmt.Errorf("读取 AI 配置失败：%w", err)
	}
	if strings.TrimSpace(text) == "" {
		return "workspace", nil
	}
	var cfg struct {
		MemoryMode string `json:"memoryMode"`
	}
	if err := json.Unmarshal([]byte(text), &cfg); err != nil {
		return "", errors.New("AI 配置格式无效，无法确定记忆位置")
	}
	if cfg.MemoryMode == "app" {
		return "app", nil
	}
	return "workspace", nil
}

func foldConfinePath(p string) string {
	p = filepath.Clean(p)
	p = strings.ReplaceAll(p, "\\", "/")
	return strings.ToLower(p)
}

func pathInside(base, target string) bool {
	b, t := foldConfinePath(base), foldConfinePath(target)
	return t == b || strings.HasPrefix(t, strings.TrimRight(b, "/")+"/")
}

// confineDir resolves the nearest existing path and rejects symlink/junction
// escapes outside the expected data root.
func confineDir(dir, base string) error {
	baseAbs, err := filepath.Abs(base)
	if err != nil {
		return err
	}
	dirAbs, err := filepath.Abs(dir)
	if err != nil {
		return err
	}
	if !pathInside(baseAbs, dirAbs) {
		return errors.New("记忆目录超出允许的数据根")
	}
	info, err := os.Lstat(baseAbs)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return nil
		}
		return err
	}
	if !info.IsDir() {
		return errors.New("工作区数据目录不可用")
	}
	realBase, err := filepath.EvalSymlinks(baseAbs)
	if err != nil {
		return fmt.Errorf("解析工作区数据目录失败：%w", err)
	}
	probe := dirAbs
	var tail []string
	for {
		real, e := filepath.EvalSymlinks(probe)
		if e == nil {
			for i := len(tail) - 1; i >= 0; i-- {
				real = filepath.Join(real, tail[i])
			}
			if !pathInside(realBase, real) {
				return errors.New("记忆目录超出允许的数据根")
			}
			return nil
		}
		if !errors.Is(e, os.ErrNotExist) {
			if _, le := os.Lstat(probe); le == nil {
				return errors.New("记忆目录包含无法解析的链接")
			}
			return e
		}
		parent := filepath.Dir(probe)
		if parent == probe {
			return e
		}
		tail = append(tail, filepath.Base(probe))
		probe = parent
	}
}

// settingsMemoryTarget resolves the memory directory for the real settings
// window route and current memory mode; returns no absolute path to callers.
func (a *App) settingsMemoryTarget(ctx context.Context, generation string) (aimemory.MemoryTarget, error) {
	target, err := a.resolveSettingsReadTarget(ctx, generation)
	if err != nil {
		return aimemory.MemoryTarget{}, err
	}
	mode, err := a.settingsMemoryMode()
	if err != nil {
		return aimemory.MemoryTarget{}, err
	}
	if mode == "app" {
		appRoot := strings.TrimSpace(a.GetAppDataDir())
		if appRoot == "" || !filepath.IsAbs(appRoot) {
			return aimemory.MemoryTarget{}, errors.New("无法定位应用数据目录")
		}
		appRoot = filepath.Clean(appRoot)
		dir := filepath.Join(appRoot, "ai-memory")
		if err := confineDir(dir, appRoot); err != nil {
			return aimemory.MemoryTarget{}, err
		}
		key := target.Identity + "|" + generation + "|app|" + foldConfinePath(dir)
		return aimemory.MemoryTarget{Dir: dir, Scope: "app", ScopeKey: key}, nil
	}
	workspace := strings.TrimSpace(target.Spec.Workspace)
	if workspace == "" || !filepath.IsAbs(workspace) {
		return aimemory.MemoryTarget{}, errors.New("请先打开工作区，或把记忆模式改为应用级记忆")
	}
	container, err := a.workspaceDataContainer(workspace)
	if err != nil {
		return aimemory.MemoryTarget{}, err
	}
	container = filepath.Clean(container)
	dir := filepath.Join(container, ".cadt", "memory")
	if err := confineDir(dir, container); err != nil {
		return aimemory.MemoryTarget{}, err
	}
	key := target.Identity + "|" + generation + "|workspace|" + foldConfinePath(workspace) + "|" + foldConfinePath(dir)
	return aimemory.MemoryTarget{Dir: dir, Scope: "workspace", ScopeKey: key}, nil
}

// ---- 全局热键 ----

// registerGlobalHotkeys 启动时把配置里的全局热键登记到系统（v3 GlobalShortcutManager，
// Windows 走 RegisterHotKey）。启动流程早期 v3 还在收集 pending，Register 只是排队、恒返回 nil；
// 真正的系统登记在紧接着的 flushPending 里发生，失败不会回传给这里——所以另起 verifyGlobalHotkeys
// 延迟核对（见该函数）。
func (a *App) registerGlobalHotkeys() {
	if a.globalHotkeys == nil {
		return
	}
	a.globalHotkeys.Startup()
	time.AfterFunc(globalHotkeyCheckDelay, a.verifyGlobalHotkeys)
}

// verifyGlobalHotkeys 启动后核对一次全部全局热键的真实登记状态。组合键被别的程序占用时，
// 系统登记必然失败、代码抢不回来——能做的只有别让它静默失效：记日志 + 一条系统通知，
// 用户至少知道「按了没反应」不是程序坏了；设置页里也能看到并改绑（设置 → 快捷键）。
func (a *App) verifyGlobalHotkeys() {
	// 正在退出（Wails 收尾时 UnregisterAll 会让登记表变空）不算数。
	if a.globalHotkeys == nil || a.quitRequested.Load() || a.teardownDone.Load() || systemShuttingDown() {
		return
	}
	failed := a.globalHotkeys.Verify()
	go a.refreshCaptureStandby()
	if len(failed) == 0 {
		return
	}
	parts := make([]string, 0, len(failed))
	for _, f := range failed {
		writeAppLog("warn", "全局热键 %s（%s）未能注册：%s", f.Accel, f.Label, f.Reason)
		parts = append(parts, f.Accel+"（"+f.Label+"）")
	}
	if a.Notifier != nil {
		_ = a.Notifier.NotifySystemToast("全局快捷键不可用",
			strings.Join(parts, "、")+" 未能注册（可能已被其他程序占用，或与应用内其它动作重复），可在 设置 → 快捷键 的「全局快捷键」中更换。", "", false)
	}
}

// captureHotkeyRegistered 报告截图热键此刻是否真的注册在系统上：问热键引擎的实时登记表
// （不看登记那一刻的返回值）。没绑定截图热键（或不支持的平台）为假。
func (a *App) captureHotkeyRegistered() bool {
	if a.screenCap == nil || a.globalHotkeys == nil {
		return false
	}
	return a.globalHotkeys.Registered(hotkeys.ActionCapture)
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

// 全局热键与截图宿主的常量。
const (
	// captureShowWait 是「等全部遮罩把冻结帧画好」的上限：某扇窗的页面起不来（渲染进程崩溃、
	// 导航卡死）时不能让这一轮永远悬着——到点收起并提示。
	captureShowWait = 12 * time.Second
	// pinShowWait 是「等贴图页把图取到并画好」的上限：到点还没报就绪就关掉那扇看不见的贴图窗。
	pinShowWait = 8 * time.Second
	// globalHotkeyCheckDelay 是启动后核对全局热键真实登记状态的延时：要晚于 Wails 启动流程里
	// 给待处理热键做系统登记的那一步（ServiceStartup 之后紧接着，毫秒级）。
	globalHotkeyCheckDelay = 1500 * time.Millisecond
)

// globalHotkeySettings 读 config.json 的 globalHotkeys 与 capture 段并合成统一配置：
// 截图热键仍落在 capture 段（既有用户配置与 screencap 引擎共用），其余动作落在
// globalHotkeys.bindings。缺省 = 总开关开启、各动作用默认键。
func globalHotkeySettings() hotkeys.Settings {
	settings := hotkeys.Settings{Enabled: true, Bindings: map[string]string{}}
	cfg := appconfig.Read()
	if gh := cfg.GlobalHotkeys; gh != nil {
		if gh.Enabled != nil {
			settings.Enabled = *gh.Enabled
		}
		for id, accel := range gh.Bindings {
			settings.Bindings[id] = accel
		}
	}
	captureEnabled := true
	captureHotkey := ""
	if c := cfg.Capture; c != nil {
		if c.Enabled != nil {
			captureEnabled = *c.Enabled
		}
		captureHotkey = c.Hotkey
	}
	if !captureEnabled {
		settings.Bindings[hotkeys.ActionCapture] = ""
	} else if strings.TrimSpace(captureHotkey) != "" {
		settings.Bindings[hotkeys.ActionCapture] = captureHotkey
	}
	return settings
}

// saveGlobalHotkeySettings 把统一配置写回 config.json：截图动作回写 capture 段，
// 其余动作写 globalHotkeys.bindings；不动 capture 的保存目录 / 保存后复制等其它字段。
func saveGlobalHotkeySettings(settings hotkeys.Settings) error {
	return appconfig.Update(func(c *appconfig.Config) {
		enabled := settings.Enabled
		bindings := map[string]string{}
		for id, accel := range settings.Bindings {
			if id == hotkeys.ActionCapture {
				continue
			}
			bindings[id] = accel
		}
		c.GlobalHotkeys = &appconfig.GlobalHotkeys{Enabled: &enabled, Bindings: bindings}

		captureAccel, captureSet := settings.Bindings[hotkeys.ActionCapture]
		if !captureSet {
			// 恢复默认会清空 map：缺项表示用默认键，不是「清除」。
			captureAccel = hotkeys.DefaultAccel(hotkeys.ActionCapture)
		}
		if c.Capture == nil {
			c.Capture = &appconfig.Capture{}
		}
		if strings.TrimSpace(captureAccel) == "" {
			off := false
			c.Capture.Enabled = &off
			c.Capture.Hotkey = ""
			return
		}
		on := true
		c.Capture.Enabled = &on
		c.Capture.Hotkey = hotkeys.NormalizeAccel(captureAccel)
	})
}

// toggleMainWindows 全局热键「显示 / 隐藏主窗口」：有可见主窗口就全部隐藏并挂托盘，
// 否则把主窗口找回前台；一个主窗口都没有时新开一个。
func (a *App) toggleMainWindows() {
	var mains []*windowState
	showing := false
	for _, st := range a.winReg.List() {
		if st.Startup().Mode != windowModeMain {
			continue
		}
		w := st.Window()
		if w == nil {
			continue
		}
		mains = append(mains, st)
		if w.IsVisible() && !w.IsMinimised() {
			showing = true
		}
	}
	if len(mains) == 0 {
		a.openMainWindow(windowSpec{Name: "main"})
		return
	}
	if showing {
		for _, st := range mains {
			if w := st.Window(); w != nil && w.IsVisible() {
				w.Hide()
			}
		}
		a.showTray()
		return
	}
	a.restoreFromTray()
}

// captureKeeper 是截图宿主的运行态，随 App 走。
type captureKeeper struct {
	// awaiting：本轮已开始、还没统一显示。它同时是三件事的依据——超时看护的判定、触发入口的
	// 闸（startScreenCapture）、看护收起与统一显示之间的互斥（谁先把 awaiting 清掉谁先手）。
	awaiting  atomic.Bool
	seq       atomic.Int64 // 轮次：上一轮的看护计时器不能误伤下一轮
	started   atomic.Int64 // 从触发到全部遮罩显示的耗时起点（毫秒）
	stalled   atomic.Bool  // 上一轮超时，待命或下次触发前丢弃失去响应的页面
	cursorMon atomic.Int32 // 鼠标所在显示器的序号：那一扇遮罩取焦点
	idleMu    sync.Mutex
	idle      *time.Timer // 空闲回收计时
	// pins 是贴图窗的看护计时（窗口名 → 计时器）：页面迟迟不报就绪就关掉那扇窗。建窗时懒初始化。
	pinMu sync.Mutex
	pins  map[string]*time.Timer
	// delay 是延迟截图的在等状态：屏幕上的倒计时气泡，以及气泡没弹出来时的兜底计时。
	// delay / delayTimer 都为 nil = 没有在等。delayMu 保护下面三个字段。
	delayMu    sync.Mutex
	delay      *winutil.Bubble
	delayTimer *time.Timer
	// delayWatch 是看门狗：气泡线程万一没数完，到点把还登记着的这一代收掉，不留孤儿置顶窗。
	delayWatch *time.Timer
	// delayGen 是延迟截图的代数：每一次延迟加一。气泡的回调带着自己那一代的号，只有对得上号才生效——
	// 被取代的那一枚销毁后晚到的回调，不会把新一代的气泡忘掉、也不会多开一轮截图。
	delayGen atomic.Int64
	// shareFocus：有一张截图交给了主窗口，等遮罩收起后把它带到前面（见 revealSharedTarget）。
	shareFocus atomic.Bool
}

// actionAvailable 是全局热键动作的平台门：目前唯一受平台限制的是截图
// （非 Windows 没有 screencap 平台实现；热键注册了按下去也没反应）。
// 同一份实现既注入 hotkeys 引擎（app_core.go 的 ActionAvailable），也给 captureSettings 用。
func actionAvailable(actionID string) bool {
	if actionID == hotkeys.ActionCapture {
		return screencap.NativePlatform() != nil
	}
	return true
}

// captureSettings 给截图引擎的视图：保存 / 复制设置读 capture 段，热键与开关读统一配置。
// 截图热键被清除（或总开关关闭 / 当前平台不可用）时 Enabled 为假，引擎不再把它登记到系统。
func captureSettings() screencap.Settings {
	raw := screencap.DefaultSettings()
	if c := appconfig.Read().Capture; c != nil {
		raw.SaveDir = c.SaveDir
		raw.CopyOnSave = c.CopyOnSave
		raw.IncludeCursor = c.IncludeCursor
		if c.RememberSelection != nil {
			raw.RememberSelection = *c.RememberSelection
		}
		raw.OCRChoice = c.OCRChoice
		if c.LastSelection != nil {
			raw.LastSelection = &screencap.CaptureSelection{
				Device: c.LastSelection.Device, X: c.LastSelection.X, Y: c.LastSelection.Y,
				Width: c.LastSelection.Width, Height: c.LastSelection.Height,
			}
		}
	}
	settings := screencap.NormalizeSettings(raw)
	unified := globalHotkeySettings()
	accel := ""
	if actionAvailable(hotkeys.ActionCapture) {
		accel = hotkeys.Binding(unified, hotkeys.ActionCapture)
	}
	settings.Hotkey = accel
	settings.Enabled = accel != "" && unified.Enabled
	return settings
}

// saveCaptureSelection 落盘「上次选区」：页面每截走一块就记一次（开关开着时），只动这一个键。
func saveCaptureSelection(sel screencap.CaptureSelection) error {
	return appconfig.Update(func(cfg *appconfig.Config) {
		if cfg.Capture == nil {
			cfg.Capture = &appconfig.Capture{}
		}
		cfg.Capture.LastSelection = &appconfig.CaptureSelection{
			Device: sel.Device, X: sel.X, Y: sel.Y, Width: sel.Width, Height: sel.Height,
		}
	})
}

// saveCaptureSettings 落盘设置页改的那几项截图设置：只动这五个键，热键与总开关原样留着
// （它们由统一的全局快捷键设置管，那边各有自己的注册 / 回滚流程）。
func saveCaptureSettings(opts screencap.SaveOptions) error {
	return appconfig.Update(func(cfg *appconfig.Config) {
		if cfg.Capture == nil {
			cfg.Capture = &appconfig.Capture{}
		}
		cfg.Capture.SaveDir = opts.SaveDir
		cfg.Capture.CopyOnSave = opts.CopyOnSave
		cfg.Capture.IncludeCursor = opts.IncludeCursor
		remember := opts.RememberSelection
		cfg.Capture.RememberSelection = &remember
		cfg.Capture.OCRChoice = opts.OCRChoice
	})
}

// isDesktopOverlay 判定一扇窗是不是「盖在桌面上的截图类窗口」（截图遮罩 / 钉在桌面的贴图）：它们按物理
// 像素贴屏、不是用户可切换的工作窗口——几何记忆、快速切换、按名聚焦、显示器布局看护都要跳过。
func isDesktopOverlay(st *windowState) bool {
	switch st.Startup().Mode {
	case windowreg.ModeCapture, windowreg.ModePin:
		return true
	}
	return false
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

// 延迟截图可取的秒数范围：下限一秒，上限一分钟（再长不如用定时任务）。
const (
	minCaptureDelay = 1
	maxCaptureDelay = 60
)

// captureDelaySeconds 归一延迟秒数：离谱的报错，不弹气泡也不计时。
func captureDelaySeconds(raw int) (int, error) {
	if raw < minCaptureDelay || raw > maxCaptureDelay {
		return 0, fmt.Errorf("延迟秒数须在 %d–%d 之间", minCaptureDelay, maxCaptureDelay)
	}
	return raw, nil
}

// ScreenCaptureDelay 延迟 seconds 秒再截一轮：等悬停提示 / 右键菜单摆出来。期间鼠标所在屏的边上有一枚
// 不抢焦点的倒计时气泡——点它取消；等不及就再触发一次截图（热键 / 菜单），气泡收起、立刻开始。
func (a *App) ScreenCaptureDelay(seconds int) error {
	if a.screenCap == nil || !a.screenCap.Supported() {
		return screencap.ErrUnsupported
	}
	seconds, err := captureDelaySeconds(seconds)
	if err != nil {
		return err
	}
	if !a.screenCap.Idle() {
		return screencap.ErrBusy
	}
	a.startCaptureDelay(seconds)
	return nil
}

// captureDelayGrace 是看门狗比倒计时多等的时间：气泡该数完却没数完（定时器没建上 / 窗口线程异常退出）时收掉它。
const captureDelayGrace = 3 * time.Second

// bubbleAnchorX 给出倒计时气泡中心的横坐标：挂在鼠标所在屏离光标远的那条竖边附近。右键菜单 / 悬停提示 /
// 自动补全都贴着光标弹，挂在屏幕正中会盖住用户正要截的东西；离光标远的那条边它们够不着。
func bubbleAnchorX(m screencap.Monitor, cursorX, inset int) int {
	if cursorX < m.X+m.Width/2 {
		return m.X + m.Width - inset
	}
	return m.X + inset
}

// startCaptureDelay 起一次延迟截图：先收掉上一次还在等的，再弹气泡。气泡没弹出来（极少见）时退回
// 纯计时——截还是要截的，只是没有倒计时可看。
func (a *App) startCaptureDelay(seconds int) {
	a.closeCaptureDelay()
	gen := a.capture.delayGen.Add(1)
	opts := winutil.CountdownOptions{Seconds: seconds, Caption: "点击取消"}
	if platform := screencap.NativePlatform(); platform != nil {
		// 气泡挂在鼠标所在屏的竖边中点，按那块屏的缩放比放大。
		if monitors, err := platform.Monitors(); err == nil {
			screencap.SortMonitors(monitors)
			if x, y, err := platform.CursorPosition(); err == nil {
				if m, idx := screencap.MonitorAt(monitors, x, y); idx >= 0 {
					opts.X, opts.Y, opts.Scale = bubbleAnchorX(m, x, winutil.BubbleEdgeInset(m.Scale)), m.Y+m.Height/2, m.Scale
				}
			}
		}
	}
	writeAppLog("info", "截图：%d 秒后开始", seconds)
	opts.OnEnd = func() {
		// 对不上号 = 这一枚已经被收掉或被新的延迟取代：它的回调不该再动任何东西。
		if !a.forgetCaptureDelay(gen) {
			return
		}
		if a.teardownDone.Load() {
			return // 数到最后应用已经在退出了：别在收尾期再抓屏
		}
		a.startScreenCapture()
	}
	opts.OnCancel = func() {
		if a.forgetCaptureDelay(gen) {
			writeAppLog("info", "截图：延迟被取消")
		}
	}
	// 锁跨越 ShowCountdown：气泡一露出屏幕，closeCaptureDelay 就一定看得到它——不然弹窗到登记之间的
	// 空档里触发截图，收不掉的置顶气泡会被截进冻结帧。气泡至少 1 秒后才回调，不会在这里跟锁撞上。
	a.capture.delayMu.Lock()
	defer a.capture.delayMu.Unlock()
	bubble, err := winutil.ShowCountdown(opts)
	if err != nil {
		writeAppLog("warn", "倒计时气泡没弹出来（%v），改为静默延迟 %d 秒", err, seconds)
	}
	if bubble != nil {
		a.capture.delay = bubble
	} else {
		a.capture.delayTimer = time.AfterFunc(time.Duration(seconds)*time.Second, opts.OnEnd)
	}
	a.capture.delayWatch = time.AfterFunc(time.Duration(seconds)*time.Second+captureDelayGrace, func() { a.watchCaptureDelay(gen) })
}

// closeCaptureDelay 收掉在等的延迟截图：气泡收起、兜底计时与看门狗停掉。没有在等时无操作。
func (a *App) closeCaptureDelay() {
	a.capture.delayMu.Lock()
	bubble, timer, watch := a.capture.delay, a.capture.delayTimer, a.capture.delayWatch
	a.capture.delay, a.capture.delayTimer, a.capture.delayWatch = nil, nil, nil
	// 代数顺手加一：被收掉的气泡晚到的回调对不上号，不会再去开一轮截图。
	a.capture.delayGen.Add(1)
	a.capture.delayMu.Unlock()
	if timer != nil {
		timer.Stop()
	}
	if watch != nil {
		watch.Stop()
	}
	if bubble != nil {
		bubble.Close()
	}
}

// forgetCaptureDelay 气泡（或兜底计时）自己走完了：它还是第 gen 代时才忘掉它，返回是否忘掉了。
func (a *App) forgetCaptureDelay(gen int64) bool {
	a.capture.delayMu.Lock()
	defer a.capture.delayMu.Unlock()
	if a.capture.delayGen.Load() != gen {
		return false
	}
	if watch := a.capture.delayWatch; watch != nil {
		watch.Stop()
	}
	a.capture.delay, a.capture.delayTimer, a.capture.delayWatch = nil, nil, nil
	return true
}

// watchCaptureDelay 看门狗到点：第 gen 代还登记着，说明气泡没数完。只收掉、不开截图——用户没看到
// 倒计时走完，屏幕不该突然被冻结。
func (a *App) watchCaptureDelay(gen int64) {
	a.capture.delayMu.Lock()
	pending := a.capture.delayGen.Load() == gen && (a.capture.delay != nil || a.capture.delayTimer != nil)
	a.capture.delayMu.Unlock()
	if !pending {
		return
	}
	writeAppLog("warn", "延迟截图的倒计时没有走完，已收起")
	a.closeCaptureDelay()
}

// startScreenCapture 开始一轮截图：后台先抓帧（遮罩出现之前的屏幕），再同步遮罩窗并投帧。
// 抓屏与建窗都不占热键回调的线程。
func (a *App) startScreenCapture() {
	if a.screenCap == nil {
		return
	}
	// 应用在退出：不再开新一轮（收尾期建出来的置顶遮罩窗没人收）。
	if a.quitRequested.Load() || a.teardownDone.Load() {
		writeAppLog("info", "截图触发被忽略：应用正在退出")
		return
	}
	// 倒计时还在等时又触发了截图（热键 / 菜单）= 等不及：收掉气泡，立刻开始这一轮。
	a.closeCaptureDelay()
	// 入口闸：上一轮还在抓帧 / 等统一显示（awaiting）或还在进行（引擎有会话）就忽略这次触发。
	// 必须在动轮次之前判——连按时第二下会改掉 seq，再被 Begin 的 ErrBusy 把 awaiting 清掉，
	// 等于把第一下的看护关了；之后某扇页面起不来就永远悬着，热键与菜单从此只报 ErrBusy。
	if !a.screenCap.Idle() || !a.capture.awaiting.CompareAndSwap(false, true) {
		writeAppLog("info", "截图触发被忽略：上一轮仍在进行或遮罩尚未显示")
		return
	}
	seq := a.capture.seq.Add(1)
	a.capture.started.Store(time.Now().UnixMilli())
	// 与后面的「抓帧完成 / 截图遮罩已显示」两条日志配合，可以从应用日志读出端到端时延。
	writeAppLog("info", "截图：开始抓帧")
	go func() {
		// 预热可能正在 UI 线程建隐藏窗。只让后台等它完成，不能在热键回调里等 UI。
		a.stopCaptureIdle()
		if !a.capture.awaiting.Load() || a.capture.seq.Load() != seq || a.quitRequested.Load() || a.teardownDone.Load() {
			return
		}
		res, err := a.screenCap.Begin()
		if a.capture.seq.Load() != seq || !a.capture.awaiting.Load() {
			return // 抓帧期间看护已收起本轮，不能再动窗口或下一轮的计时器
		}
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
		if a.capture.seq.Load() != seq || !a.capture.awaiting.CompareAndSwap(true, false) {
			return
		}
		writeAppLog("warn", "截图遮罩未在 %v 内就绪，本轮收起", captureShowWait)
		a.capture.stalled.Store(true)
		_ = a.screenCap.Dismiss()
		go a.refreshCaptureStandby()
		a.notifyCapture("截图失败", "截图遮罩没能及时显示，请重试。")
	})
}

// syncCaptureWindows 让遮罩窗与显示器对齐。预热只建隐藏窗，正式截图才恢复绘制、投帧。
// 页面还没启动的窗口，会在它回报 booted 时由引擎投帧（ScreenCaptureProgress）。
func (a *App) syncCaptureWindows(res screencap.CaptureBegin) {
	for _, name := range res.Destroy {
		a.destroyCaptureWindow(name)
	}
	// 此时名册中只剩沿用的遮罩。先恢复控制器，让新帧加载与绘制并行；
	// 不提前显示 HWND，也不等待动画帧，仍由各屏 painted 回报统一放行。
	if res.SessionID != "" {
		for _, ov := range a.screenCap.Overlays() {
			if st := a.winReg.Get(ov.Name); ov.Booted && st != nil && st.Startup().Mode == windowreg.ModeCapture {
				resumeCachedWindowPaint(st.Window())
			}
		}
	}
	for _, m := range res.Create {
		if a.quitRequested.Load() || a.teardownDone.Load() || systemShuttingDown() {
			return
		}
		name := a.winReg.NextName(windowreg.ModeCapture)
		a.screenCap.Attach(name, m.Device, m)
		a.createWindow(windowSpec{Name: name, Mode: windowreg.ModeCapture})
	}
	if res.SessionID == "" {
		return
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
		// 以隐藏方式启动到托盘时，系统可能把首次 Show 仍当作隐藏处理。
		// 确认本轮还在才补一次，否则按 Esc 取消的窗口会被重新拉起。
		if !st.Window().IsVisible() && a.screenCap.Active() && !a.quitRequested.Load() && !a.teardownDone.Load() {
			st.Window().Show()
		}
		if int32(ov.Monitor.Index) == cursor {
			focus = st
		}
	}
	// 全部显示完再聚焦光标所在屏的那一扇。Show 本身会激活窗口——循环里边显示边聚焦的话，
	// 后显示的遮罩会把前台抢走，键盘（Enter / Ctrl+C、工具键）落到没有选区的另一屏页面上。
	shown := time.Now().UnixMilli() - a.capture.started.Load()
	if focus != nil {
		focus.Window().Focus()
	}
	writeAppLog("info", "截图遮罩已显示：%d 扇，触发至显示 %dms，含聚焦 %dms", len(overlays), shown, time.Now().UnixMilli()-a.capture.started.Load())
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
	a.revealSharedTarget()
}

// ---- 发给 AI / 应用内打开（内存仓在引擎 share.go；这里只有选窗口、投事件、把窗口带到前面） ----

// captureShareTarget 挑接收图片的窗口：主窗口——AI 输入区与内容区标签页都只在那儿。
func (a *App) captureShareTarget() *windowState {
	if a.quitRequested.Load() || a.teardownDone.Load() {
		return nil
	}
	st := a.winReg.Primary()
	if st == nil || st.Window() == nil || st.Startup().Mode != windowModeMain {
		return nil
	}
	return st
}

// captureToAI 把一张截图交给主窗口的 AI 输入区：投一条定向事件，页面按 URL 到内存仓取图、
// 作为图片附件进输入区（不自动发送）。图字节不进事件——窗口事件要序列化，几 MB 的图不适合。
func (a *App) captureToAI(image screencap.SharedImage, _ []byte) error {
	st := a.captureShareTarget()
	if st == nil {
		return screencap.ErrNoWindow
	}
	// 事件名写字面量：前端 event-contract-guard 按字面量抽取 Go 侧发射点。
	emitWindowEventTo(st.Window(), "capture-to-ai", image)
	a.capture.shareFocus.Store(true)
	return nil
}

// captureOpenImage 把一张截图交给主窗口，以图片标签页打开。
func (a *App) captureOpenImage(image screencap.SharedImage, _ []byte) error {
	st := a.captureShareTarget()
	if st == nil {
		return screencap.ErrNoWindow
	}
	emitWindowEventTo(st.Window(), "capture-open-image", image)
	a.capture.shareFocus.Store(true)
	return nil
}

// revealSharedTarget 遮罩收起之后把刚收到截图的主窗口带到前面（发给 AI / 应用内打开时置的位）：
// 遮罩盖在最上层时主窗口抢不到前台，得等它先收起。窗口动作是 InvokeSync，另起 goroutine。
func (a *App) revealSharedTarget() {
	if !a.capture.shareFocus.CompareAndSwap(true, false) {
		return
	}
	st := a.captureShareTarget()
	if st == nil {
		return
	}
	go func() {
		w := st.Window()
		if w == nil || a.teardownDone.Load() {
			return
		}
		if !w.IsVisible() {
			a.restoreFromTray()
			return
		}
		if w.IsMinimised() {
			w.UnMinimise()
		}
		w.Show()
		w.Focus()
	}()
}

// stopCaptureIdle 取消空闲回收计时（新一轮截图开始时），并等在途的预热完成。
func (a *App) stopCaptureIdle() {
	a.capture.idleMu.Lock()
	defer a.capture.idleMu.Unlock()
	a.discardStalledOverlays()
	if a.capture.idle != nil {
		a.capture.idle.Stop()
		a.capture.idle = nil
	}
}

// 超时后重建整组遮罩，避免坏掉的 WebView 一直被复用。只在持有 idleMu 且没有会话时调用。
func (a *App) discardStalledOverlays() {
	if a.capture.stalled.Swap(false) {
		for _, ov := range a.screenCap.Overlays() {
			a.destroyCaptureWindow(ov.Name)
		}
	}
}

// armCaptureIdle 起空闲计时。已注册热键的用户保留空白窗口，避免隔几分钟又遇到冷启动。
func (a *App) armCaptureIdle() {
	a.capture.idleMu.Lock()
	defer a.capture.idleMu.Unlock()
	if a.capture.idle != nil {
		a.capture.idle.Stop()
	}
	a.capture.idle = time.AfterFunc(screencap.DefaultIdle, a.refreshCaptureStandby)
}

// refreshCaptureStandby 在核对热键、改绑和空闲回收时执行。只预建空白页，不触发截图。
// 与 stopCaptureIdle 串行：热键触发时先占 awaiting，后台等这批窗口登记完才 Begin。
func (a *App) refreshCaptureStandby() {
	a.capture.idleMu.Lock()
	defer a.capture.idleMu.Unlock()
	if a.screenCap == nil || a.capture.awaiting.Load() || !a.screenCap.Idle() ||
		a.quitRequested.Load() || a.teardownDone.Load() || systemShuttingDown() {
		return
	}
	a.discardStalledOverlays()
	plan, err := a.screenCap.StandbyPlan(a.captureHotkeyRegistered())
	if err != nil {
		writeAppLog("warn", "截图窗口预备失败，触发时重试：%v", err)
		return
	}
	if len(plan.Create)+len(plan.Destroy) > 0 {
		a.syncCaptureWindows(plan)
		writeAppLog("info", "截图待命：预建 %d 扇，释放 %d 扇", len(plan.Create), len(plan.Destroy))
	}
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

// ---- 钉在桌面（贴图窗；图像仓与路由在引擎 pins.go，这里只有窗口动作） ----

// pinCaptureImage 把一张贴图开成桌面上的置顶窗。先在隐藏状态下按物理像素摆到选区原位（图像在它
// 被截下的那块屏上 1:1；与遮罩同理走 SetPhysicalBounds），页面取到图并画好后报 ScreenCapturePinReady，
// 那时才显示（pinShown）。页面迟迟不来（渲染进程起不来）由看护计时关掉这扇窗——透明窗口看不见，
// 留着只是一扇拦鼠标的置顶窗。
func (a *App) pinCaptureImage(ctx context.Context, token string, pngData []byte, x, y, width, height int) error {
	if a.quitRequested.Load() || a.teardownDone.Load() {
		return errors.New("应用正在退出，没有钉到桌面")
	}
	name := a.winReg.NextName(windowreg.ModePin)
	win := a.createWindow(windowSpec{Name: name, Mode: windowreg.ModePin, PinImage: token})
	if win == nil {
		return errors.New("没能建立贴图窗")
	}
	a.screenCap.AttachPin(token, name)
	win.SetPhysicalBounds(application.Rect{X: x, Y: y, Width: width, Height: height})
	a.capture.pinMu.Lock()
	if a.capture.pins == nil {
		a.capture.pins = map[string]*time.Timer{}
	}
	a.capture.pins[name] = time.AfterFunc(pinShowWait, func() { a.closeUnreadyPin(name, win) })
	a.capture.pinMu.Unlock()
	return nil
}

// closeUnreadyPin 看护到点：页面还没报就绪（窗口没显示过）就关掉这扇贴图窗。
func (a *App) closeUnreadyPin(name string, win *application.WebviewWindow) {
	a.capture.pinMu.Lock()
	delete(a.capture.pins, name)
	a.capture.pinMu.Unlock()
	if win.IsVisible() {
		return
	}
	st := a.winReg.Get(name)
	if st == nil {
		return
	}
	writeAppLog("warn", "贴图窗 %s 未在 %v 内就绪，已关闭", name, pinShowWait)
	// 先摘登记再关窗：Close 的关窗钩子异步跑，这里不等它；钩子里那次 DetachPin 是幂等的。
	a.screenCap.DetachPin(name)
	st.MarkForceClose()
	closeWindow(win)
}

// pinShown 贴图页已把图画好：显示这扇窗、停掉看护计时。
func (a *App) pinShown(name string) {
	a.capture.pinMu.Lock()
	if timer := a.capture.pins[name]; timer != nil {
		timer.Stop()
		delete(a.capture.pins, name)
	}
	a.capture.pinMu.Unlock()
	st := a.winReg.Get(name)
	if st == nil || st.Window() == nil {
		return
	}
	if !st.Window().IsVisible() {
		st.Window().Show()
	}
	writeAppLog("info", "贴图窗已显示：%s", name)
}

// zoomPin 以光标为锚缩放一扇贴图窗（物理像素；倍率的收敛在 screencap.PinZoomed 里，可单测）。
func (a *App) zoomPin(name string, factor float64) error {
	if a.screenCap == nil {
		return screencap.ErrPinUnsupported
	}
	st := a.winReg.Get(name)
	if st == nil || st.Window() == nil {
		return fmt.Errorf("贴图窗 %s 不存在", name)
	}
	win := st.Window()
	bounds := win.PhysicalBounds()
	if bounds.Width < 1 || bounds.Height < 1 {
		return nil
	}
	cursorX, cursorY, ok := a.screenCap.Cursor()
	if !ok {
		// 取不到光标（很少见）：以窗口中心为锚，至少还能缩放。
		cursorX, cursorY = bounds.X+bounds.Width/2, bounds.Y+bounds.Height/2
	}
	next := screencap.PinZoomed(screencap.Rect{X: bounds.X, Y: bounds.Y, Width: bounds.Width, Height: bounds.Height}, cursorX, cursorY, factor)
	win.SetPhysicalBounds(application.Rect{X: next.X, Y: next.Y, Width: next.Width, Height: next.Height})
	return nil
}

// notifyCapture 截图失败时给一条系统通知：遮罩没出现，页内提示无从谈起。
func (a *App) notifyCapture(title, msg string) {
	if a.Notifier == nil {
		return
	}
	_ = a.Notifier.NotifySystemToast(title, msg, "", false)
}

// ---- 文字识别（结果仓在引擎 ocr.go；这里只有临时文件、按能力槽调后端、开结果窗与失败通知） ----

// ocrNoticeMax 是失败通知的文案上限：后端错误可能带着整段响应，通知条放不下。
const ocrNoticeMax = 200

// readToolsConfig 读 tools.json 给能力槽直调器。旧版本的配置文件（v1 / v2）里没有能力槽：
// 当作「什么都没配置」，不让一次截图的文字识别因为配置版本旧而报一堆看不懂的错。
func readToolsConfig() (toolconfig.Config, error) {
	cfg, err := toolconfig.Read(filepath.Join(appDataRoot(), "tools.json"))
	if errors.Is(err, toolconfig.ErrVersion) {
		return toolconfig.Default(), nil
	}
	return cfg, err
}

// mcpCapableTools 列出此刻可调的 MCP 工具（会触发来源的惰性启动），交给能力槽直调器对后端。
// 外部工具被全局禁用时直接报错：不然直调器会对着一张空清单空等十秒才报「不可用」。
func (a *App) mcpCapableTools() ([]capability.Tool, error) {
	snapshot := a.MCPSnapshot()
	if !snapshot.Enabled {
		return nil, errors.New("外部工具已被全局禁用（应用页面 → 外部工具）")
	}
	var out []capability.Tool
	for _, server := range snapshot.Servers {
		for _, tool := range server.Tools {
			out = append(out, capability.Tool{PublicName: tool.PublicName, Server: tool.Server, RawName: tool.RawName})
		}
	}
	return out, nil
}

// mcpCallTool 调一个 MCP 工具并把结果折成「文本或错误」。能力级的超时在直调器的 ctx 上：
// MCPCallTool 自己建 ctx、不继承调用方的，所以这里从 ctx 的截止时间反推出毫秒数交给它。
// MCPCallTool 把 0 当「沿用来源自己的超时」：截止时间已经过了必须直接报错，不能翻译成 0 去不限时地等。
func (a *App) mcpCallTool(ctx context.Context, publicName string, args json.RawMessage) (string, error) {
	if err := ctx.Err(); err != nil {
		return "", err
	}
	timeoutMs := 0
	if deadline, ok := ctx.Deadline(); ok {
		timeoutMs = max(1, int(time.Until(deadline)/time.Millisecond))
	}
	result, err := a.MCPCallTool(publicName, string(args), timeoutMs)
	if err != nil {
		return "", err
	}
	if result.IsError {
		text := strings.TrimSpace(result.Text)
		if text == "" {
			text = "MCP 工具调用失败：" + publicName
		}
		return "", errors.New(text)
	}
	return result.Text, nil
}

// ocrTempPattern 是文字识别临时截图的文件名形状（落在系统临时目录，与沙箱 / 插件等同款）；
// ocrTempStale 是「肯定是上次异常退出留下的」的门槛。
const (
	ocrTempPattern = "cadt-ocr-*.png"
	ocrTempStale   = time.Hour
)

// cleanupOCRTempStale 清掉残留在系统临时目录里的文字识别截图（截图里可能有隐私）。正常路径识别完就删，
// 这里兜的是进程崩溃 / 被强杀；只删修改时间早于门槛的——正在进行的识别用的是刚写的文件，删不到它。
func cleanupOCRTempStale() {
	matches, err := filepath.Glob(filepath.Join(os.TempDir(), ocrTempPattern))
	if err != nil {
		return
	}
	cutoff := time.Now().Add(-ocrTempStale)
	for _, path := range matches {
		if info, err := os.Stat(path); err != nil || info.ModTime().After(cutoff) {
			continue
		}
		// 尽力而为的清理：删不掉（被别的实例占着、权限不够）就留给下一次启动。
		_ = os.Remove(path)
	}
}

// captureOCR 把一张截图交给外部工具的 ocr 能力槽识别。OCR 后端的入参契约是本地文件路径（path）：
// 截图先落一个临时 PNG，识别完（无论成败）立刻删掉——截图里可能有隐私，不在磁盘上多留。
// prefer 是设置里选的后端名（空 = 槽里的第一个），由引擎从截图设置里读出来传进来。
func (a *App) captureOCR(ctx context.Context, prefer string, pngData []byte) (string, error) {
	if a.capability == nil {
		return "", screencap.ErrOCRUnsupported
	}
	file, err := os.CreateTemp("", ocrTempPattern)
	if err != nil {
		return "", fmt.Errorf("建立临时文件失败: %w", err)
	}
	path := file.Name()
	defer os.Remove(path)
	if _, err = file.Write(pngData); err != nil {
		_ = file.Close()
		return "", fmt.Errorf("写临时文件失败: %w", err)
	}
	if err = file.Close(); err != nil {
		return "", err
	}
	result, err := a.capability.RunBackend(ctx, "ocr", prefer, map[string]any{"path": path, "purpose": "text_recognition"})
	if err != nil {
		return "", err
	}
	return result.Text, nil
}

// captureOCRInfo 给出 OCR 后端的现状：可读名（「来源/工具」）决定工具条出不出「文字识别」并写明去向，
// 候选与选中的那家给设置页的下拉。外部工具被全局禁用时可读名为空——按钮不该出现，免得点了空等；
// 候选照列（那是外部工具页配好的，与总开关无关），设置页照常可选。
func (a *App) captureOCRInfo(prefer string) screencap.OCRInfo {
	if a.capability == nil {
		return screencap.OCRInfo{}
	}
	slot := a.capability.Slot("ocr", prefer)
	info := screencap.OCRInfo{Choice: slot.Choice, Backends: nil}
	for _, backend := range slot.Backends {
		info.Backends = append(info.Backends, screencap.OCRBackend{Name: backend.Name, Label: backend.Label})
	}
	if a.MCPSnapshot().Enabled {
		info.Label = slot.Label
	}
	return info
}

// captureOCRReady 识别出的文本已入仓：开一扇结果窗，页面按 token 经绑定取文本。
func (a *App) captureOCRReady(token string) {
	if a.quitRequested.Load() || a.teardownDone.Load() {
		return
	}
	name := a.winReg.NextName(windowreg.ModeOcr)
	if a.createWindow(windowSpec{Name: name, Mode: windowreg.ModeOcr, OcrToken: token}) == nil {
		writeAppLog("warn", "文字识别：没能建立结果窗")
	}
}

// captureOCRFailed 识别失败：遮罩已经收起，页内提示没人看得见，发一条系统通知。
func (a *App) captureOCRFailed(err error) {
	reason := "未知错误"
	if err != nil {
		reason = err.Error()
	}
	writeAppLog("warn", "文字识别失败：%s", reason)
	if runes := []rune(reason); len(runes) > ocrNoticeMax {
		reason = string(runes[:ocrNoticeMax]) + "…"
	}
	a.notifyCapture("文字识别失败", reason)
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
	if scope == "plugin-export" {
		return a.openMemoPluginExportCompatibility(ctx, workspace)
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

// Plugin export stays in a real editor, where the normal plugin registry is
// initialized. Never load all plugins in a memo renderer, or pass note data
// or arbitrary destinations from that renderer to another window.
func (a *App) openMemoPluginExportCompatibility(ctx context.Context, rendererPath string) error {
	source := callerWindow(ctx)
	if rendererPath != "" || source == nil || !windowreg.UseStandaloneMemoEntry() {
		return fmt.Errorf("插件导出只接受当前独立便签的作用域")
	}
	from := a.winReg.Get(source.Name())
	if from == nil || from.Window() != source || from.ForceClosed() || from.Startup().Mode != windowModeMemo {
		return fmt.Errorf("无可验证的来源便签")
	}
	start := from.Startup()
	root := ""
	switch start.MemoScope {
	case "workspace":
		root = start.Workspace
		if root == "" {
			return fmt.Errorf("便签工作区不可用")
		}
	case "global":
	default:
		return fmt.Errorf("便签作用域不可用")
	}
	payload, err := json.Marshal(map[string]string{"intent": "plugin-export", "scope": start.MemoScope, "workspace": root})
	if err != nil {
		return err
	}
	locator := "@memo-plugin-export:" + string(payload)
	matches := func(st *windowState) bool {
		return st != nil && st.Window() != nil && !st.ForceClosed() && st.Startup().Mode == windowModeMain &&
			a.winReg.Get(st.Name()) == st && (root == "" || pathKeyForCompare(st.Workspace()) == pathKeyForCompare(root))
	}
	deliver := func(st *windowState) {
		st.QueueMemoPluginExportLocator(locator)
		emitWindowEventTo(st.Window(), "app-open-memo", map[string]string{"intent": "pull-plugin-export"})
		activateWindow(st.Window())
	}
	for _, st := range a.winReg.List() {
		if matches(st) {
			deliver(st)
			return nil // dispatch only; there is no success notice or window dismissal in the sender
		}
	}
	// The registry's initial Workspace metadata is not a startup open target.
	// An editor booting from a lone memo must restore the same workspace, using
	// the existing directory-open path and validation before any window starts.
	var targets []launchargs.OpenTarget
	if root != "" {
		dir, err := validateWindowDir(root)
		if err != nil {
			return err
		}
		targets = []launchargs.OpenTarget{{Path: dir}}
	}
	name := from.Name() + "-plugin-export"
	var pending, already *windowState
	if !a.gracefulQuit.MemoClose.AdmitWriter(func() {
		if a.quitRequested.Load() || a.teardownDone.Load() || a.settingsSaveReview.Active() ||
			a.winReg.Get(from.Name()) != from || from.ForceClosed() {
			return
		}
		if st := a.winReg.Get(name); st != nil {
			already = st
			return
		}
		pending = a.winReg.AddMemoWriter(windowSpec{
			Name: name, Mode: windowModeMain, Workspace: root, Targets: targets, Origin: from.Name(),
		})
		pending.QueueMemoPluginExportLocator(locator)
	}) || (pending == nil && already == nil) {
		return fmt.Errorf("便签正在关窗或退出，请稍后重试")
	}
	if pending != nil {
		a.createRegisteredWindow(pending)
		return nil
	}
	if matches(already) {
		deliver(already)
		return nil
	}
	return fmt.Errorf("兼容编辑窗正在加载或工作区已改变，请重试")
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
