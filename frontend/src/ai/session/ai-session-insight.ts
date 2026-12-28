// ai-session-insight.ts：会话自省域——app_control 动作 get_session_stats 的统计装配（本会话 / 跨会话）。
// 只读：不写会话、不发网络、不改配置；跨会话读只做「装配 + 标注」，不提供任何修改入口。
// 依赖经 deps 注入（getter 活引用），本模块不 import ai-panel.js、不碰 DOM，便于单测。
//
// 两条口径（改动前先看 docs/unfinished-plans/ai-session-stats-compact-tool.md §4.2）：
//   · 本会话：estimateCurrentTokens（实测锚点 + 增量），与状态栏/上下文弹层同源；
//   · 别的会话：跨会话没有可信锚点，只能纯字符估算——且必须保存/还原调用者的锚点，
//     否则 buildApiMessages 会把面板上下文环打回字符口径（ai-panel.js:7048）。

// 宿主注入的 deps 与会话/用量动态对象，统一用 Dict 承载，逐字段收窄。
type Dict = Record<string, any>;

const ROLE_LABELS: Record<string, string> = {user: 'user', assistant: 'assistant', tool: 'tool', system: 'system'};

function textOf(value: unknown): string {
    return typeof value === 'string' ? value : (value == null ? '' : String(value));
}

/**
 * 一条待执行的压缩意图（会话上的 `pendingCompact`）：登记后在工具组结算或轮末消费。
 *
 * 只有单个槽位——重复请求覆盖合并，不排队列（docs/unfinished-plans/compact-queue.md 的四条决策）。
 * `trigger` 决定轮末执行时 `byAI`：手动压缩不能被标成 AI 发起（压缩记录的状态行按它区分来源）。
 */
import {setCompactIntent} from './ai-compact-intent.ts';
import {hasCompactHistory} from '../chat/ai-compact-plan.ts';
export type QueuedCompact = {
    causes?: string[];
    intentId?: string;
    version?: number;
    needsConfirmation?: boolean;
    instruction?: string;
    reason?: string;
    requestedAt: number;
    /** 谁登记的：'ai' = 模型调 compact_session，'manual' = 用户点按钮 / /compact。 */
    trigger?: 'ai' | 'manual';
};

/**
 * 读取会话上待执行的压缩意图（纯读，不清除）。
 *
 * 形状不完整按「没有」处理——与 normalizeSession 同一口径，避免半截数据让轮末空跑。
 */
export function queuedCompactOf(session: unknown): QueuedCompact | null {
    const pending = session && (session as Dict).pendingCompact;
    if (!pending || typeof pending !== 'object') return null;
    if (typeof (pending as Dict).requestedAt !== 'number') return null;
    return pending as QueuedCompact;
}

// baseURL 只留 host：userinfo 与 query 里可能带密钥（?key= / user:pass@）
import {isConfigObject} from '../core/ai-config-model.ts';
import {buildActionApprovalSpec} from '../../core/action-approval-spec.ts';
import type {AIAppConfig, AIFlash, SessionLike} from '../core/ai-contract-types.ts';
// 纯函数改 import（依赖倒置 R1）。
import {aiFormatCompactDuration, aiFormatCompactTokens, sessionUsageTotals} from '../usage/ai-usage-ui.ts';
import {compactLimitsFor} from '../chat/ai-compact-budget.ts';
export function baseURLHost(raw: unknown): string {
    const text = textOf(raw).trim();
    if (!text) return '';
    const match = /^([a-z][a-z0-9+.-]*:)?\/\/([^/?#]*)/i.exec(text);
    let host = match ? match[2] : text.split(/[/?#]/)[0] || '';
    host = host.replace(/^.*@/, '');
    return host.trim();
}

function pad2(n: number): string {
    return n < 10 ? '0' + n : String(n);
}

export function formatShortTime(ts: unknown): string {
    const value = Number(ts);
    if (!value || value <= 0) return '';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return '';
    return (d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

// 跨会话口径：先保存调用者锚点，再用「无锚点」组装目标会话的请求体。
// finally 还原是硬要求——异常路径漏还原 = 用户上下文环永久掉到字符口径。
export function estimateOtherSessionTokens(target: Dict, deps: Dict): number {
    const saved = deps.getBuildAnchor();
    try {
        const built = deps.buildApiMessages(target, null, deps.promptTextOf(target.id));
        return deps.estimateApiMessagesContext(built, null).tokens;
    } finally {
        deps.setBuildAnchor(saved);
    }
}

// 字符口径体积（不做整体 JSON.stringify：messages 里的图片 data URL 会把调用放大成几十 MB）
export function countChars(session: unknown): Dict {
    const out: Dict = {body: 0, reasoning: 0, toolArgs: 0, summary: 0, images: 0, videos: 0, messages: 0};
    const s = session as Dict | null | undefined;
    const messages: Dict[] = Array.isArray(s && s.messages) ? s!.messages : [];
    for (const message of messages) {
        if (!message) continue;
        if (typeof message.content === 'string') out.body += message.content.length;
        if (typeof message.reasoning === 'string') out.reasoning += message.reasoning.length;
        if (Array.isArray(message.toolCalls)) {
            for (const call of message.toolCalls) {
                if (call && call.arguments != null) out.toolArgs += textOf(call.arguments).length;
            }
        }
        if (Array.isArray(message.images)) out.images += message.images.length;
        if (Array.isArray(message.videos)) out.videos += message.videos.length;
    }
    out.summary = textOf(s && s.summary && s.summary.text).length;
    out.messages = messages.length;
    return out;
}

function countRoles(messages: unknown): Dict {
    const counts: Dict = {user: 0, assistant: 0, tool: 0, other: 0};
    for (const message of Array.isArray(messages) ? messages : []) {
        const role = message && message.role;
        if (role === 'user' || role === 'assistant' || role === 'tool') counts[role] += 1;
        else counts.other += 1;
    }
    return counts;
}

function firstLastTs(messages: unknown): {first: number, last: number} {
    let first = 0;
    let last = 0;
    for (const message of Array.isArray(messages) ? messages : []) {
        const ts = Number(message && message.ts) || 0;
        if (!ts) continue;
        if (!first) first = ts;
        last = ts;
    }
    return {first, last};
}

const TRIGGER_LABELS: Record<string, string> = {auto: '自动触发', ai: 'ai 请求', manual: '手动触发'};

/**
 * 账号（服务商配置）里本模块读的三个字段。
 *
 * 只声明「自省要打印的那几项」而不是整份账号：整份形状的真源是
 * `normalizeProfile`（config/ai-config-normalize.ts，返回仍是 any），在这里重写一份就是
 * 第二份真相。多一个字段少一个字段都不影响本模块——它只拼字符串，不回写。
 */
type AISessionInsightProfile = {
    name?: unknown;
    provider?: unknown;
    /** 完整 baseURL；显示前经 baseURLHost 只留 host（userinfo / query 可能带密钥）。 */
    baseURL?: unknown;
};

/**
 * 模型条目里本模块读的字段（同样只读不写）。
 *
 * `outputWindow` 才是「单次输出上限」的真字段：`normalizeModelEntry` 把旧版的
 * `maxTokens` 归一成了它（`outputWindow: windowValue(raw.outputWindow ?? raw.maxTokens, …)`），
 * 所以读 `maxTokens` 永远拿不到值——S4 修的就是这一处（曾长期不打印该行）。
 */
type AISessionInsightModelEntry = {
    model?: string;
    /** 单次输出上限（token）。 */
    outputWindow?: number;
    thinking?: boolean;
    thinkingBudget?: number;
    reasoningEffort?: string;
};

/** 本机用量快照（Go 侧 ai-usage.db 的聚合结果）：读不到就是空态，不假装有账。 */
type AIUsageSnapshotSummary = {
    totalTokens?: number;
    totalRequests?: number;
    totalSessions?: number;
    activeDays?: number;
    currentStreakDays?: number;
    longestStreakDays?: number;
    peakDayTokens?: number;
    peakDay?: string;
    longestSessionMs?: number;
    firstDay?: string;
    lastDay?: string;
};

/** 按模型的用量行（share 是 0–1 的比例，不是百分数）。 */
type AIUsageSnapshotRow = {model?: string; tokens?: number; requests?: number; share?: number};

type AIUsageSnapshot = {
    /** 统计库不可用时的原因（字符串，直接给人看）。 */
    error?: string;
    summary?: AIUsageSnapshotSummary;
    models?: AIUsageSnapshotRow[];
};

/**
 * 会话在自省域里的观察面。
 *
 * `SessionLike` 定住的是**落盘结构**（normalizeSession 的输出）；自省还要读两类只存在于
 * 内存的东西：懒加载占位的 meta 缓存（`_stub` / `_msgCount` / `_archivedCount`）与
 * 子代理运行态（`agentRuns`）。它们不进 SessionLike——那是 normalizeSession 的返回值，
 * 结构真源不该为了读口反向污染。所以在这里做**只读的交叉扩展**，而不是手写第二份会话。
 */
type AISessionInsightSubject = SessionLike & {
    /** 懒加载占位：正文没读过，messages 恒空。 */
    _stub?: boolean;
    /** 占位会话缓存的条数（meta 里带的，不必注水也能报）。 */
    _msgCount?: unknown;
    _archivedCount?: unknown;
    /**
     * 本会话起过的子代理（运行态快照，随会话对象挂）。
     * 元素形状上游仍是 `any[]`（normalizeAgentRuns 的返回），这里沿用本文件的 Dict 口径——
     * 自省只数 `state === 'running'`，编一份子代理结构出来只会是第二份真相。
     */
    agentRuns?: Dict[];
};

/**
 * createAISessionInsight 的依赖（由模块内实际用法反推）。
 *
 * 依赖倒置第 1 步：先让 deps-shape 守卫能看见这个工厂，再做契约收口。
 *
 * （组合工厂 B4）补齐五个漏声明的键：`estimateOtherSessionTokens`（跨会话统计）
 * 一直读 `getBuildAnchor / setBuildAnchor / buildApiMessages / promptTextOf /
 * estimateApiMessagesContext`，只是原调用点在 `ai-panel.js`（JS，checkJs:false）里，
 * 类型缺键不会报错，于是长期「能用但没声明」。装配搬进 TS 工厂后 excess-property 检查
 * 把它照出来了——补声明而不是加 `as any`，否则契约又回到看不见的状态。
 * 锚点必须是 get/set 成对：跨会话统计要「存 → 无锚点组装 → finally 还原」，
 * 少了任一端，用户上下文环会永久掉到字符口径。
 *
 * （S4 切片）把 22 个 `any` 收成精确形状：会话一律 `SessionLike`，
 * 配置/快照/账号/模型条目用本地窄结构（只声明本模块真正读的字段）。
 *
 * 注意 `getBuildAnchor / setBuildAnchor / buildApiMessages / promptTextOf /
 * estimateApiMessagesContext` 这五个**只能做文档性收窄**：它们只被
 * `estimateOtherSessionTokens(target, deps)` 消费，而那个导出函数的 deps 参数是 `Dict`
 * （`Record<string, any>`），函数签名本次不动，所以类型检查器在这一段拿不到收窄收益。
 */
export type AISessionInsightDeps = {
    buildApiMessages: (session: SessionLike, endIndex: number | null, systemText: string) => unknown;
    /** 该会话生效的上下文窗口（已取 min(会话上限, 模型窗口)）。 */
    contextWindowOf: (session: SessionLike) => number;
    /** 会话当前权限档（AI_SCOPES 之一：read / edit / auto / full）。 */
    currentScopeOf: (session: SessionLike) => string;
    /** 补水（懒加载会话读正文）：成功 true。 */
    ensureSessionLoaded: (session: SessionLike) => Promise<boolean>;
    entryOf: (session: SessionLike) => AISessionInsightModelEntry | null;
    estimateApiMessagesContext: (built: unknown, anchor: unknown) => {tokens: number};
    estimateCurrentTokens: (session: SessionLike) => {tokens: number; windowSize: number; percent: number};
    flash: AIFlash;
    getBuildAnchor: () => unknown;
    /** 读 AI 配置（ai-config.json 归一后的全量形状）：本模块只读 `autoCompactThreshold`。 */
    getConfig: () => AIAppConfig;
    /**
     * 读界面 / 格式设置（`core/format-settings.ts` 那份活对象，宿主 `settings`）。
     *
     * 「实时瘦身」(`aiContextSlim`) 在这里，**不在** ai-config 里：设置页写的是
     * `settings.aiContextSlim`（ai-settings-dialog），默认 true。S4 之前
     * 本模块从 `getConfig()` 上读它，那个键恒为 undefined，于是恒报「开」。
     */
    getFormatSettings: () => {aiContextSlim?: boolean};
    getUsageSnapshot: (range: string) => Promise<AIUsageSnapshot | null>;
    isCompacting?: () => boolean;
    isSessionIdle: (session: SessionLike) => boolean;
    logActivity: (action: string, target: string, detail: Record<string, unknown>) => void;
    persistSessions: () => void;
    profileOf: (session: SessionLike) => AISessionInsightProfile | null;
    promptTextOf: (sessionId: string) => string;
    requestActionApproval: (
        session: SessionLike,
        toolMessage: unknown,
        spec: unknown,
    ) => Promise<{approved?: boolean; cancelled?: boolean; error?: string} | null>;
    sessionById: (id: string) => SessionLike | null;
    sessionScopeRoot: (session: SessionLike) => string;
    setBuildAnchor: (value: unknown) => void;
    startCompact: (options: {intent?: QueuedCompact; session: SessionLike; instruction: string; byAI: boolean; force: boolean}) => unknown;
    /** 工具定义占用估算（纯函数）。 */
    toolsTokenEstimate: (session: SessionLike) => number;
};

export function createAISessionInsight(deps: AISessionInsightDeps) {
    const fmtTokens = aiFormatCompactTokens;
    const fmtDuration: (ms: unknown) => string = aiFormatCompactDuration || ((ms: unknown) => Math.round((Number(ms) || 0) / 1000) + 's');
    // 操作留痕：宿主未注入 activityLog 时静默（功能优先，留痕是可选增强）
    const logActivity = (action: string, target: string, detail: Dict): void => {
        if (typeof deps.logActivity !== 'function') return;
        try {
            deps.logActivity(action, target, detail);
        } catch (e) {
            // 留痕失败绝不影响主流程
        }
    };

    // 读范围判定：read 档只允许本会话；其余档可读任意会话（只读、不弹审批）。
    // 判定必须先于任何数据装配——先算一遍再拒绝既浪费也有信息泄漏面。
    function resolveStatsTarget(session: AISessionInsightSubject | null | undefined, params: Dict | null | undefined): Dict {
        if (!session) return {ok: false, message: '缺少会话上下文，无法读取统计。'};
        const wanted = textOf(params && params.sessionId).trim();
        if (!wanted || wanted === session.id) return {ok: true, target: session, isSelf: true};
        if (deps.currentScopeOf(session) === 'read') {
            return {
                ok: false,
                message: 'read 档只能读本会话的统计（' + (session.title || session.id) + '）。'
                    + '要看别的会话请先把本会话切到 edit 档或更高，或让那个会话自己报。',
            };
        }
        const target = deps.sessionById(wanted);
        if (!target) {
            return {
                ok: false,
                message: '找不到会话 ' + wanted + '：可能 id 拼错、会话已删除，或它属于别的窗口还没同步。'
                    + '用 session_list 或 session_search 取准确 id 再试。',
            };
        }
        return {ok: true, target, isSelf: false};
    }

    function headLine(isSelf: boolean, target: AISessionInsightSubject): string {
        if (isSelf) return '会话统计（本会话，调用者自己）';
        const bits: string[] = ['会话统计（其他会话，非本会话'];
        const workspace = textOf(target.workspace) || '(无工作区)';
        bits.push('工作区 ' + workspace);
        bits.push('已归档=' + (target.archivedAt ? '是' : '否'));
        return bits.join(' · ') + '）';
    }

    function contextLine(target: AISessionInsightSubject, isSelf: boolean): string {
        const windowSize = deps.contextWindowOf(target);
        let tokens = 0;
        let caliber = '';
        if (isSelf) {
            const est = deps.estimateCurrentTokens(target);
            tokens = Number(est.tokens) || 0;
            caliber = '口径=实测锚点+增量估算';
        } else {
            tokens = estimateOtherSessionTokens(target, deps) + (Number(deps.toolsTokenEstimate(target)) || 0);
            caliber = '口径=纯字符估算（跨会话无实测锚点，通常偏低 10–30%）';
        }
        const percent = windowSize > 0 ? Math.round(tokens / windowSize * 100) : 0;
        const threshold = Math.max(0, compactLimitsFor(target, deps.getConfig(), windowSize).soft);
        const thresholdPct = windowSize ? Math.round(threshold / windowSize * 100) : 0;
        const gap = Math.max(0, threshold - tokens);
        const slim = deps.getFormatSettings().aiContextSlim !== false ? '开' : '关';
        return '上下文：约 ' + fmtTokens(tokens) + ' / ' + fmtTokens(windowSize) + '（' + percent + '%，' + caliber + '）'
            + ' · 自动压缩阈值 ' + thresholdPct + '%（还差 ' + fmtTokens(gap) + '）· 实时瘦身=' + slim;
    }

    function modelLine(target: AISessionInsightSubject): string {
        const profile = deps.profileOf(target) || {};
        const entry = deps.entryOf(target) || {};
        const windowSize = deps.contextWindowOf(target);
        const parts: string[] = [];
        parts.push('账号「' + (textOf(profile.name) || '(未绑定)') + '」' + (textOf(profile.provider) || 'openai')
            + (baseURLHost(profile.baseURL) ? ' · ' + baseURLHost(profile.baseURL) : ''));
        parts.push('模型 ' + (textOf(entry.model) || '(未选)'));
        parts.push('窗口 ' + fmtTokens(windowSize));
        if (entry.outputWindow) parts.push('单次输出上限 ' + fmtTokens(entry.outputWindow));
        parts.push('思考=' + (entry.thinking ? '开' + (entry.thinkingBudget ? '(' + entry.thinkingBudget + ')' : '') : '关')
            + (entry.reasoningEffort ? ' · 推理档=' + entry.reasoningEffort : ''));
        if (target.ctxLimit) parts.push('本会话上限 ' + fmtTokens(target.ctxLimit) + '（生效 ' + fmtTokens(windowSize) + '）');
        return '模型：' + parts.join(' · ');
    }

    function messageLine(target: AISessionInsightSubject, counts: Dict): string {
        const current = target._stub
            ? Math.max(0, Number(target._msgCount) || 0)
            : (Array.isArray(target.messages) ? target.messages.length : 0);
        const archived = target._stub
            ? Math.max(0, Number(target._archivedCount) || 0)
            : (Array.isArray(target.archived) ? target.archived.length : 0);
        const roles = countRoles(target.messages);
        const times = firstLastTs(target.messages);
        const roleText = 'user ' + roles.user + ' / assistant ' + roles.assistant + ' / tool ' + roles.tool
            + (roles.other ? ' / 其他 ' + roles.other : '');
        return '消息：当前 ' + current + ' 条（' + roleText + '）· 归档 ' + archived + ' 条 · 合计 ' + (current + archived) + ' 条'
            + (times.first ? ' · 首条 ' + formatShortTime(times.first) : '')
            + (times.last ? ' · 最近 ' + formatShortTime(times.last) : '');
    }

    function compressLine(target: AISessionInsightSubject): string {
        const summary = target.summary && typeof target.summary === 'object' ? target.summary : null;
        if (!summary) return '压缩：本会话还没压缩过。';
        const trigger = isConfigObject(summary.trigger) ? summary.trigger : {};
        const triggerKind = textOf(trigger.kind);
    const kind = TRIGGER_LABELS[triggerKind] || triggerKind || '未知来源';
        const before = isConfigObject(summary.before) ? summary.before : {};
        const textChars = textOf(summary.text).length;
        const cv = isConfigObject(summary.coverage) ? summary.coverage : null;
        const bits = ['最近一次 ' + (formatShortTime(summary.createdAt) || '时间未知'),
            kind,
            '归档 ' + (Number(before.archived) || 0) + ' 条',
            '摘要 ' + fmtTokens(textChars) + ' 字符'];
        if (trigger.estimate) bits.push('压缩前估算 ' + fmtTokens(trigger.estimate));
        if (trigger.model) bits.push('用模型 ' + trigger.model);
        if (summary.cutKind) bits.push('切点=' + (summary.cutKind === 'tool-group' ? '工具组' : '用户轮'));
        if (cv) bits.push('转录截断=' + (cv.truncated ? '是' : '否'));
        return '压缩：' + bits.join(' · ');
    }

    function usageLine(target: AISessionInsightSubject): string {
        const totals = sessionUsageTotals(target);
        const parts = [];
        if (!totals.total && !totals.prompt && !totals.completion) {
            return '用量（累计，含归档）：还没有可统计的用量。';
        }
        parts.push('prompt ' + fmtTokens(totals.prompt));
        parts.push('completion ' + fmtTokens(totals.completion));
        parts.push('合计 ' + fmtTokens(totals.total));
        if (totals.cached) parts.push('缓存命中 ' + fmtTokens(totals.cached));
        parts.push(totals.rounds + ' 轮 / ' + totals.steps + ' 次工具');
        if (totals.turnMs) {
            parts.push(fmtDuration(totals.turnMs) + '（模型 ' + fmtDuration(totals.modelMs) + ' · 工具 ' + fmtDuration(totals.toolMs) + '）');
        }
        if (totals.ttftAvg) parts.push('首字均 ' + (Math.round(totals.ttftAvg) / 1000).toFixed(1) + 's');
        if (totals.speed) parts.push(totals.speed + ' tok/s' + (totals.speedKind === 'e2e' ? '（端到端）' : ''));
        return '用量（累计，含归档）：' + parts.join(' · ');
    }

    function sizeLine(target: AISessionInsightSubject, chars: Dict): string {
        const parts = [
            '正文 ' + fmtTokens(chars.body) + ' 字符',
            '思考 ' + fmtTokens(chars.reasoning) + ' 字符',
            '工具参数 ' + fmtTokens(chars.toolArgs) + ' 字符',
            '摘要 ' + fmtTokens(chars.summary) + ' 字符',
            '附件 ' + chars.images + ' 图 / ' + chars.videos + ' 视频',
        ];
        return '体积：' + parts.join(' · ') + '（字符口径，非磁盘字节）';
    }

    function agentLine(target: AISessionInsightSubject): string {
        const runs = Array.isArray(target.agentRuns) ? target.agentRuns : [];
        if (!runs.length) return '子代理：本会话还没起过子代理。';
        const running = runs.filter((run: Dict) => run && (run.state === 'running')).length;
        return '子代理：运行中 ' + running + ' · 已结算 ' + (runs.length - running) + '（各自 token 见 agent_tree）';
    }

    function hintLine(isSelf: boolean, target: AISessionInsightSubject): string {
        if (!isSelf) {
            return '提示：这是别的会话的统计，不能据此推断你自己的剩余上下文；查自己的请不传 sessionId。';
        }
        const status = deps.getConfig().autoCompact ? '达到阈值后在安全点评估自动压缩。' : '预防性自动压缩已关闭。';
        return '提示：' + status + '可调用 compact_session 登记压缩，工具组结算后尝试执行。';
    }

    function identityLine(target: AISessionInsightSubject): string {
        const scope = deps.currentScopeOf(target);
        const group = textOf(target.group);
        const root = deps.sessionScopeRoot ? (deps.sessionScopeRoot(target) || '') : '';
        const bits = [
            'id=' + textOf(target.id),
            '标题《' + (textOf(target.title) || '新会话') + '》',
            '分组=' + (group || '未分组'),
            '权限档=' + scope,
            '计划模式=' + (target.planMode ? '开' : '关'),
            '工作区=' + (textOf(target.workspace) || '(无工作区)'),
        ];
        if (root && root !== textOf(target.workspace)) bits.push('根=' + root);
        if (target.sideOf) bits.push('支线自 ' + textOf(target.sideOf));
        if (target.archivedAt) bits.push('已归档');
        return '身份：' + bits.join(' · ');
    }

    async function sessionStatsText(session: AISessionInsightSubject | null | undefined, params: Dict | null | undefined): Promise<string> {
        const resolved = resolveStatsTarget(session, params);
        if (!resolved.ok) return resolved.message;
        const target = resolved.target;
        const isSelf = resolved.isSelf;
        // 懒加载占位：messages 恒为空数组，不注水会把「没读到」报成「0 条 / 0 上下文」
        if (target._stub && deps.ensureSessionLoaded) {
            try {
                await deps.ensureSessionLoaded(target);
            } catch (e) {
                // 注水失败不影响 meta 级统计，下面按占位口径输出并标注
            }
        }
        const chars = countChars(target);
        const lines: string[] = [
            headLine(isSelf, target),
            identityLine(target),
            modelLine(target),
            contextLine(target, isSelf),
            messageLine(target, chars),
            compressLine(target),
            usageLine(target),
            sizeLine(target, chars),
            agentLine(target),
            hintLine(isSelf, target),
        ];
        if (target._stub) lines.push('注意：该会话正文未读取成功（可能被清理或读盘失败），以上条数来自 meta，上下文用量不可用。');
        // 留痕：读**别的会话**属于跨会话访问，记一行（只记 id 与行数，不记内容）；
        // 读自己不留——自己的状态每轮都在变，记了只会淹没真正的跨会话访问。
        if (!isSelf) logActivity('ai.session-stats', textOf(target.id), {crossSession: true, lines: lines.length});
        return lines.join('\n');
    }

    // 本机用量账本（get_usage_stats）：与 sessionStatsText 的单会话视角互补。
    // 数据来自 Go 的派生统计库（ai-usage.db，可删可重建）；空库给空态，不报 0 假装有账。
    async function usageStatsText(params: Dict | null | undefined): Promise<string> {
        const range = params && params.range === '30d' ? '30d' : '7d';
        const topRaw = Number(params && params.top);
        const top = Number.isFinite(topRaw) ? Math.min(10, Math.max(1, Math.round(topRaw))) : 5;
        const snap = deps.getUsageSnapshot ? await deps.getUsageSnapshot(range) : null;
        if (!snap || typeof snap !== 'object') {
            return '用量统计：读取失败（当前版本没有统计接口或统计库不可用）。';
        }
        if (snap.error) return '用量统计读取失败：' + String(snap.error);
        const summary = snap.summary && typeof snap.summary === 'object' ? snap.summary : {};
        const totalTokens = Number(summary.totalTokens) || 0;
        const totalRequests = Number(summary.totalRequests) || 0;
        if (!totalTokens && !totalRequests) {
            return '用量统计：还没有数据（统计库为空或刚被清理；完成一轮对话后就会有记录。删库不等于没花过 token）。';
        }
        const rangeLabel = range === '30d' ? '近 30 日' : '近 7 日';
        const lines = ['用量统计（本机 · ' + rangeLabel + '；汇总为全历史）'];
        const head = ['合计 ' + fmtTokens(totalTokens) + ' tokens',
            totalRequests + ' 次请求'];
        if (summary.totalSessions) head.push(Number(summary.totalSessions) + ' 个会话');
        if (summary.activeDays) head.push('活跃 ' + Number(summary.activeDays) + ' 天');
        if (summary.currentStreakDays) {
            head.push('当前连续 ' + Number(summary.currentStreakDays) + ' 天'
                + (summary.longestStreakDays ? '（最长 ' + Number(summary.longestStreakDays) + ' 天）' : ''));
        }
        lines.push('全历史：' + head.join(' · '));
        const peak: string[] = [];
        if (summary.peakDayTokens) peak.push('单日 ' + fmtTokens(Number(summary.peakDayTokens)) + (summary.peakDay ? '（' + summary.peakDay + '）' : ''));
        if (summary.longestSessionMs) peak.push('单轮最长 ' + fmtDuration(Number(summary.longestSessionMs)));
        if (peak.length) lines.push('峰值：' + peak.join(' · '));
        if (summary.firstDay || summary.lastDay) lines.push('首末：' + (summary.firstDay || '?') + ' → ' + (summary.lastDay || '?'));
        const models = Array.isArray(snap.models) ? snap.models.slice(0, top) : [];
        if (models.length) {
            const parts = models.map((row: Dict) => {
                const share = Number(row.share) || 0;
                return (textOf(row.model) || '(未知模型)') + ' ' + fmtTokens(Number(row.tokens) || 0)
                    + '（' + Math.round(share * 100) + '%，' + (Number(row.requests) || 0) + ' 次）';
            });
            lines.push(rangeLabel + '按模型：' + parts.join(' · '));
        }
        lines.push('口径：本机派生统计库（ai-usage.db，可删除重建）；不含金额（没有价格表），不含请求正文。');
        return lines.join('\n');
    }

    // ---------- 压缩排队（手动 / AI 共用） ----------
    // 单个槽位、重复请求覆盖合并：不新建队列结构（docs/unfinished-plans/compact-queue.md）。
    // 生成中允许登记——不打断在飞流，轮末空闲时统一执行；按钮 / /compact / AI 工具走同一套语义。

    /** 登记一条压缩意图；返回 `{ok, merged, message}`，不允许时 ok=false + 人话原因。 */
    function rejectedIntent(session: AISessionInsightSubject | null | undefined, message: string) {
        const pending = queuedCompactOf(session);
        return {ok: false, status: 'rejected', sessionId: session?.id || '', intentId: pending?.intentId || '',
            version: pending?.version || 0, reason: message, message};
    }
    function queueCompact(session: AISessionInsightSubject | null | undefined, options: Dict | null | undefined): Dict {
        if (!session) return rejectedIntent(session, '没有可压缩的会话。');
        const scope = deps.currentScopeOf(session);
        if (scope === 'read') {
            return rejectedIntent(session, 'read 档不能压缩本会话历史（压缩会归档消息）。请先把本会话切到 edit 或更高档。');
        }
        if (session.archivedAt) return rejectedIntent(session, '该会话已归档，请先取消归档再压缩。');
        const messageCount = Array.isArray(session.messages) ? session.messages.length : 0;
        if (!hasCompactHistory(session)) return rejectedIntent(session, '消息太少（当前 ' + messageCount + ' 条，没有可归档的历史）。');
        const instruction = textOf(options && options.instruction).slice(0, 500);
        const reason = textOf(options && options.reason).slice(0, 200);
        const trigger = options && options.trigger === 'ai' ? 'ai' : 'manual';
        const previous = queuedCompactOf(session);
        const merged = !!previous;
        if (trigger === 'ai' && previous?.trigger === 'manual') {
            if (previous.needsConfirmation) return rejectedIntent(session, '上次手动请求尚待用户确认。');
            previous.causes = ['manual', 'ai'];
            return {ok: true, status: 'merged', reason: 'manual-priority', sessionId: session.id, intentId: previous.intentId, version: previous.version, merged, message: '已登记用户指定的压缩重点，保留用户要求。'};
        }
        const intentId = previous?.intentId || crypto.randomUUID();
        const same = previous?.intentId && !previous.needsConfirmation && previous.trigger === trigger &&
            previous.instruction === (instruction || previous.instruction) && previous.reason === reason;
        const version = (previous?.version || 0) + (same ? 0 : 1);
        if (!same) setCompactIntent(session, {intentId, version, causes: [...new Set([...(previous?.causes || []), trigger])], needsConfirmation: false, waitingForSlot: !!deps.isCompacting?.(), instruction: instruction || previous?.instruction || '', reason, requestedAt: Date.now(), trigger});
        deps.persistSessions();
        logActivity('ai.compact-request', textOf(session.id),
            {trigger, messages: messageCount, hasFocus: !!instruction, hasReason: !!reason});
        const focus = instruction ? '（焦点：' + instruction + '）' : '';
        return {
            ok: true,
            status: merged ? 'merged' : 'registered', reason: same ? 'duplicate' : trigger, merged, intentId, version, sessionId: session.id,
            message: '已登记压缩' + focus + '：当前回复或工具组结束后尝试执行。'
                + '执行会调用模型生成摘要，必要时重试一次（消耗 token）。',
        };
    }

    /** 取消已排队的压缩；没有排队项时 ok=false（UI 据此不提示成功）。 */
    function cancelQueuedCompact(session: AISessionInsightSubject | null | undefined): Dict {
        if (!session || !queuedCompactOf(session)) return rejectedIntent(session, '当前没有排队的压缩。');
        const previous = queuedCompactOf(session)!;
        setCompactIntent(session, null, previous);
        deps.persistSessions();
        logActivity('ai.compact-cancel', textOf(session.id), {});
        return {ok: true, status: 'cancelled', reason: 'user', sessionId: session.id, intentId: previous.intentId, version: previous.version, message: '已取消排队的压缩。'};
    }

    // 压缩请求（compact_session）：只登记意图，当前工具组结算后由回合宿主消费。
    // 生成中不再拒绝：与手动按钮同一套排队语义（登记后不打断在飞流）。
    // 返回给模型的文本；拒绝时给可执行建议，不抛裸错。
    async function requestCompactAction(ctx: Dict | null | undefined, params: Dict | null | undefined): Promise<string> {
        const session = ctx && ctx.session;
        if (!session) return '压缩请求缺少会话上下文，未登记。';
        const scope = deps.currentScopeOf(session);
        if (scope === 'read') {
            return 'read 档不能压缩本会话历史（压缩会归档消息）。请先把本会话切到 edit 或更高档。';
        }
        if ((ctx && ctx.agentDepth > 0) || session.parentSessionId) {
            return '子代理不能压缩自己的上下文：由父代理用 agent_compact 发起。';
        }
        if (session.archivedAt) return '该会话已归档，请先取消归档再压缩。';
        const messageCount = Array.isArray(session.messages) ? session.messages.length : 0;
        if (!hasCompactHistory(session)) return '消息太少（当前 ' + messageCount + ' 条，没有可归档的历史）。';
        const instruction = textOf(params && params.instruction).slice(0, 500);
        const reason = textOf(params && params.reason).slice(0, 200);
        // full 档直通；edit / auto 走审批卡（已勾「总是允许」则免问）
        if (scope !== 'full' && session.compactAllowAlways !== true) {
            if (!deps.requestActionApproval || !ctx.toolMessage) {
                return '压缩需要用户在界面审批；当前调用没有审批通道，未登记。';
            }
            const answer = await deps.requestActionApproval(session, ctx.toolMessage,
                buildActionApprovalSpec('compact_session', {instruction, reason}));
            if (answer && answer.error) return '压缩审批失败：' + answer.error;
            if (!answer || !answer.approved) {
                return answer && answer.cancelled ? '用户已停止生成，压缩未登记。' : '用户拒绝了本次压缩请求，未登记。';
            }
        }
        if (deps.currentScopeOf(session) !== scope) return '审批期间权限发生变化，压缩未登记。';
        const queued = queueCompact(session, {instruction, reason, trigger: 'ai'});
        if (!queued.ok) return queued.message;
        return queued.message + '排队期间可在上下文弹层点「已排队 · 点击取消」取消。';
    }

    // 轮末消费：会话空闲才执行；忙则保留标记等下一次轮末（不抢 composer、不打断生成）。
    function runPendingCompact(session: AISessionInsightSubject | null | undefined): boolean {
        const pending = session && session.pendingCompact;
        if (!pending || pending.needsConfirmation) return false;
        if (!deps.isSessionIdle || !deps.isSessionIdle(session)) {
            if (deps.isCompacting?.()) pending.waitingForSlot = true;
            return false;
        }
        if (!hasCompactHistory(session) || deps.currentScopeOf(session) === 'read') {
            setCompactIntent(session, null, pending);
            deps.persistSessions();
            return false;
        }
        const ok = deps.startCompact({
            session, intent: queuedCompactOf(session) || undefined,
            instruction: textOf(pending.instruction).slice(0, 500),
            // 手动登记的压缩不能标成 AI 发起（压缩记录的状态行按 trigger 区分来源）
            byAI: pending.trigger === 'ai',
            force: false,
        });
        setCompactIntent(session, null, pending);
        deps.persistSessions();
        logActivity('ai.compact-run', textOf(session.id), {ok: !!ok, messages: session.messages.length});
        if (!ok && deps.flash) deps.flash('会话状态已变，压缩未执行。', true);
        return !!ok;
    }

    return {sessionStatsText, resolveStatsTarget, usageStatsText, requestCompactAction, runPendingCompact,
        queueCompact, cancelQueuedCompact};
}
