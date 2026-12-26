// ai/group/ai-group-util.ts：群聊运行时里的纯辅助函数。
//
// 从 ai-group-runtime.ts 搬出（P2）。挑选标准是机器筛出来的两条：
//   1. 不碰任何共享状态（groups / streams / chatQueues / listeners / listMode）
//   2. 不调用工厂内其他函数
// 满足两条的函数搬走不会带来任何时序或参数传递问题——这与 settings 域那种
// 「分节独立」不同：本文件的引擎（speak / runDiscussion / chairTurn / runRelay*）
// 共享同一套群与流的状态机，硬按分节拆只会把状态机拆成跨模块的传参迷宫。
//
// 这里只收真正独立的：消息预览 / 参与者文案 / 流计时器清理 / 用量上报 /
// 工具调用收集 / 压缩截断点计算。

export function agentsOf(config: any) {
    return (config && Array.isArray(config.agents)) ? config.agents : [];
}

export function currentRound(meta: any) {
    return Math.max(1, (meta && meta.discussion && meta.discussion.round) || 1);
}

import {GROUP_LAST_PREVIEW_MAX} from './ai-group-model.ts';
import {inspectToolArguments} from '../tools/ai-tool-args.ts';

// 侧栏列表的「最近一条」预览（G6）：落盘消息时随 meta 写 lastPreview，重启后仍有预览
export function previewOfMessage(msg: any) {
    if (!msg) return '';
    const who = msg.kind === 'minutes'
        ? '纪要'
        : (msg.role === 'user' ? '你' : (msg.chair ? '主持人' : (msg.agentName || '成员')));
    const text = String(msg.content || '').replace(/\s+/g, ' ').trim();
    if (!text) return '';
    return (who + '：' + text).slice(0, GROUP_LAST_PREVIEW_MAX);
}

export function participantsText(meta: any, agents: any, self: any) {
    const lines = ['用户：提出议题、随时插话、点名成员。'];
    for (const id of (meta && meta.memberIds) || []) {
        if (self && id === self.id) continue;
        const agent = agents.find((item: any) => item && item.id === id);
        lines.push(`- ${agent ? agent.name : '已删除成员'}${agent && agent.role ? '：' + agent.role : ''}`);
    }
    return lines.join('\n');
}

export function clearTimers(stream: any) {
    if (stream.timers.first) {
        clearTimeout(stream.timers.first);
        stream.timers.first = null;
    }
    if (stream.timers.total) {
        clearTimeout(stream.timers.total);
        stream.timers.total = null;
    }
}

// ai-toolcall 事件按 index 聚合（与子代理 handleSubEvent 同款语义）
export function collectToolCalls(stream: any, payload: any) {
    const argErrors = new Map();
    const calls = [...stream.toolCalls.values()]
        .filter((call: any) => call.name)
        .map((call: any, index) => {
            const check = inspectToolArguments(call.arguments);
            const id = call.id || ('call_gm_' + stream.toolRounds + '_' + index);
            if (!check.valid && !check.repaired) {
                argErrors.set(id, check.text);
            }
            return {id, name: call.name, arguments: check.text};
        });
    stream.toolCalls.clear();
    return {calls, argErrors};
}

export function touch(stream: any) {
    if (!stream.firstActivityAt) {
        stream.firstActivityAt = Date.now();
        // 使用统计的首字延迟：整段发言只记第一次（重试/工具轮不重置）
        if (!stream.firstTokenMs) stream.firstTokenMs = Math.max(0, stream.firstActivityAt - (Number(stream.startedAt) || stream.firstActivityAt));
        if (stream.timers.first) {
            clearTimeout(stream.timers.first);
            stream.timers.first = null;
        }
    }
}

// 群聊成员 / 主持人的 token 用量也计入使用统计（与主会话同一事实表）。
// 幂等键用消息 gid：落盘扫描与实时上报都认它，不会重复计数。
export function reportStreamUsage(backend: any, stream: any, gid: any, finishedAt: any, usage: any, usageEstimated?: any) {
    if (!stream || !stream.groupId) return;
    usage = usage || {};
    const api = backend && backend.AIUsageStatsRecord;
    if (typeof api !== 'function') return;
    let payload = '';
    try {
        payload = JSON.stringify({
            sessionId: 'group:' + stream.groupId,
            messageId: gid,
            ts: finishedAt,
            usageEstimated: !!usageEstimated,
            model: stream.modelName || '',
            modelAccount: stream.modelAccount || stream.agentName || '',
            // 账号唯一 id 与供应商：统计按 id 归并（群成员昵称不是账号，分组不参与统计）
            accountId: stream.modelAccountId || '',
            provider: stream.modelProvider || '',
            turnMs: Math.max(0, finishedAt - (Number(stream.startedAt) || finishedAt)),
            modelMs: Math.max(0, finishedAt - (Number(stream.startedAt) || finishedAt)),
            ttftMs: Number(stream.firstTokenMs) || 0,
            statusCode: Number(stream.statusCode) || 0,
            usage: {
                promptTokens: Number(usage.promptTokens) || 0,
                completionTokens: Number(usage.completionTokens) || 0,
                totalTokens: Number(usage.totalTokens) || 0,
                cachedTokens: Number(usage.cachedTokens) || 0,
                cacheWriteTokens: Number(usage.cacheWriteTokens) || 0,
                // 库里只存「隐藏推理」：本轮流出过思考文本则推理耗时在窗口内，不扣。
                reasoningTokens: stream.thinking ? 0 : Number(usage.reasoningTokens) || 0,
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
        // 统计上报是尽力而为：失败不影响群聊
    }
}

// 向后扫该成员最近一条 assistant 消息（跳过其间的系统事件/其他成员；串行轮保证安全）
export function lastMemberMessage(g: any, agentId: any) {
    const list = Array.isArray(g.messages) ? g.messages : [];
    for (let i = list.length - 1; i >= 0; i--) {
        const msg = list[i];
        if (msg.role === 'assistant' && msg.agentId === agentId) return msg;
    }
    return null;
}

// cutoff 计算：默认保留最近 keepRounds 轮全文（§16.14）；keepRounds=0 表示全部进摘要
export function computeCutoff(messages: any, keepRounds: any) {
    const list = Array.isArray(messages) ? messages : [];
    const rounds = [...new Set(list.map((m: any) => m.round || 1))].sort((a: any, b: any) => a - b);
    if (!rounds.length) return '';
    if (keepRounds <= 0) return ''; // 全部摘要
    const keepFrom = rounds[Math.max(0, rounds.length - keepRounds)];
    const first = list.find((m: any) => (m.round || 1) === keepFrom);
    return first ? first.gid : '';
}
