// ai-usage-record.ts：把一轮的 usage 事实写进 ai-usage.db（B31b 自 ai-panel.js 迁出）。
//
// 幂等键是「会话 + 消息时间戳」：流结束时写一条，手动刷新时的 JSONL 增量扫描只补上游真实 usage 的漏项，
// 两条路径按幂等键去重（0 占位不会覆盖估算，实测会覆盖估算）。
//
// 失败一律吞掉：用量是旁路统计，任何异常都不能影响流式收尾。
import {estimateUsageFromPrompt} from '../chat/ai-token-estimate.ts';

// 只认本次请求实际回传的指标。旧消息、停止帧和未知枚举都不能从状态码反推传输方式。
export function normalizeRequestMetrics(source: Record<string, unknown> | null | undefined) {
    const {transport, connectionReuse, sentBytes, statusCode} = source ?? {};
    return {
        statusCode: Number(statusCode) || 0,
        transport: transport === 'http' || transport === 'ws-full' || transport === 'ws-delta' ? transport : '',
        connectionReuse: connectionReuse === 'new' || connectionReuse === 'reused' ? connectionReuse : '',
        sentBytes: typeof sentBytes === 'number' && Number.isSafeInteger(sentBytes) && sentBytes > 0 ? sentBytes : 0,
    } as const;
}

/** 上游返回的 usage 是否含有效 token 量（全 0 块视同未返回）。 */
export function hasUsageTokens(usage: any): boolean {
    return !!usage && (Number(usage.promptTokens) > 0 || Number(usage.completionTokens) > 0
        || Number(usage.totalTokens) > 0 || Number(usage.cachedTokens) > 0 || Number(usage.cacheWriteTokens) > 0);
}

/**
 * 写一条 usage 事实：上游给了真实非 0 usage 就用真实值（usageEstimated=false）；
 * 没回或全 0 时，非报错/取消轮且有输入估算（estimateHint.promptTokens）当场本地估算直写库（usageEstimated=true）。
 * **不改 assistant.usage、不写 assistant.usageEstimated**——估算值只进统计库，不污染消息落盘与界面每轮卡片。
 */
export function recordUsageFact(
    backend: any,
    sessionId: any,
    assistant: any,
    estimateHint?: {promptTokens?: number, toolCalls?: any, stopped?: boolean},
): void {
    if (!sessionId || !assistant || assistant.usageEstimated) return;
    const real = hasUsageTokens(assistant.usage);
    if (!real && (assistant.status === 'error' || assistant.status === 'stopped' || assistant.error || estimateHint?.stopped)) return;
    const promptTokens = Math.max(0, Number(estimateHint && estimateHint.promptTokens) || 0);
    if (!real && promptTokens <= 0) return;

    const api = backend && backend.AIUsageStatsRecord;
    if (typeof api !== 'function') return;
    const usage = real ? assistant.usage : estimateUsageFromPrompt(promptTokens, assistant, estimateHint && estimateHint.toolCalls);
    if (!real && !hasUsageTokens(usage)) return;
    let payload = '';
    try {
        payload = JSON.stringify({
            sessionId,
            ts: Number(assistant.ts) || Date.now(),
            model: assistant.model || '',
            modelAccount: assistant.modelAccount || '',
            accountId: assistant.modelAccountId || '',
            provider: assistant.modelProvider || '',
            turnMs: Number(assistant.turnMs) || 0,
            modelMs: Number(assistant.modelMs) || 0,
            ttftMs: Number(assistant.firstTokenMs) || 0,
            ...normalizeRequestMetrics(assistant),
            usageEstimated: !real,
            usage: {
                promptTokens: Number(usage.promptTokens) || 0,
                completionTokens: Number(usage.completionTokens) || 0,
                totalTokens: Number(usage.totalTokens) || 0,
                cachedTokens: Number(usage.cachedTokens) || 0,
                cacheWriteTokens: Number(usage.cacheWriteTokens) || 0,
                // 库里只存「隐藏推理」：思考文本可见时推理耗时在生成窗口内，不扣（与 accumulateUsage 同口径）。
                reasoningTokens: typeof assistant.reasoning === 'string' && assistant.reasoning
                    ? 0
                    : Number(usage.reasoningTokens) || 0,
            },
        });
    } catch (e) {
        return;
    }
    try {
        const result = api.call(backend, payload);
        if (result && typeof result.then === 'function') {
            result.then(() => {}).catch(() => {
                // 忽略原因：统计上报是旁路动作，写失败不影响流式收尾
            });
        }
    } catch (e) {
        // 旁路统计，失败不影响主流程。
    }
}
