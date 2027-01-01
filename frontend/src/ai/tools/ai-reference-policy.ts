// ai-reference-policy.ts：应用对象引用的工具面与执行面共用的会话边界。
// 这里只判断能否请求。编号是否有效、对应什么对象，仅由本次发送时登记的访问层决定。
import {aiIsAbsolutePath} from '../core/ai-path.ts';
import {agentRunOf} from '../session/ai-agent-run-guard.ts';
import {isChatSession, isWorkspaceEligibleSession} from '../session/ai-session-scope.ts';
import {resolveScopePolicy} from '../security/permission-policy.ts';

export const READ_REFERENCE_DEFAULTS = Object.freeze({view: 'summary', offset: 0, limit: 2000});
export const READ_REFERENCE_PATTERN = /^R[0-9a-f]{16}$/;
export const READ_REFERENCE_MAX = Object.freeze({offset: 65535, limit: 4096});

export function allowsReferenceRead(session: Record<string, unknown> | null | undefined, scope: string): boolean {
    if (resolveScopePolicy('reference_read', scope) !== 'ask' || !session || typeof session.id !== 'string' || !session.id ||
        !isWorkspaceEligibleSession(session) || isChatSession(session) || (session.mode != null && session.mode !== 'work') ||
        session.agentParentId || session.parentSessionId || session.groupId || session.readOnly ||
        session._stub || session._loadError || agentRunOf(session.id)) return false;
    // 不接受窗口根回退、沙盒、协议地址或网络共享，即使当前是完全权限。
    const root = session.workspace;
    return typeof root === 'string' && root.trim() === root && aiIsAbsolutePath(root) &&
        !/^(?:[\\/]{2}|mock:\/\/)/.test(root) && !/[\x00-\x1f\x7f]/.test(root) && !/(?:^|[\\/])\.{1,2}(?:[\\/]|$)/.test(root);
}
