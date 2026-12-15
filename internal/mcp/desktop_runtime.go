// 内置桌面工具常驻注册表，子进程仅在控制期间按需启动。
// serial 串行化启停与计时器，不跨工具调用持锁。锁顺序始终是 serial → Manager.mu。
package mcp

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

const desktopIdleTimeout = 60 * time.Second
const desktopLeaseTimeout = 60 * time.Second

type desktopRuntime struct {
	serial          sync.Mutex
	owner           string
	overlay         *desktopOverlay
	hotkey          func() // 宿主级 Ctrl+Alt+F10 急停监听的停止函数；覆盖整个控制会话
	busy            int
	idle            *time.Timer
	generation      uint64
	lease           *time.Timer
	leaseGeneration uint64
	leaseUntil      time.Time
	secrets         []desktopSecret // 本次控制保管的凭据：只经管道下发，控制结束即清除
	secretOwner     string
	secretSerial    int
}

type desktopOverlay struct {
	close  func()
	handle func(string, int32, int32)
	// disabled 表示用户关掉了控制反馈层：宿主仍挂一个空反馈层，
	// 让 Worker 知道不必自己拉起本地叠层，截图暂停通知也能立即确认。
	disabled bool
}

func disabledDesktopOverlay() *desktopOverlay {
	return &desktopOverlay{
		close:    func() {},
		handle:   func(string, int32, int32) {},
		disabled: true,
	}
}

// desktopOverlayEnabled 读配置里的控制反馈层开关：缺省（nil）= 开启。
func (m *Manager) desktopOverlayEnabled() bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.config.DesktopOverlay == nil || *m.config.DesktopOverlay
}

// newDesktopOverlay 按偏好创建本次控制会话的反馈层；关闭时返回空反馈层占位。
// 宿主未提供 DesktopOverlay（如测试或平台桩）时保持 nil，与原行为一致。
func (m *Manager) newDesktopOverlay() (*desktopOverlay, error) {
	if m.deps.DesktopOverlay == nil {
		return nil, nil
	}
	if !m.desktopOverlayEnabled() {
		return disabledDesktopOverlay(), nil
	}
	return m.newEnabledDesktopOverlay()
}

func (m *Manager) newEnabledDesktopOverlay() (*desktopOverlay, error) {
	closeOverlay, handle, err := m.deps.DesktopOverlay()
	if err != nil {
		return nil, err
	}
	return &desktopOverlay{close: closeOverlay, handle: handle}, nil
}

// replaceDesktopOverlay 在控制会话进行中切换反馈层（调用方持有 worker.serial）。
func (m *Manager) replaceDesktopOverlay(e *mcpServerEntry, next *desktopOverlay) {
	old := e.worker.overlay
	e.worker.overlay = next
	m.mu.Lock()
	client := e.client
	m.mu.Unlock()
	if client != nil {
		if st, ok := client.transport.(*stdioTransport); ok {
			st.overlay.Store(next)
		}
	}
	if old != nil && old.close != nil {
		old.close()
	}
}

// syncDesktopOverlayPreference 让正在进行的控制会话立即跟随开关，不必等下次进入控制。
func (m *Manager) syncDesktopOverlayPreference() {
	want := m.desktopOverlayEnabled()
	if m.deps.DesktopOverlay == nil {
		return
	}
	m.mu.Lock()
	entries := make([]*mcpServerEntry, 0, len(m.servers))
	for _, e := range m.servers {
		if e.worker != nil {
			entries = append(entries, e)
		}
	}
	m.mu.Unlock()
	for _, e := range entries {
		w := e.worker
		w.serial.Lock()
		switch {
		case w.overlay == nil:
			// 没在控制中：下次进入控制时会按新偏好创建。
		case !want && !w.overlay.disabled:
			m.replaceDesktopOverlay(e, disabledDesktopOverlay())
		case want && w.overlay.disabled:
			ov, err := m.newEnabledDesktopOverlay()
			if err != nil {
				m.deps.logf("warn", "开启桌面控制反馈层失败：%v", err)
			} else {
				m.replaceDesktopOverlay(e, ov)
			}
		}
		w.serial.Unlock()
	}
}

func (w *desktopRuntime) endControl() {
	w.leaseGeneration++
	if w.lease != nil {
		w.lease.Stop()
		w.lease = nil
	}
	w.leaseUntil = time.Time{}
	w.owner = ""
	// 控制结束即忘掉凭据；仍在运行的 Worker 由调用方通知清空。
	w.secrets, w.secretOwner, w.secretSerial = nil, "", 0
	if w.hotkey != nil {
		stop := w.hotkey
		w.hotkey = nil
		stop()
	}
	if w.overlay != nil {
		w.overlay.close()
		w.overlay = nil
	}
}

// 控制权和 Worker 空闲计时独立。只有显式进入和持有本次标识的心跳可以续期。
// 调用方持有 serial；延迟到达的计时器不能关闭后一次进入的反馈层。
func (m *Manager) renewDesktopLease(e *mcpServerEntry, ttl time.Duration) {
	w := e.worker
	if w.lease != nil {
		w.lease.Stop()
	}
	w.leaseGeneration++
	gen := w.leaseGeneration
	w.leaseUntil = time.Now().Add(ttl)
	w.lease = time.AfterFunc(ttl, func() {
		w.serial.Lock()
		defer w.serial.Unlock()
		if gen == w.leaseGeneration {
			m.expireDesktopLease(e)
		}
	})
}

func (m *Manager) expireDesktopLease(e *mcpServerEntry) {
	w := e.worker
	if w.leaseUntil.IsZero() || time.Now().Before(w.leaseUntil) {
		return
	}
	w.endControl()
	// 先关闭宿主反馈，再中止尚未结束的输入。关闭失败由 retireDesktop 标为阻塞。
	_ = m.retireDesktop(e)
}

// MCPDesktopHeartbeat 只确认现有租约，绝不创建控制会话或唤醒 Worker。
func (c *Client) MCPDesktopHeartbeat(owner string) bool {
	m := c.manager()
	if m == nil || owner == "" {
		return false
	}
	m.mu.Lock()
	e := m.servers["windows"]
	m.mu.Unlock()
	if e == nil || e.worker == nil {
		return false
	}
	w := e.worker
	w.serial.Lock()
	defer w.serial.Unlock()
	m.expireDesktopLease(e)
	if w.owner != owner {
		return false
	}
	m.mu.Lock()
	ready := m.desktopReadyLocked(e, "")
	m.mu.Unlock()
	if !ready {
		w.endControl()
		return false
	}
	m.renewDesktopLease(e, desktopLeaseTimeout)
	return true
}

func (w *desktopRuntime) cancelIdle() {
	w.generation++
	if w.idle != nil {
		w.idle.Stop()
		w.idle = nil
	}
}

func (w *desktopRuntime) reset() {
	w.cancelIdle()
	w.endControl()
	w.busy = 0
}

func (m *Manager) desktopTools() ([]RemoteTool, error) {
	if m.deps.DesktopSchema == nil {
		return nil, errors.New("缺少内置桌面工具定义")
	}
	data, err := m.deps.DesktopSchema()
	if err != nil {
		return nil, err
	}
	var tools []RemoteTool
	if err = json.Unmarshal(data, &tools); err != nil {
		return nil, err
	}
	return tools, nil
}

func (m *Manager) publishDesktopLocked(e *mcpServerEntry) {
	tools, err := m.desktopTools()
	if err != nil || e.name != "windows" {
		m.clearToolsLocked(e)
		e.status.State = "failed"
		e.status.LastError = "内置桌面工具定义或服务器名称无效"
		return
	}
	catalog := make(map[string]RemoteTool, len(tools))
	for _, tool := range tools {
		catalog[tool.Name] = tool
	}
	m.rebuildGenerationLocked(e, catalog)
	if e.client == nil {
		e.status.State = "standby"
	}
}

// MCPDesktopWorker 是 app_control 的 desktop_worker 动作的绑定入口：
// action = status（默认）/ start（开启）/ stop（停止）/ restart（重启）。
func (c *Client) MCPDesktopWorker(action string) (DesktopWorkerInfo, error) {
	mgr := c.manager()
	if mgr == nil {
		return DesktopWorkerInfo{}, errors.New("MCP 客户端未启用")
	}
	return mgr.DesktopWorker(action)
}

// MCPDesktopControl 在前端通过会话授权与控制模式检查后调用。Python 退出仍重启以释放钩子。
func (c *Client) MCPDesktopControl(session string, active bool) error {
	m := c.manager()
	if m == nil {
		return errors.New("MCP 客户端未启用")
	}
	m.mu.Lock()
	e := m.servers["windows"]
	m.mu.Unlock()
	if e == nil {
		return errors.New("桌面控制未启用")
	}
	if !active {
		if e.worker == nil {
			if strings.HasPrefix(session, "go:") {
				return nil // 切换后的 Python 进程不属于旧控制轮次。
			}
			return m.RestartServer("windows")
		}
		return m.releaseDesktop(e, session, false)
	}
	if e.worker == nil {
		return errors.New("桌面执行器已切换，请重新进入控制模式")
	}
	_, err := m.acquireDesktop(e, session, "")
	return err
}

func (m *Manager) desktopReadyLocked(e *mcpServerEntry, tool string) bool {
	if !m.enabled || e.disposed || e.blocking || e.workerStopped || m.servers[e.name] != e || len(e.registry) == 0 {
		return false
	}
	return tool == "" || m.routes[tool].Server == e.name
}

// tool 为空表示进入控制模式。空闲回收保留会话归属，下一次合法调用可以唤醒。
func (m *Manager) acquireDesktop(e *mcpServerEntry, owner, tool string) (*mcpClient, error) {
	w := e.worker
	w.serial.Lock()
	defer w.serial.Unlock()
	if strings.TrimSpace(owner) == "" || len(owner) > 256 {
		return nil, errors.New("桌面 Worker 需要控制会话")
	}
	m.expireDesktopLease(e)
	if w.owner != "" && w.owner != owner {
		return nil, errors.New("其他会话正在控制桌面")
	}
	if tool != "" && w.owner == "" {
		return nil, errors.New("请先进入桌面控制模式")
	}
	// 凭据只属于保管它的那个会话。
	if w.secretOwner != owner {
		w.secrets, w.secretOwner, w.secretSerial = nil, "", 0
	}
	m.mu.Lock()
	ready := m.desktopReadyLocked(e, tool)
	client := e.client
	m.mu.Unlock()
	if !ready {
		return nil, errors.New("桌面工具不可用，请检查设置或手动重启")
	}
	// 换会话不得继承之前的截图编号、控件引用或搜索缓存。
	if client != nil && client.claimDesktop(owner) != nil {
		if err := m.retireDesktop(e); err != nil {
			return nil, err
		}
		client = nil
	}
	if client == nil {
		var err error
		client, err = m.startDesktop(e, owner, tool)
		if err != nil {
			if tool == "" {
				w.endControl()
			}
			return nil, err
		}
		// Worker 是刚启动的（或空闲回收后唤醒）：它内存里的凭据已随进程清空，这里重新下发一次。
		// 复用存活的 Worker 时不重发，免得每次调用都把明文再过一遍管道。
		if len(w.secrets) > 0 {
			m.pushDesktopSecrets(e, owner)
		}
	}
	if w.overlay == nil {
		overlay, err := m.newDesktopOverlay()
		if err != nil {
			return nil, errors.Join(err, m.retireDesktop(e))
		}
		w.overlay = overlay
	}
	if st, ok := client.transport.(*stdioTransport); ok {
		st.overlay.Store(w.overlay)
	}
	// 进入控制模式时安装宿主级急停热键监听：整个控制会话都生效（AI 思考、只读调用、
	// Worker 空闲回收期间均可按 Ctrl+Alt+F10 停止）；注册失败拒绝进入，不静默降级。
	if tool == "" && w.owner == "" && w.hotkey == nil && m.deps.DesktopHotkey != nil {
		stopHotkey, err := m.deps.DesktopHotkey(func() { m.emergencyStopDesktop(e) })
		if err != nil {
			w.endControl()
			_ = m.retireDesktop(e)
			return nil, fmt.Errorf("无法注册 Ctrl+Alt+F10 急停热键：%w", err)
		}
		w.hotkey = stopHotkey
	}
	w.owner = owner
	if tool == "" {
		m.renewDesktopLease(e, desktopLeaseTimeout)
	}
	w.cancelIdle()
	if tool != "" {
		w.busy++
	}
	m.armDesktop(e)
	return client, nil
}

func (m *Manager) startDesktop(e *mcpServerEntry, owner, tool string) (*mcpClient, error) {
	m.mu.Lock()
	cfg := e.cfg
	e.status.State = "connecting"
	m.emitStatusLocked()
	m.mu.Unlock()
	client := newMCPClient(e.name, cfg, m.deps)
	client.onLost = func(reason string) {
		go func() {
			e.worker.serial.Lock()
			defer e.worker.serial.Unlock()
			m.mu.Lock()
			current := e.client == client
			m.mu.Unlock()
			if current {
				if reason == desktopWorkerTimeoutReason {
					// Worker 自身超时退出：与宿主侧超时回收同口径——只收掉进程与 busy，
					// 保留控制归属/租约/反馈层与工具世代，下一次合法调用按需启动新 Worker。
					e.worker.cancelIdle()
					e.worker.busy = 0
				} else {
					e.worker.reset()
				}
			}
			m.onLost(e.name, client, reason)
		}()
	}
	err := client.connect(context.Background())
	if err == nil {
		err = client.claimDesktop(owner)
	}
	m.mu.Lock()
	if err == nil && !m.desktopReadyLocked(e, tool) {
		err = errors.New("启动期间桌面配置已改变")
	}
	if err != nil {
		m.mu.Unlock()
		cr := client.close()
		if st, ok := client.transport.(*stdioTransport); ok && st.stderrDone != nil {
			select {
			case <-st.stderrDone:
			case <-time.After(150 * time.Millisecond):
			}
			err = desktopStartupError(err, st.stderrLog.String())
		}
		m.mu.Lock()
		e.blocking = !cr.CloseConfirmed
		e.status.State = "failed"
		e.status.LastError = mcpRedactSecrets(cfg.Env, err.Error())
		m.emitStatusLocked()
		m.mu.Unlock()
		return nil, err
	}
	e.client = client
	e.status.State = "connected"
	e.status.LastError = ""
	m.emitStatusLocked()
	m.mu.Unlock()
	return client, nil
}

// 仅翻译受信任的启动诊断，不向界面转发任意 stderr。
func desktopStartupError(cause error, stderr string) error {
	switch {
	case strings.Contains(stderr, "desktop_worker_busy:"):
		return fmt.Errorf("当前 Windows 会话已有桌面执行器，请先退出其他控制任务或测试进程：%w", cause)
	case strings.Contains(stderr, "已有 Worker 或锁不可用"):
		return fmt.Errorf("桌面单例锁不可用，请检查当前会话和权限：%w", cause)
	case errors.Is(cause, context.DeadlineExceeded):
		return fmt.Errorf("桌面执行器启动超时：%w", cause)
	case errors.Is(cause, errConnClosed):
		return fmt.Errorf("桌面执行器在初始化期间意外退出：%w", cause)
	}
	return cause
}

func (m *Manager) armDesktop(e *mcpServerEntry) {
	w := e.worker
	if w.busy != 0 {
		return
	}
	w.cancelIdle()
	token := w.generation
	w.idle = time.AfterFunc(desktopIdleTimeout, func() { m.expireDesktop(e, token) })
}

func (m *Manager) expireDesktop(e *mcpServerEntry, token uint64) {
	w := e.worker
	w.serial.Lock()
	defer w.serial.Unlock()
	if token == w.generation && w.busy == 0 {
		_ = m.retireDesktop(e)
	}
}

func (m *Manager) finishDesktop(e *mcpServerEntry, client *mcpClient) {
	w := e.worker
	w.serial.Lock()
	defer w.serial.Unlock()
	m.mu.Lock()
	same := e.client == client
	m.mu.Unlock()
	if same {
		w.busy--
		m.armDesktop(e)
	}
}

// retireDesktopAfterTimeout：桌面工具调用超时/取消后，传输层已主动断开并终止 Worker
// （释放按住的键）。这里按「空闲回收」而不是「异常掉线」收尾：保留工具世代、控制归属
// 与反馈层，状态回到待机，下一次合法调用按需启动新的 Worker；不置 workerStopped。
func (m *Manager) retireDesktopAfterTimeout(e *mcpServerEntry, client *mcpClient) {
	w := e.worker
	w.serial.Lock()
	defer w.serial.Unlock()
	m.mu.Lock()
	if e.client != client {
		m.mu.Unlock()
		return
	}
	e.client = nil
	w.busy = 0
	w.cancelIdle()
	e.status.State = "standby"
	e.status.Reason = ""
	e.status.LastError = ""
	m.emitStatusLocked()
	m.mu.Unlock()
	if cr := client.close(); !cr.CloseConfirmed {
		m.deps.logf("warn", "桌面执行器超时回收后未确认进程退出：%s", cr.CleanupError)
	}
}

// emergencyStopDesktop：宿主级 Ctrl+Alt+F10 急停命中时调用（整个控制会话都有效）。
// 立即撤回控制（关反馈层/结束租约与凭据）、终止 Worker（stdin EOF 让忙碌中的 Worker 先
// 松开按住的按键再退出）、撤下桌面工具并停在 desktop-worker-stopped；之后需显式重启，
// 与 Worker 自己按到急停键时的安全语义一致。幂等：已收尾时直接返回。
func (m *Manager) emergencyStopDesktop(e *mcpServerEntry) {
	w := e.worker
	if w == nil {
		return
	}
	w.serial.Lock()
	defer w.serial.Unlock()
	m.mu.Lock()
	if e.disposed || m.servers[e.name] != e || w.owner == "" {
		m.mu.Unlock()
		return // 已收尾（正常退出 / onLost 已处理 / 配置切换）或不是控制中
	}
	client := e.client
	m.mu.Unlock()

	w.endControl()
	if client != nil {
		// Worker 的 stdin 扫描协程在 EOF 且 busy 时会走 stopWorker("host disconnected")，
		// 先 releaseHeld() 松开按键再退出；close() 负责等待确认，超时强制终止整棵树。
		if cr := client.close(); !cr.CloseConfirmed {
			m.deps.logf("warn", "急停后未确认桌面进程退出：%s", cr.CleanupError)
		}
	}
	w.busy = 0
	w.cancelIdle()

	m.mu.Lock()
	e.client = nil
	e.workerStopped = IsDesktopWorker(e.cfg)
	m.clearToolsLocked(e)
	e.setStatusLocked(func(s *mcpStatus) {
		s.State, s.Reason = "failed", "desktop-worker-stopped"
		s.LastError = "用户按 Ctrl+Alt+F10 紧急停止；请核对上次操作结果后显式重启"
	})
	m.emitStatusLocked()
	m.mu.Unlock()
}

// DesktopWorkerInfo 是内置桌面执行器的运行态快照（MCPDesktopWorker 的返回）。
type DesktopWorkerInfo struct {
	Action    string `json:"action"`
	State     string `json:"state"`
	Reason    string `json:"reason,omitempty"`
	ToolCount int    `json:"toolCount"`
	Running   bool   `json:"running"`
	Control   bool   `json:"control"`
	Stopped   bool   `json:"stopped,omitempty"`
	LastError string `json:"lastError,omitempty"`
}

// normalizeDesktopWorkerAction 把中英文动作名归一为 status / start / stop / restart。
// 空串视为 status；无法识别返回空串由调用方报错。
func normalizeDesktopWorkerAction(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "", "status", "state", "info", "状态", "查看":
		return "status"
	case "start", "on", "enable", "begin", "开启", "启动", "打开":
		return "start"
	case "stop", "off", "disable", "halt", "停止", "关闭":
		return "stop"
	case "restart", "reload", "reset", "重启":
		return "restart"
	}
	return ""
}

// DesktopWorker 操控内置桌面执行器（app_control 的 desktop_worker 动作）：
//   - status：只读快照（状态 / 工具数 / 是否运行 / 是否控制中 / 停止标记）；
//   - start（开启）：清除「执行器已停止」标记并重新发布桌面工具（未运行则待在待机，
//     下次进入控制模式或调用时按需启动）；
//   - stop（停止）：结束控制会话并终止现有 Worker 进程（保留工具与配置）；
//   - restart（重启）：结束控制会话并终止现有 Worker，清停止/失败状态并重新发布工具
//     （等同界面「重启执行器」）。
func (m *Manager) DesktopWorker(action string) (DesktopWorkerInfo, error) {
	op := normalizeDesktopWorkerAction(action)
	if op == "" {
		return DesktopWorkerInfo{}, fmt.Errorf("未知动作 %q；可用：status / start / stop / restart（状态 / 开启 / 停止 / 重启）", action)
	}
	m.mu.Lock()
	e := m.servers["windows"]
	enabled := m.enabled
	switch {
	case e == nil:
		m.mu.Unlock()
		return DesktopWorkerInfo{}, errors.New("桌面执行器未启用（windows 来源不在运行配置中）；请用户在 应用页面 → 外部工具 → 桌面操作 打开「启用桌面控制」")
	case e.worker == nil:
		m.mu.Unlock()
		return DesktopWorkerInfo{}, errors.New("当前 windows 来源不是内置桌面执行器，本动作无法操控；请用户在 应用页面 → 外部工具 处理")
	case e.disposed:
		m.mu.Unlock()
		return DesktopWorkerInfo{}, errors.New("桌面执行器配置正在切换，请稍后重试")
	case e.blocking:
		m.mu.Unlock()
		return DesktopWorkerInfo{}, errors.New("上次桌面执行器退出未确认（blocking），需要重启应用后再试")
	case !enabled:
		m.mu.Unlock()
		return DesktopWorkerInfo{}, errors.New("MCP 客户端总开关已关闭，请用户先启用")
	}
	m.mu.Unlock()

	switch op {
	case "start":
		if err := m.startDesktopWorker(e); err != nil {
			return DesktopWorkerInfo{}, err
		}
	case "stop":
		if err := m.stopDesktopWorker(e); err != nil {
			return DesktopWorkerInfo{}, err
		}
	case "restart":
		if err := m.RestartServer("windows"); err != nil {
			return DesktopWorkerInfo{}, err
		}
	}
	return m.desktopWorkerInfo(e, op), nil
}

// startDesktopWorker：执行器被急停/超时/失败标记停止时，清除停止标记并重新发布工具；
// 健康的运行中 Worker 不受影响。
func (m *Manager) startDesktopWorker(e *mcpServerEntry) error {
	m.mu.Lock()
	stopped := e.workerStopped
	needPublish := len(e.registry) == 0 || e.status.State == "failed"
	disabled := e.disposed || e.blocking || !m.enabled
	m.mu.Unlock()
	if stopped {
		return m.releaseDesktop(e, "", true)
	}
	if needPublish {
		if disabled {
			return errors.New("桌面执行器不可用")
		}
		m.mu.Lock()
		e.failedAttempts = 0
		m.publishDesktopLocked(e)
		m.emitToolsLocked()
		m.mu.Unlock()
	}
	return nil
}

// stopDesktopWorker：结束控制会话并终止 Worker 进程；不改 workerStopped，也不撤工具。
func (m *Manager) stopDesktopWorker(e *mcpServerEntry) error {
	w := e.worker
	w.serial.Lock()
	defer w.serial.Unlock()
	w.endControl()
	m.pushDesktopSecrets(e, "")
	if err := m.retireDesktop(e); err != nil {
		return err
	}
	m.mu.Lock()
	m.emitStatusLocked()
	m.mu.Unlock()
	return nil
}

func (m *Manager) desktopWorkerInfo(e *mcpServerEntry, action string) DesktopWorkerInfo {
	w := e.worker
	w.serial.Lock()
	m.mu.Lock()
	info := DesktopWorkerInfo{
		Action:    action,
		State:     e.status.State,
		Reason:    e.status.Reason,
		ToolCount: e.status.ToolCount,
		Running:   e.client != nil,
		Control:   w.owner != "",
		Stopped:   e.workerStopped,
		LastError: e.status.LastError,
	}
	m.mu.Unlock()
	w.serial.Unlock()
	return info
}

func (m *Manager) releaseDesktop(e *mcpServerEntry, owner string, restart bool) error {
	w := e.worker
	w.serial.Lock()
	defer w.serial.Unlock()
	if !restart && (owner == "" || w.owner != owner) {
		return nil
	}
	w.endControl()
	// 退出控制后 Worker 可能继续待机：让它清掉手里的凭据。
	m.pushDesktopSecrets(e, "")
	if restart || w.busy > 0 {
		if err := m.retireDesktop(e); err != nil {
			return err
		}
	}
	if restart {
		m.mu.Lock()
		defer m.mu.Unlock()
		if e.blocking || e.disposed || !m.enabled {
			return errors.New("桌面执行器不可用")
		}
		e.workerStopped = false
		m.publishDesktopLocked(e)
		m.emitToolsLocked()
	}
	return nil
}

func (m *Manager) retireDesktop(e *mcpServerEntry) error {
	w := e.worker
	w.cancelIdle()
	w.busy = 0
	m.mu.Lock()
	client := e.client
	e.client = nil
	m.mu.Unlock()
	if client == nil {
		return nil
	}
	cr := client.close()
	m.mu.Lock()
	defer m.mu.Unlock()
	if !cr.CloseConfirmed {
		w.endControl()
		e.blocking = true
		m.clearToolsLocked(e)
		e.status.State = "failed"
		e.status.LastError = "无法确认桌面进程退出，请重启应用"
		m.emitStatusLocked()
		return errors.New(e.status.LastError)
	}
	e.status.State = "standby"
	m.emitStatusLocked()
	return nil
}
