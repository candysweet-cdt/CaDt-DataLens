// ai-token-estimate.ts：请求体积估算（纯函数，无 DOM / 无闭包状态）。
// 原在 settings/ai-manage-dialogs.ts（对话框工厂内），依赖倒置 R1 下沉——
// 它被回合执行器（ai/turn/ai-round-runner.ts）当成 deps 传，但它本来就不是「能力」：
// 同样的 messages + anchor 永远得到同样的数字。
//
// 口径必须唯一：上下文弹层分段展示、发送门禁、auto-compact 触发、回合末超窗判断
// 全部走这里，任何新增体积来源只改 estimateMessageTokens 一处。
import {aiEstimateTokens, aiEstimateVideoTokens, aiImageStats, aiTextOf} from '../core/ai-constants.ts';

// 请求体积估算：content + 思考链 + 工具调用参数 + 图片。
// 只累加点内容会漏掉约 1/3——长会话里思考链能占内容总量的 35%，write_file / edit_file
// 的 arguments 更大，结果是百分比环系统性偏低、auto-compact 触发过晚。
export function estimateMessageTokens(message: any) {
    let tokens = aiEstimateTokens(aiTextOf(message.content));
    if (message.thinking) tokens += aiEstimateTokens(aiTextOf(message.thinking));
    if (Array.isArray(message.toolCalls)) {
        for (const call of message.toolCalls) {
            if (!call) continue;
            tokens += aiEstimateTokens(aiTextOf(call.name));
            tokens += aiEstimateTokens(aiTextOf(call.arguments));
        }
    }
    return tokens + aiImageStats([message]).tokens +
        // 视频按固定值估算（AI_VIDEO_ESTIMATE_TOKENS）；已归档（无 data）的视频不随请求发，不计
        (Array.isArray(message.videos) ? message.videos.filter((v: any) => v && v.data).length * aiEstimateVideoTokens() : 0);
}

export function estimateApiMessagesTokens(messages: any) {
    let tokens = 0;
    for (const message of messages) {
        if (!message) continue;
        tokens += estimateMessageTokens(message);
    }
    return tokens;
}

// 上下文占用的**实测锚点**：最近一条已成功发送的 assistant 的 usage。六个参照 harness（opencode/pi/ZCode/cline/codex/dsh）
// 都优先用 provider 返回的用量，缺失时才退回字符估算——纯字符估算在工具 schema / 思考链 / CJK 场景系统性偏低，
// 会出现「估算没到阈值、实际早已超窗」。Anthropic 的 promptTokens 已含 cache 读写。
export function usageContextTokens(usage: any) {
    if (!usage) return 0;
    const total = Number(usage.totalTokens) || 0;
    if (total > 0) return total;
    return Math.max(0, Number(usage.promptTokens) || 0) +
        Math.max(0, Number(usage.completionTokens) || 0);
}

// ===== 实测锚点的合理性护栏 =====
// 上游（尤其第三方中转）偶发报出明显不可能的 usage：本地全量估算约 40 万 token 的请求，
// 回报 81 万 / 122 万（实测/估算 = 2.0 / 3.0，且「已超窗口仍 200 OK」）。锚点是「实测 + 增量」
// 的基数，一旦采信，百分比直接被推过 100%，发送门禁与压缩入口一起锁死，会话再也发不出消息。
// 判据只拦「明显不可能」：实测 > 本地估算 × 1.6 + 32K 就判不可信，调用方丢弃锚点退回纯估算。
// 阈值留得很宽——正常偏差在 1.0~1.35 之间（CJK 加权口径差 + 系统提示/工具定义未全计入估算），
// 误丢只会退回偏保守的估算，不放宽真实超窗（起轮硬预检与上游 4xx 仍在）。
export const ANCHOR_SANITY_RATIO = 1.6;
export const ANCHOR_SANITY_SLACK = 32768;

export function anchorUsagePlausible(measured: number, estimated: number): boolean {
    const m = Math.max(0, Number(measured) || 0);
    if (m === 0) return true;
    const e = Math.max(0, Number(estimated) || 0);
    return m <= e * ANCHOR_SANITY_RATIO + ANCHOR_SANITY_SLACK;
}

// anchor = {index, usage}：buildApiMessages 记下的「最后一条带 usage 的 assistant」
// 在发送数组里的位置。实测值 + 其后的增量估算 = 本轮真实上下文占用。
export function estimateApiMessagesContext(messages: any, anchor: any) {
    const list = Array.isArray(messages) ? messages : [];
    let measured = 0;
    let from = 0;
    if (anchor && Number.isInteger(anchor.index) && anchor.index >= 0 && anchor.index < list.length) {
        measured = usageContextTokens(anchor.usage);
        if (measured > 0) from = anchor.index + 1;
    }
    let estimated = 0;
    for (let i = from; i < list.length; i++) estimated += estimateMessageTokens(list[i]);
    return {tokens: measured + estimated, measured, estimated};
}

// estimateUsageFromPrompt 上游未回 usage（或全 0）时按本地口径拼一条估算 usage：
// 输入由调用方给本轮 prompt 估算（apiMessages + 实测锚点 + 工具 schema），输出按正文 + 思考 + 工具参数估算。
// 仅供流结束时直接上报进统计库（带 usageEstimated 标记），调用方**不得**把它写回 assistant.usage / 消息 JSONL。
export function estimateUsageFromPrompt(promptTokens: any, output: any, toolCalls?: any) {
    const prompt = Math.max(0, Math.round(Number(promptTokens) || 0));
    const calls = toolCalls
        ? (toolCalls instanceof Map ? [...toolCalls.values()] : (Array.isArray(toolCalls) ? toolCalls : []))
        : (output && Array.isArray(output.toolCalls) ? output.toolCalls : []);
    const completion = estimateMessageTokens({
        content: output && output.content,
        thinking: (output && (output.reasoning || output.thinking)) || '',
        toolCalls: calls,
    });
    return {
        promptTokens: prompt,
        completionTokens: completion,
        totalTokens: prompt + completion,
        cachedTokens: 0,
        cacheWriteTokens: 0,
        reasoningTokens: 0,
    };
}
