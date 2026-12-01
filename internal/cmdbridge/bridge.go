// Package cmdbridge 进程桥：为插件命令、git 浅集成与 AI 终端工具提供受控的命令执行。
// 信任模型与插件一致：页面 JS（含插件）可以启动本机进程，只安装可信来源的插件。
package cmdbridge

// Deps 是宿主注入的引擎依赖（2026-12-01 deps 契约）。
type Deps struct {
	// Emit 前端事件推送（根壳注入按窗口路由的 cmd-* 事件出口）。
	Emit func(event string, data any)
}

// Bridge 进程桥。事件经 Deps.Emit 注入，进程注册与取消走 internal/procctl。
type Bridge struct {
	deps Deps
}

// NewBridge 构造进程桥。
func NewBridge(deps Deps) *Bridge { return &Bridge{deps: deps} }

func (b *Bridge) emit(event string, data any) {
	if b.deps.Emit != nil {
		b.deps.Emit(event, data)
	}
}
