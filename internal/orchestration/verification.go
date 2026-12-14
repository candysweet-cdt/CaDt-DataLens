// verification.go：验收静默屏障与终审调度。执行器仍在 verify.go，按编排保留在途任务。
// 与 engine.go 共用 Engine；文件拆分不新增生命周期或锁。
package orchestration

import (
	"fmt"
	"strings"
)

func (e *Engine) pendingVerifyLocked(o *Orchestration) *Batch {
	if e.verifyJobs[o.ID] {
		return nil
	}
	if !verifyBarrierClear(o) {
		return nil // 静默屏障：有人还在写/审查，验收不启动
	}
	for i := range o.Batches {
		if o.Batches[i].Status == BatchVerifying {
			e.verifyJobs[o.ID] = true
			cp := o.Batches[i]
			return &cp
		}
	}
	return nil
}

// verifyBarrierClear：同一个工作区没有正在写入/审查的 Worker，才允许验收或审查继续。
func verifyBarrierClear(o *Orchestration) bool {
	for i := range o.Batches {
		switch o.Batches[i].Status {
		case BatchRunning, BatchDispatched, BatchReviewing:
			return false
		}
	}
	return true
}

// maybeStartVerifyLocked 在无 verify 命令时直接推进到审查/完成（仍须静默屏障）。
func (e *Engine) maybeStartVerifyLocked(o *Orchestration) bool {
	if !verifyBarrierClear(o) {
		return false
	}
	changed := false
	for i := range o.Batches {
		b := &o.Batches[i]
		if b.Status != BatchVerifying || len(b.Verify) > 0 {
			continue
		}
		e.advanceAfterVerifyLocked(o, b, true, "")
		changed = true
	}
	return changed
}

func (e *Engine) makeVerifyJob(orchID, batchID string) func() {
	return func() {
		e.mu.Lock()
		o := e.items[orchID]
		if o == nil {
			delete(e.verifyJobs, orchID)
			e.mu.Unlock()
			return
		}
		b := findBatch(o, batchID)
		if b == nil || b.Status != BatchVerifying {
			delete(e.verifyJobs, orchID)
			e.mu.Unlock()
			return
		}
		workspace := workspaceRoot(o)
		specs := append([]VerifySpec(nil), b.Verify...)
		e.mu.Unlock()

		results := runVerifyAll(workspace, specs, e.deps.RunVerify)
		failed := false
		for _, res := range results {
			if res.ExitCode != 0 {
				failed = true
				break
			}
		}
		var emits []eventOut
		e.mu.Lock()
		delete(e.verifyJobs, orchID)
		o = e.items[orchID]
		if o != nil {
			b = findBatch(o, batchID)
			if b != nil && b.Status == BatchVerifying {
				if failed {
					summary := verifyFailureSummary(results)
					e.endAttemptLocked(o, b, ReasonVerifyFailed, summary, nowMs())
					e.store.AppendLog(o.ID, LogEntry{Kind: "verify", Batch: b.ID, Why: "验收失败", Decision: truncateRunes(summary, 800)})
				} else {
					e.advanceAfterVerifyLocked(o, b, true, "")
					e.store.AppendLog(o.ID, LogEntry{Kind: "verify", Batch: b.ID, Why: "验收通过"})
				}
				e.applyDeferredStatusLocked(o)
				o.UpdatedAt = nowMs()
				if err := e.store.Save(o); err != nil {
					e.logf("warn", "orchestration: 保存验收结果失败：%v", err)
				}
				emits = append(emits, e.changedEventOf(o))
			}
		}
		e.mu.Unlock()
		for _, ev := range emits {
			e.emit(ev.name, ev.payload)
		}
		e.scheduleTick()
	}
}

// advanceAfterVerifyLocked：验收绿后直接完成。逐批审查已取消（质量门由全部收尾后的终审统一做），
// 这里不再有中间态，过 = done、不过 = 返工/失败。
func (e *Engine) advanceAfterVerifyLocked(o *Orchestration, b *Batch, pass bool, summary string) {
	if !pass {
		e.endAttemptLocked(o, b, ReasonVerifyFailed, summary, nowMs())
		return
	}
	e.finishWorkLocked(o, b, nowMs())
}

// ensureFinalReviewsLocked 在全部工作收尾后创建终审批次。
// 终审是独立的只读批次（不是 spawn_agent 子代理）：沿用同一条 claim/start 路径，
// 模型留空时由前端创建会话时继承母会话，不在 Router 里猜模型。
func (e *Engine) ensureFinalReviewsLocked(o *Orchestration) bool {
	if !o.Policy.FinalReview || len(finalReviewBatches(o)) > 0 {
		return false
	}
	if !allWorkDoneOrSkipped(o) {
		return false
	}
	count := o.Policy.FinalReviewCount
	if count <= 0 {
		count = 1
	}
	if count > MaxFinalReviews {
		count = MaxFinalReviews
	}
	for i := 1; i <= count; i++ {
		id := fmt.Sprintf("final-review-%d", i)
		o.Batches = append(o.Batches, Batch{
			ID: id, Title: "终审：" + o.Title, Kind: KindReview, FinalReview: true,
			Workspace: workspaceRoot(o), Spec: finalReviewSpecFor(o, i, count),
			Owns: []string{}, DependsOn: []string{},
			Model:  ModelSpec{First: o.Policy.FinalReviewModel},
			Status: BatchPending, Activated: true,
		})
	}
	e.store.AppendLog(o.ID, LogEntry{
		Kind: "final-review-created", Why: fmt.Sprintf("全部批次完成，创建 %d 个终审批次", count),
	})
	return true
}

func finalReviewIndex(o *Orchestration, id string) int {
	for i, b := range finalReviewBatches(o) {
		if b.ID == id {
			return i + 1
		}
	}
	return 1
}

// resetFinalReviewsForReworkLocked：work 批次在终审之后被重派/跳过时，旧终审结论立即失效。
// 终审正在执行则拒绝改 work（避免 review 会话审到移动目标）；否则把终审批次重置为待派发，
// 并关闭它们遗留的 L2 事件，等新结果收尾后重新终审。
func (e *Engine) resetFinalReviewsForReworkLocked(o *Orchestration, reason string, now int64) error {
	finals := finalReviewBatches(o)
	if len(finals) == 0 {
		return nil
	}
	for _, b := range finals {
		if batchActive(b.Status) {
			return fmt.Errorf("终审正在执行，不能重派/跳过已完成批次；请先等终审收尾")
		}
	}
	ids := make(map[string]bool, len(finals))
	for _, b := range finals {
		ids[b.ID] = true
		b.Status = BatchPending
		b.Attempts = 0
		b.Report = nil
		b.Review = nil
		b.Receipts = nil
		b.Question, b.AwaitingUntil = nil, 0
		b.SessionID = ""
		b.FailureReason = ""
		b.Deadline, b.Frozen, b.RemainingMs = 0, false, 0
	}
	for i := range o.ArbitrationQueue {
		ev := &o.ArbitrationQueue[i]
		if !ev.Resolved && ids[ev.BatchID] {
			ev.Resolved = true
			ev.Resolution = "终审因 " + reason + " 失效"
		}
	}
	e.store.AppendLog(o.ID, LogEntry{Kind: "final-review-reset", Why: "批次 " + reason + "，旧终审结论作废"})
	return nil
}

func finalReviewSpecFor(o *Orchestration, index, count int) string {
	var sb strings.Builder
	fmt.Fprintf(&sb, "你是只读终审者（%d/%d）。这不是逐批审查：请从整份编排的目标出发，检查所有批次的改动合起来是否成立。\n\n", index, count)
	fmt.Fprintf(&sb, "总目标：%s\n\n工作批次与逐批审查结论：\n", o.Goal)
	for _, b := range workBatches(o) {
		notes := ""
		if b.Report != nil {
			notes = strings.TrimSpace(b.Report.Notes)
		}
		fmt.Fprintf(&sb, "- %s「%s」%s\n  · 写了：%s\n  · 结论：%s\n",
			b.ID, b.Title, b.Status, summarizeWriteDirs(b.WriteLog, 300), truncateRunes(notes, 300))
		if b.Review != nil {
			fmt.Fprintf(&sb, "  · 逐批审查：blocking=%d shouldFix=%d suggestions=%d\n",
				len(b.Review.Blocking), len(b.Review.ShouldFix), len(b.Review.Suggestions))
		}
	}
	sb.WriteString("\n终审要求：\n")
	sb.WriteString("- 只读；不得修改任何文件。\n")
	sb.WriteString("- 以各批 writeLog 与工作区当前内容为准，不要把工作区既有未提交改动归到本次编排。\n")
	sb.WriteString("- 检查跨批次接口/接线是否真的接上；对“已修的接线类断言”做反向验证：删掉实现，测试会不会红。\n")
	sb.WriteString("- 只报会影响目标或交付质量的问题；不要重复逐批审查已经确认的细节。\n")
	fmt.Fprintf(&sb, "- 收尾必须调用 orchestration_report（batchId=final-review-%d），用 review 字段给出 blocking / shouldFix / suggestions。\n", index)
	return sb.String()
}
