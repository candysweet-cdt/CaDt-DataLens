package orchestration

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// ===== 测试夹具 =====
func testWorkspace(t *testing.T) string {
	t.Helper()
	ws := t.TempDir()
	if err := os.MkdirAll(filepath.Join(ws, "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	return ws
}

func testEngine(t *testing.T, deps Deps) *Engine {
	t.Helper()
	if deps.Emit == nil {
		deps.Emit = func(string, any) {}
	}
	if deps.WorkspaceAvailable == nil {
		deps.WorkspaceAvailable = func(string) bool { return true }
	}
	engine := NewEngine(filepath.Join(t.TempDir(), "orchestrations"), deps)
	// 先于 t.TempDir 的清理注册（LIFO）：等异步巡检落盘完再删目录，避免 Windows 竞态。
	t.Cleanup(engine.waitTicks)
	return engine
}

func basePlan(ws string, id string) PlanRequest {
	return PlanRequest{
		Title: "测试编排", Goal: "把测试做完", Workspace: ws,
		ParentSessionID: "parent-1", ArbiterSessionID: "parent-1", ArbiterModelRef: "model/a",
		Policy: Policy{
			Scope: "edit", MaxParallel: 1, MaxAttemptsPerBatch: 2,
			BatchTimeoutMs: 5000, AuditIdleMs: 12000,
			ReviewExplicit: true, Review: false,
		},
		Batches: []BatchPlan{{
			ID: id, Title: "实现", Spec: "改 src", Owns: []string{"src/**"},
			DependsOn: []string{}, Verify: []VerifySpec{{File: "go", Args: []string{"version"}}},
		}},
	}
}

// waitFor 轮询等待条件成立（最多 4 秒）。
//
// 它只读状态、不推进状态：适合「另一个 goroutine 会推进」的场景。若推进只发生在
// supervisor 巡检里（周期 5s > 这里的 4s 期限），光等一定会超时——所以超时后兜底
// 主动驱动若干轮巡检再判一次（修墙钟依赖：awaiting_user 回答后的重派发
// 就是这类，曾以「偶发」形态出现在全量并发跑里）。要一开始就确定，用 tickUntil。
func waitFor(t *testing.T, engine *Engine, id string, pred func(*Orchestration) bool) *Orchestration {
	t.Helper()
	deadline := time.Now().Add(4 * time.Second)
	for time.Now().Before(deadline) {
		view, err := engine.Get(id, "")
		if err == nil && pred(view.Orchestration) {
			return view.Orchestration
		}
		time.Sleep(10 * time.Millisecond)
	}
	// 兜底：主动推进巡检，把「等后台 5s ticker」变成确定的推进。
	for i := 0; i < 20; i++ {
		if view, err := engine.Get(id, ""); err == nil && pred(view.Orchestration) {
			return view.Orchestration
		}
		engine.tickAll()
	}
	view, _ := engine.Get(id, "")
	if view != nil {
		t.Fatalf("等待条件超时（含 20 轮主动巡检）；当前状态：%s / %s", view.Orchestration.Status, view.Batches[0].Status)
	}
	t.Fatal("等待条件超时：编排不存在")
	return nil
}

// tickUntil 主动驱动巡检直到条件成立：不依赖墙钟，也不依赖后台 supervisor 的 5s ticker。
//
// 为什么要它：有些状态推进（例如 awaiting_user 回答后重新派发）只发生在巡检里，
// 而 waitFor 的 4s 期限比 supervisor 的 5s 周期还短——能不能过取决于别处是否恰好
// 触发过一次 scheduleTick，属于典型的墙钟依赖（全量并发时偶发超时）。
// tickAll 与后台巡检走同一把锁、同一段判定，因此同步调用它得到的推进是确定的。
func tickUntil(t *testing.T, engine *Engine, id string, pred func(*Orchestration) bool) *Orchestration {
	t.Helper()
	const maxRounds = 20
	for i := 0; i < maxRounds; i++ {
		if view, err := engine.Get(id, ""); err == nil && pred(view.Orchestration) {
			return view.Orchestration
		}
		engine.tickAll()
	}
	view, _ := engine.Get(id, "")
	if view != nil {
		t.Fatalf("推进 %d 轮巡检后条件仍未成立；当前状态：%s / %s",
			maxRounds, view.Orchestration.Status, view.Batches[0].Status)
	}
	t.Fatal("推进巡检后编排不存在")
	return nil
}

func claimAndStart(t *testing.T, engine *Engine, ws, id, batchID string, attempt int) StartResponse {
	t.Helper()
	claim := engine.ClaimBatch(id, batchID, attempt, "win-1", ws)
	if !claim.OK {
		t.Fatalf("ClaimBatch 失败：%s", claim.Reason)
	}
	res, err := engine.StartBatch(StartRequest{
		OrchestrationID: id, BatchID: batchID, ClaimToken: claim.ClaimToken,
		SessionID: "session-" + batchID + "-" + string(rune('0'+attempt)),
	}, "win-1", ws)
	if err != nil {
		t.Fatalf("StartBatch 失败：%v", err)
	}
	return res
}

// ===== 校验与预演测试 =====
func TestValidatePlanAndDryRun(t *testing.T) {
	ws := testWorkspace(t)
	req := basePlan(ws, "B2")
	req.Batches = []BatchPlan{
		{ID: "B1", Title: "基础", Spec: "s", Owns: []string{"src/a/**"}},
		{ID: "B2", Title: "依赖", Spec: "s", Owns: []string{"src/b/**"}, DependsOn: []string{"B1"}},
		{ID: "B3", Title: "并行", Spec: "s", Owns: []string{"docs/**"}},
	}
	req.Policy.MaxParallel = 2
	req.Policy.ReviewExplicit = false
	req.Policy.Review = false
	plan, errs := ValidatePlan(req)
	if len(errs) > 0 {
		t.Fatalf("计划应通过：%v", errs)
	}
	preview := PlanDryRun(plan)
	if !preview.Valid {
		t.Fatalf("dry-run 应有效：%v", preview.Errors)
	}
	if len(preview.Waves) != 2 {
		t.Fatalf("应有两个执行波次，实际 %v", preview.Waves)
	}
	first := strings.Join(preview.Waves[0], ",")
	if !strings.Contains(first, "B1") || !strings.Contains(first, "B3") {
		t.Fatalf("第一波应并发 B1/B3：%v", preview.Waves)
	}
	if strings.Contains(first, "B2") {
		t.Fatalf("B2 不应在依赖完成前派发：%v", preview.Waves)
	}
	if preview.ReviewEnabled {
		t.Fatal("逐批审查已取消，dry-run 不应再报审查门开启")
	}

	req.Batches[0].DependsOn = []string{"B2"}
	if _, errs := ValidatePlan(req); len(errs) == 0 || !strings.Contains(strings.Join(errs, "；"), "成环") {
		t.Fatalf("应拒绝依赖成环：%v", errs)
	}

	req = basePlan(ws, "B1")
	req.Batches[0].Owns = []string{"../escape/**"}
	if _, errs := ValidatePlan(req); len(errs) == 0 {
		t.Fatal("应拒绝 owns 逃逸")
	}
	req = basePlan(ws, "B1")
	req.Batches[0].Verify = []VerifySpec{{File: "cmd", Args: []string{"/c", "echo hi"}}}
	if _, errs := ValidatePlan(req); len(errs) == 0 {
		t.Fatal("应拒绝 shell 包装器")
	}
	// 未授权模型时，审查/终审模型必须真的被清掉（不能只清 req.Policy 再被 policy 覆盖）。
	req = basePlan(ws, "B1")
	req.Policy.AllowWorkerModels = false
	req.Policy.ReviewModel = "a|b"
	req.Policy.FinalReview = true
	req.Policy.FinalReviewModel = "c|d"
	cleaned, errs := ValidatePlan(req)
	if len(errs) > 0 {
		t.Fatalf("未授权模型应忽略而不是报错：%v", errs)
	}
	if cleaned.Policy.ReviewModel != "" || cleaned.Policy.FinalReviewModel != "" {
		t.Fatalf("未授权模型未被清掉：%+v", cleaned.Policy)
	}
}

func TestOwnsPathGate(t *testing.T) {
	ws := testWorkspace(t)
	rel, err := authorizePath(ws, []string{"src/**"}, filepath.Join(ws, "src", "a", "b.js"))
	if err != nil || rel != "src/a/b.js" {
		t.Fatalf("根内应放行：rel=%q err=%v", rel, err)
	}
	if _, err := authorizePath(ws, []string{"src/**"}, filepath.Join(ws, "other", "b.js")); err == nil {
		t.Fatal("owns 外应拒绝")
	}
	if _, err := authorizePath(ws, []string{"src/**"}, filepath.Join(ws, "..", "outside.js")); err == nil {
		t.Fatal("工作区外应拒绝")
	}
	if ownsIntersect([]string{"src/*.js"}, []string{"src/**"}) != true {
		t.Fatal("可能相交必须按相交处理")
	}
	if ownsIntersect([]string{"src/**"}, []string{"docs/**"}) != false {
		t.Fatal("不同前缀应判为不相交")
	}
}

// ===== 派单报告验证流程 =====
func TestCreateDispatchReportVerifyDone(t *testing.T) {
	ws := testWorkspace(t)
	var verifyCalls atomic.Int32
	engine := testEngine(t, Deps{RunVerify: func(workspace string, spec VerifySpec) VerifyResult {
		verifyCalls.Add(1)
		return VerifyResult{File: spec.File, ExitCode: 0}
	}})
	plan := basePlan(ws, "B1")
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatalf("创建失败：%v", err)
	}
	o := waitFor(t, engine, res.ID, func(o *Orchestration) bool {
		return o.Batches[0].Status == BatchDispatched
	})
	start := claimAndStart(t, engine, ws, res.ID, "B1", 1)
	write := engine.AuthorizeWrite(start.ExecutionToken, filepath.Join(ws, "src", "a.js"))
	if !write.Allowed {
		t.Fatalf("owns 内写入应放行：%s", write.Message)
	}
	report := `{"batchId":"B1","reportId":"r1","status":"done","notes":"完成","changedFiles":["src/a.js"]}`
	first, err := engine.Report(start.ExecutionToken, report)
	if err != nil || !first.Accepted {
		t.Fatalf("回报失败：%v / %+v", err, first)
	}
	second, err := engine.Report(start.ExecutionToken, report)
	if err != nil || !second.Duplicate {
		t.Fatalf("同一报告应幂等返回：err=%v res=%+v", err, second)
	}
	o = waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Status == StatusDone })
	if o.Batches[0].Status != BatchDone {
		t.Fatalf("批次应完成：%s", o.Batches[0].Status)
	}
	if verifyCalls.Load() == 0 {
		t.Fatal("编排器必须自己复跑 verify")
	}
	if len(o.Batches[0].WriteLog) == 0 {
		t.Fatal("放行写入应记 writeLog")
	}
}

func TestFinalReviewGatesDoneAndInheritsParentModel(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	plan.Policy.Review = false
	plan.Policy.ReviewExplicit = true
	plan.Policy.MaxParallel = 2
	plan.Policy.FinalReview = true
	plan.Policy.FinalReviewCount = 2
	plan.Policy.FinalReviewModel = "" // 留空 = 继承母会话
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	work := claimAndStart(t, engine, ws, res.ID, "B1", 1)
	if _, err := engine.Report(work.ExecutionToken, `{"batchId":"B1","reportId":"r1","status":"done","notes":"ok"}`); err != nil {
		t.Fatal(err)
	}
	o := waitFor(t, engine, res.ID, func(o *Orchestration) bool {
		finals := finalReviewBatches(o)
		return len(finals) == 2 && finals[0].Status == BatchDispatched && finals[1].Status == BatchDispatched
	})
	finals := finalReviewBatches(o)
	if finals[0].ReviewOf != "" || !finals[0].FinalReview {
		t.Fatalf("终审批次结构错误：%+v", finals[0])
	}
	for _, b := range finals {
		start := claimAndStart(t, engine, ws, res.ID, b.ID, 1)
		if start.Model != "" {
			t.Fatalf("留空模型应继承母会话（模型串为空），实际 %q", start.Model)
		}
		if _, err := engine.Report(start.ExecutionToken,
			`{"batchId":"`+b.ID+`","reportId":"fr-`+b.ID+`","status":"done","notes":"通过","review":{"blocking":[],"shouldFix":[],"suggestions":[]}}`); err != nil {
			t.Fatal(err)
		}
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Status == StatusDone })
}

func TestFinalReviewFindingsNeedHumanAcceptance(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	plan.Policy.Review = false
	plan.Policy.ReviewExplicit = true
	plan.Policy.FinalReview = true
	plan.Policy.FinalReviewCount = 1
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	work := claimAndStart(t, engine, ws, res.ID, "B1", 1)
	if _, err := engine.Report(work.ExecutionToken, `{"batchId":"B1","reportId":"r1","status":"done","notes":"ok"}`); err != nil {
		t.Fatal(err)
	}
	o := waitFor(t, engine, res.ID, func(o *Orchestration) bool {
		finals := finalReviewBatches(o)
		return len(finals) == 1 && finals[0].Status == BatchDispatched
	})
	final := finalReviewBatches(o)[0]
	start := claimAndStart(t, engine, ws, res.ID, final.ID, 1)
	if _, err := engine.Report(start.ExecutionToken,
		`{"batchId":"`+final.ID+`","reportId":"fr1","status":"done","notes":"有阻断","review":{"blocking":[{"path":"a.js","problem":"没接上"}],"shouldFix":[],"suggestions":[]}}`); err != nil {
		t.Fatal(err)
	}
	o = waitFor(t, engine, res.ID, func(o *Orchestration) bool {
		return o.Status == StatusAwaitingArbitration && len(o.ArbitrationQueue) > 0
	})
	ev := o.ArbitrationQueue[0]
	if ev.Reason != ReasonFinalReview {
		t.Fatalf("终审阻断应进入 L2：%+v", ev)
	}
	if _, err := engine.UserControl(ControlRequest{
		OrchestrationID: res.ID, Action: "resolve_arbitration",
		ExpectedEventID: ev.EventID, Answer: "接受终审意见，后续人工修",
	}, ws); err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Status == StatusDone })
}

func TestFinalReviewResetAfterWorkRetry(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	plan.Policy.Review = false
	plan.Policy.ReviewExplicit = true
	plan.Policy.FinalReview = true
	plan.Policy.FinalReviewCount = 1
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	work := claimAndStart(t, engine, ws, res.ID, "B1", 1)
	if _, err := engine.Report(work.ExecutionToken, `{"batchId":"B1","reportId":"r1","status":"done","notes":"旧结果"}`); err != nil {
		t.Fatal(err)
	}
	o := waitFor(t, engine, res.ID, func(o *Orchestration) bool {
		f := finalReviewBatches(o)
		return len(f) == 1 && f[0].Status == BatchDispatched
	})
	final := finalReviewBatches(o)[0]
	fs := claimAndStart(t, engine, ws, res.ID, final.ID, 1)
	if _, err := engine.Report(fs.ExecutionToken,
		`{"batchId":"`+final.ID+`","reportId":"fr1","status":"done","notes":"通过","review":{"blocking":[],"shouldFix":[],"suggestions":[]}}`); err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Status == StatusDone })

	// done 之后重派 work：旧终审必须作废，不能拿旧结论直接再次 done。
	if _, err := engine.UserControl(ControlRequest{
		OrchestrationID: res.ID, Action: "retry", BatchID: "B1",
	}, ws); err != nil {
		t.Fatal(err)
	}
	o = waitFor(t, engine, res.ID, func(o *Orchestration) bool {
		f := finalReviewBatches(o)
		return f[0].Status == BatchPending && f[0].Attempts == 0 && o.Status != StatusDone
	})
	if o.Status == StatusDone {
		t.Fatal("重派 work 后编排不应保持 done")
	}
	// 新 work 结果必须进入下一次终审的 spec，而不是旧的“旧结果”。
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	work2 := claimAndStart(t, engine, ws, res.ID, "B1", 1)
	if _, err := engine.Report(work2.ExecutionToken, `{"batchId":"B1","reportId":"r2","status":"done","notes":"新结果"}`); err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool {
		f := finalReviewBatches(o)
		return f[0].Status == BatchDispatched
	})
	fs2 := claimAndStart(t, engine, ws, res.ID, final.ID, 1)
	if !strings.Contains(fs2.Prompt, "新结果") {
		t.Fatalf("终审派单 prompt 应包含新结果，实际：%s", fs2.Prompt)
	}
	if _, err := engine.Report(fs2.ExecutionToken,
		`{"batchId":"`+final.ID+`","reportId":"fr2","status":"done","notes":"通过","review":{"blocking":[],"shouldFix":[],"suggestions":[]}}`); err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Status == StatusDone })
}

// ===== 尝试耗尽与状态区分 =====
func TestNoReportThenAttemptExhausted(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	start1 := claimAndStart(t, engine, ws, res.ID, "B1", 1)
	if err := engine.TurnEvent(TurnEventRequest{Token: start1.ExecutionToken, Kind: "turn_finished"}); err != nil {
		t.Fatal(err)
	}
	o := waitFor(t, engine, res.ID, func(o *Orchestration) bool {
		return o.Batches[0].Status == BatchDispatched && o.Batches[0].Attempts == 1
	})
	if o.Batches[0].FailureReason != "" && o.Batches[0].Status == BatchRunning {
		t.Fatalf("意外状态：%+v", o.Batches[0])
	}
	start2 := claimAndStart(t, engine, ws, res.ID, "B1", 2)
	if _, err := engine.Report(start1.ExecutionToken, `{"batchId":"B1","reportId":"old","status":"done"}`); err == nil {
		t.Fatal("旧尝试的报告必须被拒")
	}
	if err := engine.TurnEvent(TurnEventRequest{Token: start2.ExecutionToken, Kind: "turn_finished"}); err != nil {
		t.Fatal(err)
	}
	o = waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Status == StatusAwaitingArbitration })
	if o.Batches[0].Status != BatchFailed {
		t.Fatalf("attempts 用尽应 failed：%s", o.Batches[0].Status)
	}
	if engine.PendingArbitration(res.ID) == 0 {
		t.Fatal("应产生 L2 待仲裁事件")
	}
}

// ===== 暂停停止与超时测试 =====
func TestStalledAndUserStopAreDifferent(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	plan.Policy.BatchTimeoutMs = 80
	plan.Policy.AuditIdleMs = 500
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	claimAndStart(t, engine, ws, res.ID, "B1", 1)
	time.Sleep(120 * time.Millisecond)
	engine.tickAll()
	o := waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].FailureReason == ReasonStalled })

	// 用户停止不自动重试：直接进 L2。
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	start := claimAndStart(t, engine, ws, res.ID, "B1", 2)
	if err := engine.TurnEvent(TurnEventRequest{Token: start.ExecutionToken, Kind: "turn_failed", Reason: "user stopped"}); err != nil {
		t.Fatal(err)
	}
	o = waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchBlocked })
	if o.Batches[0].FailureReason != ReasonUserStopped {
		t.Fatalf("用户停止应保留分类：%+v", o.Batches[0])
	}
}

func TestPausedNoWindowFreezesDeadline(t *testing.T) {
	ws := testWorkspace(t)
	available := atomic.Bool{}
	available.Store(false)
	engine := testEngine(t, Deps{WorkspaceAvailable: func(string) bool { return available.Load() }})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Status == StatusPausedNoWindow })
	if o := waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchPending }); o.Status != StatusPausedNoWindow {
		t.Fatalf("无窗口时不应派发，当前 %s", o.Status)
	}
	available.Store(true)
	engine.tickAll()
	o := waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	if o.Status != StatusRunning {
		t.Fatalf("窗口回来后应恢复 running：%s", o.Status)
	}
}

func TestStopRejectsLaterReports(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	start := claimAndStart(t, engine, ws, res.ID, "B1", 1)
	if _, err := engine.UserControl(ControlRequest{OrchestrationID: res.ID, Action: "stop"}, ws); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.Report(start.ExecutionToken, `{"batchId":"B1","reportId":"late","status":"done"}`); err == nil {
		t.Fatal("停止后到达的报告必须被拒")
	}
}

func TestAutoRunRejectsAwaitingUser(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	plan.Policy.AutoRun = true
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	start := claimAndStart(t, engine, ws, res.ID, "B1", 1)
	payload := `{"batchId":"B1","reportId":"q","status":"awaiting_user","question":{"text":"选哪个？","options":[{"label":"A","recommended":true}]}}`
	if _, err := engine.Report(start.ExecutionToken, payload); err == nil || !strings.Contains(err.Error(), "自主") {
		t.Fatalf("自主模式应拒绝 awaiting_user：%v", err)
	}
}

func TestAuditorNeverChangesBusinessStatus(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	plan.Policy.BatchTimeoutMs = 200
	plan.Policy.AuditIdleMs = 1000
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	path, _ := engine.store.path(res.ID, ".json")
	old := time.Now().Add(-3 * time.Hour)
	_ = os.Chtimes(path, old, old)
	engine.auditOnce()
	o := waitFor(t, engine, res.ID, func(o *Orchestration) bool { return len(o.Audit.Anomalies) > 0 })
	if o.Status == StatusFault || o.Batches[0].Status == BatchFailed {
		t.Fatal("审计者不得修改业务状态")
	}
}

// ===== 隔离与权限测试 =====
func TestServiceWorkspaceIsolation(t *testing.T) {
	wsA := testWorkspace(t)
	wsB := testWorkspace(t)
	engine := testEngine(t, Deps{})
	// 实例化后不再切换包级 Default：引擎与调用上下文都是这个 Service 的字段。
	svc := &Service{eng: engine, calls: CallDeps{WorkspaceForCall: func(ctx context.Context) string {
		if v, _ := ctx.Value(wsKey{}).(string); v != "" {
			return v
		}
		return wsA
	}, WindowForCall: func(context.Context) string { return "win" }}}
	plan := basePlan(wsA, "B1")
	raw := mustJSON(t, plan)
	res, err := svc.OrchestrationCreate(context.Background(), raw)
	if err != nil {
		t.Fatal(err)
	}
	view, err := svc.OrchestrationGet(context.WithValue(context.Background(), wsKey{}, wsB), res.ID)
	if err == nil || view != nil {
		t.Fatal("B 工作区不应看到 A 的编排")
	}
	// Create 会异步触发一次派发巡检；等它落盘完再让 TempDir 清理，避免 Windows 删目录竞态。
	engine.waitTicks()
}

func TestServiceHarnessUsesExplicitWorkspace(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	svc := &Service{eng: engine, calls: CallDeps{
		WorkspaceForCall:  func(context.Context) string { return "" },
		WindowForCall:     func(context.Context) string { return "harness" },
		MainWindowForCall: func(context.Context) bool { return true },
	}}
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	if _, err := svc.OrchestrationCreate(context.Background(), mustJSON(t, plan)); err != nil {
		t.Fatalf("多工作区主窗口应能按会话 workspace 提交：%v", err)
	}
	list, err := svc.OrchestrationList(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || cleanAbs(list[0].Workspace) != cleanAbs(ws) {
		t.Fatalf("harness 列表应包含该工作区编排：%+v", list)
	}
	// 浮窗/调试窗没有单一 workspace 且不是主窗口：仍 fail-closed。
	svc.calls.MainWindowForCall = func(context.Context) bool { return false }
	if _, err := svc.OrchestrationList(context.Background()); err == nil {
		t.Fatal("辅助窗没有 workspace 时必须拒绝")
	}
	engine.waitTicks()
}

// 单工作区主窗口的「窗口当前工作区」只是视图：用户切去看别的项目时，已创建的编排
// 仍要能列出 / 读取 / 推进（此前会被当作「属于其它工作区」拦掉，运行中的编排停摆）。
func TestServiceMainWindowIgnoresViewportWorkspace(t *testing.T) {
	wsA := testWorkspace(t)
	wsB := testWorkspace(t)
	engine := testEngine(t, Deps{})
	view := wsA
	svc := &Service{eng: engine, calls: CallDeps{
		WorkspaceForCall:  func(context.Context) string { return view },
		WindowForCall:     func(context.Context) string { return "main" },
		MainWindowForCall: func(context.Context) bool { return true },
	}}
	plan := basePlan(wsA, "B1")
	plan.Batches[0].Verify = nil
	ctx := context.Background()
	res, err := svc.OrchestrationCreate(ctx, mustJSON(t, plan))
	if err != nil {
		t.Fatal(err)
	}
	// 用户在编排运行中把窗口视图切到另一个项目（登记的窗口工作区随之改变）。
	view = wsB
	list, err := svc.OrchestrationList(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(list) != 1 || list[0].ID != res.ID {
		t.Fatalf("主窗口切视图后仍应列出该编排：%+v", list)
	}
	if _, err := svc.OrchestrationGet(ctx, res.ID); err != nil {
		t.Fatalf("主窗口切视图后仍应读取该编排：%v", err)
	}
	// 非主窗口（浮窗/调试窗）没有主窗口作用域：仍按它的窗口工作区隔离。
	svc.calls.MainWindowForCall = func(context.Context) bool { return false }
	if _, err := svc.OrchestrationGet(ctx, res.ID); err == nil {
		t.Fatal("辅助窗不应读取其它工作区的编排")
	}
	engine.waitTicks()
}

type wsKey struct{}

func mustJSON(t *testing.T, v any) string {
	t.Helper()
	raw, err := jsonMarshal(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(raw)
}

// jsonMarshal 走标准库，测试里不重复实现序列化。
func jsonMarshal(v any) ([]byte, error) {
	return json.Marshal(v)
}

// ===== 报告与用户超时测试 =====
func TestReportRejectsForeignBatchID(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	start := claimAndStart(t, engine, ws, res.ID, "B1", 1)
	if _, err := engine.Report(start.ExecutionToken, `{"batchId":"B2","reportId":"r1","status":"done"}`); err == nil {
		t.Fatal("冒领他人 batchId 必须被拒")
	}
}

func TestUserTimeoutRecommendedContinues(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	start := claimAndStart(t, engine, ws, res.ID, "B1", 1)
	payload := `{"batchId":"B1","reportId":"q1","status":"awaiting_user","question":{"text":"选哪个？","options":[{"label":"A","recommended":true}],"timeoutSec":60,"timeoutAction":"recommended"}}`
	if _, err := engine.Report(start.ExecutionToken, payload); err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchAwaitingUser })
	engine.mu.Lock()
	o := engine.items[res.ID]
	o.Batches[0].AwaitingUntil = nowMs() - 1
	engine.mu.Unlock()
	engine.tickAll()
	final := waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].UserAnswer == "A" })
	if final.Batches[0].Status == BatchAwaitingUser {
		t.Fatal("超时 recommended 后不应继续停在 awaiting_user")
	}
}

func TestUnknownBatchStateFailsClosed(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	engine.mu.Lock()
	engine.items[res.ID].Batches[0].Status = "made-up-state"
	engine.mu.Unlock()
	engine.tickAll()
	o := waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Status == StatusFault })
	if o.Batches[0].Status != "made-up-state" {
		t.Fatal("fail-closed 只改编排级状态，审计不应偷偷改写业务状态")
	}
}

func TestSkipBlocksDownstreamAndClosesEvent(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	plan.Policy.MaxParallel = 2
	plan.Batches = append(plan.Batches, BatchPlan{
		ID: "B2", Title: "下游", Spec: "s", Owns: []string{"docs/**"}, DependsOn: []string{"B1"},
	})
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	if _, err := engine.UserControl(ControlRequest{OrchestrationID: res.ID, Action: "skip", BatchID: "B1"}, ws); err != nil {
		t.Fatal(err)
	}
	o := waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Status == StatusAwaitingArbitration })
	if o.Batches[1].Status != BatchBlocked || o.Batches[1].FailureReason != ReasonBlockedByDep {
		t.Fatalf("下游应 blocked_by_dep：%+v", o.Batches[1])
	}
	if engine.PendingArbitration(res.ID) == 0 {
		t.Fatal("跳过上游应为下游产生 L2 事件")
	}
	// 重派被阻塞的下游：事件应当被同批动作关闭。
	if _, err := engine.UserControl(ControlRequest{OrchestrationID: res.ID, Action: "retry", BatchID: "B2"}, ws); err != nil {
		t.Fatal(err)
	}
	if engine.PendingArbitration(res.ID) != 0 {
		t.Fatal("重派后该批事件应关闭")
	}
}

// ===== 提示词与中止测试 =====
func TestPromptIncludesPreviousFailureAndAnswer(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	tickUntil(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	first := claimAndStart(t, engine, ws, res.ID, "B1", 1)
	if strings.Contains(first.Prompt, "上一轮回顾") {
		t.Fatal("首发不应带上一轮回顾")
	}
	if err := engine.TurnEvent(TurnEventRequest{Token: first.ExecutionToken, Kind: "turn_finished"}); err != nil {
		t.Fatal(err)
	}
	tickUntil(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	second := claimAndStart(t, engine, ws, res.ID, "B1", 2)
	if !strings.Contains(second.Prompt, "上一轮回顾") || !strings.Contains(second.Prompt, ReasonNoReport) {
		t.Fatalf("重派 prompt 缺上一轮失败信息：%s", second.Prompt)
	}
	// awaiting_user 的答案必须进入下一次派单。
	payload := `{"batchId":"B1","reportId":"q2","status":"awaiting_user","question":{"text":"选哪个？","options":[{"label":"A","recommended":true}],"timeoutSec":60,"timeoutAction":"recommended"}}`
	if _, err := engine.Report(second.ExecutionToken, payload); err != nil {
		t.Fatal(err)
	}
	if _, err := engine.UserControl(ControlRequest{OrchestrationID: res.ID, Action: "answer", BatchID: "B1", Answer: "选 A"}, ws); err != nil {
		t.Fatal(err)
	}
	tickUntil(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	third := claimAndStart(t, engine, ws, res.ID, "B1", 2)
	if !strings.Contains(third.Prompt, "用户回答") || !strings.Contains(third.Prompt, "选 A") {
		t.Fatalf("用户回答没有进入重派 prompt：%s", third.Prompt)
	}
}

func TestAbortStartClaimAndExecution(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	claim := engine.ClaimBatch(res.ID, "B1", 1, "win-1", ws)
	if !claim.OK {
		t.Fatal(claim.Reason)
	}
	if err := engine.AbortStart(AbortRequest{OrchestrationID: res.ID, BatchID: "B1", Token: claim.ClaimToken}, "win-1", ws); err != nil {
		t.Fatal(err)
	}
	o := waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	if o.Batches[0].Attempts != 0 {
		t.Fatalf("认领阶段中止不得消耗 attempts：%d", o.Batches[0].Attempts)
	}
	start := claimAndStart(t, engine, ws, res.ID, "B1", 1)
	if err := engine.AbortStart(AbortRequest{OrchestrationID: res.ID, BatchID: "B1", Token: start.ExecutionToken}, "win-1", ws); err != nil {
		t.Fatal(err)
	}
	o = waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	if o.Batches[0].Attempts != 0 {
		t.Fatalf("起轮基础设施失败应回滚 attempts：%d", o.Batches[0].Attempts)
	}
	// 错误窗口不能中止别人的批次。
	claim2 := engine.ClaimBatch(res.ID, "B1", 1, "win-1", ws)
	if err := engine.AbortStart(AbortRequest{OrchestrationID: res.ID, BatchID: "B1", Token: claim2.ClaimToken}, "win-2", ws); err == nil {
		t.Fatal("别的窗口不能回滚该 claim")
	}
}

func TestAbortStartCapsDispatchRetriesAndBlocks(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < MaxDispatchRetries; i++ {
		waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
		claim := engine.ClaimBatch(res.ID, "B1", 1, "win-1", ws)
		if !claim.OK {
			t.Fatal(claim.Reason)
		}
		if err := engine.AbortStart(AbortRequest{
			OrchestrationID: res.ID, BatchID: "B1", Token: claim.ClaimToken, Reason: "宿主不可用",
		}, "win-1", ws); err != nil {
			t.Fatal(err)
		}
	}
	o := waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchBlocked })
	if o.Batches[0].FailureReason != ReasonDispatchUnavailable {
		t.Fatalf("连续起轮失败应 blocked(%s)，实际 %s", ReasonDispatchUnavailable, o.Batches[0].FailureReason)
	}
	found := false
	for _, ev := range o.ArbitrationQueue {
		if ev.BatchID == "B1" && ev.Reason == ReasonDispatchUnavailable && !ev.Resolved {
			found = true
		}
	}
	if !found {
		t.Fatal("连续起轮失败必须进 L2 等仲裁")
	}
}

func TestExpiredClaimRetriesAlsoCap(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	engine.mu.Lock()
	o := engine.items[res.ID]
	b := findBatch(o, "B1")
	b.DispatchAt = nowMs() - ClaimTTL - 1
	b.DispatchRetries = MaxDispatchRetries
	engine.mu.Unlock()
	engine.tickAll()
	o = waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchBlocked })
	if o.Batches[0].FailureReason != ReasonDispatchUnavailable {
		t.Fatalf("认领重试到上限应 blocked，实际 %s", o.Batches[0].FailureReason)
	}
}

func TestRetryStalePerBatchReviewSkipsInsteadOfStalling(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	// 模拟存量编排：被审 work 已被重派离开 reviewing，旧的逐批审查还停在 blocked。
	engine.mu.Lock()
	o := engine.items[res.ID]
	o.Batches = append(o.Batches, Batch{
		ID: "review-old", Title: "旧审查", Kind: KindReview, ReviewOf: "B1",
		Workspace: ws, Owns: []string{}, Status: BatchBlocked, Attempts: 2,
	})
	_ = engine.store.Save(o)
	engine.mu.Unlock()
	if _, err := engine.UserControl(ControlRequest{
		OrchestrationID: res.ID, Action: "retry", BatchID: "review-old",
	}, ws); err != nil {
		t.Fatal(err)
	}
	o = waitFor(t, engine, res.ID, func(o *Orchestration) bool {
		b := findBatch(o, "review-old")
		return b != nil && b.Status == BatchSkipped
	})
	if o.Status == StatusDone || o.Status == StatusFault {
		t.Fatalf("跳过失效审查后编排不应直接进入 %s", o.Status)
	}
}

func TestPruneResolvedArbitrationKeepsUnresolved(t *testing.T) {
	o := &Orchestration{ArbitrationQueue: []ArbitrationEvent{{
		EventID: "keep-unresolved", BatchID: "B1", Reason: "blocked",
	}}}
	for i := 0; i < MaxResolvedArbitration+20; i++ {
		o.ArbitrationQueue = append(o.ArbitrationQueue, ArbitrationEvent{
			EventID: "ev-" + string(rune('A'+i%26)) + "-" + fmt.Sprint(i),
			BatchID: "B1", Reason: "resolved", Resolved: true,
		})
	}
	pruneResolvedArbitrationLocked(o)
	resolved, unresolved := 0, 0
	for _, ev := range o.ArbitrationQueue {
		if ev.Resolved {
			resolved++
		} else if ev.EventID == "keep-unresolved" {
			unresolved++
		}
	}
	if resolved != MaxResolvedArbitration || unresolved != 1 {
		t.Fatalf("裁剪结果错误：resolved=%d unresolved=%d", resolved, unresolved)
	}
}

func TestStartEmptyDoesNotNotifyOrFault(t *testing.T) {
	var notified atomic.Int32
	engine := NewEngine(filepath.Join(t.TempDir(), "orchestrations"), Deps{
		Notify: func(title, body, payload string) {
			if strings.Contains(title, "编排调度器故障") {
				notified.Add(1)
			}
		},
		WorkspaceAvailable: func(string) bool { return true },
	})
	if err := engine.Start(); err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	engine.Stop()
	if notified.Load() != 0 {
		t.Fatal("没有编排时调度器巡检 panic 不应发“全部编排已停止”")
	}
}

// 逐批审查已取消（质量门只由终审统一做）：即使计划里传了 review:true，
// ValidatePlan 也必须把它关掉，否则会重新打开已删除的执行路径。
func TestValidatePlanForcesReviewOff(t *testing.T) {
	ws := testWorkspace(t)
	req := basePlan(ws, "B1")
	req.Policy.Review = true
	req.Policy.ReviewExplicit = true
	plan, errs := ValidatePlan(req)
	if len(errs) > 0 {
		t.Fatalf("计划应通过：%v", errs)
	}
	if plan.Policy.Review {
		t.Fatal("逐批审查已取消，Policy.Review 必须被强制关掉")
	}
}

// 没有 verify 命令的批次报 done 后直接完成，不再生成 review-* 批次。
func TestWorkFinishesWithoutPerBatchReviewBatch(t *testing.T) {
	ws := testWorkspace(t)
	engine := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Batches[0].Verify = nil
	plan.Policy.Review = true // 旧前端残留参数：应被忽略
	plan.Policy.ReviewExplicit = true
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Batches[0].Status == BatchDispatched })
	work := claimAndStart(t, engine, ws, res.ID, "B1", 1)
	if _, err := engine.Report(work.ExecutionToken, `{"batchId":"B1","reportId":"r1","status":"done","notes":"ok"}`); err != nil {
		t.Fatal(err)
	}
	o := waitFor(t, engine, res.ID, func(o *Orchestration) bool { return o.Status == StatusDone })
	if o.Batches[0].Status != BatchDone {
		t.Fatalf("work 应直接 done：%s", o.Batches[0].Status)
	}
	for _, b := range o.Batches {
		if b.Kind == KindReview {
			t.Fatalf("不应再生成审查批次：%+v", b)
		}
	}
}

// LoadAll 只认 orch- 前缀：状态真源与应用配置同处 <应用数据> 根目录（host.go 传的 root
// 就是 appdata 根本身），按 *.json 全收会把 ai-config.json / oauth-*.json 这类加密配置
// 当编排解析，每次启动刷「状态损坏」WARN（2026-12-05 实机走查命中）。
func TestStoreLoadAllIgnoresNonOrchJSON(t *testing.T) {
	root := t.TempDir()
	deps := Deps{Emit: func(string, any) {}}
	store := NewStore(root, deps)

	// 同胞配置：名字能通过 idSafe 校验，但前缀不是 orch-
	for name, body := range map[string]string{
		"ai-config.json":                   "enc:v1:AQAAANCMnd8BF",
		"oauth-sensenova-credentials.json": "enc:v1:AQAAANCMnd8BF",
		"config.json":                      "{}",
		"orch-not-json.json.txt":           "not-json",
	} {
		if err := os.WriteFile(filepath.Join(root, name), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	// 真编排：能被读出来
	want := &Orchestration{ID: "orch-" + strings.Repeat("a", 8), Title: "真编排", UpdatedAt: 1}
	if err := store.Save(want); err != nil {
		t.Fatal(err)
	}

	got, err := store.LoadAll()
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 1 || got[0].ID != want.ID {
		ids := make([]string, 0, len(got))
		for _, o := range got {
			ids = append(ids, o.ID)
		}
		t.Fatalf("LoadAll 只该读出 orch- 前缀的编排，实得 %d 条：%v", len(got), ids)
	}
}

func dispatchedPlan(t *testing.T, engine *Engine, plan PlanRequest) string {
	t.Helper()
	res, err := engine.Create(plan, "win-1")
	if err != nil {
		t.Fatal(err)
	}
	engine.waitTicks()
	view, err := engine.Get(res.ID, plan.Workspace)
	if err != nil || view.Batches[0].Status != BatchDispatched {
		t.Fatalf("初始派发失败：%v / %+v", err, view)
	}
	return res.ID
}

func TestTurnWaitSurvivesTickAndPause(t *testing.T) {
	ws := testWorkspace(t)
	e := testEngine(t, Deps{})
	id := dispatchedPlan(t, e, basePlan(ws, "B1"))
	start := claimAndStart(t, e, ws, id, "B1", 1)
	event := func(kind string) {
		t.Helper()
		if err := e.TurnEvent(TurnEventRequest{Token: start.ExecutionToken, Kind: kind}); err != nil {
			t.Fatal(err)
		}
		e.waitTicks()
	}
	control := func(action string) {
		t.Helper()
		if _, err := e.UserControl(ControlRequest{OrchestrationID: id, Action: action}, ws); err != nil {
			t.Fatal(err)
		}
		e.waitTicks()
	}
	frozen := func() int64 {
		t.Helper()
		v, err := e.Get(id, ws)
		if err != nil {
			t.Fatal(err)
		}
		b := v.Batches[0]
		if !b.Frozen || b.Deadline != 0 || b.RemainingMs <= 0 || b.Status != BatchRunning {
			t.Fatalf("等待应保持冻结，不能判超时或重派：%+v", b)
		}
		return b.RemainingMs
	}
	event("waiting_approval")
	remaining := frozen()
	control("pause")
	control("resume")
	e.tickAll()
	if frozen() != remaining {
		t.Fatal("恢复编排不应解冻还在等待的批次")
	}
	control("pause")
	event("turn_started")
	frozen()
	control("resume")
	v, _ := e.Get(id, ws)
	if b := v.Batches[0]; b.Frozen || b.Deadline <= nowMs() || b.Deadline > nowMs()+remaining {
		t.Fatalf("两层等待都结束后应沿用剩余时间：%+v", b)
	}
}

func TestPauseWithdrawsUnstartedDispatch(t *testing.T) {
	ws := testWorkspace(t)
	e := testEngine(t, Deps{})
	id := dispatchedPlan(t, e, basePlan(ws, "B1"))
	old := e.ClaimBatch(id, "B1", 1, "win-1", ws)
	if !old.OK {
		t.Fatal(old.Reason)
	}
	if _, err := e.UserControl(ControlRequest{OrchestrationID: id, Action: "pause"}, ws); err != nil {
		t.Fatal(err)
	}
	v, _ := e.Get(id, ws)
	if b := v.Batches[0]; b.Status != BatchPending || b.ClaimedBy != "" || b.Attempts != 0 {
		t.Fatalf("暂停不能留下未起轮的认领：%+v", b)
	}
	if e.ClaimBatch(id, "B1", 1, "win-2", ws).OK {
		t.Fatal("暂停时不应认领")
	}
	if _, err := e.UserControl(ControlRequest{OrchestrationID: id, Action: "resume"}, ws); err != nil {
		t.Fatal(err)
	}
	e.waitTicks()
	if _, err := e.StartBatch(StartRequest{OrchestrationID: id, BatchID: "B1", ClaimToken: old.ClaimToken, SessionID: "stale"}, "win-1", ws); err == nil {
		t.Fatal("旧认领不应在恢复后生效")
	}
	claimAndStart(t, e, ws, id, "B1", 1)
}

func TestStopRequiresExplicitResumeBeforeAnswer(t *testing.T) {
	ws := testWorkspace(t)
	e := testEngine(t, Deps{})
	id := dispatchedPlan(t, e, basePlan(ws, "B1"))
	start := claimAndStart(t, e, ws, id, "B1", 1)
	if _, err := e.Report(start.ExecutionToken, `{"batchId":"B1","reportId":"ask","status":"awaiting_user","question":{"text":"哪一项？","timeoutAction":"wait"}}`); err != nil {
		t.Fatal(err)
	}
	e.waitTicks()
	control := func(action string) error {
		_, err := e.UserControl(ControlRequest{OrchestrationID: id, Action: action, BatchID: "B1", Answer: "A"}, ws)
		e.waitTicks()
		return err
	}
	if err := control("stop"); err != nil {
		t.Fatal(err)
	}
	if control("answer") == nil || control("retry") == nil {
		t.Fatal("停止后迟到的回答和重派都不能隐式恢复")
	}
	if err := control("resume"); err != nil {
		t.Fatal(err)
	}
	if err := control("pause"); err != nil {
		t.Fatal(err)
	}
	if err := control("answer"); err != nil {
		t.Fatal(err)
	}
	v, _ := e.Get(id, ws)
	if v.Orchestration.Status != StatusPaused || v.Batches[0].Status != BatchPending {
		t.Fatalf("暂停中可以登记回答，但不能擅自起轮：%+v", v)
	}
	if err := control("resume"); err != nil {
		t.Fatal(err)
	}
	if next := claimAndStart(t, e, ws, id, "B1", 1); !strings.Contains(next.Prompt, "A") {
		t.Fatal("登记的回答应在恢复后传给同一尝试")
	}
}

func TestGetIncludesConsistentSummaryAndPlannedWaves(t *testing.T) {
	ws := testWorkspace(t)
	e := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Policy.MaxParallel = 2
	plan.Batches = append(plan.Batches,
		BatchPlan{ID: "B2", Title: "同目录", Spec: "s", Owns: []string{"src/**"}},
		BatchPlan{ID: "B3", Title: "文档", Spec: "s", Owns: []string{"docs/**"}},
		BatchPlan{ID: "B4", Title: "下游", Spec: "s", DependsOn: []string{"B2"}},
	)
	id := dispatchedPlan(t, e, plan)
	v, err := e.Get(id, ws)
	if err != nil {
		t.Fatal(err)
	}
	var payload struct {
		Summary Summary    `json:"summary"`
		Waves   [][]string `json:"waves"`
	}
	if err := json.Unmarshal([]byte(mustJSON(t, v)), &payload); err != nil {
		t.Fatal(err)
	}
	if payload.Summary != summarizeOrchestration(v.Orchestration) || fmt.Sprint(payload.Waves) != "[[B1 B3] [B2] [B4]]" {
		t.Fatalf("看板快照必须与实际并发、写域、依赖门控一致：%+v", payload)
	}
}

func TestCompletionNotifiedOnceOutsideTick(t *testing.T) {
	var done atomic.Int32
	e := testEngine(t, Deps{Emit: func(name string, data any) {
		if p, ok := data.(map[string]any); ok && name == changedEventName && p["done"] == true {
			done.Add(1)
		}
	}})
	ws := testWorkspace(t)
	id := dispatchedPlan(t, e, basePlan(ws, "B1"))
	for n := int32(1); n <= 2; n++ {
		if _, err := e.UserControl(ControlRequest{OrchestrationID: id, Action: "skip", BatchID: "B1"}, ws); err != nil {
			t.Fatal(err)
		}
		e.waitTicks()
		e.tickAll()
		e.tickAll()
		if done.Load() != n {
			t.Fatalf("第 %d 次真正完成后应各通知一次，收到 %d", n, done.Load())
		}
		if n == 1 {
			if _, err := e.UserControl(ControlRequest{OrchestrationID: id, Action: "retry", BatchID: "B1"}, ws); err != nil {
				t.Fatal(err)
			}
			e.waitTicks()
		}
	}
}

func TestWaitingDoesNotBurnSiblingDispatchRetries(t *testing.T) {
	ws := testWorkspace(t)
	e := testEngine(t, Deps{})
	plan := basePlan(ws, "B1")
	plan.Policy.MaxParallel = 2
	plan.Batches = append(plan.Batches, BatchPlan{ID: "B2", Title: "文档", Spec: "s", Owns: []string{"docs/**"}})
	id := dispatchedPlan(t, e, plan)
	start := claimAndStart(t, e, ws, id, "B1", 1)
	if _, err := e.Report(start.ExecutionToken, `{"batchId":"B1","reportId":"q","status":"awaiting_user","question":{"text":"哪一项？","timeoutAction":"wait"}}`); err != nil {
		t.Fatal(err)
	}
	e.waitTicks()
	v, _ := e.Get(id, ws)
	if b := v.Batches[1]; b.Status != BatchPending || b.DispatchRetries != 0 {
		t.Fatalf("全局等待时应收回尚未起轮的其他批次：%+v", b)
	}
	if _, err := e.UserControl(ControlRequest{OrchestrationID: id, BatchID: "B1", Action: "answer", Answer: "A"}, ws); err != nil {
		t.Fatal(err)
	}
	e.waitTicks()
	claimAndStart(t, e, ws, id, "B2", 1)
}

func TestStartSaveFailureDoesNotLeaveRunningSession(t *testing.T) {
	ws := testWorkspace(t)
	e := testEngine(t, Deps{})
	id := dispatchedPlan(t, e, basePlan(ws, "B1"))
	cl := e.ClaimBatch(id, "B1", 1, "win-1", ws)
	if !cl.OK {
		t.Fatal(cl.Reason)
	}
	// 仅替换隔离测试存储，不改真实目录或权限。
	store := e.store
	e.store = NewStore("", Deps{})
	_, err := e.StartBatch(StartRequest{OrchestrationID: id, BatchID: "B1", ClaimToken: cl.ClaimToken, SessionID: "placeholder"}, "win-1", ws)
	e.store = store
	if err == nil {
		t.Fatal("未配置存储时不应声称起轮成功")
	}
	v, _ := e.Get(id, ws)
	if b := v.Batches[0]; b.Status != BatchDispatched || b.Attempts != 0 || b.SessionID != "" || v.Orchestration.Stats.Rounds != 0 || len(e.tickets) != 0 {
		t.Fatalf("写盘失败不能留下幽灵运行会话或消耗业务尝试：%+v", b)
	}
	if err := e.AbortStart(AbortRequest{OrchestrationID: id, BatchID: "B1", Token: cl.ClaimToken}, "win-1", ws); err != nil {
		t.Fatalf("原认领必须仍可由宿主正常清理：%v", err)
	}
	e.waitTicks()
	claimAndStart(t, e, ws, id, "B1", 1)
}
