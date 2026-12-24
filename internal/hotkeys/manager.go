// hotkeys 的状态机：把配置应用到系统的全局快捷键注册表，并维护设置页要的视图。
package hotkeys

import (
	"fmt"
	"strings"
	"sync"
)

// Deps 是宿主注入的能力。必需项在 New 里 fail-fast；Handlers 必须覆盖动作表的每一项。
type Deps struct {
	// Logf 写应用日志（诊断）。
	Logf func(level, format string, args ...any)
	// Supported 报告当前平台 / 运行时是否支持全局快捷键。
	Supported func() bool
	// Load / Save 读写持久化配置。
	Load func() Settings
	Save func(Settings) error
	// Register / Unregister / IsRegistered 封装系统的全局快捷键管理器。
	// Register 在应用未启动时可能只是排队（不报冲突），Startup 后的 Verify 负责核对真实状态。
	Register     func(accel string, fn func()) error
	Unregister   func(accel string) error
	IsRegistered func(accel string) bool
	// Handlers 是各动作的触发回调（按动作 id）。
	Handlers map[string]func()
	// OnChange 在用户可见变更成功后调用（宿主可借此广播跨窗事件）。
	OnChange func(*HotkeyView)
	// ActionAvailable 报告某动作在当前平台是否可用；nil = 全部可用。
	// 不可用的动作不注册、视图里 accel 为空且 Error 标「当前平台不支持」、设键被拒
	// （沿用「显式空串 = 未绑定」的既有语义，不另加字段）。
	// 目前唯一受平台限制的动作是截图（非 Windows 没有 screencap 平台实现）。
	ActionAvailable func(actionID string) bool
}

// Manager 持有原始配置与注册状态；所有方法可从任意 goroutine 调用。
type Manager struct {
	mu         sync.Mutex
	deps       Deps
	settings   Settings
	registered map[string]string // 动作 id → 本引擎在系统里注册着的加速器
	problems   map[string]string // 动作 id → 最近一次注册失败 / 冲突原因
	verified   bool              // 启动后的延迟核对是否已经跑过
}

// Service 是绑定承载类型：只放前端确实要调的方法。
type Service struct{ engine *Manager }

// New 构造引擎与绑定面（同一个引擎实例的两个视角）。
func New(deps Deps) (*Service, *Manager) {
	required := map[string]bool{
		"Logf": deps.Logf != nil, "Supported": deps.Supported != nil, "Load": deps.Load != nil,
		"Save": deps.Save != nil, "Register": deps.Register != nil, "Unregister": deps.Unregister != nil,
		"IsRegistered": deps.IsRegistered != nil,
	}
	for name, ok := range required {
		if !ok {
			panic("hotkeys.New：缺少必需依赖 " + name)
		}
	}
	for _, action := range AllActions() {
		if deps.Handlers[action.ID] == nil {
			panic("hotkeys.New：缺少动作回调 " + action.ID)
		}
	}
	m := &Manager{
		deps:       deps,
		registered: map[string]string{},
		problems:   map[string]string{},
	}
	return &Service{engine: m}, m
}

func (m *Manager) logf(level, format string, args ...any) {
	m.deps.Logf(level, "hotkeys: "+format, args...)
}

// Startup 读取配置并把所有动作注册到系统（应用启动时调用一次）。
// 应用启动早期 Register 可能只是排队，真实冲突由宿主在稍后调用 Verify 核对。
func (m *Manager) Startup() {
	m.mu.Lock()
	m.settings = cloneSettings(m.deps.Load())
	m.verified = false
	m.applyLocked()
	m.mu.Unlock()
}

// applyLocked 把当前配置整体应用到系统：先注销全部已注册项，再按动作表顺序注册。
// 整体重注册而非增量：改键 / 交换两个动作的键 / 解除冲突都走同一条路径，不会留下
// 「旧键还挂在别的动作名下」的半更新状态。Wails 的注册表按加速器字符串索引，
// 同进程重复注册会直接报错，增量路径在换键时正是撞上这一点。
func (m *Manager) applyLocked() {
	for id, accel := range m.registered {
		if err := m.deps.Unregister(accel); err != nil {
			m.logf("warn", "注销全局热键 %s（%s）失败：%v", accel, id, err)
		}
	}
	m.registered = map[string]string{}
	m.problems = map[string]string{}
	if !m.deps.Supported() || !m.settings.Enabled {
		return
	}
	target := resolve(m.settings, m.deps.ActionAvailable)
	used := map[string]string{}
	for _, action := range AllActions() {
		accel := target[action.ID]
		if accel == "" {
			continue
		}
		if other, dup := used[accel]; dup {
			m.problems[action.ID] = "与「" + actionLabel(other) + "」的快捷键重复"
			continue
		}
		used[accel] = action.ID
		if err := m.deps.Register(accel, m.deps.Handlers[action.ID]); err != nil {
			m.problems[action.ID] = "已被其他程序占用"
			m.logf("warn", "全局热键注册失败 %s（%s）：%v", accel, action.Label, err)
			continue
		}
		m.registered[action.ID] = accel
		m.logf("info", "全局热键：%s → %s", accel, action.Label)
	}
}

func (m *Manager) viewLocked() *HotkeyView {
	supported := m.deps.Supported()
	enabled := m.settings.Enabled
	eff := resolve(m.settings, m.deps.ActionAvailable)
	items := make([]HotkeyItem, 0, len(AllActions()))
	for _, action := range AllActions() {
		item := HotkeyItem{
			ID: action.ID, Label: action.Label, Desc: action.Desc,
			DefaultAccel: action.DefaultAccel, Accel: eff[action.ID],
		}
		if m.deps.ActionAvailable != nil && !m.deps.ActionAvailable(action.ID) {
			// 平台不支持的动作：行仍显示（功能可见），但明确标出不可用——不要静默空串。
			item.Error = "当前平台不支持"
			items = append(items, item)
			continue
		}
		if supported && enabled && item.Accel != "" {
			// 只看本动作自己是否实际持有这个键：别人的重复项虽然同键同注册表，不能被算作生效。
			item.Registered = m.registered[action.ID] == item.Accel && m.deps.IsRegistered(item.Accel)
			if !item.Registered {
				switch {
				case m.problems[action.ID] != "":
					item.Error = m.problems[action.ID]
				case m.verified:
					item.Error = "未能在系统中注册（可能已被其他程序占用）"
				}
			}
		}
		items = append(items, item)
	}
	return &HotkeyView{Enabled: enabled, Supported: supported, Items: items}
}

// View 返回当前设置视图（实时查询系统注册表）。
func (m *Manager) View() *HotkeyView {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.viewLocked()
}

// Verify 在应用启动流程结束后核对每个应注册项的实时状态，返回仍未注册的项。
// 应用启动早期 Register 只把绑定排进队列，真正的系统登记在启动流程收尾才发生，
// 失败不会回传给 Startup——必须由宿主延迟调用这里才能发现「按键没反应」。
func (m *Manager) Verify() []Failure {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.verified = true
	if !m.deps.Supported() || !m.settings.Enabled {
		return nil
	}
	eff := resolve(m.settings, m.deps.ActionAvailable)
	used := map[string]string{}
	var failed []Failure
	for _, action := range AllActions() {
		accel := eff[action.ID]
		if accel == "" {
			continue
		}
		if other, dup := used[accel]; dup {
			if m.problems[action.ID] == "" {
				m.problems[action.ID] = "与「" + actionLabel(other) + "」的快捷键重复"
			}
			continue
		}
		used[accel] = action.ID
		if m.deps.IsRegistered(accel) {
			m.registered[action.ID] = accel
			delete(m.problems, action.ID)
			continue
		}
		delete(m.registered, action.ID)
		reason := m.problems[action.ID]
		if reason == "" {
			reason = "已被其他程序占用"
			m.problems[action.ID] = reason
		}
		failed = append(failed, Failure{ID: action.ID, Label: action.Label, Accel: accel, Reason: reason})
		m.logf("warn", "全局热键 %s（%s）未能注册：%s", accel, action.Label, reason)
	}
	return failed
}

// Registered 报告某动作此刻是否真的注册在系统上（截图设置回显用）。
func (m *Manager) Registered(actionID string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.deps.Supported() {
		return false
	}
	accel := m.registered[actionID]
	return accel != "" && m.deps.IsRegistered(accel)
}

func (m *Manager) notify(view *HotkeyView) {
	if m.deps.OnChange != nil {
		m.deps.OnChange(view)
	}
}

// mutate 串行执行一次配置变更：先落盘，成功后再整体重注册并返回最新视图。
func (m *Manager) mutate(change func(*Settings) error) (*HotkeyView, error) {
	m.mu.Lock()
	next := cloneSettings(m.settings)
	if err := change(&next); err != nil {
		m.mu.Unlock()
		return nil, err
	}
	if err := m.deps.Save(next); err != nil {
		m.mu.Unlock()
		return nil, fmt.Errorf("保存全局快捷键设置失败：%w", err)
	}
	m.settings = next
	m.applyLocked()
	view := m.viewLocked()
	m.mu.Unlock()
	m.notify(view)
	return view, nil
}

// SetEnabled 开关全局快捷键总开关。
func (m *Manager) SetEnabled(enabled bool) (*HotkeyView, error) {
	return m.mutate(func(next *Settings) error {
		next.Enabled = enabled
		return nil
	})
}

// SetBinding 设置某动作的快捷键；accel 为空串表示清除该动作的快捷键。
func (m *Manager) SetBinding(action, accel string) (*HotkeyView, error) {
	entry, ok := ActionByID(action)
	if !ok {
		return nil, fmt.Errorf("未知的全局快捷键动作：%q", action)
	}
	if m.deps.ActionAvailable != nil && !m.deps.ActionAvailable(action) {
		return nil, fmt.Errorf("当前平台不支持「%s」", entry.Label)
	}
	trimmed := strings.TrimSpace(accel)
	normalized := ""
	if trimmed != "" {
		normalized = NormalizeAccel(trimmed)
		if normalized == "" {
			return nil, fmt.Errorf("不支持该快捷键：请使用「修饰键 + 字母 / 数字 / F1–F24」或单独的 F 键")
		}
	}
	return m.mutate(func(next *Settings) error {
		if next.Bindings == nil {
			next.Bindings = map[string]string{}
		}
		if normalized != "" {
			// 与其它动作的「有效快捷键」比对：不可用的动作视为未绑定，不占键。
			eff := resolve(*next, m.deps.ActionAvailable)
			for _, other := range AllActions() {
				if other.ID == action {
					continue
				}
				if eff[other.ID] == normalized {
					return fmt.Errorf("与「%s」的快捷键重复", other.Label)
				}
			}
		}
		if normalized == entry.DefaultAccel {
			delete(next.Bindings, action)
		} else {
			next.Bindings[action] = normalized
		}
		return nil
	})
}

// Reset 恢复全部默认快捷键并打开总开关。
func (m *Manager) Reset() (*HotkeyView, error) {
	return m.mutate(func(next *Settings) error {
		next.Enabled = true
		next.Bindings = nil
		return nil
	})
}

// ---- 绑定面（Service：只放前端要调的方法）----

// GetGlobalHotkeys 返回全局快捷键设置视图。
func (s *Service) GetGlobalHotkeys() *HotkeyView {
	return s.engine.View()
}

// SetGlobalHotkeysEnabled 开关全局快捷键总开关，返回最新视图。
func (s *Service) SetGlobalHotkeysEnabled(enabled bool) (*HotkeyView, error) {
	return s.engine.SetEnabled(enabled)
}

// SetGlobalHotkey 设置某动作的快捷键（空串 = 清除），返回最新视图。
// 与其它动作重复或被系统占用时仍保存并返回带 Error 的视图（设置页显示警告）。
func (s *Service) SetGlobalHotkey(action string, accel string) (*HotkeyView, error) {
	return s.engine.SetBinding(action, accel)
}

// ResetGlobalHotkeys 恢复默认快捷键并启用，返回最新视图。
func (s *Service) ResetGlobalHotkeys() (*HotkeyView, error) {
	return s.engine.Reset()
}
