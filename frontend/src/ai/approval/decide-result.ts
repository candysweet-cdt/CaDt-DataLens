// decide-result.ts：审批裁定后的**两段纯计算**——给用户看的结果文案 + 写进操作留痕的审计参数。
//
// 2026-12-03 架构评估第二阶段切口（从 ai-panel.js 的 decideApproval 抽出，约 60 行）。
//
// 为什么只抽这两段：`decideApproval` 其余部分是副作用（记住策略落配置、结算 promise、
// 重绘接管区），而那些已经有 planRemember 等纯策略守着。真正**没有可穷举测试**的是这两段：
// 六类审批 × 允许/拒绝 × 是否已停止 = 18 种组合的文案，以及每条审计记录的 kind / subject / rule。
// 文案错了用户会看到「正在执行命令…」停在拒绝之后；subject 错了留痕里查不到是谁批的。
import {isWebApproval, webRuleSubject} from '../security/ai-permissions.ts';

type ApprovalLike = Record<string, any>;

/**
 * 审批裁定后给用户看的一句话（落在工具卡正文上）。
 *
 * `halted`（用户点过停止 / 轮次已终止）优先于一切：此时不执行，也不把卡片点亮成「正在…」。
 */
export function approvalResultText(approval: ApprovalLike | null | undefined, approved: boolean, halted: boolean): string {
    if (halted) return '用户已停止生成，本次审批未执行。';
    const a = approval || {};
    if (a.kind === 'command') return approved ? '正在执行命令…' : '用户取消了本次命令';
    if (a.kind === 'read') return approved ? '用户已授权，正在读取…' : '用户未授权本次读取';
    if (a.kind === 'action') return approved ? '用户已批准，正在执行…' : '用户拒绝了本次操作';
    if (a.kind === 'delete') return approved ? '正在删除…' : '用户取消了本次删除';
    if (a.kind === 'worktree') {
        return approved
            ? (a.action === 'discard' ? '正在丢弃隔离工作区…' : '正在创建隔离工作区…')
            : '用户取消了隔离工作区操作';
    }
    if (a.kind === 'orchestration') {
        // 「继续编排」不是批准/拒绝二态：它是「让用户接着改计划」，文案自成一句
        if (a.continue) return '已继续编排计划，等待你的修改意见';
        if (approved) return a.mode === 'control' ? '已批准编排控制，正在执行…' : '已批准编排计划，正在创建…';
        return a.mode === 'control' ? '用户取消了编排控制' : '用户取消了编排计划';
    }
    // 兜底 = 写文件类审批
    return approved ? '正在应用更改…' : '用户放弃了本次更改';
}

/** 审计记录的 kind：命令类还要区分「网页授权」与普通命令。 */
export function approvalAuditKind(approval: ApprovalLike | null | undefined): string {
    const a = approval || {};
    if (a.kind === 'command') return isWebApproval(a) ? 'web' : 'command';
    if (a.kind === 'read') return 'read';
    if (a.kind === 'delete') return 'delete';
    if (a.kind === 'worktree') return 'worktree';
    if (a.kind === 'action') return 'action';
    if (a.kind === 'orchestration') return 'orchestration';
    return 'write';
}

/** 审计记录的 subject：让留痕能回答「批准的是哪一条」。 */
export function approvalAuditSubject(approval: ApprovalLike | null | undefined): string {
    const a = approval || {};
    if (a.kind === 'command') {
        return isWebApproval(a) ? (webRuleSubject(a.command) || a.command) : a.command;
    }
    if (a.kind === 'worktree') return a.relPath || a.name || 'worktree';
    if (a.kind === 'action') return a.target || a.actionTitle || a.actionName || 'action';
    if (a.kind === 'orchestration') return a.summary || a.title || 'orchestration-plan';
    return a.relPath || a.path || '';
}

/** 分类器给出的判定摘要（进留痕的 rule 字段）：压平空白并截断。 */
export function approvalAuditRule(approval: ApprovalLike | null | undefined): string {
    const note = approval && approval.classifyNote;
    if (!note) return '';
    return String(note).replace(/\s+/g, ' ').slice(0, 160);
}

/** 动作审批额外带进留痕的细节（改了什么 / 原值 → 新值 / 危险度 / 发起会话）。 */
export function approvalAuditDetail(approval: ApprovalLike | null | undefined) {
    const a = approval || {};
    if (a.kind !== 'action') return null;
    return {
        action: a.actionName,
        old: a.oldValue,
        new: a.newValue,
        risk: a.risk,
        sessionId: a.sessionId,
    };
}
