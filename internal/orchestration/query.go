// query.go：创建、预览与按工作区授权的只读查询。详情和列表不向调用方泄露引擎内部引用。
// 与 engine.go 共用 Engine；文件拆分不新增生命周期或锁。
package orchestration

import (
	"encoding/json"
	"fmt"
	"path/filepath"
	"sort"
	"strings"
)

// Create 创建并启动编排。快照在锁外做；勾了却没拍成时拒绝创建（不静默继续）。
func (e *Engine) Create(req PlanRequest, parentWindow string) (CreateResult, error) {
	plan, errs := ValidatePlan(req)
	if len(errs) > 0 {
		return CreateResult{}, fmt.Errorf("%s", strings.Join(errs, "；"))
	}
	ws, err := filepath.Abs(strings.TrimSpace(plan.Workspace))
	if err != nil {
		return CreateResult{}, fmt.Errorf("工作区路径无效：%w", err)
	}
	plan.Workspace = ws
	var snap *SnapshotInfo
	if plan.Policy.SnapshotBeforeStart {
		if e.deps.Snapshot == nil {
			return CreateResult{}, fmt.Errorf("当前版本不支持开始前快照；请取消勾选后重试")
		}
		res, err := e.deps.Snapshot(ws)
		if err != nil {
			return CreateResult{}, fmt.Errorf("创建开始前快照失败：%w（请取消勾选或修复后重试）", err)
		}
		if res.Skipped != "" {
			return CreateResult{}, fmt.Errorf("开始前快照未创建：%s（请取消勾选或修复后重试）", res.Skipped)
		}
		snap = &SnapshotInfo{At: nowMs(), Mode: res.Mode, Name: res.Name, Bytes: res.Bytes, Excluded: res.Excluded}
	}
	id := "orch-" + newToken("")[:20]
	now := nowMs()
	arbiterID := strings.TrimSpace(plan.ArbiterSessionID)
	if arbiterID == "" {
		arbiterID = strings.TrimSpace(plan.ParentSessionID)
	}
	o := &Orchestration{
		ID: id, Title: strings.TrimSpace(plan.Title), Goal: strings.TrimSpace(plan.Goal),
		Workspaces: []string{ws}, ParentSessionID: strings.TrimSpace(plan.ParentSessionID),
		GroupSnapshot: plan.GroupSnapshot, ArbiterModelRef: strings.TrimSpace(plan.ArbiterModelRef),
		Arbiter:  Arbiter{SessionID: arbiterID, Generation: 1, AssignedAt: now},
		Snapshot: snap, CreatedAt: now, UpdatedAt: now, Status: StatusRunning,
		Policy: plan.Policy,
	}
	for _, bp := range plan.Batches {
		o.Batches = append(o.Batches, Batch{
			ID: bp.ID, Title: bp.Title, Kind: KindWork, Workspace: ws, Spec: bp.Spec,
			Owns: bp.Owns, DependsOn: bp.DependsOn, Verify: bp.Verify, TimeoutMs: bp.TimeoutMs,
			Model: bp.Model, Status: BatchPending,
		})
	}
	e.mu.Lock()
	if _, exists := e.items[id]; exists {
		e.mu.Unlock()
		return CreateResult{}, fmt.Errorf("编排 id 冲突，请重试")
	}
	e.items[id] = o
	if err := e.store.Save(o); err != nil {
		delete(e.items, id)
		e.mu.Unlock()
		return CreateResult{}, fmt.Errorf("写入编排状态失败：%w", err)
	}
	e.store.AppendLog(id, LogEntry{Kind: "create", Why: "审批通过，创建编排", Input: map[string]any{"batches": len(o.Batches), "window": parentWindow}})
	createdStatus := o.Status
	createdSummary := summarizeOrchestration(o)
	e.mu.Unlock()
	e.emit(changedEventName, map[string]any{"root": ws, "orchestrationId": id, "status": createdStatus, "summary": createdSummary})
	e.scheduleTick()
	warning := ""
	if snap != nil && snap.Excluded != "" {
		warning = "快照已创建，但部分文件被排除：" + snap.Excluded
	}
	return CreateResult{ID: id, Status: StatusRunning, Snapshot: snap, Warning: warning}, nil
}

// Preview 校验并跑纯内存 dry-run（不写状态）。
func (e *Engine) Preview(req PlanRequest) PlanPreview {
	plan, errs := ValidatePlan(req)
	if len(errs) > 0 {
		return PlanPreview{Valid: false, Errors: errs, Plan: plan, AuditMinMs: maxBatchTimeout(plan)}
	}
	return PlanDryRun(plan)
}

// List 按工作区过滤；workspace 由 Service 从可信调用方上下文取得。
func (e *Engine) List(workspace string) []Summary {
	// 空 workspace = 多工作区 harness 的全局视图（只由 Service 在可信主窗口下放行）。
	key := ""
	if strings.TrimSpace(workspace) != "" {
		key = cleanAbs(workspace)
	}
	e.mu.Lock()
	out := make([]Summary, 0, len(e.items))
	for _, o := range e.items {
		root := workspaceRoot(o)
		if root == "" || (key != "" && cleanAbs(root) != key) {
			continue
		}
		out = append(out, summarizeOrchestration(o))
	}
	e.mu.Unlock()
	sort.Slice(out, func(i, j int) bool { return out[i].UpdatedAt > out[j].UpdatedAt })
	return out
}

func summarizeOrchestration(o *Orchestration) Summary {
	total, done, failed := 0, 0, 0
	attention := false
	for _, b := range o.Batches {
		if b.Kind == KindReview {
			continue
		}
		total++
		switch b.Status {
		case BatchDone, BatchSkipped:
			done++
		case BatchFailed, BatchBlocked:
			failed++
			attention = true
		}
		if b.Status == BatchAwaitingUser {
			attention = true
		}
	}
	return Summary{
		ID: o.ID, Title: o.Title, Goal: o.Goal, Workspace: workspaceRoot(o),
		ParentSessionID: o.ParentSessionID, Status: o.Status, TotalWork: total,
		DoneWork: done, FailedWork: failed, CreatedAt: o.CreatedAt, UpdatedAt: o.UpdatedAt,
		HasAttention: attention || o.Status == StatusBlocked || o.Status == StatusFault ||
			o.Status == StatusAwaitingUser || o.Status == StatusAwaitingArbitration,
	}
}

// Get 按工作区鉴权后返回深拷贝详情。
func (e *Engine) Get(id, workspace string) (*StatusView, error) {
	e.mu.Lock()
	o := e.items[id]
	if o == nil {
		e.mu.Unlock()
		return nil, fmt.Errorf("编排不存在")
	}
	if workspace != "" && cleanAbs(workspace) != cleanAbs(workspaceRoot(o)) {
		e.mu.Unlock()
		return nil, fmt.Errorf("该编排属于其它工作区")
	}
	clone := deepCopy(o)
	e.mu.Unlock()
	// 详情、父会话进度和执行图都基于同一份快照。波次复用审批预演，不能只按依赖深度分列。
	plan := PlanRequest{Policy: clone.Policy}
	for _, b := range workBatches(clone) {
		plan.Batches = append(plan.Batches, BatchPlan{ID: b.ID, Owns: b.Owns, DependsOn: b.DependsOn})
	}
	return &StatusView{
		Orchestration: clone, Batches: clone.Batches, Summary: summarizeOrchestration(clone),
		Waves: PlanDryRun(&plan).Waves, RecentEvents: e.store.TailLog(id, 50),
	}, nil
}

func deepCopy(o *Orchestration) *Orchestration {
	raw, err := json.Marshal(o)
	if err != nil {
		return copyOrchestration(o)
	}
	var out Orchestration
	if json.Unmarshal(raw, &out) != nil {
		return copyOrchestration(o)
	}
	return &out
}

// PendingArbitration 返回未解决事件数（测试/看板）。
func (e *Engine) PendingArbitration(id string) int {
	e.mu.Lock()
	defer e.mu.Unlock()
	o := e.items[id]
	if o == nil {
		return 0
	}
	n := 0
	for _, ev := range o.ArbitrationQueue {
		if !ev.Resolved {
			n++
		}
	}
	return n
}
