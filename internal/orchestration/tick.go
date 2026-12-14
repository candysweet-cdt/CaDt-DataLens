// tick.go：周期推进与异常收敛。持锁更新和保存，释放引擎锁后再启动验收、通知和派发。
// 与 engine.go 共用 Engine；文件拆分不新增生命周期或锁。
package orchestration

import (
	"fmt"
	"runtime/debug"
	"strings"
)

// tickAll 推进全部编排；每轮巡检只做内存判定，事件/验收在锁外。
func (e *Engine) tickAll() {
	defer e.recoverTickPanic()
	e.tickAllInner()
}

// scheduleTick 记录异步巡检，测试与退出可在临时目录清理前等它落盘。
func (e *Engine) scheduleTick() {
	e.tickWG.Add(1)
	go func() {
		defer e.tickWG.Done()
		e.tickAll()
	}()
}

func (e *Engine) waitTicks() { e.tickWG.Wait() }

func (e *Engine) recoverTickPanic() {
	if r := recover(); r != nil {
		reason := fmt.Sprintf("supervisor 巡检 panic：%v", r)
		e.logf("error", "orchestration: %s\n%s", reason, debug.Stack())
		e.failClosedAll(reason)
	}
}

func (e *Engine) tickAllInner() {
	var jobs []func()
	var emits []eventOut
	type toast struct{ title, body string }
	var toasts []toast
	e.mu.Lock()
	locked := true
	// panic 时 tickAll 的 recover 仍需要这把锁可重入；defer 兜住异常退出路径。
	defer func() {
		if locked {
			e.mu.Unlock()
		}
	}()
	now := nowMs()
	for _, o := range e.items {
		if o.Status == StatusDone || o.Status == StatusFailed || o.Status == StatusFault || o.Status == StatusStopped {
			continue
		}
		if o.Status == StatusPaused {
			continue
		}
		if bad := invalidState(o); bad != "" {
			o.Status = StatusFault
			freezeDeadlinesLocked(o)
			o.UpdatedAt = now
			_ = e.store.Save(o)
			e.store.AppendLog(o.ID, LogEntry{Kind: "fault", Why: "状态机进入未知状态：" + bad})
			emits = append(emits, e.changedEventOf(o))
			emits = append(emits, eventOut{auditEventName, map[string]any{
				"root": workspaceRoot(o), "orchestrationId": o.ID, "kind": "state_fault",
				"detail": "状态机遇到未知状态，已 fail-closed 停止推进：" + bad,
			}})
			continue
		}
		// 工作区可用性：无可用窗口就暂停并冻结时限，不烧看不见的钱。
		available := true
		if e.deps.WorkspaceAvailable != nil {
			available = e.deps.WorkspaceAvailable(workspaceRoot(o))
		}
		if !available {
			if o.Status == StatusRunning {
				e.pauseLocked(o, StatusPausedNoWindow)
				o.UpdatedAt = now
				if err := e.store.Save(o); err != nil {
					e.logf("warn", "orchestration: 保存暂停状态失败：%v", err)
				}
				emits = append(emits, e.changedEventOf(o))
			}
			continue
		}
		if o.Status == StatusPausedNoWindow {
			o.Status = StatusRunning
			resumeDeadlinesLocked(o)
			o.UpdatedAt = now
			if err := e.store.Save(o); err != nil {
				e.logf("warn", "orchestration: 保存恢复状态失败：%v", err)
			}
			emits = append(emits, e.changedEventOf(o))
		}
		before := o.Status
		mutated := false
		// 等待用户超时动作。
		for i := range o.Batches {
			b := &o.Batches[i]
			if b.Status == BatchAwaitingUser && b.AwaitingUntil > 0 && now >= b.AwaitingUntil {
				e.applyUserTimeoutLocked(o, b, now)
				mutated = true
			}
		}
		// 审查者/Worker 会话消失：不等 deadline。
		for i := range o.Batches {
			b := &o.Batches[i]
			if (b.Status != BatchRunning && b.Status != BatchReviewing) || b.SessionID == "" {
				continue
			}
			if e.deps.SessionExists != nil && now-b.DispatchedAt > 60_000 && !e.deps.SessionExists(b.SessionID) {
				e.endAttemptLocked(o, b, ReasonSessionGone, "执行会话已不存在", now)
				mutated = true
			}
		}
		// deadline 超时。
		for i := range o.Batches {
			b := &o.Batches[i]
			if b.Status != BatchRunning && b.Status != BatchReviewing {
				continue
			}
			if b.Deadline > 0 && now > b.Deadline {
				e.endAttemptLocked(o, b, ReasonStalled, "超过批次时限且没有结构化回报", now)
				mutated = true
			}
		}
		if e.maybeStartVerifyLocked(o) {
			mutated = true
		}
		// attempts 已用尽的 pending 不能反复认领：置 blocked，交给仲裁者显式重派。
		for i := range o.Batches {
			b := &o.Batches[i]
			if b.Status != BatchPending {
				continue
			}
			limit := effectiveMaxAttempts(o)
			if b.Kind == KindReview {
				limit = DefaultReviewAttempts
			}
			if b.Attempts >= limit {
				b.Status = BatchBlocked
				b.FailureReason = "attempts_exhausted"
				mutated = true
			}
		}
		// 失败/阻塞批次必须有对应的 L2 事件（覆盖冷启动恢复、旧版本状态迁移）。
		for i := range o.Batches {
			b := &o.Batches[i]
			// 终审没有 work 可挂，失败/阻塞必须自己进 L2。
			// （旧存档里可能残留逐批审查批次：它们的失败由被审 work 的事件覆盖，跳过。）
			if (b.Kind == KindReview && !b.FinalReview) || (b.Status != BatchFailed && b.Status != BatchBlocked) {
				continue
			}
			found := false
			for _, ev := range o.ArbitrationQueue {
				// 已裁决过的事件也算「已投递」：状态仍停在 blocked/failed 是用户/仲裁者的
				// 有意结果，不能每轮巡检都重新开一张卡。
				if ev.BatchID == b.ID {
					found = true
					break
				}
			}
			if !found {
				reason := b.FailureReason
				if reason == "" {
					reason = "needs_arbitration"
				}
				e.enqueueArbitrationLocked(o, b.ID, reason, "批次处于 "+b.Status+"，等待仲裁", now)
				mutated = true
			}
		}
		// 过期 claim / 无人认领的广播：按 CLAIM_TTL 节流重发，避免每 5 秒重复派发。
		for i := range o.Batches {
			b := &o.Batches[i]
			if b.Status != BatchDispatched {
				continue
			}
			if b.ClaimedBy != "" && now-b.ClaimedAt < ClaimTTL {
				continue
			}
			if now-b.DispatchAt < ClaimTTL {
				continue
			}
			e.releaseClaimLocked(o, b)
			if b.DispatchRetries >= MaxDispatchRetries {
				b.Status = BatchBlocked
				b.FailureReason = ReasonDispatchUnavailable
				b.SessionID = ""
				b.DispatchAt = now
				detail := fmt.Sprintf("连续 %d 次广播后都没能拉起执行会话（认领超时/宿主建会话失败）", b.DispatchRetries+1)
				e.enqueueArbitrationLocked(o, b.ID, ReasonDispatchUnavailable, detail, now)
				e.store.AppendLog(o.ID, LogEntry{Kind: "dispatch-failed", Batch: b.ID, Why: detail})
				mutated = true
				continue
			}
			b.DispatchRetries++
			b.DispatchAt = now
			// 重发广播不是一次新的“派发尝试”：把它计入 10 分钟窗口会在正常认领超时时
			// 误触单位时间护栏。真正的派发只在 pending→dispatched 时计数。
			e.store.AppendLog(o.ID, LogEntry{Kind: "dispatch-retry", Batch: b.ID, Why: "认领超时未 StartBatch，重发派发广播"})
			emits = append(emits, e.dispatchEventOf(o, b))
			mutated = true
		}
		// L2 事件重投与仲裁者失效判定：唤醒失败/信箱满/应用重启后由巡检重新投递。
		for i := range o.ArbitrationQueue {
			ev := &o.ArbitrationQueue[i]
			if ev.Resolved {
				continue
			}
			timeout := o.Policy.ArbiterTimeoutMs
			if timeout <= 0 {
				timeout = DefaultArbiterTimeoutMs
			}
			if now-ev.CreatedAt < timeout {
				continue
			}
			if ev.LastPokeAt > 0 && now-ev.LastPokeAt < timeout {
				continue
			}
			ev.LastPokeAt = now
			o.Arbiter.Misses++
			mutated = true
			if o.Arbiter.Misses >= o.Policy.ArbiterMissLimit {
				o.Arbiter.Misses = 0
				emits = append(emits, eventOut{handoffEventName, map[string]any{
					"root": workspaceRoot(o), "orchestrationId": o.ID,
					"sessionId": o.Arbiter.SessionID, "generation": o.Arbiter.Generation,
					"reason": "仲裁者连续无响应，需要交接",
				}})
				e.store.AppendLog(o.ID, LogEntry{Kind: "arbiter-miss", Why: "连续无响应达到上限，请求交接"})
			} else {
				emits = append(emits, eventOut{arbiterEventName, e.arbiterPayload(o, *ev)})
			}
		}
		// 预算/轮次/时长护栏：事后熔断。blocked 必须是 sticky 的——applyDeferred 看到
		// 还有 pending 会把它算回 running，熔断就形同虚设。
		guardrailHit := false
		if p := guardrailProblem(o); p != "" {
			o.Status = StatusBlocked
			freezeDeadlinesLocked(o)
			e.enqueueArbitrationLocked(o, "", "guardrail", p, now)
			guardrailHit = true
			mutated = true
		}
		// 全部 work 与逐批审查收尾后，按策略创建终审批次；终审未通过前不报 done。
		if e.ensureFinalReviewsLocked(o) {
			mutated = true
		}
		// 派发可运行批次。
		ids := readyBatchIDs(o, true)
		// 停止后立即恢复时，旧验收仍可能在锁外收尾。等它退出再派发，避免新旧写入重叠。
		if len(ids) > 0 && o.Status == StatusRunning && !e.verifyJobs[o.ID] && !hasUnresolvedArbitration(o) {
			for _, id := range ids {
				b := findBatch(o, id)
				if b == nil {
					continue
				}
				b.Status = BatchDispatched
				b.DispatchAt = now
				b.ClaimedBy, b.ClaimedAt = "", 0
				o.Stats.DispatchTimes = append(o.Stats.DispatchTimes, now)
				pruneDispatchTimes(o)
				e.store.AppendLog(o.ID, LogEntry{
					Kind: "dispatch", Batch: b.ID,
					Why:      fmt.Sprintf("依赖满足且并发未满（%d/%d）", activeCount(o), o.Policy.MaxParallel),
					Decision: "emit " + dispatchEventName,
				})
				emits = append(emits, e.dispatchEventOf(o, b))
				mutated = true
			}
		}
		e.applyDeferredStatusLocked(o)
		if guardrailHit {
			o.Status = StatusBlocked
			freezeDeadlinesLocked(o)
		}
		// L3：需要人处理的整体状态变化只提醒一次；恢复运行后清掉提醒记忆。
		switch o.Status {
		case StatusAwaitingUser, StatusBlocked, StatusFault:
			if e.noticeState[o.ID] != o.Status {
				e.noticeState[o.ID] = o.Status
				body := "编排「" + o.Title + "」" + statusLabelForNotice(o.Status) + "，请打开编排看板处理。"
				toasts = append(toasts, toast{title: "编排需要你处理", body: body})
			}
		case StatusRunning, StatusDone:
			delete(e.noticeState, o.ID)
		}
		if e.deps.SessionTokens != nil {
			var tokens int64
			for _, b := range o.Batches {
				if b.SessionID != "" {
					tokens += e.deps.SessionTokens(b.SessionID)
				}
			}
			if tokens > o.Stats.TokensUsed {
				o.Stats.TokensUsed = tokens
			}
		}
		if mutated || before != o.Status {
			o.UpdatedAt = now
			if err := e.store.Save(o); err != nil {
				e.logf("warn", "orchestration: 保存 %s 失败：%v", o.ID, err)
			}
			emits = append(emits, e.changedEventOf(o))
		}
		// 启动验收任务是锁外动作。
		if b := e.pendingVerifyLocked(o); b != nil {
			jobs = append(jobs, e.makeVerifyJob(o.ID, b.ID))
		}
	}
	locked = false
	e.mu.Unlock()
	for _, job := range jobs {
		go job()
	}
	for _, ev := range emits {
		e.emit(ev.name, ev.payload)
	}
	for _, t := range toasts {
		e.notify(t.title, t.body, "")
	}
}

func invalidState(o *Orchestration) string {
	allowedOrch := map[string]bool{
		StatusPlanning: true, StatusRunning: true, StatusPaused: true, StatusPausedNoWindow: true,
		StatusStopped: true, StatusAwaitingUser: true, StatusAwaitingArbitration: true,
		StatusBlocked: true, StatusDone: true, StatusFailed: true, StatusFault: true,
	}
	if len(o.Workspaces) == 0 || strings.TrimSpace(o.Workspaces[0]) == "" {
		return "归属工作区为空"
	}
	if !allowedOrch[o.Status] {
		return "编排状态 " + o.Status
	}
	allowedBatch := map[string]bool{
		BatchPending: true, BatchDispatched: true, BatchRunning: true, BatchVerifying: true,
		BatchReviewing: true, BatchDone: true, BatchFailed: true, BatchBlocked: true,
		BatchAwaitingUser: true, BatchCancelled: true, BatchSkipped: true,
	}
	for _, b := range o.Batches {
		if !allowedBatch[b.Status] {
			return "批次 " + b.ID + " 状态 " + b.Status
		}
	}
	return ""
}

// failClosedAll 是巡检 panic 的最后一道：所有仍在运行的编排转 fault，保留已完成结果。
func (e *Engine) failClosedAll(reason string) {
	e.mu.Lock()
	emits := make([]eventOut, 0, len(e.items))
	faulted := 0
	for _, o := range e.items {
		switch o.Status {
		case StatusDone, StatusFailed, StatusFault, StatusStopped, StatusPaused:
			continue
		}
		o.Status = StatusFault
		faulted++
		freezeDeadlinesLocked(o)
		o.UpdatedAt = nowMs()
		if err := e.store.Save(o); err != nil {
			e.logf("error", "orchestration: panic 后保存 fault 失败（%s）：%v", o.ID, err)
		}
		e.store.AppendLog(o.ID, LogEntry{Kind: "fault", Why: reason})
		emits = append(emits, e.changedEventOf(o))
	}
	e.mu.Unlock()
	for _, ev := range emits {
		e.emit(ev.name, ev.payload)
	}
	// 没有运行中的编排时 panic 只应留日志：给用户发“全部编排已停止”的 toast 是误报，
	// 也解释了“刚打开软件就弹调度器故障”——空集合本就不该有故障可报。
	if faulted > 0 {
		e.notify("编排调度器故障", fmt.Sprintf("编排巡检异常，%d 个运行中的编排已 fail-closed 停止推进。请查看决策日志并重启应用。", faulted), "")
	}
}
