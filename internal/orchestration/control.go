// control.go：仲裁与用户控制、暂停停止及终态删除。两个授权入口分别校验，不相互替代。
// 与 engine.go 共用 Engine；文件拆分不新增生命周期或锁。
package orchestration

import (
	"fmt"
	"strings"
)

// Control 仲裁者动作：必须带当前 generation。
func (e *Engine) Control(req ControlRequest, sessionID string) (ControlResult, error) {
	return e.control(req, sessionID, true, "")
}

// UserControl 看板按钮：可信窗口身份，不冒充仲裁者，不需要 generation。
func (e *Engine) UserControl(req ControlRequest, workspace string) (ControlResult, error) {
	return e.control(req, "", false, workspace)
}

func (e *Engine) control(req ControlRequest, sessionID string, arbiter bool, workspace string) (ControlResult, error) {
	e.mu.Lock()
	o := e.items[req.OrchestrationID]
	if o == nil {
		e.mu.Unlock()
		return ControlResult{}, fmt.Errorf("编排不存在")
	}
	if workspace != "" && cleanAbs(workspace) != cleanAbs(workspaceRoot(o)) {
		e.mu.Unlock()
		return ControlResult{}, fmt.Errorf("编排属于其它工作区")
	}
	if arbiter {
		if sessionID == "" || sessionID != o.Arbiter.SessionID {
			e.mu.Unlock()
			return ControlResult{}, fmt.Errorf("只有当前仲裁者可以执行该操作")
		}
		if req.Generation != 0 && req.Generation != o.Arbiter.Generation {
			e.mu.Unlock()
			return ControlResult{}, fmt.Errorf("仲裁者 generation 已落后（当前 %d），旧会话不能写入", o.Arbiter.Generation)
		}
	}
	if o.Status == StatusStopped && req.Action != "resume" && req.Action != "delete" && req.Action != "stop" {
		e.mu.Unlock()
		return ControlResult{}, fmt.Errorf("编排已停止，请先显式恢复")
	}
	if o.Status == StatusFault && req.Action != "delete" {
		e.mu.Unlock()
		return ControlResult{}, fmt.Errorf("编排处于故障态，不能继续派发")
	}
	now := nowMs()
	o.Arbiter.Misses = 0
	result := ControlResult{OK: true}
	switch req.Action {
	case "pause":
		if batchTerminalOrIdle(o) {
			e.mu.Unlock()
			return ControlResult{}, fmt.Errorf("已结束的编排不能暂停")
		}
		o.Status = StatusPaused
	case "resume":
		if o.Status == StatusStopped {
			for i := range o.Batches {
				if o.Batches[i].Status == BatchCancelled {
					o.Batches[i].Status = BatchPending
					o.Batches[i].DispatchRetries = 0
				}
			}
		}
		o.Status = StatusRunning
		resumeDeadlinesLocked(o)
	case "stop":
		e.stopLocked(o, now)
	case "skip":
		b := findBatch(o, req.BatchID)
		if b == nil {
			e.mu.Unlock()
			return ControlResult{}, fmt.Errorf("批次不存在")
		}
		if b.Status == BatchRunning || b.Status == BatchReviewing || b.Status == BatchVerifying {
			e.mu.Unlock()
			return ControlResult{}, fmt.Errorf("批次正在执行，不能跳过")
		}
		if b.Kind == KindWork {
			if err := e.resetFinalReviewsForReworkLocked(o, "skip", now); err != nil {
				e.mu.Unlock()
				return ControlResult{}, err
			}
		}
		b.Status = BatchSkipped
		b.SessionID = ""
		if b.Kind == KindReview {
			if work := findBatch(o, b.ReviewOf); work != nil && work.Status == BatchReviewing {
				work.Status = BatchBlocked
				work.FailureReason = ReasonReviewUnavailable
				e.enqueueArbitrationLocked(o, work.ID, ReasonReviewUnavailable, "审查批次被跳过，未放行", now)
			}
		}
		for i := range o.Batches {
			other := &o.Batches[i]
			if other.Kind == KindReview && other.ReviewOf == b.ID && other.Status == BatchPending {
				other.Status = BatchCancelled
			}
			if other.Kind == KindWork && other.Status == BatchPending && dependsOnID(other, b.ID) {
				other.Status = BatchBlocked
				other.FailureReason = ReasonBlockedByDep
				e.enqueueArbitrationLocked(o, other.ID, ReasonBlockedByDep, "上游批次 "+b.ID+" 已被跳过", now)
			}
		}
	case "retry":
		b := findBatch(o, req.BatchID)
		if b == nil {
			e.mu.Unlock()
			return ControlResult{}, fmt.Errorf("批次不存在")
		}
		if batchActive(b.Status) {
			e.mu.Unlock()
			return ControlResult{}, fmt.Errorf("批次执行或验收中，不能重派")
		}
		if b.Kind == KindWork {
			if err := e.resetFinalReviewsForReworkLocked(o, "retry", now); err != nil {
				e.mu.Unlock()
				return ControlResult{}, err
			}
		}
		// 逐批审查只能在被审 work 处于 reviewing 时派发。存量编排里如果在其它状态
		// 重派旧 review，会永远 pending（并连带终审永不起来），直接按失效跳过。
		if b.Kind == KindReview && !b.FinalReview {
			work := findBatch(o, b.ReviewOf)
			if work == nil || work.Status != BatchReviewing {
				b.Status = BatchSkipped
				b.SessionID = ""
				b.FailureReason = ""
				b.History = append(b.History, HistoryEntry{
					Attempt: b.Attempts, Status: BatchSkipped, At: now,
					Reason: "重派时被审批次已不在审查态，审查批次自动跳过",
				})
				e.store.AppendLog(o.ID, LogEntry{Kind: "retry", Batch: b.ID, Why: "被审批次不在 reviewing，审查批次置 skipped"})
				break
			}
		}
		b.Status = BatchPending
		b.DispatchRetries = 0
		b.Attempts = 0
		b.FailureReason = ""
		b.Report = nil
		b.Review = nil
		// attempts 归零后若保留旧回执，同 reportId 会被幂等校验当成「已受理」而永久拒收。
		b.Receipts = nil
		b.SessionID = ""
		b.Deadline, b.Frozen = 0, false
		b.Question, b.AwaitingUntil = nil, 0
		b.TurnWaiting = false
	case "answer":
		b := findBatch(o, req.BatchID)
		if b == nil || b.Status != BatchAwaitingUser {
			e.mu.Unlock()
			return ControlResult{}, fmt.Errorf("该批次不在等待用户回答状态")
		}
		if strings.TrimSpace(req.Answer) == "" {
			e.mu.Unlock()
			return ControlResult{}, fmt.Errorf("回答不能为空")
		}
		b.UserAnswer = truncateRunes(req.Answer, 2000)
		resumeSameAttemptLocked(b, now)
	case "update_batch":
		if req.Batch == nil {
			e.mu.Unlock()
			return ControlResult{}, fmt.Errorf("缺少批次草稿")
		}
		b := findBatch(o, req.BatchID)
		if b == nil {
			e.mu.Unlock()
			return ControlResult{}, fmt.Errorf("批次不存在")
		}
		if b.Status != BatchPending || b.Attempts > 0 {
			e.mu.Unlock()
			return ControlResult{}, fmt.Errorf("只能修改尚未派发过的批次")
		}
		// update_batch 同样整份重验（依赖成环 / owns 逃逸 / verify 包装器 / 模型白名单都拦）。
		candidate := *req.Batch
		candidate.ID = b.ID
		planReq := PlanRequest{
			Title: o.Title, Goal: o.Goal, Workspace: workspaceRoot(o),
			ParentSessionID: o.ParentSessionID, ArbiterModelRef: o.ArbiterModelRef, Policy: o.Policy,
		}
		for _, wb := range workBatches(o) {
			if wb.ID == b.ID {
				planReq.Batches = append(planReq.Batches, candidate)
				continue
			}
			planReq.Batches = append(planReq.Batches, BatchPlan{
				ID: wb.ID, Title: wb.Title, Spec: wb.Spec, Owns: wb.Owns,
				DependsOn: wb.DependsOn, Verify: wb.Verify, TimeoutMs: wb.TimeoutMs, Model: wb.Model,
			})
		}
		validated, errs := ValidatePlan(planReq)
		if len(errs) > 0 {
			e.mu.Unlock()
			return ControlResult{}, fmt.Errorf("批次修改未通过校验：%s", strings.Join(errs, "；"))
		}
		var next *BatchPlan
		for i := range validated.Batches {
			if validated.Batches[i].ID == b.ID {
				next = &validated.Batches[i]
				break
			}
		}
		if next == nil {
			e.mu.Unlock()
			return ControlResult{}, fmt.Errorf("批次修改校验丢失目标批次")
		}
		b.Title = next.Title
		b.Spec = next.Spec
		b.Owns = next.Owns
		b.DependsOn = next.DependsOn
		b.Verify = next.Verify
		b.TimeoutMs = next.TimeoutMs
		b.Model = next.Model
	case "resolve_arbitration":
		ev := findArbitrationEvent(o, req.ExpectedEventID)
		if ev == nil {
			e.mu.Unlock()
			return ControlResult{}, fmt.Errorf("待仲裁事件不存在")
		}
		ev.Resolved = true
		ev.Resolution = truncateRunes(req.Answer, 500)
		// 终审提出阻断/应修后停在 blocked 等裁决；裁决通过 = 接受终审意见并放行收尾。
		if ev.Reason == ReasonFinalReview {
			if b := findBatch(o, ev.BatchID); b != nil && b.FinalReview && (b.Status == BatchBlocked || b.Status == BatchFailed) {
				b.History = append(b.History, HistoryEntry{
					Attempt: b.Attempts, Status: "accepted", At: now,
					Reason: truncateRunes("用户裁决接受终审意见："+req.Answer, 800),
				})
				b.Status = BatchDone
				b.FailureReason = ""
				e.store.AppendLog(o.ID, LogEntry{Kind: "final-review-accepted", Batch: b.ID, Why: truncateRunes(req.Answer, 400)})
			}
		}
	case "handoff":
		if req.Answer == "" {
			e.mu.Unlock()
			return ControlResult{}, fmt.Errorf("交接需要新仲裁会话 id")
		}
		o.Arbiter.Handoffs = append(o.Arbiter.Handoffs, Handoff{
			From: o.Arbiter.SessionID, To: req.Answer, At: now, Reason: "手动交接",
		})
		o.Arbiter.SessionID = req.Answer
		o.Arbiter.Generation++
		o.Arbiter.AssignedAt = now
	case "delete":
		if !batchTerminalOrIdle(o) {
			e.mu.Unlock()
			return ControlResult{}, fmt.Errorf("只能删除已结束的编排")
		}
		delete(e.items, o.ID)
		_ = e.store.Delete(o.ID)
		e.mu.Unlock()
		return ControlResult{OK: true, Status: "deleted"}, nil
	default:
		e.mu.Unlock()
		return ControlResult{}, fmt.Errorf("未知控制动作：%s", req.Action)
	}
	// 重派 / 跳过是对该批待仲裁事件的显式处置：一并关闭，避免看板永远停在待仲裁。
	if req.Action == "retry" || req.Action == "skip" || req.Action == "update_batch" {
		for i := range o.ArbitrationQueue {
			ev := &o.ArbitrationQueue[i]
			if !ev.Resolved && ev.BatchID == req.BatchID {
				ev.Resolved = true
				ev.Resolution = req.Action
			}
		}
	}
	e.applyDeferredStatusLocked(o)
	pruneResolvedArbitrationLocked(o)
	o.UpdatedAt = now
	if err := e.store.Save(o); err != nil {
		e.mu.Unlock()
		return ControlResult{}, err
	}
	result.Status = o.Status
	e.store.AppendLog(o.ID, LogEntry{Kind: "control", Batch: req.BatchID, Why: req.Action, Decision: result.Status})
	event := e.changedEventOf(o)
	e.mu.Unlock()
	e.emit(event.name, event.payload)
	switch req.Action {
	case "resume", "retry", "skip", "update_batch", "answer", "resolve_arbitration":
		e.scheduleTick()
	}
	return result, nil
}

func batchTerminalOrIdle(o *Orchestration) bool {
	switch o.Status {
	case StatusDone, StatusFailed, StatusStopped, StatusFault:
		return true
	}
	return false
}

// 暂停时收回尚未起轮的广播。恢复后重新派发，不扣业务尝试，也不等待原认领超时。
func (e *Engine) pauseLocked(o *Orchestration, status string) {
	o.Status = status
	freezeDeadlinesLocked(o)
	for i := range o.Batches {
		b := &o.Batches[i]
		if b.Status == BatchDispatched {
			e.releaseClaimLocked(o, b)
			b.Status, b.DispatchAt = BatchPending, 0
		}
	}
}

func (e *Engine) stopLocked(o *Orchestration, now int64) {
	o.Status = StatusStopped
	freezeDeadlinesLocked(o)
	sessions := make([]string, 0, len(o.Batches))
	for i := range o.Batches {
		b := &o.Batches[i]
		if b.SessionID != "" && (batchActive(b.Status) || b.Status == BatchAwaitingUser) {
			sessions = append(sessions, b.SessionID)
		}
		b.TurnWaiting = false
		switch b.Status {
		case BatchRunning, BatchDispatched, BatchReviewing, BatchVerifying, BatchPending:
			b.Status = BatchCancelled
			b.SessionID = ""
			b.Deadline, b.Frozen, b.Question, b.AwaitingUntil = 0, false, nil, 0
		}
	}
	for tok, tk := range e.tickets {
		if tk.OrchestrationID == o.ID {
			delete(e.tickets, tok)
		}
	}
	for tok, cl := range e.claims {
		if cl.OrchestrationID == o.ID {
			delete(e.claims, tok)
		}
	}
	payload := map[string]any{
		"root": workspaceRoot(o), "orchestrationId": o.ID, "sessionIds": sessions,
	}
	go e.emit(stopEventName, payload)
	e.store.AppendLog(o.ID, LogEntry{Kind: "stop", Why: "统一停止：票据已吊销，待确认停止的会话 " + strings.Join(sessions, ", ")})
}

func dependsOnID(b *Batch, id string) bool {
	for _, dep := range b.DependsOn {
		if dep == id {
			return true
		}
	}
	return false
}

func findArbitrationEvent(o *Orchestration, id string) *ArbitrationEvent {
	for i := range o.ArbitrationQueue {
		if o.ArbitrationQueue[i].EventID == id {
			return &o.ArbitrationQueue[i]
		}
	}
	return nil
}

// SetArbiter 前端创建好新仲裁会话后回填（交接）。
func (e *Engine) SetArbiter(id, sessionID, reason string) error {
	if strings.TrimSpace(sessionID) == "" {
		return fmt.Errorf("新仲裁会话 id 不能为空")
	}
	e.mu.Lock()
	o := e.items[id]
	if o == nil {
		e.mu.Unlock()
		return fmt.Errorf("编排不存在")
	}
	now := nowMs()
	o.Arbiter.Handoffs = append(o.Arbiter.Handoffs, Handoff{From: o.Arbiter.SessionID, To: sessionID, At: now, Reason: reason})
	o.Arbiter.SessionID = sessionID
	o.Arbiter.Generation++
	o.Arbiter.AssignedAt = now
	o.Arbiter.Misses = 0
	o.UpdatedAt = now
	if err := e.store.Save(o); err != nil {
		e.mu.Unlock()
		return err
	}
	e.store.AppendLog(id, LogEntry{Kind: "arbiter-handoff", Why: reason, Decision: sessionID})
	summary := summarizeOrchestration(o)
	root, status := workspaceRoot(o), o.Status
	e.mu.Unlock()
	e.emit(changedEventName, map[string]any{"root": root, "orchestrationId": id, "status": status, "summary": summary})
	return nil
}

// ReportArbiterUsage 前端上报仲裁者上下文使用量；超过阈值只发交接请求，不静默换档。
func (e *Engine) ReportArbiterUsage(id, sessionID string, generation int, used, window int64) {
	if used <= 0 || window <= 0 {
		return
	}
	e.mu.Lock()
	o := e.items[id]
	if o == nil || o.Arbiter.SessionID != sessionID || (generation != 0 && generation != o.Arbiter.Generation) {
		e.mu.Unlock()
		return
	}
	o.Arbiter.ContextUsed, o.Arbiter.ContextWindow = used, window
	ratio := float64(used) / float64(window)
	o.UpdatedAt = nowMs()
	_ = e.store.Save(o)
	reason := ""
	if ratio > o.Policy.ArbiterRotateAt {
		reason = fmt.Sprintf("仲裁者上下文使用率 %.0f%% 超过阈值 %.0f%%", ratio*100, o.Policy.ArbiterRotateAt*100)
	}
	payload := map[string]any{
		"root": workspaceRoot(o), "orchestrationId": id, "sessionId": sessionID,
		"generation": o.Arbiter.Generation, "used": used, "window": window, "reason": reason,
	}
	e.mu.Unlock()
	if reason != "" {
		e.emit(handoffEventName, payload)
	}
}

// Delete 删除终态编排记录；不删会话、不回滚改动。
func (e *Engine) Delete(id, workspace string) error {
	return e.deleteWithAuth(id, workspace, false)
}

func (e *Engine) deleteWithAuth(id, workspace string, _ bool) error {
	e.mu.Lock()
	o := e.items[id]
	if o == nil {
		e.mu.Unlock()
		return fmt.Errorf("编排不存在")
	}
	if workspace != "" && cleanAbs(workspace) != cleanAbs(workspaceRoot(o)) {
		e.mu.Unlock()
		return fmt.Errorf("编排属于其它工作区")
	}
	if !batchTerminalOrIdle(o) {
		e.mu.Unlock()
		return fmt.Errorf("只能删除已结束的编排")
	}
	delete(e.items, id)
	e.mu.Unlock()
	return e.store.Delete(id)
}
