// ai-round-compact.ts：在两次主请求之间借用回合写权，保留用户原话和最近工具组。
// 只创建请求投影，归档和模型事件均由会话压缩作业处理。
import {setCompactIntent} from '../session/ai-compact-intent.ts';
import {isRealUserTurn, slimToolResult} from '../chat/ai-context-slim.ts';
import {compactLimitsFor, compactRoundPressure, meetsCompactGain} from '../chat/ai-compact-budget.ts';
import {compactToolBoundary} from '../chat/ai-compact-plan.ts';
import {createLogger} from '../../core/logger.ts';

const log = createLogger('ai.compact');

export function projectCompactHistory(session: any, stream: any) {
    const pinned = stream.compactPinned || [];
    return pinned.length ? {...session, messages: [...pinned, ...session.messages]} : session;
}

export function hasCompleteToolPairs(messages: any[]) {
    return compactToolBoundary(messages, true) >= 0;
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

// 主请求只发送已读回 data 的媒体。只剩文件引用时，不能把它当作零成本的附件归档。
function missingMedia(items: unknown) {
    return items != null && (!Array.isArray(items) ||
        items.some(item => typeof item?.data !== 'string' || !item.data));
}

export function prepareRoundCompact(req: Request) {
    const {session, stream, before, window, force, config} = req;
    const pending = session.pendingCompact;
    const limits = stream.compactLimits || compactLimitsFor(session, config, window, stream.profileCfg?.maxTokens);
    const skip = (reason: string) => {
        log.debug('跳过压缩', {sessionId: session.id, roundId: stream.roundId, reason,
            before, measured: req.measured, soft: limits.soft, force});
        return false;
    };
    if (pending?.needsConfirmation) return skip('等待确认');
    // 上一请求实测可触发压缩，净收益仍用压前、压后两次本地完整估算，避免把估算偏差当作释放量。
    const byRounds = !force && !pending && compactRoundPressure(session, config, stream.assistant);
    if (!force && !pending && !byRounds && (!config.autoCompact || !window || (req.measured || before) < limits.soft)) return false;
    const assistant = stream.assistant;
    if (session.messages.at(-1) !== assistant || assistant.status !== 'streaming' || assistant.content || assistant.thinking) return skip('当前回复已变化');
    const list = session.messages.slice(0, -1);
    const last = compactToolBoundary(list);
    if (last < 0) return skip('工具组未配对或消息尚未结束');
    if (last === 0 && !session.sideSource) return skip('首个工具组仍需保留，无可归档前缀');
    const scope = session.scope;
    const workspace = session.workspace, plan = session.planMode;
    let origin = list.length - 1;
    while (origin >= 0 && !isRealUserTurn(list[origin])) origin--;
    // 上次保留的原话可能带大附件。只在真的要压缩时校验快照，不在每个工具续轮序列化。
    const pins = stream.compactPinned || [];
    const stamp = JSON.stringify(pins);
    let pinned = pins;
    let settled = false;
    const valid = () => JSON.stringify(stream.compactPinned || []) === stamp && session.workspace === workspace && session.planMode === plan && session.scope === scope && req.owns() && !stream.stopped && stream.assistant === assistant &&
        session.messages.at(-1) === assistant && session.pendingCompact === pending && !session.archivedAt &&
        (!pending || session.scope !== 'read');
    const boundary = {
        stream, valid, byRounds, before, after: 0, rejection: '',
        accept(cut: number) {
            // 首次发送必须完整保留本轮用户消息和附件。
            if (stream.roundNo === 1 && origin >= 0 && cut > origin) return false;
            if (cut > last || !valid()) return false;
            const extra = list.slice(Math.max(0, origin), cut).filter((m: any) => isRealUserTurn(m) || m.steer);
            // 续轮保留整条原消息，由 verify 连附件一起估算；摘要请求仍只接收文本转录。
            if (extra.some((m: any) => missingMedia(m.images) || missingMedia(m.videos))) {
                boundary.rejection = '本轮附件尚未加载完整，已保留原记录。';
                return false;
            }
            pinned = [...pins, ...extra];
            return true;
        },
        verify(summary: any, cut: number, retained = session.messages.slice(cut)) {
            const after = req.measure({...session, summary, messages: [...pinned, ...retained]});
            boundary.after = after;
            // 供应商已拒绝而本地估算仍在窗内时，保留超窗重试的额外余量。
            if (force) return after < limits.hard && before - after >= before * .1;
            if (byRounds && after >= 0 && after < limits.soft &&
                retained.filter((m: any) => m.role === 'assistant').length <
                session.messages.filter((m: any) => m.role === 'assistant').length) return true;
            return meetsCompactGain(before, after, window, limits.hard, !pending && (req.measured || 0) < limits.hard);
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
