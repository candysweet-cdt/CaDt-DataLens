// report.go：回合事实、报告鉴权与验收结果应用。保存错误的回传约定不同于后台巡检。
// 与 engine.go 共用 Engine；文件拆分不新增生命周期或锁。
package orchestration

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
)

// TurnEvent 回合生命周期事实：审批等待与全局暂停独立冻结时限。
func (e *Engine) TurnEvent(req TurnEventRequest) error {
	e.mu.Lock()
	tk := e.tickets[req.Token]
	if tk == nil || tk.ExpiresAt < nowMs() {
		e.mu.Unlock()
		return fmt.Errorf("执行票据无效或已过期")
	}
	o := e.items[tk.OrchestrationID]
	if o == nil {
		e.mu.Unlock()
		return fmt.Errorf("编排不存在")
	}
	b := findBatch(o, tk.BatchID)
	if b == nil || b.SessionID != tk.SessionID || b.Attempts != tk.Attempt {
		e.mu.Unlock()
		return fmt.Errorf("票据与当前批次不匹配")
	}
	now := nowMs()
	switch req.Kind {
	case "turn_started":
		// stopped / blocked 后的迟到恢复事件不能重设 deadline。
		if b.Status != BatchRunning && b.Status != BatchReviewing {
			break
		}
		if b.DispatchedAt == 0 {
			b.DispatchedAt = now
		}
		// 已冻结的时限交 applyDeferredStatusLocked 恢复，全局仍暂停时不能提前解冻。
		b.TurnWaiting = false
		if !b.Frozen && b.Deadline == 0 {
			b.Deadline = now + effectiveTimeout(o, b)
		}
	case "waiting_user", "waiting_approval":
		if b.Status != BatchRunning && b.Status != BatchReviewing {
			break
		}
		b.TurnWaiting = true
		if !b.Frozen && b.Deadline > 0 {
			remaining := b.Deadline - now
			if remaining < 0 {
				remaining = 0
			}
			b.RemainingMs = remaining
		}
		b.Frozen = true
		b.Deadline = 0
	case "turn_finished":
		if b.Status == BatchRunning && b.Report == nil {
			e.endAttemptLocked(o, b, ReasonNoReport, "回合自然结束但没有调用 orchestration_report", now)
		}
	case "turn_failed":
		// 报告已经受理并进入 verifying / 终态后，回合收尾错误不再回滚业务事实。
		if b.Status != BatchRunning && b.Status != BatchReviewing {
			break
		}
		reason := strings.ToLower(req.Reason)
		if strings.Contains(reason, "user") || strings.Contains(reason, "stop") {
			entry := HistoryEntry{Attempt: b.Attempts, SessionID: b.SessionID, Status: ReasonUserStopped, At: now, Reason: truncateRunes(req.Reason, 500)}
			b.History = append(b.History, entry)
			b.Status = BatchBlocked
			b.FailureReason = ReasonUserStopped
			b.TurnWaiting = false
			b.SessionID = ""
			b.Deadline, b.Frozen = 0, false
			e.enqueueArbitrationLocked(o, b.ID, ReasonUserStopped, "执行会话被用户停止", now)
			e.store.AppendLog(o.ID, LogEntry{Kind: "turn-failed", Batch: b.ID, Why: "用户停止，不自动重试"})
		} else {
			e.endAttemptLocked(o, b, ReasonNoReport, "回合失败："+req.Reason, now)
		}
	default:
		e.mu.Unlock()
		return fmt.Errorf("未知回合事件：%s", req.Kind)
	}
	e.applyDeferredStatusLocked(o)
	o.UpdatedAt = now
	if err := e.store.Save(o); err != nil {
		e.mu.Unlock()
		return err
	}
	event := e.changedEventOf(o)
	e.mu.Unlock()
	e.emit(event.name, event.payload)
	e.scheduleTick()
	return nil
}

// Report 受执行票据保护的完成/阻塞/审查回报。
func (e *Engine) Report(token string, rawReport string) (ReportResult, error) {
	if len(rawReport) > 1<<20 {
		return ReportResult{}, fmt.Errorf("报告过大（上限 1 MB）")
	}
	var report Report
	// 不启用 DisallowUnknownFields：review 问题是自由结构，模型多给一个解释字段
	// 不该让整份完成回报被拒。身份与状态仍由票据 + 枚举强校验。
	if err := json.Unmarshal([]byte(rawReport), &report); err != nil {
		return ReportResult{}, fmt.Errorf("报告格式无效：%w", err)
	}
	report.BatchID = strings.TrimSpace(report.BatchID)
	report.ReportID = strings.TrimSpace(report.ReportID)
	if report.ReportID == "" || len(report.ReportID) > 128 {
		return ReportResult{}, fmt.Errorf("缺少合法 reportId（<=128 字符）")
	}
	report.Notes = truncateRunes(report.Notes, 6000)
	report.BlockingIssue = truncateRunes(report.BlockingIssue, 2000)
	report.AutonomousChoice = truncateRunes(report.AutonomousChoice, 2000)
	if len(report.ChangedFiles) > 200 {
		report.ChangedFiles = report.ChangedFiles[:200]
	}
	if len(report.VerifySelf) > 20 {
		report.VerifySelf = report.VerifySelf[:20]
	}
	if report.Question != nil {
		report.Question.Text = truncateRunes(report.Question.Text, 2000)
		if report.Question.TimeoutSec > 3600 {
			report.Question.TimeoutSec = 3600
		}
		if len(report.Question.Options) > 8 {
			report.Question.Options = report.Question.Options[:8]
		}
		for i := range report.Question.Options {
			report.Question.Options[i].Label = truncateRunes(report.Question.Options[i].Label, 200)
		}
	}
	if report.Review != nil {
		if len(report.Review.Blocking) > 50 {
			report.Review.Blocking = report.Review.Blocking[:50]
		}
		if len(report.Review.ShouldFix) > 50 {
			report.Review.ShouldFix = report.Review.ShouldFix[:50]
		}
		if len(report.Review.Suggestions) > 50 {
			report.Review.Suggestions = report.Review.Suggestions[:50]
		}
	}
	report.At = 0
	report.Digest = ""
	canonical, _ := json.Marshal(report)
	sum := sha256.Sum256(canonical)
	digest := hex.EncodeToString(sum[:])
	e.mu.Lock()
	tk := e.tickets[token]
	if tk == nil || tk.ExpiresAt < nowMs() {
		e.mu.Unlock()
		return ReportResult{}, fmt.Errorf("执行票据无效或已过期")
	}
	o := e.items[tk.OrchestrationID]
	if o == nil || o.Status == StatusStopped || o.Status == StatusFault {
		e.mu.Unlock()
		return ReportResult{}, fmt.Errorf("编排已停止或故障，报告被拒绝")
	}
	b := findBatch(o, tk.BatchID)
	if b == nil {
		e.mu.Unlock()
		return ReportResult{}, fmt.Errorf("批次不存在")
	}
	if strings.TrimSpace(report.BatchID) != b.ID {
		e.mu.Unlock()
		return ReportResult{}, fmt.Errorf("batchId 与执行票据不符：本会话绑定的是 %s，不要提交他人的报告", b.ID)
	}
	if b.SessionID != tk.SessionID || b.Attempts != tk.Attempt {
		e.mu.Unlock()
		return ReportResult{}, fmt.Errorf("你已被取代（attempt %d → %d），报告不再受理；如需继续请等新会话", tk.Attempt, b.Attempts)
	}
	for _, rec := range b.Receipts {
		if rec.Attempt == b.Attempts && rec.ReportID == report.ReportID {
			if rec.Digest == digest {
				e.mu.Unlock()
				return ReportResult{Accepted: true, Duplicate: true, Message: rec.Result}, nil
			}
			e.mu.Unlock()
			return ReportResult{}, fmt.Errorf("同一 reportId 的正文与上次不同，拒绝覆盖")
		}
	}
	if b.Status != BatchRunning {
		e.mu.Unlock()
		return ReportResult{}, fmt.Errorf("批次 %s 已是 %s，报告被丢弃（是否重复调用？）", b.ID, b.Status)
	}
	if b.Kind == KindReview && report.Status != "done" {
		e.mu.Unlock()
		return ReportResult{}, fmt.Errorf("审查批次只能回报 done 并提交 review 结论")
	}
	if tk.Role != RoleReview && b.Kind != KindReview {
		if report.Status == "awaiting_user" && o.Policy.AutoRun {
			e.mu.Unlock()
			return ReportResult{}, fmt.Errorf("本次编排为自主执行模式，不能请求用户输入；请自行决定并在 notes 说明理由，或报 blocked")
		}
	}
	result, err := e.applyReportLocked(o, b, &report, tk, digest)
	if err != nil {
		e.mu.Unlock()
		return ReportResult{}, err
	}
	b.TurnWaiting = false
	e.applyDeferredStatusLocked(o)
	o.UpdatedAt = nowMs()
	if err := e.store.Save(o); err != nil {
		e.mu.Unlock()
		return ReportResult{}, fmt.Errorf("保存回报失败：%w", err)
	}
	event := e.changedEventOf(o)
	e.mu.Unlock()
	e.emit(event.name, event.payload)
	e.scheduleTick()
	return ReportResult{Accepted: true, Message: result}, nil
}

func (e *Engine) applyReportLocked(o *Orchestration, b *Batch, report *Report, tk *ticket, digest string) (string, error) {
	now := nowMs()
	report.At = now
	report.Digest = digest
	result := "报告已受理"
	switch report.Status {
	case "done":
		if b.Kind == KindReview && report.Review == nil {
			return "", fmt.Errorf("审查批次回报 done 必须带 review 字段（blocking / shouldFix / suggestions）")
		}
		b.Report = report
		b.Receipts = append(b.Receipts, ReportReceipt{Attempt: b.Attempts, ReportID: report.ReportID, Digest: digest, Result: result, At: now})
		if b.FinalReview {
			e.applyFinalReviewReportLocked(o, b, report, now)
		} else {
			// 无论有没有 verify 命令，都先进入 verifying：静默屏障要求「无写入者」才继续，
			// 没有 verify 的批次由 tick 在屏障解除后直接开审查/完成。
			b.Status = BatchVerifying
			b.Deadline, b.Frozen, b.RemainingMs = 0, false, 0
			e.store.AppendLog(o.ID, LogEntry{Kind: "report", Batch: b.ID, Why: "报告 done，等待静默屏障后复跑验收"})
		}
	case "blocked":
		if strings.TrimSpace(report.BlockingIssue) == "" {
			return "", fmt.Errorf("status=blocked 时必须填写 blockingIssue")
		}
		b.Report = report
		b.History = append(b.History, HistoryEntry{
			Attempt: b.Attempts, SessionID: b.SessionID, Status: BatchBlocked, At: now,
			ReportID: report.ReportID, Reason: truncateRunes(report.BlockingIssue, 800),
			AutonomousChoice: report.AutonomousChoice,
		})
		b.Status = BatchBlocked
		b.FailureReason = "blocked"
		b.SessionID = ""
		b.Deadline, b.Frozen = 0, false
		b.Receipts = append(b.Receipts, ReportReceipt{Attempt: b.Attempts, ReportID: report.ReportID, Digest: digest, Result: result, At: now})
		e.enqueueArbitrationLocked(o, b.ID, "blocked", report.BlockingIssue, now)
	case "awaiting_user":
		if o.Policy.AutoRun {
			return "", fmt.Errorf("本次编排为自主执行模式，不能请求用户输入")
		}
		if report.Question == nil || strings.TrimSpace(report.Question.Text) == "" {
			return "", fmt.Errorf("status=awaiting_user 时必须填写 question")
		}
		q := report.Question
		if q.TimeoutSec <= 0 {
			q.TimeoutSec = 600
		}
		if q.TimeoutAction == "" {
			q.TimeoutAction = "recommended"
		}
		switch q.TimeoutAction {
		case "recommended", "wait", "abort", "ai_decide":
		default:
			return "", fmt.Errorf("timeoutAction 无效：%s", q.TimeoutAction)
		}
		b.Report = report
		b.Question = q
		b.Status = BatchAwaitingUser
		b.Frozen = true
		b.Deadline = 0
		if q.TimeoutAction != "wait" {
			b.AwaitingUntil = now + int64(q.TimeoutSec)*1000
		}
		b.Receipts = append(b.Receipts, ReportReceipt{Attempt: b.Attempts, ReportID: report.ReportID, Digest: digest, Result: result, At: now})
		e.store.AppendLog(o.ID, LogEntry{Kind: "awaiting-user", Batch: b.ID, Why: truncateRunes(q.Text, 400)})
	default:
		return "", fmt.Errorf("status 必须是 done / blocked / awaiting_user")
	}
	return result, nil
}

// applyFinalReviewReportLocked 处理终审结论：通过则 done；有阻断/应修则停下交人，
// 不自动返工（终审的意见是整体判断，机械地拆回批次会猜错范围）。
func (e *Engine) applyFinalReviewReportLocked(o *Orchestration, review *Batch, report *Report, now int64) {
	review.Review = report.Review
	review.Status = BatchDone
	review.FailureReason = ""
	review.SessionID = ""
	review.Deadline, review.Frozen, review.RemainingMs = 0, false, 0
	blocking := 0
	shouldFix := 0
	if report.Review != nil {
		blocking = len(report.Review.Blocking)
		shouldFix = len(report.Review.ShouldFix)
	}
	if blocking == 0 && shouldFix == 0 {
		review.History = append(review.History, HistoryEntry{
			Attempt: review.Attempts, Status: BatchDone, At: now,
			ReportID: report.ReportID, Reason: truncateRunes(report.Notes, 800),
		})
		e.store.AppendLog(o.ID, LogEntry{Kind: "final-review-pass", Batch: review.ID, Why: "终审通过"})
		return
	}
	review.Status = BatchBlocked
	review.FailureReason = ReasonFinalReview
	review.History = append(review.History, HistoryEntry{
		Attempt: review.Attempts, Status: BatchBlocked, At: now, Problems: append(append([]ReviewIssue{}, report.Review.Blocking...), report.Review.ShouldFix...),
		ReportID: report.ReportID, Reason: truncateRunes(report.Notes, 800),
	})
	detail := fmt.Sprintf("终审阻断 %d 项、应修 %d 项；处理后可裁决通过或重派终审。", blocking, shouldFix)
	e.enqueueArbitrationLocked(o, review.ID, ReasonFinalReview, detail, now)
	e.store.AppendLog(o.ID, LogEntry{Kind: "final-review-blocked", Batch: review.ID, Why: detail})
}
