// 动作卡规格与动作执行分边：先经既有规范校验，再交登记簿等待裁定。
// 两个有后续副作用的动作只在得到肯定裁定后调用相应端口。
import {buildActionApprovalSpec} from '../../core/action-approval-spec.ts';
import {normalizeActionApprovalSpec} from '../security/ai-app-approval.ts';
import {aiScopeOf, aiTextOf} from '../core/ai-constants.ts';
import type {AIPendingRegistry} from './pending-registry.ts';

export type ActionRequestsDeps = {
    hold: AIPendingRegistry['hold'];
    desktop: {
        hasFullAccess: (id: string) => boolean;
        enabled: (session: any) => boolean;
        unavailableReason: () => Promise<string | null>;
        activate: (session: any) => boolean;
    };
    mailbox: {
        change: (enabled: boolean) => Promise<unknown>;
        refresh: () => Promise<unknown>;
    };
};

export function createActionRequests(deps: ActionRequestsDeps) {
    const registerPendingApproval = deps.hold;

    // 动作审批（app_control 高危动作：改危险设置 / 装删插件）：与写/命令审批共用 pendingApprovals
    // 与 composer 接管区；一次性授权，不写任何长期放行规则。面板字段见 ai-takeover 的 action 卡。
    async function requestActionApproval(session: any, toolMessage: any, info: any) {
        if (!session || !toolMessage) return {approved: false, error: '缺少会话上下文，无法发起动作审批'};
        const normalized = normalizeActionApprovalSpec(info);
        if (!normalized.ok) return {approved: false, error: normalized.error};
        const spec = normalized.spec;
        const approval = {
            state: 'pending',
            kind: 'action',
            actionName: spec.action,
            actionTitle: spec.title,
            target: spec.target,
            oldValue: spec.oldValue,
            newValue: spec.newValue,
            risk: spec.risk,
            warnings: spec.warnings,
            origin: spec.source,
            locate: spec.locate,
            scriptHash: spec.scriptHash,
            scriptText: spec.scriptText,
            rememberLabel: spec.rememberLabel,
            rememberPayload: spec.rememberPayload,
            sessionId: session.id,
            remember: '',
        };
        return registerPendingApproval(session, toolMessage, approval,
            (session.title || '会话') + ' · ' + normalized.spec.title + ' 需要你确认');
    }

    // Full 可直接授权本会话，实际操作仍需进入控制模式。
    async function runRequestDesktopControl(ctx: any, params: any) {
        const session = ctx && ctx.session;
        if (!session) throw new Error('request_desktop_control 缺少会话上下文');
        if (deps.desktop.enabled(session)) {
            return '本会话已启用桌面控制：调用 windows_control_mode（action=enter）进入控制模式即可使用桌面工具。';
        }
        const reasonUnavailable = await deps.desktop.unavailableReason();
        if (reasonUnavailable !== null) return reasonUnavailable;
        // 可用性检查期间权限可能变化，不能只信工具上下文中的会话副本。
        const direct = aiScopeOf(session) === 'full' && deps.desktop.hasFullAccess(session.id);
        if (!direct) {
            const reason = aiTextOf(params && params.reason).slice(0, 300);
            // 文案与风险在 ai/security/ai-action-specs.js（P4 第 4 步）
            const answer = await requestActionApproval(session, ctx.toolMessage, buildActionApprovalSpec('request_desktop_control', {
                sessionTitle: session.title || '',
                reason,
            }));
            if (answer.error) return '桌面控制申请失败：' + answer.error;
            if (!answer.approved) {
                return answer.cancelled ? '用户已停止生成，桌面控制未开启。' : '用户拒绝了桌面控制授权：本会话不会操作桌面。';
            }
        }
        // 走唯一写口（B46）：它内部按 id 取「内存里的真身」（ctx.session 可能是本轮开始时的副本，
        // 直接改它会让 windows_control_mode 按 id 重查时看到旧值），并统一落盘 / 跨窗广播 / 刷新胶囊。
        // skipConfirm：完全权限或审批卡已授权；announce:false：结果由本工具回给模型，不再弹用户提示。
        if (!deps.desktop.activate(session)) {
            return '桌面控制当前不可用，未开启（可到 应用页面 → 外部工具 → 桌面控制 检查）。';
        }
        return (direct ? '完全权限下已为本会话启用桌面控制。' : '用户已批准本会话的桌面控制。') + '调用 windows_control_mode（action=enter）进入控制模式后即可使用桌面工具；任务结束请 action=exit。';
    }

    // 跨 harness 消息信箱开关（app_control）：全档必弹，含完全权限。开关真源在 Go 侧
    // external-tools.json；批准后走 BridgeSetEnabled（落盘 + 本窗口 watcher 注册/注销）。
    async function runRequestBridgeMailbox(ctx: any, params: any) {
        const session = ctx && ctx.session;
        if (!session) throw new Error('request_bridge_mailbox 缺少会话上下文');
        const enabled = !!(params && params.enabled === true);
        const reason = aiTextOf(params && params.reason).slice(0, 300);
        const answer = await requestActionApproval(session, ctx.toolMessage, buildActionApprovalSpec('request_bridge_mailbox', {
            sessionTitle: session.title || '',
            reason,
            enabled,
        }));
        if (answer.error) return '跨 harness 消息开关申请失败：' + answer.error;
        if (!answer.approved) {
            return answer.cancelled
                ? '用户已停止生成，跨 harness 消息开关未改变。'
                : '用户拒绝了本次' + (enabled ? '开启' : '关闭') + '，跨 harness 消息开关未改变。';
        }
        try {
            await deps.mailbox.change(enabled);
        } catch (e) {
            return '开关未改变：' + ((e as Error)?.message || e);
        }
        await deps.mailbox.refresh();
        return enabled
            ? '用户已批准：跨 harness 消息已开启（应用页面 → 外部工具 可随时关闭）。'
            : '用户已批准：跨 harness 消息已关闭。';
    }

    return {requestActionApproval, runRequestDesktopControl, runRequestBridgeMailbox};
}
