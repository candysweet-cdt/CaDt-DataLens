// ai-agent-run-guard.ts：`datalens agent` 无头运行的工具白名单与工作区根复查。
//
// 无头形态没有面板可以弹审批卡，所以「会等人」的动作必须在执行入口就地拒绝，并把拒绝
// 理由当作工具结果回给模型（自解释缺口：不执行、无副作用、为什么被拦），否则模型会以为
// 事情做完了。下发过滤（toolsForScope）与本模块的执行复查是两道，不是同一道。
//
// 注册表按会话 id 存，不挂到 session 对象上：会话会被持久化进 JSONL，运行态不该落盘。
import {fsPathContains, legacyPathKey} from '../../core/path-key.ts';

export type AgentRunSpec = {
    runId: string;
    sessionId: string;
    root: string;
    allowlist: string[];
    /** false = full 档：解除根边界（此时 root 只作展示）。 */
    rootBounded?: boolean;
};

const agentRuns = new Map<string, AgentRunSpec>();

/** 登记一次无头运行；同一会话重复登记按后者覆盖（正常流程不会发生，留作幂等保护）。 */
export function registerAgentRun(spec: AgentRunSpec): boolean {
    if (!spec || !spec.sessionId || !spec.runId) return false;
    agentRuns.set(String(spec.sessionId), {
        runId: String(spec.runId),
        sessionId: String(spec.sessionId),
        root: normalizeRoot(spec.root || ''),
        allowlist: Array.isArray(spec.allowlist) ? spec.allowlist.map(String) : [],
        rootBounded: spec.rootBounded !== false,
    });
    return true;
}

/** 收口一次无头运行（终态已回报后调用），返回是否真的摘掉过。 */
export function unregisterAgentRun(sessionId: string): boolean {
    return agentRuns.delete(String(sessionId || ''));
}

export function agentRunOf(sessionId: string): AgentRunSpec | null {
    if (!sessionId) return null;
    return agentRuns.get(String(sessionId)) || null;
}

/** 当前登记数量（测试与诊断用）。 */
export function agentRunCount(): number {
    return agentRuns.size;
}

/**
 * 判定某次工具调用是否该被无头运行拒绝，返回要回给模型的文案；放行时返回 null。
 * 非 CLI 会话（未登记）一律放行——本模块不参与普通面板的工具裁决。
 */
export function agentRunDenial(session: any, toolName: string, args?: any): string | null {
    const sessionId = session && session.id;
    const spec = sessionId ? agentRuns.get(String(sessionId)) : null;
    if (!spec) return null;
    const name = String(toolName || '');
    if (!spec.allowlist.includes(name)) {
        return 'CLI 无头运行未执行 `' + (name || '(空工具名)') + '`：本模式只开放 ' +
            (spec.allowlist.join(' / ') || '(无)') + '。该动作没有执行，也没有产生任何副作用；' +
            '请只基于已读到的内容作答，并说明缺少哪一类信息。';
    }
    const target = pathArg(args);
    if (spec.rootBounded !== false && target && spec.root && !isWithinRoot(spec.root, target)) {
        return 'CLI 无头运行未执行 `' + name + '`：目标路径 `' + target +
            '` 在工作区根 `' + spec.root + '` 之外。无头形态没有审批界面，越界访问按拒绝处理。';
    }
    return null;
}

/**
 * 无头运行的回合读数：终局答复 + 是否仍在跑 + 是否已经从**会话事实**上收口。
 * 形状容错读取（content / text / 分块数组），因为桥接侧在 bridge 域，不该知道面板内部的消息结构。
 */
export function agentRunTurnState(session: any, busy: boolean, baseline?: AgentTurnBaseline): {
    busy: boolean; status: string; answer: string; settled: boolean;
} {
    const messages = session && Array.isArray(session.messages) ? session.messages : [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        const message = messages[i];
        if (!message || message.role !== 'assistant') continue;
        const status = String(message.status || '');
        return {
            busy: !!busy,
            status,
            answer: assistantText(message),
            settled: isSettledMessage(message, status, baseline),
        };
    }
    return {busy: !!busy, status: '', answer: '', settled: false};
}

/** 起轮前拍下的「最后一条助手消息」指纹：轮询用它判断是否出现了新的收口消息。 */
export type AgentTurnBaseline = {lastMid: string; lastFinishedAt: number};

export function agentTurnBaseline(session: any): AgentTurnBaseline {
    const messages = session && Array.isArray(session.messages) ? session.messages : [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
        const message = messages[i];
        if (message && message.role === 'assistant') {
            return {lastMid: String(message.mid || message.id || ''), lastFinishedAt: Number(message.finishedAt) || 0};
        }
    }
    return {lastMid: '', lastFinishedAt: 0};
}

// isSettledMessage：这条助手消息是否代表「一个新回合已经收口」。
//
// 为什么不能只盯 busy 的下降沿：起轮前的异步前置（等写盘 / 租约 / 重读 / 钩子）不计 busy，
// 短回合的 busy 窗口可能整个落在两次 400ms 轮询之间——实测 fork 的回合 837ms 就跑完并落了盘，
// 桥接却一直等不到「忙过」，挂到 150 秒超时。会话里的收口消息是持久事实，与轮询节奏无关：
// 状态不再是 streaming、且 mid 或 finishedAt 与基线不同，才算新回合收口。
function isSettledMessage(message: any, status: string, baseline?: AgentTurnBaseline): boolean {
    if (!baseline) return false;
    if (status === 'streaming') return false;
    const mid = String(message.mid || message.id || '');
    const finishedAt = Number(message.finishedAt) || 0;
    if (mid && baseline.lastMid && mid === baseline.lastMid) return false;
    if (!mid && finishedAt && baseline.lastFinishedAt && finishedAt <= baseline.lastFinishedAt) return false;
    return !!(mid || finishedAt);
}

// assistantText 取助手消息的纯文本（分块消息按顺序拼接 text 段）。
function assistantText(message: any): string {
    const raw = message.content ?? message.text ?? '';
    if (typeof raw === 'string') return raw;
    if (Array.isArray(raw)) {
        return raw.map((part: any) => (typeof part === 'string' ? part : (part && part.text) || ''))
            .filter(Boolean).join('');
    }
    return String(raw ?? '');
}

// pathArg 取工具入参里的路径项（三个只读工具统一用 path）。
function pathArg(args: any): string {
    if (!args || typeof args !== 'object') return '';
    const value = args.path ?? args.dir ?? args.file;
    return typeof value === 'string' ? value.trim() : '';
}

// isWithinRoot 只在「绝对路径」上判越界：相对路径由各工具按会话根解析，本模块不重复实现
// 一套解析规则（重复实现才是 AGENTS.md 工具函数红线要防的事）。
function isWithinRoot(root: string, target: string): boolean {
    if (!isAbsoluteLike(target)) return true;
    return fsPathContains(root, target);
}

function isAbsoluteLike(value: string): boolean {
    return /^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('/');
}

// normalizeRoot 统一成「正斜杠、小写、无尾斜杠」的比较形态：Windows 路径大小写不敏感，
// 判定侧与展示侧必须同一口径。归一实现只有 core/path-key 一份（path-key 守卫禁的正是
// 这里再写一遍三段式——漏掉目录段那个 `/` 会把 D:/a/bc 当成 D:/a/b 的子路径）。
function normalizeRoot(value: string): string {
    return legacyPathKey(value);
}
