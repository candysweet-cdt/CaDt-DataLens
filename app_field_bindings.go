package main

// app_field_bindings.go：包装 App 已嵌入字段的绑定壳与生命周期接线。
//
// 由两个同族文件合并而来：
//   - appservices_app.go：插件后台服务（a.AppServices = *appservices.Registry）
//   - resource_watch_app.go：工作区/资源监听（a.Watcher = *watch.Watcher）
//
// 共同点：绑定方法都只是转发到 App 的嵌入字段，不新增独立引擎；因此不服务化
// （再套一层 Service 会把 Registry/Watcher 的 Start/Stop/Sync 提升成前端可调绑定，
// 正是 Scheduler.Start、Manager.EnsureDir 那类事故）。合并在一个文件里只是让
// 「包装 App 字段」这一类壳有明确归属，职责仍是两节分开的。

import (
	"context"
	"strings"

	"datalens/internal/appdata"
	"datalens/internal/appservices"
	"datalens/internal/memo"
	"datalens/internal/watch"
)

// wireResourceWatch 接资源目录监听：ai-session 变更异步标脏派生索引
// （MarkDirty 走 SQLite，回调必须快，所以丢 goroutine）。
//
// 标脏打到 App 持有的索引实例上，包级 init 里拿不到 a.sessionIndex，因此接线放在这里。
func (a *App) wireResourceWatch() {
	a.resources.OnEvent = func(kind, key string, paths []string, overflow bool) {
		if kind != "ai-session" {
			return
		}
		if overflow || len(paths) == 0 {
			go a.sessionIndex.MarkDirty(key)
			return
		}
		for _, path := range paths {
			norm := strings.ToLower(strings.ReplaceAll(path, "\\", "/"))
			if strings.HasSuffix(norm, "session.v1.jsonl") || strings.HasSuffix(norm, "meta.json") {
				go a.sessionIndex.MarkDirty(key)
				return
			}
		}
	}
}

// ==================== 插件后台服务（原 appservices_app.go）====================
// 引擎只负责声明服务的启停/健康/日志，声明本身由前端插件在加载完成后 Sync 推送。

// AppServiceSync 推送调用方窗口的插件服务声明：生效集合是所有窗口声明的并集，
// 因此第二个窗口的插件加载不会停掉第一个窗口在用的服务。插件每次 loadPlugins 后调用。
func (a *App) AppServiceSync(ctx context.Context, specs []appservices.Spec) error {
	return a.AppServices.Sync(watchOwnerName(ctx), specs)
}

// AppServiceStart 手动启动一个服务。
func (a *App) AppServiceStart(id string) error {
	return a.AppServices.Start(id)
}

// AppServiceStop 手动停止一个服务。
func (a *App) AppServiceStop(id string) error {
	return a.AppServices.Stop(id)
}

// AppServiceStatus 查询单个服务状态。
func (a *App) AppServiceStatus(id string) (appservices.Status, error) {
	st, ok := a.AppServices.Status(id)
	if !ok {
		return appservices.Status{}, nil
	}
	return st, nil
}

// AppServiceList 列出所有服务的状态。
func (a *App) AppServiceList() []appservices.Status {
	return a.AppServices.List()
}

// AppServiceLogs 返回服务日志行。
func (a *App) AppServiceLogs(id string) []string {
	return a.AppServices.Logs(id)
}

// ==================== 资源/工作区监听（原 resource_watch_app.go）====================
// 监听本身在 internal/watch；这里只做四件事：按业务 id 解析目录、把 ai-session
// 的变更异步标脏派生索引、暴露 Wails 绑定（一律带 ctx——监听槽位按调用方窗口
// 键控，v3 多窗口下后开窗口不顶掉先开窗口）、窗口关闭时按归属摘除。

// watchOwnerName 绑定调用方窗口名（watch / memo 的归属键）。空串 = 兼容测试与
// 非绑定路径（引擎回落旧格式单例语义）。
func watchOwnerName(ctx context.Context) string {
	return callerWindowName(ctx)
}

// WatchWorkspace 监听调用方窗口的工作区根（v3 多窗口：槽位按窗口键控，后开窗口
// 不再顶掉先开窗口的 workspace-changed）。
func (a *App) WatchWorkspace(ctx context.Context, root string) error {
	return a.Watcher.WatchWorkspaceFor(watchOwnerName(ctx), root)
}

// UnwatchWorkspace 停掉调用方窗口的工作区监听。
func (a *App) UnwatchWorkspace(ctx context.Context) error {
	a.Watcher.UnwatchWorkspaceFor(watchOwnerName(ctx))
	return nil
}

// MemoWatch 监听一个便签作用域目录（按调用方窗口键控；工作区作用域已有
// workspace-changed，前端只需对全局作用域调用）。
func (a *App) MemoWatch(ctx context.Context, scope, workspace string) error {
	root, err := memo.RootPath(a.memoDeps, scope, workspace)
	if err != nil {
		return err
	}
	return a.resources.Watch(watchOwnerName(ctx), "memo", scope, root)
}

// MemoUnwatch 停止调用方窗口的便签目录监听。
func (a *App) MemoUnwatch(ctx context.Context, scope, workspace string) error {
	a.resources.Unwatch(watchOwnerName(ctx), "memo", scope)
	return nil
}

// AISessionWatch 监听当前打开的会话目录（按调用方窗口键控）；目录不存在（新会话）时返回错误，前端忽略。
func (a *App) AISessionWatch(ctx context.Context, id string) error {
	if a.sessionStore == nil {
		return appdata.ErrNoRoot
	}
	dir, err := a.sessionStore.SessionDir(id)
	if err != nil {
		return err
	}
	return a.resources.Watch(watchOwnerName(ctx), "ai-session", id, dir)
}

// AISessionUnwatch 停止调用方窗口的会话目录监听。
func (a *App) AISessionUnwatch(ctx context.Context, id string) error {
	a.resources.Unwatch(watchOwnerName(ctx), "ai-session", id)
	return nil
}

// ==================== wipe-guard 多根监听 ====================
// 同一根的监听由 internal/watch 按调用方窗口共享，沿用 workspace-changed 的 removed/present 分组。

// WatchWipeguardRoot 给调用方窗口追加一个 wipe-guard 监听根（多根并存）。
// 事件仍是 workspace-changed，前端按 payload.root 区分（root 是绝对路径原文）。
func (a *App) WatchWipeguardRoot(ctx context.Context, root string) error {
	return watch.WatchWipeguardRoot(a.Watcher, watchOwnerName(ctx), root)
}

// UnwatchWipeguardRoot 停掉调用方窗口对某个根的 wipe-guard 监听（只退自己那份）。
func (a *App) UnwatchWipeguardRoot(ctx context.Context, root string) error {
	watch.UnwatchWipeguardRoot(a.Watcher, watchOwnerName(ctx), root)
	return nil
}

// ==================== git 仓库根监听 ====================
// 工作区是仓库子目录时，窗口自己的 workspace-changed 看不到仓库根上的提交 / 切分支（gitdir 在
// 监听根之外）。前端拿到仓库根后登记这一槽；事件走独立的 git-changed，只供 git 状态刷新消费。

// WatchGitRoot 给调用方窗口登记 git 仓库根的监听（一窗一槽，重复调用换根；传空串 = 停掉）。
// 窗口的工作区监听恰好盯着同一个根时不重复开路；平台不支持目录监听时返回错误（调用方退回轮询）。
func (a *App) WatchGitRoot(ctx context.Context, root string) error {
	return watch.WatchGitRoot(a.Watcher, watchOwnerName(ctx), root)
}

// releaseWindowOwnedState 窗口关闭时摘掉该窗口名下的一切监听与租约（工作区监听
// 槽 / 资源监听 / memo 写权租约）。浏览器实例的回收单独走 BrowserCloseByOwner
// （见 window_factory.go 的 WindowClosing 钩子）。
func (a *App) releaseWindowOwnedState(owner string) {
	if owner == "" {
		return
	}
	a.Watcher.UnwatchWorkspaceFor(owner)
	// git 仓库根监听同属这个窗口：工作区槽一撤它会补开一路，紧接着在这里一并摘掉
	watch.UnwatchGitRoot(a.Watcher, owner)
	// 插件后台服务声明按窗口分槽：窗口没了就撤掉自己那份，别的窗口还在声明的继续跑。
	if err := a.AppServices.DropOwner(owner); err != nil {
		writeAppLog("warn", "窗口关闭撤销后台服务声明失败：%s（%v）", owner, err)
	}
	if n := watch.ReleaseWipeguardRoots(a.Watcher, owner); n > 0 {
		writeAppLog("info", "窗口关闭摘除 wipe-guard 多根监听：%s ×%d", owner, n)
	}
	if n := a.resources.UnwatchByOwner(owner); n > 0 {
		writeAppLog("info", "窗口关闭摘除资源监听：%s ×%d", owner, n)
	}
	if a.bridgeBox != nil {
		// 跨 harness 信箱按 owner 收敛：最后一个持监听的窗口关掉才真正停（§5.6）。
		if err := a.bridgeBox.SetEnabled(false, owner); err != nil {
			writeAppLog("warn", "窗口关闭停用跨 harness 信箱失败：%s（%v）", owner, err)
		}
	}
	memo.ReleaseLeaseByOwner(owner)
	// 回合租约：窗口带着运行中的回合关掉时释放，别的窗口可按交接协议接管
	if n := a.Service.AISessionLeaseReleaseByOwner(owner); n > 0 {
		writeAppLog("info", "窗口关闭释放回合租约：%s ×%d", owner, n)
	}
	// 群讨论租约：同批（multi-instance-sync P6 收尾）
	if n := a.GroupStore.GroupLeaseReleaseByOwner(owner); n > 0 {
		writeAppLog("info", "窗口关闭释放群讨论租约：%s ×%d", owner, n)
	}
}
