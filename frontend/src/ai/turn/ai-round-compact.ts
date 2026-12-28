// ai-round-compact.ts：在两次主请求之间借用回合写权，保留用户原话和最近工具组。
// 只创建请求投影，归档和模型事件均由会话压缩作业处理。
import {setCompactIntent} from '../session/ai-compact-intent.ts';
import {isRealUserTurn, slimToolResult} from '../chat/ai-context-slim.ts';
import {compactLimitsFor} from '../chat/ai-compact-budget.ts';

export function projectCompactHistory(session: any, stream: any) {
    const pinned = stream.compactPinned || [];
    return pinned.length ? {...session, messages: [...pinned, ...session.messages]} : session;
}

export function hasCompleteToolPairs(messages: any[]) {
    return latestGroup(messages, true) >= 0;
}

function latestGroup(list: any[], wire = false) {
    let last = list.length;
    const open = new Set<string>();
    for (const [index, message] of list.entries()) {
        if (!message || (open.size && message.role !== 'tool')) return -1;
        if (!wire && (message.status === 'streaming' || message.status === 'running' ||
            message.agent?.state === 'running' || message.interrupted)) return -1;
        const calls = message.toolCalls || message.tool_calls || [];
        if (!Array.isArray(calls)) return -1;
        if (calls.length) {
            if (message.role !== 'assistant' || open.size) return -1;
            last = index;
            for (const call of calls) {
                if (!call?.id || open.has(call.id)) return -1;
                open.add(call.id);
            }
        }
        if (message.role === 'tool' && !open.delete(message.toolCallId || message.tool_call_id)) return -1;
    }
    return open.size ? -1 : list.slice(last + 1).some(isRealUserTurn) ? list.length : last;
}

// 仅对有可读原件的旧工具结果用指针，保留最新批次。失败可原样回到原请求。
export function shrinkOverflowHistory(session: any) {
    const list = session.messages;
    let last = list.length - 1;
    while (last > 0 && !list[last].toolCalls?.length && !list[last].tool_calls?.length) last--;
    let changed = false;
    const messages = list.map((m: any, i: number) => {
        if (i >= last || m.role !== 'tool' || !m.artifactPath || m.status !== 'done') return m;
        const content = slimToolResult(m.name, m.content, m.artifactPath, true);
        if (!content || content.length >= m.content.length) return m;
        changed = true;
        return {...m, content};
    });
    return changed ? {...session, messages} : null;
}

type Request = {
    measured?: number;
    stream: any; session: any; config: any; window: number; before: number; force: boolean;
    owns: () => boolean;
    start: (options: any) => boolean;
    measure: (projection: any) => number;
    resume: (success: boolean) => void;
};

export function prepareRoundCompact(req: Request) {
    const {session, stream, before, window, force, config} = req;
    const pending = session.pendingCompact;
    const pins = stream.compactPinned || [];
    const stamp = JSON.stringify(pins);
    if (pending?.needsConfirmation) return false;
    const limits = stream.compactLimits || compactLimitsFor(session, config, window, stream.profileCfg?.maxTokens);
    // 上一请求实测可触发压缩，净收益仍用压前、压后两次本地完整估算，避免把估算偏差当作释放量。
    if (!force && !pending && (!config.autoCompact || !window || (req.measured || before) < limits.soft)) return false;
    const assistant = stream.assistant;
    if (session.messages.at(-1) !== assistant || assistant.status !== 'streaming' || assistant.content || assistant.thinking) return false;
    const list = session.messages.slice(0, -1);
    const last = latestGroup(list);
    if (last < 0) return false;
    const scope = session.scope;
    const workspace = session.workspace, plan = session.planMode;
    let origin = list.length - 1;
    while (origin >= 0 && !isRealUserTurn(list[origin])) origin--;
    let pinned = stream.compactPinned || [];
    let settled = false;
    const valid = () => JSON.stringify(stream.compactPinned || []) === stamp && session.workspace === workspace && session.planMode === plan && session.scope === scope && req.owns() && !stream.stopped && stream.assistant === assistant &&
        session.messages.at(-1) === assistant && session.pendingCompact === pending && !session.archivedAt &&
        (!pending || session.scope !== 'read');
    const boundary = {
        stream, valid, before, after: 0,
        accept(cut: number) {
            // 首次发送必须完整保留本轮用户消息和附件。
            if (stream.roundNo === 1 && origin >= 0 && cut > origin) return false;
            if (cut > last || !valid()) return false;
            const extra = list.slice(Math.max(0, origin), cut).filter((m: any) => isRealUserTurn(m) || m.steer);
            if (extra.some((m: any) => m.images?.length || m.videos?.length)) return false;
            pinned = [...(stream.compactPinned || []), ...extra];
            return true;
        },
        verify(summary: any, cut: number) {
            const after = req.measure({...session, summary, messages: [...pinned, ...session.messages.slice(cut)]});
            boundary.after = after;
            const gain = force ? before * .1 : pending ? 1 : window * .05;
            return after < limits.hard && before - after >= gain;
        },
        done(success: boolean) {
            if (settled) return;
            settled = true;
            if (success) stream.compactPinned = pinned;
            if (pending) setCompactIntent(session, null, pending);
            queueMicrotask(() => req.resume(success));
        },
    };
    const accepted = req.start({session, boundary, force, auto: !pending, byAI: pending?.trigger === 'ai',
        instruction: pending?.instruction, intent: pending});
    return accepted;
}
