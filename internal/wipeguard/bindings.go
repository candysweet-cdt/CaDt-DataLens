package wipeguard

// bindings.go：Wails 绑定承载类型（原根 wipeguard_app.go 的壳）。
//
// 不直接嵌 *Service：Service 的 Backup / Store / Configure / PrepareClear… 里混着
// 引擎内部动作与宿主门闩，全部提升会多出一批前端可调绑定。这里只开十二条
// WipeGuard* 绑定，前端 FQN 仍是 main.App.WipeGuardXxx；引擎实例与 Deps（应用数据根 /
// 日志钩子）由根在 host_wiring.go 注入。wipe-guard 不进 AI 工具体系：全部由应用自身调用。

import "fmt"

// Bindings 是工作区破坏防护的绑定承载类型。
type Bindings struct{ svc *Service }

// NewBindings 构造绑定承载类型。
func NewBindings(svc *Service) *Bindings { return &Bindings{svc: svc} }

// WipeGuardConfigure 应用设置开关（设置 → 存储与清理；前端在启动与设置变更时调用）。
func (b *Bindings) WipeGuardConfigure(settings Settings) { b.svc.Configure(settings) }

// WipeGuardFingerprint 取工作区结构指纹（run_command / background_command 前后保底 +
// 周期校准；主信号是前端消费 workspace-changed 的滚动删除计数）。
func (b *Bindings) WipeGuardFingerprint(ws string) Fingerprint { return Take(ws) }

// WipeGuardCompare 指纹对比判定（前端兜底校准调用；阈值单一来源在 Go，前端不复制）。
func (b *Bindings) WipeGuardCompare(before, after Fingerprint) Verdict {
	return Compare(before, after)
}

// WipeGuardAlarm 告警落运行日志；状态栏 / 停会话 / 熔断在前端做，留痕走前端 activity-log。
func (b *Bindings) WipeGuardAlarm(level, reason, detail string) {
	if level == "" {
		return
	}
	line := fmt.Sprintf("告警[%s] %s", level, reason)
	if detail != "" {
		line += "：" + detail
	}
	logLevel := "warn"
	if level == "critical" {
		logLevel = "error"
	}
	b.svc.logf(logLevel, "%s", line)
}

// WipeGuardBackup 写前快照（write_file / edit_file 落盘前调用；失败不阻断写入）。
func (b *Bindings) WipeGuardBackup(call BackupCall) (BackupResult, error) {
	return b.svc.Backup(call)
}

// WipeGuardList 备份记录（按工作区过滤；前端按文件分组渲染时间线）。
func (b *Bindings) WipeGuardList(ws string) ([]IndexRow, error) { return b.svc.List(ws) }

// WipeGuardRestore 还原一条备份到工作区（用户手动 + danger 确认；路径越界拒绝）。
func (b *Bindings) WipeGuardRestore(entryID, ws string) (string, error) {
	return b.svc.Restore(entryID, ws)
}

// WipeGuardClear 清空整个备份根（存储清理条目与手动入口共用）。
func (b *Bindings) WipeGuardClear() error { return b.svc.ClearAll() }

// WipeGuardStatus 当前工作区的快照层派生形态（git / cas / preimage + 理由）。
func (b *Bindings) WipeGuardStatus(ws string) ModeInfo { return b.svc.Mode(ws) }

// WipeGuardSnapshot 做一次定期状态快照（前端 10 分钟一拍；开关关闭返回 skipped）。
func (b *Bindings) WipeGuardSnapshot(ws string) (SnapshotResult, error) {
	return b.svc.Snapshot(ws)
}

// WipeGuardSnapshotList 快照清单（tar / manifest）。
func (b *Bindings) WipeGuardSnapshotList(ws string) ([]SnapshotEntry, error) {
	return b.svc.SnapshotList(ws)
}

// WipeGuardSnapshotRestore 还原一份快照（tar 解包 / manifest 重组；用户手动）。
func (b *Bindings) WipeGuardSnapshotRestore(ws, name string) (string, error) {
	return b.svc.SnapshotRestore(ws, name)
}
