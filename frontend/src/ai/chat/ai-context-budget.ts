// ai-context-budget.ts：统一持有最后一次请求的 usage 锚点和提示词估算的刷新协议。
// 消息裁剪仍交给 ai-context-estimate，缓存/在途任务仍只有窗口的 promptCache 一份。
import type {AIPromptCacheService, PromptBundle} from '../../state/ai-prompt-cache-service.ts';
import {aiEstimateToolsTokens} from '../core/ai-constants.ts';
import {setBuildSavedTokens, setBuildShrinkPressure, setBuildShrinkRatio} from './ai-build-metrics.ts';
import {estimateApiMessagesTokens} from './ai-token-estimate.ts';
import {createAIContextEstimate} from './ai-context-estimate.ts';

type BuildAnchor = {index: number; usage: unknown} | null;
type BudgetSession = {id: string; planMode?: boolean};
type BudgetDeps = {
    modelOf?: (session: unknown) => string | undefined;
    getSettings: () => {aiContextSlim?: boolean};
    contextWindowOf: (session: unknown) => number;
    tools: (session: BudgetSession | null) => unknown;
    cache: Pick<AIPromptCacheService, 'cachedAt' | 'jobOf' | 'setJob' | 'dropJob' | 'remember'>;
    sessions: {
        current: () => BudgetSession | null;
        byId: (id: string) => BudgetSession | null | undefined;
        busy: (id: string) => boolean;
    };
    view: {
        isOpen: (id:string) => boolean;
        disposed: () => boolean;
        attachments: (id:string) => unknown[];
        assemble: (session: BudgetSession, attachments: unknown[]) => Promise<PromptBundle>;
        refresh: (id:string) => void;
    };
};

export function createAIContextBudget(deps: BudgetDeps) {
    const {sessions, view, cache} = deps;
    // 发送数组中最后一条可信 usage 的下标和用量。跨会话诊断会在 finally 还原它。
    let lastBuildAnchor: BuildAnchor = null;
    const anchor = {
        get: () => lastBuildAnchor,
        set: (value: BuildAnchor) => { lastBuildAnchor = value; },
    };
    const {buildApiMessages} = createAIContextEstimate({
        modelOf: deps.modelOf,
        getSettings: deps.getSettings,
        contextWindowOf: deps.contextWindowOf,
        setAnchor: anchor.set,
        setSavedTokens: setBuildSavedTokens,
        setShrinkPressure: setBuildShrinkPressure,
        setShrinkRatio: setBuildShrinkRatio,
        toolsTokens: session => toolsTokenEstimate(session as BudgetSession | null),
    });

    function toolsTokenEstimate(session: BudgetSession | null) {
        return aiEstimateToolsTokens(deps.tools(session));
    }

    function refreshSystemPromptEstimate(force = false, targetId?:string): Promise<void> {
        const session = targetId ? sessions.byId(targetId) : sessions.current();
        if (!session || view.disposed() || !view.isOpen(session.id) || sessions.busy(session.id)) return Promise.resolve();
        const id = session.id;
        const previous = cache.cachedAt(id);
        if (!force && Date.now() - previous < 2000) return Promise.resolve();
        const running = cache.jobOf(id);
        if (running) return running;

        // 绑定此刻的附件列表；微任务执行前用户可能已切到 B，不能在 A 的请求里读 B 的附件。
        const attachments = (view.attachments(id) || []).slice();
        const job = Promise.resolve()
            .then(() => view.assemble(session, attachments))
            .then(bundle => {
                // 迟到的估算不得复活被删的会话，或覆盖已由实际请求更新的提示词。
                if (view.disposed() || sessions.byId(id) !== session || sessions.busy(id)) return;
                if (cache.jobOf(id) !== job || cache.cachedAt(id) !== previous) return;
                cache.remember(id, bundle, 'estimate');
                if ((targetId || sessions.current() === session) && view.isOpen(id)) view.refresh(id);
            })
            // 估算失败保留上次结果，不影响发送；下一次打开面板时可以再试。
            .catch(() => undefined)
            .finally(() => cache.dropJob(id, job));
        cache.setJob(id, job);
        return job;
    }

    // 预演不覆盖其他会话正在使用的锚点、瘦身指标。
    const preview = createAIContextEstimate({
        getSettings: deps.getSettings, contextWindowOf: deps.contextWindowOf,
        setAnchor() {}, setSavedTokens() {}, setShrinkPressure() {}, setShrinkRatio() {},
    });
    function measure(session: any, end: number | null, system: string) {
        return estimateApiMessagesTokens(preview.buildApiMessages(session, end, system));
    }
    return {measure, buildApiMessages, anchor, toolsTokenEstimate, refreshSystemPromptEstimate};
}
