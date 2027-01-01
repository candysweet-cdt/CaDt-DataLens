// advisor-bundle.ts：顾问工具的执行闸与宿主转发。模型选择、隐私检查、预算及流归属由宿主管理。
import {supportsAdvisorSession} from '../../core/ai-advisor-model.ts';
import type {SessionLike} from '../../core/ai-contract-types.ts';
import {toolErrorText} from '../../chat/ai-tool-failure-guard.ts';

export type AdvisorInput = {question: string; context?: string};
export type AdvisorToolContext = {session: SessionLike; stream?: any; toolMessage?: any; agentDepth?: number};
export type ConsultAdvisor = (input: AdvisorInput, ctx: AdvisorToolContext) => Promise<string>;

export type AdvisorBundleDeps = {
    advisorAvailable?: (session: SessionLike) => boolean;
    consultAdvisor?: ConsultAdvisor;
};

export function createAdvisorToolHandlers(deps: AdvisorBundleDeps) {
    return {
        consult_advisor: async (input: any, ctx: any) => {
            const question = input.question;
            const context = input.context;
            if (typeof question !== 'string' || !question.trim() || (context !== undefined && typeof context !== 'string')) {
                return toolErrorText('INVALID_ARGUMENT', '请提供非空的咨询问题；补充背景须为文本。', true);
            }
            const session = ctx?.session;
            if (!supportsAdvisorSession(session) || session.planMode || ctx.agentDepth || !deps.consultAdvisor) {
                return toolErrorText('ADVISOR_UNAVAILABLE', '当前会话无法咨询顾问。');
            }
            try {
                if (deps.advisorAvailable?.(session) !== true) {
                    return toolErrorText('ADVISOR_UNAVAILABLE', '当前会话无法咨询顾问。');
                }
                return await deps.consultAdvisor(context === undefined ? {question} : {question, context}, ctx);
            } catch (error) {
                // 上游异常可能含请求细节；只放行运行时生成的中文短原因，不透传原始异常或参数。
                const raw = error && typeof error === 'object' && 'message' in error ? String((error as {message?: unknown}).message || '') : '';
                const safe = /^(?:顾问|本轮已|当前主会话)/.test(raw) && raw.length <= 100 && !/[\r\n]/.test(raw)
                    ? raw : '顾问咨询失败，请根据已有信息继续。';
                return toolErrorText('ADVISOR_FAILED', safe);
            }
        },
    };
}
