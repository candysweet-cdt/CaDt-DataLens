// Package hotkeys 管理进程级全局快捷键：动作表、配置归一、注册状态机与设置视图。
//
// 纯引擎：不 import Wails / 根包；系统热键注册、配置读写、动作回调与变更通知都经 New(Deps) 注入。
// 绑定面是 *Service（只放前端要调的四个方法），状态机与注册编排在 *Manager（根壳另持一份）。
package hotkeys

import (
	"strings"

	"datalens/internal/keyaccel"
)

// 动作 id（与前端行 data-action、config.json globalHotkeys.bindings 的键一一对应）。
const (
	ActionMainWindow = "mainWindow"
	ActionAIFloat    = "aiFloat"
	ActionTerminal   = "terminal"
	ActionDebug      = "debug"
	ActionCapture    = "capture"
)

// Action 描述一个可绑定全局快捷键的动作。
type Action struct {
	ID           string
	Label        string
	Desc         string
	DefaultAccel string
}

// AllActions 返回动作表。顺序即设置页展示顺序，也决定两个动作绑定同一组合键时谁先被注册
// （后者标冲突、不注册）。
func AllActions() []Action {
	return []Action{
		{ID: ActionMainWindow, Label: "显示 / 隐藏主窗口", Desc: "没有主窗口时打开一个主窗口，已隐藏或最小化时恢复", DefaultAccel: "Ctrl+Alt+W"},
		{ID: ActionAIFloat, Label: "AI 浮窗", Desc: "打开或聚焦 AI 浮窗", DefaultAccel: "Ctrl+Alt+A"},
		{ID: ActionTerminal, Label: "主窗口终端面板", Desc: "把主窗口置前并打开终端面板", DefaultAccel: "Ctrl+Alt+T"},
		{ID: ActionDebug, Label: "调试控制台", Desc: "打开调试控制台窗口", DefaultAccel: "Ctrl+Alt+D"},
		{ID: ActionCapture, Label: "屏幕截图", Desc: "冻结屏幕并框选截图", DefaultAccel: "Ctrl+Alt+X"},
	}
}

// Settings 是全局快捷键配置的原始形状（持久化由宿主负责）：
//   - Enabled 是全局总开关；
//   - Bindings 里缺某个动作 = 用默认键；显式的空串 = 用户清除了该动作的快捷键；
//   - 其余值按 keyaccel 归一；不合法的值回落默认键。
type Settings struct {
	Enabled  bool
	Bindings map[string]string
}

// View 是设置页渲染用的快照。
type HotkeyView struct {
	Enabled   bool         `json:"enabled"`
	Supported bool         `json:"supported"`
	Items     []HotkeyItem `json:"items"`
}

// HotkeyItem 是一个动作在当前配置与系统注册表里的状态。
// Error 非空 = 需要黄色警告图标（已被其他程序占用 / 与其它动作重复）。
type HotkeyItem struct {
	ID           string `json:"id"`
	Label        string `json:"label"`
	Desc         string `json:"desc,omitempty"`
	DefaultAccel string `json:"defaultAccel"`
	Accel        string `json:"accel"`
	Registered   bool   `json:"registered"`
	Error        string `json:"error,omitempty"`
}

// Failure 是 Verify 发现的未注册项（启动后核对用）。
type Failure struct {
	ID     string
	Label  string
	Accel  string
	Reason string
}

// ActionByID 查动作表。
func ActionByID(id string) (Action, bool) {
	for _, action := range AllActions() {
		if action.ID == id {
			return action, true
		}
	}
	return Action{}, false
}

func actionLabel(id string) string {
	if action, ok := ActionByID(id); ok {
		return action.Label
	}
	return id
}

// DefaultAccel 返回动作的默认加速器；未知动作返回空串。
func DefaultAccel(id string) string {
	if action, ok := ActionByID(id); ok {
		return action.DefaultAccel
	}
	return ""
}

// NormalizeAccel 归一加速器写法（不合法的形态返回空串）。
func NormalizeAccel(accel string) string {
	return keyaccel.Normalize(accel)
}

func cloneSettings(s Settings) Settings {
	out := Settings{Enabled: s.Enabled}
	if s.Bindings != nil {
		out.Bindings = make(map[string]string, len(s.Bindings))
		for k, v := range s.Bindings {
			out.Bindings[k] = v
		}
	}
	return out
}

// resolve 把原始配置解成「每个动作的有效快捷键」表（空串 = 未绑定）。
// available 为 nil 时不做平台过滤；否则对返回 false 的动作直接给空串——
// 与「用户显式清除」同形：不注册、视图里 accel 为空。
func resolve(settings Settings, available func(actionID string) bool) map[string]string {
	out := make(map[string]string, len(AllActions()))
	for _, action := range AllActions() {
		if available != nil && !available(action.ID) {
			out[action.ID] = ""
			continue
		}
		raw, ok := settings.Bindings[action.ID]
		if !ok {
			out[action.ID] = action.DefaultAccel
			continue
		}
		raw = strings.TrimSpace(raw)
		if raw == "" {
			out[action.ID] = ""
			continue
		}
		if normalized := keyaccel.Normalize(raw); normalized != "" {
			out[action.ID] = normalized
		} else {
			out[action.ID] = action.DefaultAccel
		}
	}
	return out
}

// Binding 返回某动作在配置下的有效快捷键（未知动作与未绑定返回空串）。
// 不按平台过滤（不知道当前平台）；需要平台门时由 Manager 的视图 / 注册路径处理。
func Binding(settings Settings, actionID string) string {
	if _, ok := ActionByID(actionID); !ok {
		return ""
	}
	return resolve(settings, nil)[actionID]
}
