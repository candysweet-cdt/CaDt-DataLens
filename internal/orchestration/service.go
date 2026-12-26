// service.go：Wails 绑定层。Service 只放需要暴露给前端的动作；内部判定都在 Engine。
//
// 调用窗口类型来自绑定 context（可信窗口）：主窗口（单工作区与多工作区 harness 一致）
// 不按「窗口当前工作区视图」过滤——视图随时可切，编排按自身归属根（请求/看板显式带的
// workspace）鉴权，运行中的编排不该因切换视图停摆；浮窗/调试窗没有主窗口作用域，仍按
// 调用窗口的工作区隔离并 fail-closed。
package orchestration

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
)

// Deps 里与 Wails 上下文有关的两个函数由根包注入，internal 包不 import Wails。
type CallDeps struct {
	WorkspaceForCall func(context.Context) string
	WindowForCall    func(context.Context) string
	// MainWindowForCall 区分「主窗口（含多工作区 harness）」与浮窗/调试窗。
	// 多工作区窗口不绑定单一目录，允许按会话显式传 workspace；辅助窗仍 fail-closed。
	MainWindowForCall func(context.Context) bool
}

// NewService 由组合根调用：构造引擎实例并注入窗口上下文解析。
// 引擎与调用上下文都随实例走，不再有包级 Default——两套实例可独立构造（窗口归属测试）。
func NewService(root string, deps Deps, calls CallDeps) *Service {
	return &Service{eng: NewEngine(root, deps), calls: calls}
}

func (s *Service) engine() (*Engine, error) {
	if s == nil || s.eng == nil {
		return nil, fmt.Errorf("编排引擎尚未初始化")
	}
	return s.eng, nil
}

// StartService / StopService 由应用生命周期调用。写成包级函数而不是 Service 方法，是因为
// Service 以**匿名嵌入**挂在 App 上：它的导出方法全都会变成 Wails 绑定（15 个 Orchestration*
// 已在基线里），启停不该再增加两个前端可见入口。
func StartService(s *Service) error {
	if s == nil || s.eng == nil {
		return fmt.Errorf("编排引擎尚未初始化")
	}
	return s.eng.Start()
}

func StopService(s *Service) {
	if s != nil && s.eng != nil {
		s.eng.Stop()
	}
}

func (s *Service) callerWorkspace(ctx context.Context) string {
	if s.calls.WorkspaceForCall == nil {
		return ""
	}
	return strings.TrimSpace(s.calls.WorkspaceForCall(ctx))
}

func (s *Service) callerWindow(ctx context.Context) string {
	if s.calls.WindowForCall == nil {
		return ""
	}
	return s.calls.WindowForCall(ctx)
}

// requireWorkspace 决定编排读写要不要按工作区过滤。主窗口（单工作区与多工作区
// harness 一视同仁）恒不过滤：窗口的工作区视图随时可切，运行中的编排不该因为用户
// 切去看别的项目就停摆——编排按自身归属根（请求/看板显式带的 workspace）鉴权。
// 浮窗/调试窗没有可信主窗口作用域，必须带调用窗口的工作区，缺则 fail-closed。
func (s *Service) requireWorkspace(ctx context.Context) (string, error) {
	if s.calls.MainWindowForCall != nil && s.calls.MainWindowForCall(ctx) {
		return "", nil
	}
	ws := strings.TrimSpace(s.callerWorkspace(ctx))
	if ws != "" {
		return ws, nil
	}
	return "", fmt.Errorf("当前窗口没有绑定工作区；请在主窗口或会话工作区里发起编排")
}

// bindRequestWorkspace：请求没带 workspace 时要求调用窗口带（辅助窗的窗口工作区）；
// 请求带了就以请求为准，只有非主窗口（ws 非空）才强制与窗口工作区一致。
func bindRequestWorkspace(ws string, req *PlanRequest) error {
	if strings.TrimSpace(req.Workspace) == "" {
		if ws == "" {
			return fmt.Errorf("缺少归属工作区；请让发起会话带上 workspace")
		}
		req.Workspace = ws
		return nil
	}
	if ws != "" && cleanAbs(req.Workspace) != cleanAbs(ws) {
		return fmt.Errorf("只能为当前窗口的工作区创建编排")
	}
	return nil
}

// Service 是 Wails 绑定入口；只在这里放导出方法（每个都进绑定基线）。
type Service struct {
	eng   *Engine
	calls CallDeps
}

func (s *Service) OrchestrationPlanPreview(ctx context.Context, reqJSON string) (PlanPreview, error) {
	e, err := s.engine()
	if err != nil {
		return PlanPreview{}, err
	}
	var req PlanRequest
	if err := json.Unmarshal([]byte(reqJSON), &req); err != nil {
		return PlanPreview{}, fmt.Errorf("计划格式无效：%w", err)
	}
	ws, err := s.requireWorkspace(ctx)
	if err != nil {
		return PlanPreview{}, err
	}
	if err := bindRequestWorkspace(ws, &req); err != nil {
		return PlanPreview{}, err
	}
	return e.Preview(req), nil
}

func (s *Service) OrchestrationCreate(ctx context.Context, reqJSON string) (CreateResult, error) {
	e, err := s.engine()
	if err != nil {
		return CreateResult{}, err
	}
	var req PlanRequest
	if err := json.Unmarshal([]byte(reqJSON), &req); err != nil {
		return CreateResult{}, fmt.Errorf("计划格式无效：%w", err)
	}
	ws, err := s.requireWorkspace(ctx)
	if err != nil {
		return CreateResult{}, err
	}
	if err := bindRequestWorkspace(ws, &req); err != nil {
		return CreateResult{}, err
	}
	return e.Create(req, s.callerWindow(ctx))
}

func (s *Service) OrchestrationList(ctx context.Context) ([]Summary, error) {
	e, err := s.engine()
	if err != nil {
		return nil, err
	}
	ws, err := s.requireWorkspace(ctx)
	if err != nil {
		return nil, err
	}
	return e.List(ws), nil
}

func (s *Service) OrchestrationGet(ctx context.Context, id string) (*StatusView, error) {
	e, err := s.engine()
	if err != nil {
		return nil, err
	}
	ws, err := s.requireWorkspace(ctx)
	if err != nil {
		return nil, err
	}
	return e.Get(strings.TrimSpace(id), ws)
}

func (s *Service) OrchestrationClaimBatch(ctx context.Context, reqJSON string) (ClaimResponse, error) {
	e, err := s.engine()
	if err != nil {
		return ClaimResponse{}, err
	}
	var req struct {
		OrchestrationID string `json:"orchestrationId"`
		BatchID         string `json:"batchId"`
		ExpectedAttempt int    `json:"expectedAttempt"`
	}
	if err := json.Unmarshal([]byte(reqJSON), &req); err != nil {
		return ClaimResponse{}, fmt.Errorf("认领参数无效：%w", err)
	}
	ws, err := s.requireWorkspace(ctx)
	if err != nil {
		return ClaimResponse{}, err
	}
	return e.ClaimBatch(req.OrchestrationID, req.BatchID, req.ExpectedAttempt, s.callerWindow(ctx), ws), nil
}

func (s *Service) OrchestrationStartBatch(ctx context.Context, reqJSON string) (StartResponse, error) {
	e, err := s.engine()
	if err != nil {
		return StartResponse{}, err
	}
	var req StartRequest
	if err := json.Unmarshal([]byte(reqJSON), &req); err != nil {
		return StartResponse{}, fmt.Errorf("起轮参数无效：%w", err)
	}
	ws, err := s.requireWorkspace(ctx)
	if err != nil {
		return StartResponse{}, err
	}
	return e.StartBatch(req, s.callerWindow(ctx), ws)
}

func (s *Service) OrchestrationAbortStart(ctx context.Context, reqJSON string) error {
	e, err := s.engine()
	if err != nil {
		return err
	}
	var req AbortRequest
	if err := json.Unmarshal([]byte(reqJSON), &req); err != nil {
		return fmt.Errorf("回滚参数无效：%w", err)
	}
	ws, err := s.requireWorkspace(ctx)
	if err != nil {
		return err
	}
	return e.AbortStart(req, s.callerWindow(ctx), ws)
}

// OrchestrationReport 接收 AI 会话回报；执行票据由前端运行时自动附加，不进模型参数。
func (s *Service) OrchestrationReport(token, payloadJSON string) (ReportResult, error) {
	e, err := s.engine()
	if err != nil {
		return ReportResult{}, err
	}
	return e.Report(strings.TrimSpace(token), payloadJSON)
}

// OrchestrationAuthorizeWrite 受控写路径的 Go 侧所有权闸。
func (s *Service) OrchestrationAuthorizeWrite(token, path string) (WriteResult, error) {
	e, err := s.engine()
	if err != nil {
		return WriteResult{}, err
	}
	return e.AuthorizeWrite(strings.TrimSpace(token), path), nil
}

func (s *Service) OrchestrationTurnEvent(ctx context.Context, reqJSON string) error {
	e, err := s.engine()
	if err != nil {
		return err
	}
	var req TurnEventRequest
	if err := json.Unmarshal([]byte(reqJSON), &req); err != nil {
		return fmt.Errorf("回合事件格式无效：%w", err)
	}
	return e.TurnEvent(req)
}

// OrchestrationControl 仲裁者控制动作；会话身份由前端运行时附加，模型不能自填。
func (s *Service) OrchestrationControl(ctx context.Context, reqJSON string) (ControlResult, error) {
	e, err := s.engine()
	if err != nil {
		return ControlResult{}, err
	}
	var req ControlRequest
	if err := json.Unmarshal([]byte(reqJSON), &req); err != nil {
		return ControlResult{}, fmt.Errorf("控制参数无效：%w", err)
	}
	ws, err := s.requireWorkspace(ctx)
	if err != nil {
		return ControlResult{}, err
	}
	if _, err := e.Get(req.OrchestrationID, ws); err != nil {
		return ControlResult{}, err
	}
	return e.Control(req, req.ArbiterSessionID)
}

func (s *Service) OrchestrationUserControl(ctx context.Context, reqJSON string) (ControlResult, error) {
	e, err := s.engine()
	if err != nil {
		return ControlResult{}, err
	}
	var req ControlRequest
	if err := json.Unmarshal([]byte(reqJSON), &req); err != nil {
		return ControlResult{}, fmt.Errorf("控制参数无效：%w", err)
	}
	ws, err := s.requireWorkspace(ctx)
	if err != nil {
		return ControlResult{}, err
	}
	return e.UserControl(req, ws)
}

func (s *Service) OrchestrationDelete(ctx context.Context, id string) error {
	e, err := s.engine()
	if err != nil {
		return err
	}
	ws, err := s.requireWorkspace(ctx)
	if err != nil {
		return err
	}
	return e.Delete(strings.TrimSpace(id), ws)
}

// OrchestrationSetArbiter 前端建好新仲裁会话后回填（交接）。
func (s *Service) OrchestrationSetArbiter(ctx context.Context, id, sessionID, reason string) error {
	e, err := s.engine()
	if err != nil {
		return err
	}
	ws, err := s.requireWorkspace(ctx)
	if err != nil {
		return err
	}
	if _, err := e.Get(strings.TrimSpace(id), ws); err != nil {
		return err
	}
	return e.SetArbiter(strings.TrimSpace(id), strings.TrimSpace(sessionID), reason)
}

// OrchestrationReportArbiterUsage 上报仲裁者上下文使用量（来自 usage 事实 + 模型窗口配置）。
func (s *Service) OrchestrationReportArbiterUsage(ctx context.Context, id, sessionID string, generation int, used, window int64) error {
	e, err := s.engine()
	if err != nil {
		return err
	}
	ws, err := s.requireWorkspace(ctx)
	if err != nil {
		return err
	}
	if _, err := e.Get(strings.TrimSpace(id), ws); err != nil {
		return err
	}
	e.ReportArbiterUsage(strings.TrimSpace(id), strings.TrimSpace(sessionID), generation, used, window)
	return nil
}
