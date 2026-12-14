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
				e.worker.reset()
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
