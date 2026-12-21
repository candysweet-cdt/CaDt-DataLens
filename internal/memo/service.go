package memo

// service.go：Wails 绑定承载类型——App 匿名嵌入 *Service 后，这里的导出方法
// 自动进 *App 方法集，前端 FQN 仍是 main.App.<Method>（v3 的绑定面就是
// *App 的方法集，见 wails v3 pkg/application/bindings.go:236）。
//
// 纪律：本类型只放「确实要暴露给前端」的方法；包内其它辅助能力保持包级函数或
// 小写方法，否则会顺手变成前端可调绑定（历史上 Scheduler.Start 就这么漏出去的，
// 由根目录 app_bindings_guard_test.go 的基线守卫拦）。
//
// 方法名必须与迁移前根壳（原 memo_app.go）逐字一致，前端零改动。

import (
	"context"
	"strings"
)

// Service 是便签存储的绑定承载类型。
//
// 依赖经 New(Deps) 构造注入，不再是包级 `var deps` + SetDeps：包级注入单例是
// 「宿主漏注入 → 功能静默残废」的温床，而且 arch-policy 的钩子守卫只看得见**导出**
// 的包级变量，SetDeps 形态恰好隐身（全量审查实测）。
type Service struct {
	deps Deps
}

// New 构造便签服务。AppDataDir 缺失时只有全局作用域不可用（workspace 作用域照常），
// 所以这里不 panic：绑定层按作用域返回明确错误。
func New(d Deps) *Service { return &Service{deps: d} }

// MemoLoad 读一个作用域的 memo.json，返回信封 {"data":原文,"mtimeMs":N}。
func (s *Service) MemoLoad(scope, workspace string) (string, error) {
	return Load(s.deps, scope, workspace)
}

// MemoSave 整份原子写；baseMtimeMs 为 0 表示载入时还没有文件，>0 做 CAS。
// ctx 由 Wails 从真实调用窗口注入：失租或身份不符时拒绝写入并保留草稿。
func (s *Service) MemoSave(ctx context.Context, scope, workspace, doc string, baseMtimeMs int64) SaveResult {
	return (memoWriter{Deps: s.deps, caller: s.callerFor(ctx)}).save(scope, workspace, doc, baseMtimeMs)
}

// MemoSaveImage 贴图 data URL 落盘，返回相对引用路径 img/xxx.png。
func (s *Service) MemoSaveImage(ctx context.Context, scope, workspace, dataURL string) (string, error) {
	return (memoWriter{Deps: s.deps, caller: s.callerFor(ctx)}).saveImage(scope, workspace, dataURL)
}

// MemoLeaseAcquire 取便签写权（打开面板时调用，按调用方窗口归属）；busy 返回
// owner（另一窗口/进程在编辑），不报错。
func (s *Service) MemoLeaseAcquire(ctx context.Context, scope, workspace, label string) (LeaseStatus, error) {
	return acquireLease(s.deps, scope, workspace, label, s.callerFor(ctx))
}

// MemoLeaseRelease 释放调用方窗口的便签写权（关闭面板/切作用域/关窗时调用）。
func (s *Service) MemoLeaseRelease(ctx context.Context, scope, workspace string) error {
	return releaseLease(s.deps, scope, workspace, s.callerFor(ctx))
}

// MemoLeaseStatus 探测便签写权（只读横幅/定时接管用，不用于写决策）。
func (s *Service) MemoLeaseStatus(scope, workspace string) (LeaseStatus, error) {
	return LeaseStatusFor(s.deps, scope, workspace)
}

// ownerForCall 取注入的「调用方窗口名」；未注入（测试/无窗口）时返回空串，
// 与旧的单桶语义一致。
func (s *Service) ownerForCall(ctx context.Context) string {
	if s.deps.OwnerForCall == nil {
		return ""
	}
	return s.deps.OwnerForCall(ctx)
}

// callerFor 取绑定 ctx 派生的窗口名与窗口实例键；实例键缺失时退回窗口名，
// 与旧单桶/测试注入兼容，但前端参数永远不能提供或覆盖这里的身份。
func (s *Service) callerFor(ctx context.Context) leaseCaller {
	name := strings.TrimSpace(s.ownerForCall(ctx))
	key := name
	if s.deps.CallerKeyForCall != nil {
		if token := strings.TrimSpace(s.deps.CallerKeyForCall(ctx)); token != "" {
			key = token
		}
	}
	return leaseCaller{key: key, name: name}
}
