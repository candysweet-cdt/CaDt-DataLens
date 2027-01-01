// 将活动派发组和历史中断组从摘要输入中摘出，保留原对象；只在发布成功时改变会话顺序。
// cut 是摘要视图中的位置，end 是实际消息数组中对应的右开边界。
import {compactToolBoundary} from '../chat/ai-compact-plan.ts';

export function createCompactSelection(session: any) {
    const original: any[] = session.messages.slice();
    const protectedRows = new Set<any>();
    for (let i = 0; i < original.length; i++) {
        const row = original[i];
        if (row.role !== 'assistant') continue;
        const calls = row.toolCalls || row.tool_calls || [];
        if (!calls.length) continue;
        const results = original.slice(i + 1, i + 1 + calls.length);
        if (!results.some(m => m.agent?.state === 'running' || m.interrupted)) continue;
        const ids = new Set(calls.map((c: any) => c.id));
        if (ids.size !== calls.length || results.length !== calls.length ||
            results.some(m => m.role !== 'tool' || m.status === 'running' || m.status === 'pending' ||
                (m.interrupted && m.status !== 'error') ||
                !ids.delete(m.toolCallId || m.tool_call_id))) return null;
        protectedRows.add(row);
        for (const result of results) protectedRows.add(result);
        i += calls.length;
    }
    const positions: number[] = [];
    original.forEach((m, i) => { if (!protectedRows.has(m)) positions.push(i); });
    const end = (cut: number) => cut ? positions[cut - 1] + 1 : 0;
    const source = protectedRows.size ? {...session, messages: positions.map(i => original[i])} : session;
    const retained = (cut: number) => original.slice(0, end(cut)).filter(m => protectedRows.has(m))
        .concat(session.messages.slice(end(cut)));
    // 本次选择固定到提交：执行中转为完成仍保留，下次压缩才解除保护。
    function bind(plan: {valid: (s: any) => boolean; plan: {cutoff: number}}) {
        if (source === session) return;
        const valid = plan.valid;
        const prefix = original.slice(0, end(plan.plan.cutoff));
        plan.valid = now => {
            if (now !== session || prefix.some((m, i) => now.messages[i] !== m)) return false;
            // 摘出的行不会出现在摘要快照里。允许派发任务完成，但必须重新核对原数组的配对和状态。
            const live = now.messages;
            if (compactToolBoundary(live.at(-1)?.status === 'streaming' ? live.slice(0,-1) : live) < 0) return false;
            Object.assign(source, now, {messages: now.messages.filter((m: any) => !protectedRows.has(m))});
            return valid(source);
        };
    }
    return {source, end, retained, bind};
}
