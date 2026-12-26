// ai-usage-record.ts：把一轮的 usage 事实写进 ai-usage.db（B31b 自 ai-panel.js 迁出）。
//
// 幂等键是「会话 + 消息时间戳」：流结束时写一条，后台扫 JSONL 的兜底会补崩溃 / 旧版本
// 漏掉的部分，两条路径不会重复计数。所以这里**不判重**——去重由后端按幂等键做。
//
// 失败一律吞掉：用量是旁路统计，任何异常都不能影响流式收尾。

/**
 * 写一条 usage 事实；后端不支持时静默返回。
 * 上游网关没在流里返回 usage 时，assistant.usage 已由流结束侧写入本地估算值并带 usageEstimated=true；
 * 若连估算值也没有且非报错轮，兜底按 0 token 记录请求事实。
 */
export function recordUsageFact(backend: any, sessionId: any, assistant: any): void {
    if (!sessionId || !assistant) return;
    if (!assistant.usage && (assistant.status === 'error' || assistant.status === 'stopped'
        || assistant.error || !assistant.model)) return;
    const api = backend && backend.AIUsageStatsRecord;
    if (typeof api !== 'function') return;
    const usage = assistant.usage || {};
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
            statusCode: Number(assistant.statusCode) || 0,
            usageEstimated: !!assistant.usageEstimated,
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
            result.then(() => {}).catch(() => {});
        }
    } catch (e) {
        // 旁路统计，失败不影响主流程。
    }
}
