// attempt.go：锁内尝试收尾、仲裁排队和等待超时。沿用 Engine 的票据、认领表和事件序列。
// 与 engine.go 共用 Engine；文件拆分不新增生命周期或锁。
package orchestration

import "fmt"

func (e *Engine) finishWorkLocked(o *Orchestration, b *Batch, now int64) {
	if b.Status == BatchDone {
		return
	}
	b.Status = BatchDone
	b.Deadline, b.Frozen, b.RemainingMs = 0, false, 0
	b.Question, b.AwaitingUntil = nil, 0
	if b.Kind == KindWork {
		reportID := ""
		if b.Report != nil {
			reportID = b.Report.ReportID
		}
		b.History = append(b.History, HistoryEntry{
			Attempt: b.Attempts, SessionID: b.SessionID, Status: BatchDone, At: now, ReportID: reportID,
		})
		o.Stats.Done++
		for i := range o.Batches {
			if o.Batches[i].Kind == KindReview && o.Batches[i].ReviewOf == b.ID &&
				(o.Batches[i].Status == BatchPending || o.Batches[i].Status == BatchDispatched) {
				// 用 skipped 而不是 cancelled：cancelled 会在“恢复编排”时被重新置 pending，
				// 复活一个已经无意义的审查批次，把已完成的 work 打回 reviewing。
				o.Batches[i].Status = BatchSkipped
			}
		}
	}
	e.store.AppendLog(o.ID, LogEntry{Kind: "batch-done", Batch: b.ID, Why: "验收与审查通过"})
}

// endAttemptLocked 结束当前尝试；attempts 已达上限则 failed 并进 L2。
func (e *Engine) endAttemptLocked(o *Orchestration, b *Batch, reason, detail string, now int64) {
	attempt := b.Attempts
	entry := HistoryEntry{
		Attempt: attempt, SessionID: b.SessionID, Status: reason, At: now, Reason: truncateRunes(detail, 800),
	}
	if b.Report != nil {
		entry.ReportID = b.Report.ReportID
		entry.AutonomousChoice = b.Report.AutonomousChoice
	}
	b.History = append(b.History, entry)
	b.TurnWaiting = false
	b.FailureReason = reason
	b.SessionID = ""
	b.Deadline, b.Frozen, b.RemainingMs = 0, false, 0
	b.Question, b.AwaitingUntil = nil, 0
	b.Report = nil
	limit := effectiveMaxAttempts(o)
	if b.Kind == KindReview {
		limit = DefaultReviewAttempts
	}
	if b.Attempts < limit {
		b.Status = BatchPending
		o.Stats.Rework++
		e.store.AppendLog(o.ID, LogEntry{Kind: "retry", Batch: b.ID, Why: reason + "：" + truncateRunes(detail, 300)})
		return
	}
	b.Status = BatchFailed
	o.Stats.Failed++
	e.store.AppendLog(o.ID, LogEntry{Kind: "failed", Batch: b.ID, Why: reason + "：" + truncateRunes(detail, 300)})
	if b.Kind == KindReview {
		if work := findBatch(o, b.ReviewOf); work != nil {
			work.Status = BatchBlocked
			work.FailureReason = ReasonReviewUnavailable
			e.enqueueArbitrationLocked(o, work.ID, ReasonReviewUnavailable, detail, now)
		}
	} else {
		e.enqueueArbitrationLocked(o, b.ID, reason, detail, now)
	}
}

// resumeSameAttemptLocked：awaiting_user 被回答 / 超时按推荐继续时，新的会话只是
// 接着同一次尝试干活，不应消耗 attempts。回执也按该 attempt 清掉，避免 reportId 幂等误拒。
func resumeSameAttemptLocked(b *Batch, now int64) {
	attempt := b.Attempts
	if b.Attempts > 0 {
		b.Attempts--
	}
	kept := b.Receipts[:0]
	for _, rec := range b.Receipts {
		if rec.Attempt != attempt {
			kept = append(kept, rec)
		}
	}
	b.Receipts = kept
	b.Report = nil
	b.SessionID = ""
	b.Deadline, b.Frozen, b.RemainingMs = 0, false, 0
	b.Question, b.AwaitingUntil = nil, 0
	b.Status = BatchPending
}

// enqueueArbitrationLocked 持久化 L2 事件，再由 tick 外层唤醒当前仲裁者。
func (e *Engine) enqueueArbitrationLocked(o *Orchestration, batchID, reason, detail string, now int64) {
	if o == nil {
		return
	}
	for _, ev := range o.ArbitrationQueue {
		if !ev.Resolved && ev.BatchID == batchID && ev.Reason == reason {
			return
		}
	}
	ev := ArbitrationEvent{
		EventID: newEventID(), BatchID: batchID, Reason: reason,
		Detail: truncateRunes(detail, 1200), CreatedAt: now,
	}
	o.ArbitrationQueue = append(o.ArbitrationQueue, ev)
	pruneResolvedArbitrationLocked(o)
	o.UpdatedAt = now
	payload := e.arbiterPayload(o, ev)
	// 当前在状态锁内：事件与通知只能异步送出，不能让 Wails/Toast 反压调度器。
	go e.emit(arbiterEventName, payload)
	e.store.AppendLog(o.ID, LogEntry{Kind: "arbitration-request", Batch: batchID, Why: reason + "：" + truncateRunes(detail, 400), Input: ev.EventID})
	if e.deps.SessionExists != nil && o.Arbiter.SessionID != "" && !e.deps.SessionExists(o.Arbiter.SessionID) {
		go e.notify("编排需要人工处理", "仲裁会话不可用，编排已停在等待仲裁："+truncateRunes(detail, 200), "")
	}
}

// pruneResolvedArbitrationLocked 只裁已裁决事件，保留最近 MaxResolvedArbitration 条；
// 未裁决事件永不丢。
func pruneResolvedArbitrationLocked(o *Orchestration) {
	if o == nil {
		return
	}
	resolved := 0
	for _, ev := range o.ArbitrationQueue {
		if ev.Resolved {
			resolved++
		}
	}
	excess := resolved - MaxResolvedArbitration
	if excess <= 0 {
		return
	}
	kept := make([]ArbitrationEvent, 0, len(o.ArbitrationQueue)-excess)
	for _, ev := range o.ArbitrationQueue {
		if ev.Resolved && excess > 0 {
			excess--
			continue
		}
		kept = append(kept, ev)
	}
	o.ArbitrationQueue = kept
}

func (e *Engine) arbiterPayload(o *Orchestration, ev ArbitrationEvent) map[string]any {
	b := findBatch(o, ev.BatchID)
	title := ""
	if b != nil {
		title = b.Title
	}
	text := fmt.Sprintf("[编排事件] 批次 %s「%s」需要仲裁\n- 原因：%s\n- 详情：%s\n- 可执行动作：重派（重置 attempts）/ 跳过该批 / 改 spec / 终止编排\n- eventId：%s\n- generation：%d",
		ev.BatchID, title, ev.Reason, ev.Detail, ev.EventID, o.Arbiter.Generation)
	return map[string]any{
		"root": workspaceRoot(o), "orchestrationId": o.ID, "sessionId": o.Arbiter.SessionID,
		"generation": o.Arbiter.Generation, "eventId": ev.EventID, "batchId": ev.BatchID,
		"reason": ev.Reason, "text": text,
	}
}

func (e *Engine) changedEventOf(o *Orchestration) eventOut {
	// 终审、异步验收、用户裁决都可能在巡检之外收尾；在同一个锁内生成唯一完成事件。
	payload := map[string]any{
		"root": workspaceRoot(o), "orchestrationId": o.ID, "status": o.Status,
		"summary": summarizeOrchestration(o),
	}
	if o.Status != StatusDone {
		delete(e.doneNotified, o.ID)
	} else if !e.doneNotified[o.ID] {
		e.doneNotified[o.ID] = true
		payload["done"] = true
	}
	return eventOut{changedEventName, payload}
}

func (e *Engine) dispatchEventOf(o *Orchestration, b *Batch) eventOut {
	return eventOut{dispatchEventName, map[string]any{
		"root": workspaceRoot(o), "orchestrationId": o.ID, "batchId": b.ID,
		"expectedAttempt": b.Attempts + 1, "kind": b.Kind, "title": b.Title,
		"reviewOf": b.ReviewOf,
	}}
}

func (e *Engine) applyUserTimeoutLocked(o *Orchestration, b *Batch, now int64) {
	q := b.Question
	action := "recommended"
	if q != nil && q.TimeoutAction != "" {
		action = q.TimeoutAction
	}
	switch action {
	case "wait":
		b.AwaitingUntil = 0
		return
	case "abort":
		b.FailureReason = "timeout_abort"
		e.endAttemptLocked(o, b, "timeout_abort", "等待用户回答超时，按 timeoutAction=abort 结束该批", now)
		return
	case "ai_decide":
		b.Status = BatchBlocked
		b.Question, b.AwaitingUntil = nil, 0
		e.enqueueArbitrationLocked(o, b.ID, "timeout_ai_decide", "等待用户回答超时，交仲裁者决定", now)
		return
	default:
		answer := ""
		if q != nil {
			for _, opt := range q.Options {
				if opt.Recommended {
					answer = opt.Label
					break
				}
			}
		}
		if answer == "" {
			answer = "按推荐方案继续"
		}
		b.UserAnswer = answer
		resumeSameAttemptLocked(b, now)
		e.store.AppendLog(o.ID, LogEntry{Kind: "user-timeout", Batch: b.ID, Why: "awaiting_user 超时，按推荐答案继续：" + truncateRunes(answer, 200)})
	}
}
