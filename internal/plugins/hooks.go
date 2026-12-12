package plugins

// hooks.go：宿主注入的能力，以及它们在本包内的唯一出口。
//
// 插件配置收敛成一个窄接口 ConfigStore：此前是六个各自独立的
// 读/存钩子（目录模式、禁用列表、市场数据源各一对），根壳要写六行注入，
// 新增一项配置还得再加两个钩子。现在本包只声明它真正关心的三个字段，
// 由根壳用一个 appconfig 适配器实现——引擎依然不 import 根配置包。

// Config 是插件域关心的配置切片（config.json 的投影，不是它的全量）。
type Config struct {
	// PluginsPathMode 插件目录模式："portable"（exe 同级）或 "appdata"。
	PluginsPathMode string
	// DisabledPlugins 被禁用的插件 id。
	DisabledPlugins []string
	// DataSource 市场数据源："gitee" 或 "github"。
	DataSource string
}

// ConfigStore 是配置读写口。Load 返回当前配置，Save 整份写回。
type ConfigStore interface {
	Load() Config
	Save(Config) error
}

// Deps 是宿主注入的引擎依赖。四个都可以为空：
//   - Logf 为空表示不记诊断日志；
//   - Config 为空表示「没有可读写的配置」，按默认值（portable + gitee）工作且不落盘；
//   - OnBulkMutate 为空表示不通知批量变更（工作区 watcher 会照常记账）；
//   - Emit 为空表示不推送安装进度（操作照常完成，只是前端收不到进度事件）。
type Deps struct {
	Logf func(level, format string, args ...any)
	// OnBulkMutate 应用自身对插件目录的整目录增删（更新替换 / 卸载）前后回调，
	// 返回的 done 在操作结束时调用。根壳注入 watch 的静默门（BeginQuiet/EndQuiet）：
	// 「删旧目录 → 复制新目录」在 watcher 看来是几十上百条删除事件，不声明就会被
	// 工作区破坏防护误判成大范围消失（插件更新误报实录）。
	OnBulkMutate func() (done func())
	Config       ConfigStore
	// Emit 推送 plugin-install-progress 事件（形状照 desktopmcp 的 mcp-desktop-install：
	// phase/stage/percent）。安装与更新都经它报进度，前端据此画进度条。
	Emit func(event string, data any)
}

func (pm *Manager) logf(level, format string, args ...any) {
	if pm.deps.Logf != nil {
		pm.deps.Logf(level, format, args...)
	}
}

// config 取当前配置；未注入 ConfigStore 时给默认值（与 appconfig.Default 同口径）。
func (pm *Manager) config() Config {
	if pm.deps.Config == nil {
		return Config{PluginsPathMode: "portable", DataSource: marketSourceGitee}
	}
	return pm.deps.Config.Load()
}

func (pm *Manager) saveConfig(c Config) error {
	if pm.deps.Config == nil {
		return nil
	}
	return pm.deps.Config.Save(c)
}

func (pm *Manager) currentPathMode() string {
	mode := pm.config().PluginsPathMode
	if mode != "appdata" {
		return "portable"
	}
	return mode
}

func (pm *Manager) disabledPluginList() []string {
	return pm.config().DisabledPlugins
}

// savePathMode 只改目录模式，其余字段按读到的现值回写（整份存盘不丢其他配置）。
func (pm *Manager) savePathMode(mode string) error {
	c := pm.config()
	c.PluginsPathMode = mode
	return pm.saveConfig(c)
}

func (pm *Manager) saveDisabledPlugins(ids []string) error {
	c := pm.config()
	c.DisabledPlugins = ids
	return pm.saveConfig(c)
}

func (pm *Manager) currentMarketSource() string {
	return normalizeMarketSource(pm.config().DataSource)
}

func (pm *Manager) saveMarketSource(source string) error {
	c := pm.config()
	c.DataSource = normalizeMarketSource(source)
	return pm.saveConfig(c)
}

// beginBulkMutate 打开静默门，返回收尾函数（钩子未注入时是空操作）。
func (pm *Manager) beginBulkMutate() func() {
	if pm.deps.OnBulkMutate == nil {
		return func() {}
	}
	if done := pm.deps.OnBulkMutate(); done != nil {
		return done
	}
	return func() {}
}
