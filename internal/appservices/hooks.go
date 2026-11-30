package appservices

// hooks.go：引擎依赖（宿主注入）与它们的包内唯一出口。
//
// 依赖一律走构造函数 Deps（2026-12-01 deps 契约）：同一进程里两个 Registry
// （测试、未来的多实例）各自持有自己的日志出口，互不干扰。

// Deps 是宿主注入的引擎依赖。
type Deps struct {
	// Logf 诊断日志（根 host.go 的 writeAppLog）；为空表示不记日志。
	Logf func(level, format string, args ...any)
}

func (r *Registry) logf(level, format string, args ...any) {
	if r.deps.Logf != nil {
		r.deps.Logf(level, format, args...)
	}
}
