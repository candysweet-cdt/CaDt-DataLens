// reference-bundle.ts：只把真实工作会话和一次性审批回调交给对象访问层。
// 不解析定位点，不按 ref 找文件、会话或窗口，也不把当前前台会话当作调用方。
import {buildActionApprovalSpec} from '../../../core/action-approval-spec.ts';
import {isUserAuthoredTurn} from '../../../core/conversation-policy.ts';
import {toolErrorText} from '../../chat/ai-tool-failure-guard.ts';
import {defaultPrivacyToolPolicy, guardPrivacyToolCall} from '../../security/ai-privacy-tool-guard.ts';
import {allowsReferenceRead} from '../ai-reference-policy.ts';
import {formatToolArgumentMessage, prepareToolCall} from '../ai-tool-contract.ts';

export type ReferenceBundleDeps = {
    readComposerObject: (session: object, input: Record<string, unknown>, approve: (summary: string) => Promise<boolean>) => Promise<string>;
    sessionById: (id: string) => unknown;
    streamOf: (id: string) => unknown;
    currentScopeOf: (session: object) => string;
    requestActionApproval: (session: object, message: object, spec: Record<string, unknown>) => Promise<{
        approved?: boolean; cancelled?: boolean; error?: string;
    } | null>;
    redactToolText: (text: string, session: object) => string;
};

const denied = () => toolErrorText('DENY', '引用不可用、已过期或未获本次授权。请勿重试、转交或改用其他工具绕过。');

export function createReferenceToolHandlers(deps: ReferenceBundleDeps) {
    return {
        read_reference: async (input: any, ctx: any) => {
            const checked = prepareToolCall('read_reference', input);
            if (!checked.ok) return toolErrorText(checked.issue.code, formatToolArgumentMessage(checked.issue), true);
            const args = checked.semanticArgs;
            const {session, stream, toolMessage} = ctx || {};
            if (!session || !stream || !toolMessage || ctx.agentDepth || stream.bridgeAnswer || stream.groupId ||
                !Array.isArray(session.messages) || !stream.startedAt || !stream.roundId || toolMessage.name !== 'read_reference') return denied();
            // 起轮时的用户消息与 stream 共用 turnStartedAt。跨会话投递、后台唤醒等不得借用历史中的引用。
            const origin = session.messages.find((m: any) => m?.role === 'user' && m.turnStartedAt === stream.startedAt);
            if (!isUserAuthoredTurn(origin) || origin.crossSession) return denied();
            const {id, workspace} = session;
            const {roundId} = stream;
            const live = () => !stream.finished && !stream.stopped && !toolMessage.interrupted &&
                stream.sessionId === id && stream.roundId === roundId && deps.streamOf(id) === stream &&
                session.id === id && deps.sessionById(id) === session && session.workspace === workspace &&
                session.messages.includes(origin) && session.messages.includes(toolMessage) &&
                allowsReferenceRead(session, deps.currentScopeOf(session)) &&
                !guardPrivacyToolCall('read_reference', args, defaultPrivacyToolPolicy(ctx));
            let requested = false;
            let approved = false;
            try {
                if (!live()) return denied();
                const result = await deps.readComposerObject(session, args, async summary => {
                    if (requested || !live() || !summary.trim()) return false;
                    requested = true;
                    const spec = buildActionApprovalSpec('read_reference', {summary, view: args.view});
                    const answer = await deps.requestActionApproval(session, toolMessage, spec);
                    const card = toolMessage.approval;
                    approved = answer?.approved === true && !answer.cancelled && !answer.error && live() &&
                        card?.kind === 'action' && card.actionName === 'read_reference' && card.sessionId === id &&
                        card.actor === 'user' && card.state === 'approved';
                    return approved;
                });
                return approved && live() ? deps.redactToolText(result, session) : denied();
            } catch {
                // 访问失败不透露对象是否存在、底层路径、原始异常或审批信息。
                return denied();
            }
        },
    };
}
