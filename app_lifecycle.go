package main

// app_lifecycle.go：应用级服务的启停契约（一张表管两头）。
//
// 此前启动在 ensureAIServices（一个包级 sync.Once），收口在 teardownAppServices（手工五行），
// 两边各写各的：新增一个服务很容易只登记一头——起了不收，或者收了没起。
// 现在只剩一张表：声明顺序即启动顺序，收口按逆序执行；app_lifecycle_test.go
// 断言每项都有 name/start/stop 且不重名，漏一半会直接红。
//
// 表里只放「主窗口域」的服务：浮窗/调试台/终端窗首启时不起，之后开出的第一个
// 主窗口经 startAppServices 惰性补齐（v3 单进程多窗口，窗口形态可动态变化，
// 一次性门控会漏掉后续主窗口）。

import (
	"errors"

	"datalens/internal/mcp"
	"datalens/internal/orchestration"
	"datalens/internal/peerchat"
	"datalens/internal/steward"
	"datalens/internal/usagestats"
)

// appService 是一个可启停的应用级服务。start 返回 error 只记日志不中断后面的服务
// （一个服务起不来不该拦住其他服务）；stop 必须幂等，且不能抛错——收口阶段
// 吞掉错误比留下一个半关的子进程更糟，所以 stop 内部自己记日志。
type appService struct {
	name  string
	start func() error
	stop  func()
}

// appServiceTable 是应用级服务的唯一登记处。新增服务只改这里。
func (a *App) appServiceTable() []appService {
	return []appService{
		{
			// 多会话编排：加载磁盘真源并做冷启动恢复，随后 supervisor/auditor 各自起循环。
			// 引擎随 App 实例走（不再有包级 Default），启停经包级函数避免新增 Wails 绑定。
			name:  "orchestration",
			start: func() error { return orchestration.StartService(a.orchestrationService) },
			stop:  func() { orchestration.StopService(a.orchestrationService) },
		},
		{
			// AI 定时任务调度器：主窗口与 AI 悬浮窗各自扫描，执行去重由前端裁决。
			// 启停分离：Shutdown 停 ticker 并等 goroutine 退出；CloseForWipe 只放库，
			// 留给「存储与清理」删 ai-schedule.db——两者语义不同，不能互换。
			name: "ai-schedule",
			start: func() error {
				if a.scheduler == nil {
					return errors.New("AI 定时任务调度器未初始化")
				}
				return a.scheduler.Start()
			},
			stop: func() {
				if a.scheduler != nil {
					a.scheduler.Shutdown()
				}
			},
		},
		{
			name:  "steward",
			start: func() error { return steward.Start(a.stewardService) },
			stop:  func() { steward.Stop(a.stewardService) },
		},
		{
			// 插件后台服务：启动已声明且 autoStart 的服务（声明由前端加载插件后 Sync 推送；
			// 此处对空注册表无害，保留以覆盖未来持久化声明的场景）。
			name:  "plugin-services",
			start: func() error { a.AppServices.StartAll(); return nil },
			stop:  a.AppServices.StopAll,
		},
		{
			// 独立试用库按需懒加载，退出时释放生成任务与 SQLite 连接。
			name:  "peerchat",
			start: func() error { return nil },
			stop:  func() { peerchat.Close(a.Hub) },
		},
		{
			// 使用统计：打开派生库并做一次增量扫描（浮窗/调试台/终端窗不拉）。
			name:  "usage-stats",
			start: usagestats.Start,
			stop:  usagestats.Close,
		},
		{
			// MCP 客户端：拉子进程。损坏的 tools.json 不阻塞启动，由 start 返回 error 记日志。
			name: "mcp",
			start: func() error {
				return mcp.InitClient(a.Client, func(event string, payload any) {
					emitAppEvent(event, payload)
				})
			},
			stop: a.mcpCloseAll,
		},
	}
}

// startAppServices 幂等启动全部应用级服务：首个主窗口出现时调用一次，
// 之后重复调用（每开一个主窗口都会走）只是空转。
func (a *App) startAppServices() {
	if a.servicesStarted.Swap(true) {
		return
	}
	for _, svc := range a.appServiceTable() {
		if err := svc.start(); err != nil {
			writeAppLog("warn", "应用服务 %s 启动失败：%v", svc.name, err)
		}
	}
}

// stopAppServices 按启动的逆序收口。停止顺序有意义：MCP 子进程要先关（否则插件
// 后台服务停掉时它可能还在往 stdout 写），编排引擎最后停（它依赖会话目录与快照）。
func (a *App) stopAppServices() {
	if !a.servicesStarted.CompareAndSwap(true, false) {
		return
	}
	table := a.appServiceTable()
	// 逆序：与启动严格相反，保证「后起的先停」。
	for i := len(table) - 1; i >= 0; i-- {
		table[i].stop()
	}
}
