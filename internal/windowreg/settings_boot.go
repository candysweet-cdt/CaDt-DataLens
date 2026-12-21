package windowreg

// settingsBootRoute 控制设置窗独立入口是否启用；默认保持旧路由，只有显式
// -X datalens/internal/windowreg.settingsBootRoute=standalone 的隔离实验构建才切入
// /settings-standalone.html，不改变绑定、持久化与运行期设置。
var settingsBootRoute = "legacy"

// UseStandaloneSettingsEntry 决定 ModeSettings 是否装配独立设置入口。
func UseStandaloneSettingsEntry() bool { return settingsBootRoute == "standalone" }

// SettingsBootURL 返回设置窗入口页；仅显式 standalone 走独立入口，其余（含未知值）
// 回退旧入口 /settings.html。
func SettingsBootURL() string {
	if UseStandaloneSettingsEntry() {
		return "/settings-standalone.html"
	}
	return "/settings.html"
}
