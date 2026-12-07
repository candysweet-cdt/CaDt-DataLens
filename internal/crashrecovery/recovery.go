// recovery.go：崩溃自愈的两阶段执行流程（2026-12 从根壳 crashrecovery_app.go 下沉）。
//
// 流程本身属引擎语义，归档 / 清理 / 日志是宿主能力——经 Deps 窄依赖注入，
// 本包不 import storage / applog，不新增引擎之间的跨域边（TestGoArchPolicy 基线不动）。
// 待清状态（本轮是否还有工作区段）与工作区去重状态随实例走，由宿主（App）持有，
// 不再挂根包全局。
//
// 分两段执行（app 段此刻工作区根还不知道，工作区段等登记）：
//   - app 段（RunAppSegment）：启动空档直清（run-temp / session-index / ai-logs 等）；
//     webview-cache 被进程锁不住的这个空档由宿主 Clear 转 pending、随即的 ApplyPending
//     本轮就执行掉；
//   - 工作区段（RunWorkspaceSegment，ws-worklog / ws-tmp）：WindowRegister 登记根目录后
//     清，幂等去重。
//
// 自愈**不清运行日志**（app-logs），见 cleanSkip；且清之前先把上次崩溃会话的日志归档到
// appdata/crash/——panic 堆栈就写在里面，那是排查唯一的一手证据。
package crashrecovery

import (
	"path/filepath"
	"sync"
	"sync/atomic"
)

// appLogsID 运行日志缓存条目。与 storage.LocAppLogs 的等值关系由 recovery_test.go
// 回归锁住（条目哪天改名或移出缓存表，这里要跟着改）。
const appLogsID = "app-logs"

// cleanSkip 崩溃自愈不动的缓存条目。
// 只有 app-logs：它是唯一「价值恰恰出现在崩溃之后」的缓存——applog.Start 用
// debug.SetCrashOutput 把 panic 堆栈写进当次运行日志，自愈顺手删掉等于毁掉现场
// （闪退后查不到堆栈，只能靠活动日志反推时间线）。
// 设置 → 存储与清理里手动清「运行日志」不受影响。
var cleanSkip = map[string]bool{appLogsID: true}

// cleanIDs 从缓存全集里剔除 cleanSkip 的条目，保持原有顺序（回执顺序对齐）。
func cleanIDs(ids []string) []string {
	out := make([]string, 0, len(ids))
	for _, id := range ids {
		if cleanSkip[id] {
			continue
		}
		out = append(out, id)
	}
	return out
}

// CleanIssue 清理回执里带原因的单条目（工作区段 no-op / 转 pending 的排期，不算失败）。
type CleanIssue struct {
	Label  string
	Reason string
}

// CleanReport 一次清理的窄回执：宿主把 storage.ClearReport 折叠成本结构再交给本包
// （crashrecovery 不 import storage，字段只留自愈日志要写的部分）。
type CleanReport struct {
	Issues    []CleanIssue
	Freed     int64
	Succeeded int
	Scheduled int
	Failed    []string
}

// Deps 自愈流程的窄依赖：归档、清理、日志都是宿主能力，由构造函数注入。
type Deps struct {
	// Logf 运行日志出口（level/format 同 applog.Write 口径）。
	Logf func(level, format string, args ...any)
	// ArchiveCrashLog 把上次崩溃会话的运行日志归档到 appdata/crash/。
	// 源不存在属正常，结果（成功路径 / 源已不存在 / 失败原因）由实现方自行记日志。
	ArchiveCrashLog func(src string)
	// CacheIDs / WorkspaceCacheIDs 缓存条目全集与工作区段条目 ID（storage 条目表的窄视图）。
	CacheIDs          func() []string
	WorkspaceCacheIDs func() []string
	// Clear 按条目清理；workspaceRoot 为空是 app 段。
	Clear func(ids []string, workspaceRoot string) CleanReport
}

// Recovery 两阶段自愈流程实例。宿主（App）持有一份；标记领取、待清与去重状态都在实例上。
type Recovery struct {
	deps Deps
	// take 遗留标记领取口，默认 TakeAbandoned；测试替换以驱动流程。
	take func() (*Marker, bool)
	// pending 本轮会话仍有待清的工作区段（app 段取到遗留标记后置位）。
	pending atomic.Bool
	// cleanedRoots 已清过的工作区根：WindowRegister 可能对同一根重复触发，去重免刷屏。
	cleanedRoots sync.Map
}

// New 装配自愈流程。依赖必须齐全（宿主是唯一构造方）。
func New(deps Deps) *Recovery {
	return &Recovery{deps: deps, take: TakeAbandoned}
}

// RunAppSegment 执行崩溃自愈的 app 段：取走遗留标记 → 先归档崩溃日志 → 再清缓存。
// 必须在 application.New 的单实例判定之后调用：转发场景会在 New 里 os.Exit，
// 绝不能让转发进程抢走遗留标记去清理——运行中的主实例还占着这些缓存
// （session-index 的派生库、ai-logs 等）。
func (r *Recovery) RunAppSegment() {
	marker, crashed := r.take()
	if !crashed {
		return
	}
	r.deps.Logf("warn", "检测到上次会话异常退出（mode=%s pid=%d 启动于 %s，日志 %s），执行崩溃自愈清理",
		marker.Mode, marker.PID, marker.StartedAt, marker.Log)
	// 先归档现场再清理：panic 堆栈、退出前的最后几行都在这份日志里。
	r.deps.ArchiveCrashLog(marker.Log)
	report := r.deps.Clear(cleanIDs(r.deps.CacheIDs()), "")
	for _, issue := range report.Issues {
		// 工作区段（根为空）与转 pending 的 webview 段在这里是 no-op / 排期，不算失败
		r.deps.Logf("warn", "崩溃自愈：%s 未完成（%s）", issue.Label, issue.Reason)
	}
	r.deps.Logf("info", "崩溃自愈：缓存清理完成，释放 %d 字节（成功 %d 项，转下次启动 %d 项）",
		report.Freed, report.Succeeded, report.Scheduled)
	if len(report.Failed) > 0 {
		r.deps.Logf("warn", "崩溃自愈：部分条目失败 %v，可到设置 → 存储与清理手动处理", report.Failed)
	}
	r.pending.Store(true)
}

// RunWorkspaceSegment 崩溃自愈的工作区段：工作区登记时清 ws-worklog / ws-tmp。
// 只清一次（按根去重），同一会话里后来打开的其他工作区各自清各自的。
func (r *Recovery) RunWorkspaceSegment(workspace string) {
	if !r.pending.Load() || workspace == "" {
		return
	}
	key := filepath.Clean(workspace)
	if _, loaded := r.cleanedRoots.LoadOrStore(key, true); loaded {
		return
	}
	report := r.deps.Clear(r.deps.WorkspaceCacheIDs(), workspace)
	r.deps.Logf("info", "崩溃自愈：工作区缓存清理完成（%s），释放 %d 字节", filepath.Base(workspace), report.Freed)
}
