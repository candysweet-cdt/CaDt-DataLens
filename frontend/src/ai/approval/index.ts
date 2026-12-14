// index.ts：审批域的唯一对外出口（publicEntrypoints）。
//
// 与 ZCode 的 `module.ts` 同构：模块声明自己只通过这几个符号对外，
// 内部文件（contract / remember-plan）不直接被人 import。
// 由 boundaries.test.ts 强制——`approval/` 之外只许 import 本文件。

export type {
    ApprovalKind,
    ApprovalState,
    ApprovalRemember,
    ApprovalRisk,
    RememberAction,
    RememberPlan,
    ApprovalHost,
    ApprovalDeps,
} from './contract.ts';

export {planRemember} from './remember-plan.ts';
export type {RememberInput} from './remember-plan.ts';

// S0-6：审批生命周期钩子的回填点（宿主在面板创建时装 runLifecycle，未注入即 no-op）。
export {setPermissionLifecycleHook, notifyPermissionLifecycle} from './permission-lifecycle.ts';
export type {PermissionLifecycleHook} from './permission-lifecycle.ts';

// 裁定后的结果文案与审计参数（纯计算，从 decideApproval 抽出）。
export {
    approvalResultText,
    approvalAuditKind,
    approvalAuditSubject,
    approvalAuditRule,
    approvalAuditDetail,
} from './decide-result.ts';

// 待审批登记簿（登记 / 裁定 / 取消）：表与三个写口在同一个文件里。
export {createAIPendingRegistry} from './pending-registry.ts';
export {createAIPendingRequests} from './pending-requests.ts';
export type {AIPendingRequests, PendingRequestEntry} from './pending-requests.ts';
export type {AIPendingApprovalEntry, AIPendingRegistry, AIPendingRegistryDeps} from './pending-registry.ts';

// 普通会话提问适配器（B21）：状态在 state/ai-user-questions-service.ts，本模块只留
// 解析 / 结果文案 / 持久化 / 通知 / 停流这些 AI 域语义。
export {createAIUserQuestions} from './ai-user-questions.ts';
export type {AIUserQuestions, AIUserQuestionsDeps, AIAskEntryView} from './ai-user-questions.ts';

// 命令审批判定链（run_command / terminal 的执行前闸门，安全路径）。
export {createAICommandGate} from './command-run-gate.ts';
export type {AICommandGate, AICommandGateDeps} from './command-run-gate.ts';

// 面板的审批组合根；下游只使用领域入口，不依赖内部登记簿实现。
export {createApprovalWorkflow} from './approval-workflow.ts';
export type {ApprovalWorkflowDeps} from './approval-workflow.ts';
