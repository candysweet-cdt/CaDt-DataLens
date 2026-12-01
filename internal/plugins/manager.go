package plugins

// Manager 插件与插件市场引擎。目录模式、禁用列表与市场数据源经 Deps.Config 注入，
// 日志与批量变更通知也随 Deps 走（2026-12-01 deps 契约，不再有包级钩子）。
type Manager struct {
	deps Deps
}

// NewManager 构造引擎。Deps 的三项都可为空，见 Deps 注释。
func NewManager(deps Deps) *Manager { return &Manager{deps: deps} }
