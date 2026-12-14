// supervision.go：冷启动恢复、巡检监管与只读审计。监管协程生命周期仍由 Engine 启停管理。
// 与 engine.go 共用 Engine；文件拆分不新增生命周期或锁。
package orchestration

import (
	"context"
	"fmt"
	"time"
)

func (e *Engine) recoverOnLoadLocked(o *Orchestration) {
	changed := false
	for i := range o.Batches {
		b := &o.Batches[i]
		switch b.Status {
		case BatchDispatched:
			// 只认领未起轮：attempts 未增加，回到 pending 重新广播。
			b.Status = BatchPending
			b.ClaimedBy, b.ClaimedAt, b.DispatchAt = "", 0, 0
			changed = true
		case BatchRunning, BatchReviewing:
			b.TurnWaiting = false
			reason := ReasonStalled
			b.FailureReason = reason
			b.SessionID = ""
			b.Deadline = 0
			b.Frozen = false
			if b.Attempts < effectiveMaxAttempts(o) && b.Kind != KindReview {
				b.Status = BatchPending
			} else if b.Kind == KindReview && b.Attempts < DefaultReviewAttempts {
				b.Status = BatchPending
			} else {
				b.Status = BatchFailed
			}
			changed = true
		case BatchVerifying:
			// 结果作废，由 supervisor 在静默屏障后复跑。
			changed = true
		}
	}
	// 冷启动时审查批次已耗尽 attempts：被审 work 必须显式 block，不能留在 reviewing
	// 让 supervisor 以为还有人在审（那会永远等不到审查结论）。
	for i := range o.Batches {
		rv := &o.Batches[i]
		if rv.Kind != KindReview || rv.Status != BatchFailed {
			continue
		}
		if work := findBatch(o, rv.ReviewOf); work != nil && work.Status == BatchReviewing {
			work.Status = BatchBlocked
			work.FailureReason = ReasonReviewUnavailable
			changed = true
		}
	}
	// 没有有效票据的旧会话不能再回报：状态回到可由 supervisor 推进的形态。
	if o.Status == StatusRunning || o.Status == StatusAwaitingUser || o.Status == StatusAwaitingArbitration || o.Status == StatusBlocked {
		e.applyDeferredStatusLocked(o)
		changed = true
	}
	if changed {
		o.UpdatedAt = nowMs()
		if err := e.store.Save(o); err != nil {
			e.logf("warn", "orchestration: 冷启动恢复保存 %s 失败：%v", o.ID, err)
		}
		e.store.AppendLog(o.ID, LogEntry{Kind: "recover", Why: "应用重启：旧回合按 stalled 处理，verifying 结果作废复跑"})
	}
}

func (e *Engine) supervisorLoop(ctx context.Context, done chan struct{}) {
	defer close(done)
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	// 启动即巡检一次。
	e.tickAll()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			e.lastTickAt.Store(nowMs())
			e.tickAll()
		}
	}
}

// watchdogLoop 必须独立于 supervisor：restartSupervisor 要 cancel 并等待旧 supervisor
// 退出；若在同一条 goroutine 里等自己，必然 30s 超时并把调度器永久停掉。
func (e *Engine) watchdogLoop(ctx context.Context, done chan struct{}) {
	defer close(done)
	ticker := time.NewTicker(15 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if !e.started.Load() {
				return
			}
			if nowMs()-e.lastTickAt.Load() > 90_000 {
				e.restartSupervisor("看门狗发现巡检超过 3 个周期未执行")
			}
		}
	}
}

func (e *Engine) restartSupervisor(reason string) {
	// 多个看门狗来源（watchdog / auditor）并发请求时只允许一个重启者。
	e.restartMu.Lock()
	defer e.restartMu.Unlock()
	// 复查触发条件：等这把锁期间别的来源可能已经重启过（lastTickAt 被刷新）。
	// 不复查就会把刚起来的循环再 cancel 一次、重起一个——功能无损但纯属空转，
	// 而且审计者按文件 mtime 判的“无进展”可能根本不是调度器卡死。
	if nowMs()-e.lastTickAt.Load() <= 90_000 {
		return
	}
	// Go 不能强杀 goroutine：先 cancel 并等旧循环确认退出，超时则只报警，绝不再起第二个。
	if !e.started.Load() || e.supervisorCancel == nil {
		return
	}
	oldDone := e.supervisorDone
	e.supervisorCancel()
	select {
	case <-oldDone:
	case <-time.After(30 * time.Second):
		e.logf("error", "orchestration: supervisor 卡死且未退出（%s）；不再启动第二个调度器，请重启应用", reason)
		e.notify("编排调度器需要重启", "调度器内部卡死且旧实例未退出。请重启 CaDt-DataLens；已完成的改动不受影响。", "")
		return
	}
	if !e.started.Load() {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	e.supervisorCancel = cancel
	e.supervisorDone = make(chan struct{})
	e.lastTickAt.Store(nowMs())
	go e.supervisorLoop(ctx, e.supervisorDone)
	e.logf("warn", "orchestration: supervisor 已重启：%s", reason)
	e.emit(auditEventName, map[string]any{"kind": "supervisor_restart", "reason": reason})
}

func (e *Engine) auditorLoop(ctx context.Context, done chan struct{}) {
	defer close(done)
	ticker := time.NewTicker(30 * time.Minute)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			e.auditOnceSafe()
		}
	}
}

func (e *Engine) auditOnceSafe() {
	defer func() {
		if r := recover(); r != nil {
			e.logf("error", "orchestration: auditor panic：%v", r)
		}
	}()
	e.auditOnce()
}

// auditOnce 只观察持久化事实，只报警/请求重启，绝不改业务状态。
func (e *Engine) auditOnce() {
	now := nowMs()
	var anomalies []eventOut
	e.mu.Lock()
	locked := true
	defer func() {
		if locked {
			e.mu.Unlock()
		}
	}()
	for _, o := range e.items {
		if o.Status != StatusRunning {
			continue
		}
		o.Audit.LastAuditAt = now
		mtime := e.store.ModTime(o.ID)
		idle := now - mtime
		if mtime > 0 && idle > o.Policy.AuditIdleMs {
			detail := fmt.Sprintf("状态文件 %d 分钟无变化（阈值 %d 分钟）", idle/60000, o.Policy.AuditIdleMs/60000)
			o.Audit.Anomalies = append(o.Audit.Anomalies, AuditAnomaly{At: now, Kind: "idle", Detail: detail})
			anomalies = append(anomalies, eventOut{auditEventName, map[string]any{
				"root": workspaceRoot(o), "orchestrationId": o.ID, "kind": "idle", "detail": detail,
			}})
			e.store.AppendLog(o.ID, LogEntry{Kind: "audit", Why: detail})
			continue
		}
		for i := range o.Batches {
			b := &o.Batches[i]
			if b.Status != BatchRunning || b.Deadline == 0 {
				continue
			}
			limit := b.Deadline + 3*effectiveTimeout(o, b)
			if now > limit {
				detail := fmt.Sprintf("批次 %s 超 deadline 三倍仍未处置", b.ID)
				o.Audit.Anomalies = append(o.Audit.Anomalies, AuditAnomaly{At: now, Kind: "batch_overdue", Detail: detail})
				anomalies = append(anomalies, eventOut{auditEventName, map[string]any{
					"root": workspaceRoot(o), "orchestrationId": o.ID, "kind": "batch_overdue", "batchId": b.ID, "detail": detail,
				}})
				e.store.AppendLog(o.ID, LogEntry{Kind: "audit", Batch: b.ID, Why: detail})
			}
		}
	}
	locked = false
	e.mu.Unlock()
	if len(anomalies) > 0 {
		for _, ev := range anomalies {
			e.emit(ev.name, ev.payload)
			e.notify("编排审计发现异常", "编排看起来在运行但长时间没有进展。请打开编排看板检查；系统未修改任何业务状态。", "")
		}
		// 审计者只“请求”重启：restartSupervisor 内部仍要等旧实例退出。
		go e.restartSupervisor("审计者发现长时间无进展")
	}
}
