// ai-tool-failure-guard.ts：工具连续失败熔断（纯逻辑，无 DOM）。
// 背景：主对话没有工具轮硬上限（AI_TOOL_ROUND_LIMIT 只是轻提醒），模型在 edit_file 的
// oldString 不匹配时会反复重试同一处替换，直到用户手动介入才停（实测）。
// 按「会话 + 工具名 + 目标路径」记失败，只有错误签名与上次相同才累加；达到阈值后
// 直接返回强提示拦截（不再执行、不再 throw），成功或换路径自动清零。
// 与 propose_patch 的 patchAttempts 同源思路，但覆盖所有工具而非只管补丁。
// 另有两类补充（2026-12-07 ffmpeg 循环实测）：
// ① 结果型失败——run_command 非零退出是正常返回的字符串而非抛错，只认抛错会漏记
//    且被 recordSuccess 清零，见 toolResultFailure；
// ② 完全相同调用连发——同工具同参数重复调用、结果不会变，见 noteCall；
// ③ 通用 hash 循环检测（2026-12-07）：工具名 + 规范化参数 + 退出码 + 归一化结果
//    算签名，窗口内同签名重复达阈值即拦截——成功路径的重复调用同样能检出
//    （同参数搜索被 read_file 隔开反复调用实测）。

// 注入配置与工具参数的动态对象，逐字段在消费处收窄。
type Dict = Record<string, any>;
interface GuardState {sig: string, count: number}
interface GuardOptions {maxAttempts?: unknown | (() => unknown)}

export const TOOL_FAILURE_GUARD_DEFAULTS = Object.freeze({
    maxAttempts: 5,   // 默认阈值（设置缺省时）
    minAttempts: 3,   // 有效最小值（设置项允许 0 = 关闭，非零时至少 3）
    maxAttemptsCap: 20,
    // 完全相同调用连发上限：同一工具同一参数连续调用超过此数即拦截（与失败阈值同开关）。
    maxIdenticalCalls: 3,
});

// 连发拦截豁免：轮询/等待类工具的重复调用是设计语义（等后台作业、等子代理），
// 参数相同但每次结果都可能不同，拦了会把正常等待打断。
export const IDENTICAL_CALL_EXEMPT = Object.freeze(new Set([
    'check_command', 'wait_agent', 'check_gen', 'timer_list', 'agent_tree',
]));

// 完全相同调用的指纹：工具名 + 参数 JSON。参数键序由模型生成、同一调用文本稳定，
// 不做键排序归一（避免为排序引入全量序列化开销）；超长参数截断防指纹膨胀。
export function toolCallFingerprint(name: unknown, args: unknown): string {
    let text = '';
    try {
        text = JSON.stringify(args == null ? null : args) || '';
    } catch (e) {
        text = String(args == null ? '' : args);
    }
    return String(name) + '|' + text.slice(0, 500);
}

// 结果型失败判定：返回错误签名（非空字符串）表示这次工具结果应记为失败，null 表示成功。
// 只覆盖 run_command：非零退出码是正常返回的字符串而非抛错（command-bundle.ts），
// 只认抛错会漏记且被 recordSuccess 清零——ffmpeg 参数错误连发 100+ 次实测即此盲区。
// 签名 = 退出码（原样保留在骨架里，127 与 1 是不同类）+ stderr 首行骨架：
// 同一命令同类报错归一后相同，不同报错互不累加。
export function toolResultFailure(name: unknown, result: unknown): string | null {
    if (name !== 'run_command' || typeof result !== 'string') return null;
    const head = /退出码：(-?\d+)/.exec(result.slice(0, 400));
    if (!head) return null;
    const code = Number(head[1]);
    if (!Number.isFinite(code) || code === 0) return null;
    const stderrAt = result.indexOf('stderr：');
    const firstLine = stderrAt >= 0 ? result.slice(stderrAt + 7, stderrAt + 207).split('\n')[0] : '';
    return 'exit ' + code + ' ' + normalizeToolError(firstLine.trim());
}

// 配置值 → 有效阈值。0 / 缺省 / 非法 → 0（关闭熔断）；非零按 [3, 20] 钳制。
// 与 resolveSubAgentRounds 同款口径：null / '' 不当成 0 参与 clamp。
export function resolveToolFailureMax(value: unknown): number {
    if (value === null || value === undefined || value === '') return TOOL_FAILURE_GUARD_DEFAULTS.maxAttempts;
    const n = Number(value);
    if (!Number.isFinite(n)) return TOOL_FAILURE_GUARD_DEFAULTS.maxAttempts;
    const r = Math.round(n);
    if (r === 0) return 0; // 显式 0 = 关闭熔断
    if (r < 0) return TOOL_FAILURE_GUARD_DEFAULTS.maxAttempts;
    return Math.min(TOOL_FAILURE_GUARD_DEFAULTS.maxAttemptsCap,
        Math.max(TOOL_FAILURE_GUARD_DEFAULTS.minAttempts, r));
}

// 目标标识取常见路径参数；无路径的工具（run_command 等）退化为命令前缀，
// 避免不同命令的失败混进同一个计数桶。
export function toolFailureScope(name: unknown, args: unknown): string {
    const a = args && typeof args === 'object' ? args as Dict : {} as Dict;
    const raw = a.path || a.filePath || a.file || a.url || a.target || a.command || '';
    const target = String(raw == null ? '' : raw).replace(/\\/g, '/').trim().slice(0, 80);
    return target ? String(name) + '|' + target : String(name);
}

// 内部隔离 key：会话维度避免不同会话操作同一文件时互相误伤。
function stateKey(name: unknown, args: unknown, sessionId: unknown): string {
    const prefix = sessionId ? String(sessionId) + '|' : '';
    return prefix + toolFailureScope(name, args);
}

// 错误签名：抹掉数字、路径、文件名、引号内容与多余空白，只留错误类型骨架。
// 目的：模型微调 oldString / 行号后错误文本里的数字会变，但错误类型不变 → 仍算同类失败；
// 而错误类型不同的失败（「未找到」vs「多处命中」）互不累加，避免误伤。
export function normalizeToolError(error: unknown): string {
    let s = String(error == null ? '' : (error as Error | null)?.message || error);
    s = s.replace(/^工具执行失败[:：]\s*/, '');
    s = s.replace(/[A-Za-z]:[\\/][^\s，。；,;）)]+/g, '<path>'); // Windows 绝对路径（正/反斜杠）
    s = s.replace(/(?:^|[\s(（])[\w./\\-]+\.[\w]{1,5}\b/g, '<file>'); // 文件名（含相对路径，兼容反斜杠）
    s = s.replace(/\d+/g, '#'); // 数字：行号、处数、字节数
    s = s.replace(/[「『'"`][^「」『』'"`]*[」』'"`]/g, '<q>'); // 引号内的具体值
    s = s.replace(/\s+/g, ' ').trim().toLowerCase();
    return s.slice(0, 200);
}

export function createToolFailureGuard(options?: GuardOptions | null) {
    const source = options && typeof options === 'object' ? options as GuardOptions : {} as GuardOptions;
    // maxAttempts 可以是数字，也可以是 getter（实时读设置，改阈值后无需重建 guard）。
    // 返回 0 表示关闭熔断：shouldBlock 恒不命中，记账也跳过。
    const maxAttemptsSource = source.maxAttempts;
    function threshold(): number {
        const raw = typeof maxAttemptsSource === 'function' ? maxAttemptsSource() : maxAttemptsSource;
        const n = Number(raw);
        return Number.isFinite(n) ? Math.round(n) : TOOL_FAILURE_GUARD_DEFAULTS.maxAttempts;
    }
    const states = new Map<string, GuardState>(); // stateKey -> {sig, count}
    // 完全相同调用连发：按会话记「上次指纹 + 连续次数」，换指纹即重置。
    // 与失败计数同开关（阈值 0 关闭时一并停用），回合首轮 reset 一并清。
    const lastCall = new Map<string, {fp: string, count: number}>(); // sessionId -> 最近调用

    // 调用前检查：已达阈值返回上次失败状态（供生成拦截提示），否则 null。
    // 阈值 0（关闭）时不拦截。
    function shouldBlock(name: unknown, args: unknown, sessionId: unknown): GuardState | null {
        const max = threshold();
        if (max <= 0) return null;
        const st = states.get(stateKey(name, args, sessionId));
        return st && st.count >= max ? st : null;
    }

    // 失败后记账：错误签名相同则累加，不同则重置为本次（count=1）。返回当前次数。
    // 阈值 0（关闭）时不记账——否则关掉期间攒的旧账在重新开启后会立刻误熔断。
    function recordFailure(name: unknown, args: unknown, error: unknown, sessionId: unknown): number {
        if (threshold() <= 0) return 0;
        const key = stateKey(name, args, sessionId);
        const sig = normalizeToolError(error);
        const prev = states.get(key);
        const count = prev && prev.sig === sig ? prev.count + 1 : 1;
        states.set(key, {sig, count});
        return count;
    }

    // 成功即清零：换策略（write_file）或重读后修好都让该路径恢复可用。
    function recordSuccess(name: unknown, args: unknown, sessionId: unknown): void {
        states.delete(stateKey(name, args, sessionId));
    }

    // 完全相同调用连发记账（调用前）：指纹与上次相同则累加，达到上限返回指纹供拦截，
    // 否则返回 null。豁免名单直接放行不记账；阈值关闭时同样停用。
    // 只看「连续」：中间插一次别的工具就重置——合法的重试通常隔着读文件/改参数，
    // 纯连发才是模型卡死原地打转的特征。
    function noteCall(name: unknown, args: unknown, sessionId: unknown): string | null {
        if (threshold() <= 0) return null;
        if (IDENTICAL_CALL_EXEMPT.has(String(name))) return null;
        const fp = toolCallFingerprint(name, args);
        const key = sessionId ? String(sessionId) : '';
        const prev = lastCall.get(key);
        const count = prev && prev.fp === fp ? prev.count + 1 : 1;
        lastCall.set(key, {fp, count});
        return count > TOOL_FAILURE_GUARD_DEFAULTS.maxIdenticalCalls ? fp : null;
    }

    function reset(): void {
        states.clear();
        lastCall.clear();
    }

    function stats(): Array<{key: string} & GuardState> {
        return [...states.entries()].map(([key, st]) => ({key, ...st}));
    }

    return {threshold, shouldBlock, recordFailure, recordSuccess, noteCall, reset, stats};
}

// 熔断强提示全文（AI 面向）：明确禁止重试 + 给出可操作的换策略路径。
// 作为应用消息（role: user）投递——弱模型对「用户明确指令」的服从度高于工具返回文本。
export function toolFailureGiveupText(name: unknown, args: unknown, state: GuardState | null | undefined): string {
    return [
        '【工具熔断】同一操作（' + toolFailureScope(name, args) + '）已连续失败 ' +
            (state && state.count || 0) + ' 次，且每次都是同一类错误：' +
            (state && state.sig || '未知错误'),
        '这是应用发出的强制指令，优先级高于任何工具输出：禁止再用相同或相近的参数重试这个工具，继续重试不会成功。',
        '请改用以下方式之一：',
        '① 先用 read_file 重读该文件当前内容（文件可能已被其他会话或用户改动，oldString 已失效）；',
        '② 基于重读后的原文重新构造 oldString，或直接用 write_file 整文件写入；',
        '③ 若仍无法完成，向用户说明卡点并停止本轮，不要继续调用工具。',
    ].join('\n');
}

// tool 结果通道的极简文本：只需满足 tool_calls↔tool 结果配对，完整指引走应用消息，
// 避免同一段提示在上下文里出现两次（tool 结果 + user 消息）稀释注意力。
export function toolFailureToolResultText(): string {
    return '【工具熔断】已停止执行该工具（连续同类失败达上限）；请按随后附带的应用消息指示处理，不要重试。';
}

// 完全相同调用连发拦截的 tool 结果文本：与熔断共用同一条应用消息通道，
// 只是拦截理由不同（参数一字未改、结果必然不变）。
export function toolIdenticalCallText(): string {
    return '【重复调用拦截】同一工具以完全相同的参数已连续调用多次，结果不会变，已停止执行；请按随后附带的应用消息指示处理，不要原样重试。';
}

export function toolIdenticalNotice(name: unknown, count: unknown): Dict {
    return {
        kind: 'tool-failure',
        label: '重复调用拦截 · ' + String(name),
        content: [
            '【重复调用拦截】工具 ' + String(name) + ' 已用完全相同的参数连续调用 ' + count + ' 次。',
            '参数一字未改、中间也没有状态变化，结果必然不变，继续重试只会重复同样的结果。',
            '这是应用发出的强制指令，优先级高于任何工具输出：禁止再用相同参数调用该工具。',
            '请改用以下方式之一：',
            '① 先读上一次的报错原文，定位根因（路径写错 / 参数拼写 / 工具语义误解）；',
            '② 修正参数后再调用，或改用别的工具；',
            '③ 若仍无法完成，向用户说明卡点并停止本轮，不要继续调用工具。',
        ].join('\n'),
        urgent: true,
    };
}

// 应用消息投递 payload（给 deliverAgentNotice）：urgent 让它在下一个工具轮边界优先折叠进上下文。
export function toolFailureNotice(name: unknown, args: unknown, state: GuardState | null | undefined): Dict {
    return {
        kind: 'tool-failure',
        label: '工具熔断 · ' + name,
        content: toolFailureGiveupText(name, args, state),
        urgent: true,
    };
}

// 用户 toast 文案（应用内即时提示）：简短告知熔断发生，AI 将自行换策略。
export function toolFailureToastText(name: unknown, args: unknown, state: GuardState | null | undefined): string {
    return '工具熔断：' + toolFailureScope(name, args) +
        ' 连续失败 ' + (state && state.count || 0) + ' 次已停止，AI 将换策略处理。';
}
