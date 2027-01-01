// ai-aux-usage.ts：辅助模型调用（预测下一句 / 标题生成 / 自动分类器 / 上下文压缩）的 Token 统计上报。
//
// 这些请求共用 backend.AISendChat，但流事件被各自模块提前认领（ai-panel.handleEvent 前几行就 return），
// 主对话的 reportUsageFact 收不到。所以发请求前按请求 id 登记元数据（trackAuxRequest），
// 在 handleEvent 最顶端统一挂 handleAuxUsageStreamEvent：拿到 ai-done 的真实 payload.usage 后上报
// AIUsageStatsRecord（callKind 标记用途），上游没回 usage 时不做本地估算、不上报。
//
// 幂等与防重：messageId 用 'aux:' + 请求 id（后端幂等键 = sessionId + ':' + messageId），
// 且本地在收到终态（ai-done / ai-error）或 stopped 时即摘除登记——重放终态事件不会重复写。

import {normalizeRequestMetrics} from './ai-usage-record.ts';

export type AuxCallKind = 'predict' | 'title' | 'classifier' | 'compact' | 'advisor' | 'dlmap';

type AuxJobMeta = {
    id: string;
    sessionId: string;
    kind: AuxCallKind;
    model: string;
    modelAccount: string;
    accountId: string;
    provider: string;
    startedAt: number;
    firstTokenAt: number;
    hasThinking: boolean;
};

const MAX_TRACKED = 128;
const pending = new Map<string, AuxJobMeta>();

/** 发辅助请求前登记元数据（按请求 id 唯一；表上限 128，溢出淘汰最旧项，防泄漏）。 */
export function trackAuxRequest(info: {id: any; sessionId?: any; kind: AuxCallKind; model?: any; modelAccount?: any; accountId?: any; provider?: any}): void {
    const id = String(info && info.id || '').trim();
    if (!id) return;
    if (pending.has(id)) pending.delete(id);
    while (pending.size >= MAX_TRACKED) {
        const oldest = pending.keys().next().value;
        if (oldest === undefined) break;
        pending.delete(oldest);
    }
    pending.set(id, {
        id,
        sessionId: String(info.sessionId || 'aux').slice(0, 120),
        kind: info.kind,
        model: String(info.model || ''),
        modelAccount: String(info.modelAccount || ''),
        accountId: String(info.accountId || ''),
        provider: String(info.provider || ''),
        startedAt: Date.now(),
        firstTokenAt: 0,
        hasThinking: false,
    });
}

/** 清空在途登记（窗口销毁或测试隔离用）。 */
export function clearAuxUsageTracking(): void {
    pending.clear();
}

function sendAuxUsage(backend: any, job: AuxJobMeta, done: any): void {
    const usage = done.usage;
    const api = backend && backend.AIUsageStatsRecord;
    if (typeof api !== 'function' || !usage) return;
    const promptTokens = Math.max(0, Number(usage.promptTokens) || 0);
    const completionTokens = Math.max(0, Number(usage.completionTokens) || 0);
    const cachedTokens = Math.max(0, Number(usage.cachedTokens) || 0);
    const cacheWriteTokens = Math.max(0, Number(usage.cacheWriteTokens) || 0);
    if (promptTokens <= 0 && completionTokens <= 0 && cachedTokens <= 0 && cacheWriteTokens <= 0) return;
    const totalTokens = Math.max(0, Number(usage.totalTokens) || 0) || promptTokens + completionTokens;
    const now = Date.now();
    let payload = '';
    try {
        payload = JSON.stringify({
            sessionId: job.sessionId,
            messageId: 'aux:' + job.id,
            ts: now,
            model: job.model,
            modelAccount: job.modelAccount,
            accountId: job.accountId,
            provider: job.provider,
            // turnMs 只留给主对话轮：辅助小请求不抬高「最长聊天时长」卡片
            turnMs: 0,
            modelMs: Math.max(0, now - job.startedAt),
            ttftMs: job.firstTokenAt ? Math.max(0, job.firstTokenAt - job.startedAt) : 0,
            ...normalizeRequestMetrics(done),
            callKind: job.kind,
            usage: {
                promptTokens,
                completionTokens,
                totalTokens,
                cachedTokens,
                cacheWriteTokens,
                reasoningTokens: job.hasThinking ? 0 : Math.max(0, Number(usage.reasoningTokens) || 0),
            },
        });
    } catch (e) {
        return;
    }
    try {
        const result = api.call(backend, payload);
        if (result && typeof result.then === 'function') {
            result.then(() => {}).catch(() => {
                // 忽略原因：统计上报是旁路动作，写失败不影响辅助模型功能本身
            });
        }
    } catch (e) {
        // 旁路统计：失败不影响辅助功能本身
    }
}

/**
 * 挂在 ai-panel.handleEvent 最顶端（早于 nextSuggestion / classifier / autoTitle 的提前 return）。
 * 不消费事件（无返回值），只旁路观察在途辅助请求的终态。
 */
export function handleAuxUsageStreamEvent(backend: any, name: string, payload: any): void {
    const id = payload && payload.id;
    if (typeof id !== 'string' || !pending.has(id)) return;
    const job = pending.get(id)!;
    if (name === 'ai-chunk' || name === 'ai-think') {
        if (!job.firstTokenAt) job.firstTokenAt = Date.now();
        if (name === 'ai-think' && payload.delta) job.hasThinking = true;
        return;
    }
    if (name === 'ai-error') {
        pending.delete(id);
        return;
    }
    if (name !== 'ai-done') return;
    pending.delete(id);
    if (payload.finishReason === 'stopped') return;
    sendAuxUsage(backend, job, payload);
}
