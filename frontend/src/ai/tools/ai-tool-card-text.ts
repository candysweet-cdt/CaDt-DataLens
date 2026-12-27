// ai-tool-card-text.ts：工具卡 / 审批卡的文字层（AP-17b 自 ai-panel.js 拆出，零 deps）——
// ① 工具参数摘要（日志与卡片头部用，长 JSON 截 120 字）、② 工具状态文案（子代理 / 后台命令 /
// 审批态全覆盖）、③ 待审批占位条（完整 diff 与「放弃 / 应用」在 composer 接管区，这里只留一行
// 提示，避免长 diff 把消息流撑高、按钮被推出视野）、④ 审批来源标签与「谁放行的」尾注。
// 五个符号都被 ai/tools/ai-tool-cards.ts 经 ctx 取用，本模块不碰 DOM 状态、不读宿主闭包。
import {blockedToolLabel} from '../chat/ai-tool-failure-guard.ts';
import {aiTextOf} from '../core/ai-constants.ts';

type ToolAgentState = {state?: string} | null | undefined;
type ToolBgState = {state?: string; code?: number | string} | null | undefined;
type ToolApproval = {
    kind?: string;
    mode?: string;
    action?: string;
    state?: string;
    actor?: string;
    autoRule?: string;
    remember?: string;
} | null | undefined;
type ToolCardMessage = {
    content?: unknown;
    name?: string;
    status?: string;
    interrupted?: boolean;
    activityStatus?: string;
    agent?: ToolAgentState;
    bg?: ToolBgState;
    approval?: ToolApproval;
};

/**
 * 无 deps（纯函数 + 一个无状态占位条渲染器）
 */
/**
 * 工具调用的 arguments 原文摘要（JSON 串或已解析对象，截 120 字符）。
 *
 * **注意**：与 ai-group-tools.ts 的 `toolArgsSummary(name, argsJson)` 是**两个不同函数**
 * （那个是「工具名 + 参数」的领域摘要，这个是纯参数文本截断）。同名不同义，
 * 靠参数个数区分——依赖倒置时这里踩过坑，故在类型上写明。
 *
 * 从 createAIToolCardText 工厂内提升为模块级导出（依赖倒置 R1）：它不读闭包状态，
 * 却被当作 deps 传给 ai-tool-round。
 */
export function toolArgsSummary(value: unknown): string {
    const text = aiTextOf(value);
    if (!text) return '';
    try {
        const parsed = JSON.parse(text);
        return JSON.stringify(parsed).slice(0, 120);
    } catch (e) {
        return text.replace(/\s+/g, ' ').slice(0, 120);
    }
}

export function spawnCapabilityText(agent: {permissionSummary?: string; preset?: string; sandboxMode?: string; state?: string}): string {
    if (agent.permissionSummary) return '能力 ' + (agent.preset || '预设未知') + ' · ' + agent.permissionSummary;
    if (!agent.preset && !agent.sandboxMode && agent.state === 'error') return '能力未记录';
    const mode = agent.sandboxMode === 'workspace-write' ? '可写'
        : agent.sandboxMode === 'danger-full-access' ? '完全权限（命令不进 OS 沙箱，可写工作区外路径，操作记录不含命令正文和目标路径）'
        : agent.sandboxMode === 'read-only' ? '只读' : '权限未知';
    return '能力 ' + (agent.preset || '预设未知') + ' · ' + mode;
}

export function createAIToolCardText() {

    /**
     * 工具消息（含派生状态：子代理 / 后台命令 / 审批）
     */
    function toolStateText(message: ToolCardMessage): string {
        const blocked = blockedToolLabel(message.content);
        if (blocked) return blocked;
        if (message.name === 'spawn_agent' && message.agent) {
            if (message.agent.state === 'running') return '运行中…';
            if (message.agent.state === 'stopped') return '已停止';
            if (message.agent.state === 'error') return '失败';
            if (message.agent.state === 'done') return '完成';
        }
        if (message.name === 'background_command' && message.bg) {
            if (message.bg.state === 'running') return '后台运行中…';
            if (message.bg.state === 'stopped') return '已停止（退出码 ' + message.bg.code + '）';
            if (message.bg.state === 'exited') return '已结束（退出码 ' + message.bg.code + '）';
        }
        const approval = message.approval;
        if (approval) {
            const command = approval.kind === 'command';
            const worktree = approval.kind === 'worktree';
            const worktreeDone = approval.action === 'discard' ? '已丢弃' : '已创建';
            if (approval.state === 'pending') return '等待审批…';
            if (approval.state === 'approved') {
                if (message.interrupted) return '已停止';
                if (message.status === 'running') {
                    return command ? '执行中…' : (worktree ? (approval.action === 'discard' ? '丢弃中…' : '创建中…') : '应用中…');
                }
                return command ? '已执行' : (worktree ? worktreeDone : '已应用');
            }
            if (approval.state === 'denied') return worktree ? (approval.action === 'discard' ? '已保留' : '未创建') : '已放弃';
            if (approval.state === 'cancelled') return '已取消';
            if (approval.state === 'failed') return command ? '执行失败' : (worktree ? '操作失败' : '应用失败');
        }
        if (message.activityStatus === 'denied') return '已拒绝';
        if (message.status === 'pending') return '等待审批…';
        if (message.status === 'running') return '执行中…';
        if (message.interrupted) return '中断';
        return message.status === 'error' ? '失败' : '完成';
    }

    // 待审批时消息流只留占位：完整 diff 与「放弃 / 应用」在 composer 接管区（renderApprovalTakeover），
    // 避免长 diff 把消息流撑高、按钮被推到底部视野外。
    /**
     * 消息区宿主
     * 审批态
     */
    function renderPendingApprovalPlaceholder(container: HTMLElement, approval: NonNullable<ToolApproval>): void {
        const hint = document.createElement('div');
        hint.className = 'ai-approval-placeholder';
        const isCommand = approval.kind === 'command';
        const isWorktree = approval.kind === 'worktree';
        const isAction = approval.kind === 'action';
        const isOrchestration = approval.kind === 'orchestration';
        const isOrchestrationControl = isOrchestration && approval.mode === 'control';
        const dot = document.createElement('span');
        dot.className = 'ai-approval-placeholder-dot';
        const text = document.createElement('span');
        text.className = 'ai-approval-placeholder-text';
        text.textContent = isCommand
            ? '命令待审批，请在下方输入区确认执行'
            : isWorktree
                ? '隔离工作区操作待审批，请在下方输入区确认'
                : isAction
                    ? '操作待审批，请在下方输入区确认'
                    : (isOrchestration
                        ? (isOrchestrationControl
                            ? '编排控制待确认，请在下方输入区确认'
                            : '编排计划待批准，请在下方输入区确认')
                        : '更改待审批，请在下方输入区确认应用');
        hint.append(dot, text);
        container.appendChild(hint);
    }

    const APPROVAL_SOURCE_LABELS: Record<string, string> = {
        readonly: '只读命令',
        family: '已知命令族',
        classifier: 'AI 分类器',
        session: '本会话授权',
        project: '项目规则',
        full: '完全权限',
        // 子代理能力快照的放行来源（能力快照方案 §5.3）
        'agent-caps': '子代理可写范围',
        'agent-full': '子代理完全授权',
    };

    /**
     * 审批态
     */
    function approvalTraceNote(approval: ToolApproval): string {
        if (!approval) return '';
        if (approval.actor === 'auto') {
            const label = (approval.autoRule ? APPROVAL_SOURCE_LABELS[approval.autoRule] : '') || '';
            return label ? '（自动放行：' + label + '）' : '（自动放行）';
        }
        if (approval.actor === 'user') {
            if (approval.remember === 'family') return '（用户已批准；本会话同类命令已记住）';
            if (approval.remember === 'session' || approval.remember === 'project' || approval.remember === 'always') {
                return '（用户已批准；已记住本次授权）';
            }
            return '（用户已批准）';
        }
        return '';
    }

    return {toolArgsSummary, toolStateText, renderPendingApprovalPlaceholder, approvalTraceNote, APPROVAL_SOURCE_LABELS};
}
