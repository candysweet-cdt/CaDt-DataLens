// 主会话请求与压缩共用的预算。共享窗口的输出预留只影响提前压缩，不降低发送上限。
// 辅助请求按会话滚动限额，手动操作不消耗自动额度。
import {estimateMessageTokens} from './ai-token-estimate.ts';
import {compactThresholdOf} from './ai-compact.ts';
import {resolveSessionModelRef, outputReserveOf} from '../session/ai-session-model-ref.ts';

// 计入即将发起的请求。每个模型回复只算一次，同批并行工具及其结果不另计。
export function compactRoundPressure(session: any, config: any, assistant?: unknown) {
    const limit = resolveSessionModelRef(session, config).entry?.roundLimit;
    if (!limit || !config.autoCompact) return false;
    let rounds = 1;
    for (const row of session.messages || []) {
        if (row !== assistant && row.role === 'assistant' && row.status !== 'streaming' &&
            (row.content || row.thinking || row.toolCalls?.length || row.tool_calls?.length)) rounds++;
    }
    return rounds >= Math.ceil(limit * .95);
}

// 短消息不足常规保留预算时，优先留下最近约四分之一的模型回复。
// 仍交给原规划器回退到用户消息或完整工具组边界。
export function roundRetainBudget(messages: any[], budget: number) {
    const count = messages.filter(m => m.role === 'assistant' && m.status !== 'streaming').length;
    let left = Math.max(1, Math.floor(count / 4)), tokens = 0;
    for (let i = messages.length - 1; i >= 0 && left > 0; i--) {
        const row = messages[i];
        tokens += estimateMessageTokens(row);
        if (row.role === 'assistant' && row.status !== 'streaming') left--;
    }
    return Math.min(budget, Math.max(1, tokens));
}

export function compactLimitsFor(session: any, config: any, window: number, output?: number) {
    const entry = resolveSessionModelRef(session, config).entry as any;
    const total = Number(entry?.sharedContextWindow);
    const guard = Math.ceil(window * .02);
    const reserve = Math.max(0, Number(output) || outputReserveOf(session, config));
    const hard = Math.floor(window) + 1; // 首个不可发送的整数 token 数
    // 用占比复核整数边界，避免浮点误差导致晚一个 token 触发。
    const ratio = compactThresholdOf(window);
    const floor = Math.floor(ratio * window);
    const threshold = window > 0 && floor / window < ratio ? floor + 1 : floor;
    const soft = Math.min(threshold, total > 0 ? Math.max(1, total - reserve - guard) : Infinity);
    return {hard, soft, target: Math.min(Math.floor(.6 * window), soft - Math.ceil(.1 * window))};
}

// 预防性自动压缩需节省 5% 窗口。手动或已超窗时，只要能恢复发送且确有净收益。
export function meetsCompactGain(before: number, after: number, window: number, hard: number, automatic: boolean) {
    const required = automatic && before < hard ? Math.max(1, window * .05) : 1;
    return Number.isFinite(before) && after >= 0 && after < hard && before - after >= required;
}

export function createCompactQuota(now = Date.now) {
    const states = new Map<string, {jobs: number[]; requests: number[]; failures: number}>();
    return (id: string) => {
        const time = now();
        for (const [key, state] of states) {
            state.jobs = state.jobs.filter(at => time - at < 60000);
            state.requests = state.requests.filter(at => time - at < 60000);
            if (!state.requests.length) states.delete(key);
        }
        const state = states.get(id) || {jobs: [], requests: [], failures: 0};
        if (state.jobs.length >= 2 || state.requests.length >= 4 || state.failures >= 2) return null;
        state.jobs.push(time);
        state.requests.push(time);
        states.set(id, state);
        let corrected = false;
        return {
            correction() {
                if (corrected || state.requests.length >= 4) return false;
                state.requests.push(now());
                corrected = true;
                return true;
            },
            settle(ok: boolean) { state.failures = ok ? 0 : state.failures + 1; },
        };
    };
}
