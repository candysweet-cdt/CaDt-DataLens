// 主会话请求与压缩共用的预算。只有模型显式声明共享窗口时才扣除输出。
// 辅助请求按会话滚动限额，手动操作不消耗自动额度。
import {compactThresholdOf} from './ai-compact.ts';
import {resolveSessionModelRef, outputReserveOf} from '../session/ai-session-model-ref.ts';

export function compactLimitsFor(session: any, config: any, window: number, output?: number) {
    const entry = resolveSessionModelRef(session, config).entry as any;
    const total = Number(entry?.sharedContextWindow);
    const guard = Math.ceil(window * .02);
    const reserve = Math.max(0, Number(output) || outputReserveOf(session, config));
    const hard = Math.min(Math.ceil(.9 * window), total > 0 ? total - reserve - guard + 1 : Infinity);
    const soft = Math.min(Math.ceil(compactThresholdOf(config) * window), hard - guard);
    return {hard, soft, target: Math.min(Math.floor(.6 * window), soft - Math.ceil(.1 * window))};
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
