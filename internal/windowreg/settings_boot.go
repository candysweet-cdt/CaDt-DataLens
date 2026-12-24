package windowreg

// settingsBootRoute 默认使用 /settings.html（完整主入口的设置窗模式：与主窗口同一套真实设置页、
// AI 面板设置域与全部弹层，不简化任何功能），不改变绑定、持久化与运行期设置。
// 构建时可显式传入 -X datalens/internal/windowreg.settingsBootRoute=standalone 选择轻量候选入口。
var settingsBootRoute = "legacy"

// UseStandaloneSettingsEntry 决定 ModeSettings 是否装配独立设置入口。
func UseStandaloneSettingsEntry() bool { return settingsBootRoute == "standalone" }

// SettingsBootURL 返回设置窗入口页；仅显式 standalone 走轻量独立入口，其余（含未知值）
// 走 /settings.html（与主窗口完全一致的设置界面）。
func SettingsBootURL() string {
	if UseStandaloneSettingsEntry() {
		return "/settings-standalone.html"
	}
	return "/settings.html"
}
