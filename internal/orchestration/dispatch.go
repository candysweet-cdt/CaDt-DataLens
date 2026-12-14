// dispatch.go：两阶段认领、启动及失败回退；同一引擎持有认领与执行票据，写入仍逐次鉴权。
// 与 engine.go 共用 Engine；文件拆分不新增生命周期或锁。
package orchestration

import (
	"fmt"
	"path/filepath"
	"strings"
)

// ClaimBatch 第一阶段：认领派发并签发短期 claimToken。
func (e *Engine) ClaimBatch(id, batchID string, expectedAttempt int, window, workspace string) ClaimResponse {
	e.mu.Lock()
	defer e.mu.Unlock()
	o := e.items[id]
	if o == nil {
		return ClaimResponse{Reason: "编排不存在"}
	}
	if workspace != "" && cleanAbs(workspace) != cleanAbs(workspaceRoot(o)) {
		return ClaimResponse{Reason: "编排属于其它工作区"}
	}
	b := findBatch(o, batchID)
	if b == nil {
		return ClaimResponse{Reason: "批次不存在"}
	}
	if o.Status != StatusRunning {
		return ClaimResponse{Reason: "编排不在运行中"}
	}
	if b.Status != BatchDispatched {
		return ClaimResponse{Reason: "批次已不在待认领状态"}
	}
	if expectedAttempt != b.Attempts+1 {
		return ClaimResponse{Reason: "expectedAttempt 不匹配"}
	}
	now := nowMs()
	if b.ClaimedBy != "" && now-b.ClaimedAt < ClaimTTL {
		return ClaimResponse{Reason: "已被窗口 " + b.ClaimedBy + " 认领"}
	}
	e.releaseClaimLocked(o, b) // 旧认领过期后，迟到的 AbortStart 也不能撤销新认领。
	tok := newToken("claim-")
	exp := now + ClaimTTL
	e.claims[tok] = &claim{
		Token: tok, OrchestrationID: id, BatchID: batchID, Window: window,
		Attempt: expectedAttempt, ExpiresAt: exp,
	}
	b.ClaimedBy = window
	b.ClaimedAt = now
	return ClaimResponse{
		OK: true, ClaimToken: tok, OrchestrationID: id, BatchID: batchID,
		Attempt: expectedAttempt, Kind: b.Kind, ExpiresAt: exp,
	}
}

// StartBatch 第二阶段：写 dispatchedAt/deadline、attempts++、签发执行票据并返回 prompt。
func (e *Engine) StartBatch(req StartRequest, window, workspace string) (StartResponse, error) {
	e.mu.Lock()
	o := e.items[req.OrchestrationID]
	if o == nil {
		e.mu.Unlock()
		return StartResponse{}, fmt.Errorf("编排不存在")
	}
	if workspace != "" && cleanAbs(workspace) != cleanAbs(workspaceRoot(o)) {
		e.mu.Unlock()
		return StartResponse{}, fmt.Errorf("编排属于其它工作区")
	}
	b := findBatch(o, req.BatchID)
	if b == nil {
		e.mu.Unlock()
		return StartResponse{}, fmt.Errorf("批次不存在")
	}
	if o.Status != StatusRunning {
		e.mu.Unlock()
		return StartResponse{}, fmt.Errorf("编排不在运行中")
	}
	cl := e.claims[req.ClaimToken]
	if cl == nil || cl.OrchestrationID != req.OrchestrationID || cl.BatchID != req.BatchID || cl.ExpiresAt < nowMs() {
		e.mu.Unlock()
		return StartResponse{}, fmt.Errorf("认领票据无效或已过期")
	}
	if cl.Window != "" && window != "" && cl.Window != window {
		e.mu.Unlock()
		return StartResponse{}, fmt.Errorf("认领票据属于窗口 %s，不是当前窗口", cl.Window)
	}
	if b.Status != BatchDispatched {
		e.mu.Unlock()
		return StartResponse{}, fmt.Errorf("批次已不在待起轮状态")
	}
	if cl.Attempt != b.Attempts+1 {
		e.mu.Unlock()
		return StartResponse{}, fmt.Errorf("尝试序号不匹配：票据 %d / 当前 %d", cl.Attempt, b.Attempts+1)
	}
	limit := effectiveMaxAttempts(o)
	if b.Kind == KindReview {
		limit = DefaultReviewAttempts
	}
	if b.Attempts >= limit {
		e.mu.Unlock()
		return StartResponse{}, fmt.Errorf("批次 %s 的 attempts 已用尽（%d/%d）；请先让仲裁者重派（重置 attempts）", b.ID, b.Attempts, limit)
	}
	now := nowMs()
	sessionID := strings.TrimSpace(req.SessionID)
	if sessionID == "" {
		e.mu.Unlock()
		return StartResponse{}, fmt.Errorf("缺少执行会话 id")
	}
	// Start 只改批次标量字段和统计值。先留一份快照，落盘失败时宿主仍可用原 claim 做 AbortStart。
	before := copyOrchestration(o)
	// 终审 spec 在每次派发时按当前工作批次状态重算：work 可能被重派/跳过，
	// 创建时的旧摘要不能带进新终审。
	if b.FinalReview {
		b.Spec = finalReviewSpecFor(o, finalReviewIndex(o, b.ID), len(finalReviewBatches(o)))
	}
	// prompt 必须用「上一轮」字段生成：attempts、FailureReason、UserAnswer 一旦清掉，
	// 重派回顾与用户回答就永远进不了新会话。先拼 prompt，再改字段。
	prompt := buildDispatchPrompt(o, b)
	b.Attempts++
	b.DispatchRetries = 0
	b.SessionID = sessionID
	b.ClaimedBy = window
	b.ClaimedAt = now
	b.DispatchedAt = now
	b.Deadline = now + effectiveTimeout(o, b)
	b.RemainingMs, b.Frozen, b.TurnWaiting = 0, false, false
	b.Status = BatchRunning
	b.Report = nil
	b.FailureReason = ""
	b.UserAnswer = ""
	o.Stats.Rounds++
	model := focusedModel(o, b)
	scope := o.Policy.Scope
	if b.Kind == KindReview || len(b.Owns) == 0 {
		scope = "read"
	}
	e.applyDeferredStatusLocked(o)
	o.UpdatedAt = now
	if err := e.store.Save(o); err != nil {
		e.items[o.ID] = before
		e.mu.Unlock()
		return StartResponse{}, fmt.Errorf("保存起轮状态失败：%w", err)
	}
	delete(e.claims, req.ClaimToken)
	token := newToken("exec-")
	e.tickets[token] = &ticket{
		Token: token, OrchestrationID: o.ID, BatchID: b.ID, SessionID: b.SessionID,
		Role: b.Kind, Window: window, Attempt: b.Attempts, ExpiresAt: now + TicketTTL,
	}
	e.store.AppendLog(o.ID, LogEntry{Kind: "start", Batch: b.ID, Why: "StartBatch 成功，attempts=" + fmt.Sprint(b.Attempts), Decision: model})
	result := StartResponse{
		ExecutionToken: token, Prompt: prompt, Model: model, Scope: scope,
		BatchID: b.ID, Attempt: b.Attempts, Kind: b.Kind, ReviewOf: b.ReviewOf,
	}
	event := e.changedEventOf(o)
	e.mu.Unlock()
	e.emit(event.name, event.payload)
	return result, nil
}

func focusedModel(o *Orchestration, b *Batch) string {
	if b.Kind == KindReview {
		if b.FinalReview {
			return o.Policy.FinalReviewModel
		}
		return o.Policy.ReviewModel
	}
	ref := b.Model.First
	if b.Attempts > 1 && b.Model.Retry != "" {
		ref = b.Model.Retry
	}
	if !o.Policy.AllowWorkerModels || ref == "" {
		return ""
	}
	for _, allowed := range o.Policy.AllowedWorkerModels {
		if allowed == ref {
			return ref
		}
	}
	return ""
}

// AbortStart 起轮前基础设施失败：吊销票据、清 claim、回到 pending 并回滚 attempts。
// 只接受与本次 orchestration/batch/window 绑定且仍在基础设施失败窗口内的票据，
// 旧票据/过期 claim 不能把正在跑的批次打回 pending。
func (e *Engine) AbortStart(req AbortRequest, window, workspace string) error {
	e.mu.Lock()
	o := e.items[req.OrchestrationID]
	if o == nil {
		e.mu.Unlock()
		return fmt.Errorf("编排不存在")
	}
	if o.Status == StatusStopped || o.Status == StatusFault {
		e.mu.Unlock()
		return fmt.Errorf("编排已停止或故障，不能回滚起轮")
	}
	if workspace != "" && cleanAbs(workspace) != cleanAbs(workspaceRoot(o)) {
		e.mu.Unlock()
		return fmt.Errorf("编排属于其它工作区")
	}
	b := findBatch(o, req.BatchID)
	if b == nil {
		e.mu.Unlock()
		return fmt.Errorf("批次不存在")
	}
	cl := e.claims[req.Token]
	tk := e.tickets[req.Token]
	if cl == nil && tk == nil {
		e.mu.Unlock()
		return fmt.Errorf("票据无效")
	}
	now := nowMs()
	if cl != nil {
		if cl.OrchestrationID != o.ID || cl.BatchID != b.ID || (cl.Window != "" && window != "" && cl.Window != window) {
			e.mu.Unlock()
			return fmt.Errorf("认领票据不属于该批次/窗口")
		}
		if b.Status != BatchDispatched {
			e.mu.Unlock()
			return fmt.Errorf("批次不在待起轮状态，不能回滚认领")
		}
		delete(e.claims, req.Token)
		e.releaseClaimLocked(o, b)
	} else {
		abortedAttempt := b.Attempts
		if tk.OrchestrationID != o.ID || tk.BatchID != b.ID || tk.Attempt != b.Attempts ||
			tk.SessionID != b.SessionID || (tk.Window != "" && window != "" && tk.Window != window) {
			e.mu.Unlock()
			return fmt.Errorf("执行票据与当前批次不匹配（可能已被重派）")
		}
		if b.Status != BatchRunning {
			e.mu.Unlock()
			return fmt.Errorf("批次不在执行中状态，不能回滚起轮")
		}
		// 只有「起轮基础设施失败」的短窗口允许回滚；模型请求已经发出去后必须走 turn_failed。
		if b.DispatchedAt > 0 && now-b.DispatchedAt > 60_000 {
			e.mu.Unlock()
			return fmt.Errorf("起轮已超过 60 秒，不能按基础设施失败回滚；请让本轮回合以 turn_failed 结束")
		}
		delete(e.tickets, req.Token)
		e.releaseClaimLocked(o, b)
		if b.Attempts > 0 {
			b.Attempts--
		}
		kept := b.Receipts[:0]
		for _, rec := range b.Receipts {
			if rec.Attempt != abortedAttempt {
				kept = append(kept, rec)
			}
		}
		b.Receipts = kept
		b.History = append(b.History, HistoryEntry{
			Attempt: abortedAttempt, SessionID: b.SessionID, Status: "abort_start", At: now,
			Reason: truncateRunes(req.Reason, 500),
		})
	}
	b.DispatchRetries++
	b.SessionID = ""
	b.Deadline, b.DispatchedAt, b.Frozen, b.RemainingMs = 0, 0, false, 0
	b.TurnWaiting = false
	b.Report = nil
	if b.DispatchRetries >= MaxDispatchRetries {
		b.Status = BatchBlocked
		b.FailureReason = ReasonDispatchUnavailable
		detail := fmt.Sprintf("连续 %d 次起轮失败（宿主不可用/建会话失败），最后一次：%s",
			b.DispatchRetries, truncateRunes(req.Reason, 300))
		e.enqueueArbitrationLocked(o, b.ID, ReasonDispatchUnavailable, detail, now)
		e.store.AppendLog(o.ID, LogEntry{Kind: "dispatch-failed", Batch: b.ID, Why: detail})
	} else {
		b.Status = BatchPending
	}
	o.UpdatedAt = now
	e.applyDeferredStatusLocked(o)
	if err := e.store.Save(o); err != nil {
		e.mu.Unlock()
		return err
	}
	e.store.AppendLog(o.ID, LogEntry{Kind: "abort-start", Batch: b.ID, Why: truncateRunes(req.Reason, 300), Decision: "批次回到 pending"})
	abortRoot, abortStatus := workspaceRoot(o), o.Status
	abortSummary := summarizeOrchestration(o)
	e.mu.Unlock()
	e.emit(changedEventName, map[string]any{"root": abortRoot, "orchestrationId": o.ID, "status": abortStatus, "summary": abortSummary})
	e.scheduleTick()
	return nil
}

func (e *Engine) releaseClaimLocked(o *Orchestration, b *Batch) {
	for tok, cl := range e.claims {
		if cl.OrchestrationID == o.ID && cl.BatchID == b.ID {
			delete(e.claims, tok)
		}
	}
	b.ClaimedBy, b.ClaimedAt = "", 0
}

// AuthorizeWrite 是受控写路径的 Go 侧闸；每次调用都记 writeLog（拒绝也记）。
func (e *Engine) AuthorizeWrite(token, absPath string) WriteResult {
	now := nowMs()
	e.mu.Lock()
	defer e.mu.Unlock()
	tk := e.tickets[token]
	if tk == nil || tk.ExpiresAt < now {
		return WriteResult{Allowed: false, Message: "执行票据无效或已过期"}
	}
	o := e.items[tk.OrchestrationID]
	if o == nil || o.Status == StatusStopped || o.Status == StatusFault {
		return WriteResult{Allowed: false, Message: "编排已停止或故障，写入被拒绝"}
	}
	b := findBatch(o, tk.BatchID)
	if b == nil || b.SessionID != tk.SessionID || b.Attempts != tk.Attempt || b.Status != BatchRunning {
		return WriteResult{Allowed: false, Message: "执行票据与当前批次不匹配（可能已被重派）"}
	}
	rel, err := authorizePath(b.Workspace, b.Owns, absPath)
	entry := WriteLogEntry{Attempt: b.Attempts, At: now, Path: rel}
	if rel == "" {
		entry.Path = filepath.ToSlash(filepath.Clean(absPath))
	}
	if err != nil {
		entry.Denied = true
		entry.Reason = err.Error()
		b.WriteLog = append(b.WriteLog, entry)
		if len(b.WriteLog) > 500 {
			b.WriteLog = b.WriteLog[len(b.WriteLog)-500:]
		}
		o.UpdatedAt = now
		_ = e.store.Save(o)
		e.store.AppendLog(o.ID, LogEntry{Kind: "write-denied", Batch: b.ID, Why: err.Error(), Input: map[string]any{"path": rel, "owns": b.Owns}})
		return WriteResult{Allowed: false, Rel: rel, Message: err.Error()}
	}
	b.WriteLog = append(b.WriteLog, entry)
	if len(b.WriteLog) > 500 {
		b.WriteLog = b.WriteLog[len(b.WriteLog)-500:]
	}
	o.UpdatedAt = now
	_ = e.store.Save(o)
	return WriteResult{Allowed: true, Rel: rel}
}
