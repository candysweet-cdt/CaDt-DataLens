// Package notify 系统通知（Windows Toast + 任务栏提醒）。
package notify

// Deps 是宿主注入的引擎依赖（2026-12-01 deps 契约）。
type Deps struct {
	// Logf 诊断日志（根壳注入 writeAppLog）。
	Logf func(level, format string, args ...any)
	// IconID 是 exe 内嵌图标组编号（根 platform_windows.go 的 appIconID）。
	IconID uintptr
	// OnToastActivation 在用户点击本应用的系统通知时被调用（Windows COM 激活回调，
	// payload 是发通知时随 NotifySystemToast 传入的激活参数原文，如 "ai-session=<id>"）。
	// 宿主负责把窗口拉回前台并分发给前端。
	OnToastActivation func(payload string)
}

func (d Deps) logf(level, format string, args ...any) {
	if d.Logf != nil {
		d.Logf(level, format, args...)
	}
}

// Notifier 通知引擎（无状态，deps 随实例或 Prepare 参数注入）。
type Notifier struct {
	deps Deps
}

// NewNotifier 构造通知引擎。
func NewNotifier(deps Deps) *Notifier { return &Notifier{deps: deps} }

func (nt *Notifier) logf(level, format string, args ...any) { nt.deps.logf(level, format, args...) }
