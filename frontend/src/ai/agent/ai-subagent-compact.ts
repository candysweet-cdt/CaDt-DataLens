// ai-subagent-compact.ts：按子代理模型预算选择归档段，排除正在使用的派发组和历史中断组。
// 请求和提交由子代理运行器负责，这里只预演，不修改原会话。
import {roundRetainBudget} from '../chat/ai-compact-budget.ts';
import {compactRetainBudget} from '../chat/ai-compact.ts';
import {compactToolBoundary} from '../chat/ai-compact-plan.ts';
import {finishCheckpoint, prepareCheckpoint, releasesContext} from '../chat/ai-compact-checkpoint.ts';
import {AI_COMPACT_SYSTEM_PROMPT} from '../core/ai-constants.ts';
import {createCompactSelection} from '../session/ai-compact-selection.ts';
import {outputReserveOf} from '../session/ai-session-model-ref.ts';

type SubCompactOptions = {
    window: number;
    output?: number;
    maxTokens?: number;
    config: Parameters<typeof outputReserveOf>[1];
    auto?: boolean;
    byRounds?: boolean;
    instruction?: string;
};

export function prepareSubCompact(session: any, assistant: unknown, options: SubCompactOptions) {
    const {window, output, maxTokens, config, auto, instruction} = options;
    const rows = session.messages || [];
    const tail = rows.at(-1);
    const placeholder = tail && tail === assistant && tail.status === 'streaming' &&
        !tail.content && !tail.thinking && !tail.toolCalls?.length && !tail.tool_calls?.length;
    if (compactToolBoundary(placeholder ? rows.slice(0, -1) : rows) < 0)
        return {error: '工具组未配对或操作尚未确认结束，已保留原记录。'};
    const selection = createCompactSelection(session);
    if (!selection) return {error: '活动派发组不完整，已保留原记录。'};
    const plan = (retain: number) => prepareCheckpoint(selection.source, retain, window, Number(output),
        AI_COMPACT_SYSTEM_PROMPT, instruction || '', Number(maxTokens));
    const budget = compactRetainBudget(window, outputReserveOf(session, config));
    let result = plan(options.byRounds ? roundRetainBudget(selection.source.messages, budget) : budget);
    if (!result.ready && (!auto || options.byRounds)) result = plan(1);
    const planned = result.ready;
    if (!planned) return {error: result.error};
    if (!releasesContext(planned, finishCheckpoint(planned, '摘要', {})))
        return {error: '当前历史没有可释放的归档段。'};
    selection.bind(planned);
    return {planned, selection};
}
