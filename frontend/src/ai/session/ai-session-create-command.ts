// ai-session-create-command.ts：新建会话（面板对外 `bridgeNewSession` 的实现）。
//
// 架构评估提交 2 第二步（原 ai-panel.js:16022-16130，109 行）。
//
// 两支路，语义完全不同，别合并：
//   · **focus**（opts.focus=true）：抢占面板——打开面板 → newSession()（可能复用当前空会话）
//     → 应用 scope/model/group → 经输入区发首条消息。返回体只有 `sent`，没有 `turn`。
//   · **后台**（缺省）：不动面板、不切 currentSession、不碰输入区——建会话数据 → 登记 →
//     落盘 → 按需 startSessionTurn。返回体带 `turn`（起轮结果）。
//
// 三条安全语义（改动按安全评审）：
//   ① **权限只许更严**：显式 scope 必须合法，且严格度不得低于调用方档位。复用空会话时
//      scope 无条件覆盖——否则 read 调用方会让新会话在 full 档里干活；
//   ② **新会话落在调用方的仓库**：后台路径把 baseSession 传给建会话入口补根，不用视图根
//      （caller 与视图可能不同仓库，否则工具根 / AGENTS.md / 记忆全跟着视图跑偏）；
//   ③ **model 省略时继承调用方**：调用方在后台时不能读 currentSession（那是别人的会话）。
import {CONTEXT_WINDOW_MAX, CONTEXT_WINDOW_MIN, modelSessionWindow, parseTokenAmount} from '../core/ai-config-model.ts';
import {makeReasoningOverride} from '../core/ai-session-reasoning.ts';
import {AI_SCOPES} from '../core/ai-constants.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';

/** 会话对象（值类型暂标 any：会话模型尚未收口到单一类型）。 */
type SessionLike = any;
/** 模型引用 {account, entry}（与 spawn_agent 同款）。 */
type ModelRef = {account: any; entry: any};

/**
 * 跨会话来源标记：这条用户消息不是本会话里手输的，而是 ai_new_session 从另一个会话发过来的。
 * 随消息落 JSONL（重开应用仍能还原标签），但不进 buildApiMessages（模型看不到）。
 */
export type AICrossSessionSource = {fromSessionId: string; fromSessionTitle: string; privacyOrigin?: boolean};

/** 严格度：数值越大越严（与 ai-subagents 的 SCOPE_STRICTNESS 同口径）。
 *  导出供「无头执行会话」复用——两张表必须同源，各自抄一份迟早漂移。 */
export const SCOPE_RANK: Record<string, number> = {full: 0, auto: 1, edit: 2, read: 3};
/** 复用的空会话改标题时的上限（与改名的 AI_SESSION_TITLE_MAX 同值，各自独立不许漂移）。 */
const CREATE_TITLE_MAX = 60;

// 动作入参要能区分省略、显式恢复默认与无效值，不能按旧会话读盘的容错规则把错误吞成 0。
function parseSessionWindow(raw: unknown): number | undefined {
    if (raw === undefined) return undefined;
    if (raw === 0 || (typeof raw === 'string' && raw.trim() === '0')) return 0;
    const value = typeof raw === 'string' || Number.isInteger(raw) ? parseTokenAmount(raw) : null;
    if (value == null || value < CONTEXT_WINDOW_MIN || value > CONTEXT_WINDOW_MAX) {
        throw new Error(`contextWindow 请传 ${CONTEXT_WINDOW_MIN}～${CONTEXT_WINDOW_MAX} tokens（如 65536、"256K"、"1M"），或 0 恢复模型默认窗口`);
    }
    return value;
}

export type AISessionCreateDeps = {
    catalog?: import('../core/ai-config-model.ts').CatalogLookupSource;
    /** 后台只刷新列表，前台还要同步模型和上下文用量。 */
    ui: AIUiPort;
    sessionList: () => SessionLike[];
    currentSession: () => SessionLike | null;
    /** 按 id 找会话（callerSessionId 解析）。 */
    sessionById: (id: string) => SessionLike | null;
    /** 读会话的权限档（省略时作基准，返回体里也用）。 */
    scopeOf: (session: SessionLike | null) => string;
    /** 显式 model 的校验（白名单外抛错）；没点名返回 null。 */
    pickModel: (raw: unknown) => ModelRef | null;
    /** 取会话的 {profile, entry}；缺任一项返回 null。 */
    modelRefOf: (session: SessionLike | null) => ModelRef | null;
    /** 会话归属工作区的**归一化 key**（分组归一的基准；宿主侧是 aiWorkspaceKey(sessionWorkspacePath(s))）。 */
    workspaceKeyOf: (session: SessionLike | null) => string;
    /** 分组名归一（复用 resolveSessionGroupName）。 */
    resolveGroupName: (value: unknown, existing: string[]) => string;
    /** 会话标题写口（复用会话命令的同一条窄口）。 */
    writeTitle: (session: SessionLike, title: string) => void;
    /** 落盘会话表。 */
    persist: () => void;
    /** 权限档唯一写口（B37）：校验 + 落盘 + 通知面板。 */
    writeScope: (session: SessionLike, scope: string) => boolean;
    /** 模型 pin（focus 路径：省略 model 且调用方在后台时无条件 pin 调用方的）。 */
    pinModel: (session: SessionLike, account: any, entry: any) => void;
    /** 模型摘要文案（返回体的 model.label）。 */
    modelLabel: (account: any, entry: any) => string;

    // ---- focus 路径（抢占面板）----
    /** 打开面板（强制展开）。 */
    openPanel: () => void;
    /** 新建或复用当前空会话。 */
    newSession: () => void;
    /** 走 UI 输入区发消息，返回是否真的发出（busy / no_profile 等会返回 false）。
     *  extra.crossSession：来源标记（消息来自别的会话时给），透传到起轮的 options。 */
    sendFromComposer: (message: string, extra?: {crossSession?: AICrossSessionSource}) => Promise<boolean>;

    // ---- 后台路径 ----
    /** 建会话数据并补根（第三参是调用方会话，决定新会话落在哪个仓库）。 */
    createSession: (title: string | undefined, opts: any, baseSession: SessionLike | null) => SessionLike;
    /** 登记进会话表（sessionRegistry.add 的窄口）。 */
    registerSession: (session: SessionLike) => void;
    /** 起一轮（会话级内核；有起轮结果时返回体带 turn）。 */
    startTurn: (session: SessionLike, message: string, extra?: {crossSession?: AICrossSessionSource}) => Promise<any>;

    // ---- 后端能力探测 ----
    /** 即「newSession / submitText 是否可用」；缺任一就报「会话桥不可用」。 */
    focusReady: () => boolean;
    /** 即「createSessionData / startSessionTurn 是否可用」。 */
    backgroundReady: () => boolean;
};

export function createAISessionCreateCommand(deps: AISessionCreateDeps) {
    /** 返回体里的模型摘要：profile 与 entry 都在才有。 */
    function modelSummary(session: SessionLike) {
        const ref = deps.modelRefOf(session);
        return ref && ref.account && ref.entry
            ? {model: ref.entry.model || '', label: deps.modelLabel(ref.account, ref.entry)}
            : null;
    }

    // 目标模型确定后、落盘与首轮之前写入会话上限。回执只报当时实际可用的窗口。
    function applyWindow(session: SessionLike, ctxLimit: number) {
        session.ctxLimit = ctxLimit;
        const entry = deps.modelRefOf(session)?.entry;
        return modelSessionWindow(entry, ctxLimit);
    }

    // 来源标记：目标会话与调用方会话是同一个时不给——focus 路径会**复用**调用方的空会话，
    // 那种情况消息其实就落在原会话里，标成「从另一个会话发送」是错的（自己发给自己）。
    function crossSourceOf(target: SessionLike, baseSession: SessionLike | null): AICrossSessionSource | null {
        const fromId = String((baseSession && baseSession.id) || '');
        if (!fromId) return null;
        if (target && String(target.id || '') === fromId) return null;
        return {
            fromSessionId: fromId,
            fromSessionTitle: String((baseSession && baseSession.title) || ''),
            ...(baseSession && baseSession.privacyMode === 'on' ? {privacyOrigin: true} : {}),
        };
    }

    async function createSessionCommand(opts?: any): Promise<{
        id: string; title: string; scope: string; group: string; model: ReturnType<typeof modelSummary>;
        reasoning?: string; contextWindow?: number; sent?: boolean | null; turn?: {ok: boolean; reason: string};
    } | null> {
        const title = String((opts && opts.title) || '').trim();
        const message = String((opts && opts.message) || '').trim();
        // focus=true 抢占面板（旧行为）；缺省后台新建：不打开面板、不切 currentSession、不碰输入区。
        const focus = !!(opts && opts.focus);

        // —— 可选参数解析（scope / model / group），基准是「调用方自己的会话」——
        // callerSessionId 命中优先，回退面板当前会话（后台会话被用户切走时两者不同）。
        const callerId = String((opts && opts.callerSessionId) || '').trim();
        const baseSession = (callerId ? deps.sessionById(callerId) : null) || deps.currentSession();
        const baseScope = deps.scopeOf(baseSession) || 'read';
        const hasScope = opts && opts.scope != null;
        const hasModel = opts && opts.model != null;
        const hasGroup = opts && opts.group != null;

        // 权限档：省略 = 继承调用方档位；显式 = 必须合法且「不比调用方宽」（只许更严）。
        let resolvedScope = baseScope;
        if (hasScope) {
            const wanted = String(opts.scope).trim();
            if (!AI_SCOPES.includes(wanted)) {
                throw new Error('scope="' + wanted + '" 不是合法权限档。可选：' + AI_SCOPES.join(' / '));
            }
            if ((SCOPE_RANK[wanted] || 0) < (SCOPE_RANK[baseScope] || 0)) {
                throw new Error('当前会话是「' + baseScope + '」档，新会话不能更宽（只能继承或更严）。'
                    + '合法档位（由宽到严）：full / auto / edit / read');
            }
            resolvedScope = wanted;
        }
        // 模型：显式 = 走子代理自选模型白名单（校验与报错同 spawn_agent）；省略 = 继承调用方会话
        // 的模型（调用方在后台时不能用「继承」那条读 currentSession——那会是别人的会话）。
        let resolvedModel: ModelRef | null = null;
        if (hasModel) {
            resolvedModel = deps.pickModel(opts.model);
        } else if (baseSession && baseSession !== deps.currentSession()) {
            const ref = deps.modelRefOf(baseSession);
            if (ref && ref.account && ref.entry) resolvedModel = {account: ref.account, entry: ref.entry};
        }
        if (opts?.reasoning !== undefined) resolvedModel ??= deps.modelRefOf(baseSession);
        const override = makeReasoningOverride(opts?.reasoning, resolvedModel?.account, resolvedModel?.entry, deps.catalog);
        const ctxLimit = parseSessionWindow(opts?.contextWindow);
        const receipt: {reasoning?: string; contextWindow?: number} = override ? {reasoning: override.level} : {};

        // 分组：自由填，但大小写/空白近似时归一到调用方工作区已有的分组名。
        // 注意**不排除 baseSession 自己**：调用方已有分组时，原实现会把它算进候选，
        // 新会话据此复用同一个组名（与改分组那条「排除目标自身」的口径不同，别顺手统一）。
        const baseKey = deps.workspaceKeyOf(baseSession);
        const existingGroups: string[] = [];
        for (const s of deps.sessionList()) {
            if (!s || !s.group) continue;
            if (deps.workspaceKeyOf(s) !== baseKey) continue;
            if (!existingGroups.includes(s.group)) existingGroups.push(s.group);
        }
        const resolvedGroup = hasGroup ? deps.resolveGroupName(opts.group, existingGroups) : '';

        if (focus) {
            if (!deps.focusReady()) throw new Error('会话桥不可用');
            deps.openPanel();
            deps.newSession();
            const session = deps.currentSession();
            if (session) {
                // scope 无条件应用 resolvedScope：省略时它已是调用方档位，显式时是更严档——
                // 不能让复用的空会话保留更宽的档位（否则 read 调用方会在 full 会话里干活）。
                if (title) deps.writeTitle(session, title.slice(0, CREATE_TITLE_MAX));
                const appliedScope = resolvedScope || 'read';
                const scopeChanged = deps.scopeOf(session) !== appliedScope;
                if (scopeChanged) deps.writeScope(session, appliedScope);
                // model：省略且调用方在后台时 resolvedModel 已带出调用方模型，无条件 pin；
                // 省略且调用方在前台时 resolvedModel=null，newSession() 已按当前模型 pin，无需动。
                if (resolvedModel) deps.pinModel(session, resolvedModel.account, resolvedModel.entry);
                // group 省略表示不改分组（复用空会话可能用户已归类），只显式时覆盖。
                if (hasGroup) session.group = resolvedGroup;
                const changed = !!(override || session.reasoningOverride || ctxLimit !== undefined);
                if (override) session.reasoningOverride = override;
                else delete session.reasoningOverride;
                // 省略窗口时保留复用空会话的设置，显式 0 才恢复默认。
                if (ctxLimit !== undefined) receipt.contextWindow = applyWindow(session, ctxLimit);
                if (title || scopeChanged || resolvedModel || hasGroup || changed) {
                    deps.persist();
                    deps.ui.renderSessionList();
                }
                if (resolvedModel || changed) {
                    deps.ui.renderModelChip();
                    deps.ui.updateContextCount();
                }
            }
            // submitText 发送失败会返回 false（busy / sessions_pending / no_profile 等，
            // 内部已 flash 错误）：如实带出 sent，避免 note 误报「已发送」。
            // crossSession：消息不是本会话手输的，渲染层据此在气泡上方标来源（baseSession 是发送方）。
            const cross = crossSourceOf(session, baseSession);
            const sent = message
                ? !!(await deps.sendFromComposer(message, cross ? {crossSession: cross} : undefined))
                : null;
            return session ? {
                id: session.id, title: session.title, sent,
                scope: deps.scopeOf(session),
                group: session.group || '',
                model: modelSummary(session), ...receipt,
            } : null;
        }

        // 后台路径：建会话入口接受 scope/model/group 覆盖；没传的字段走既有默认。
        if (!deps.backgroundReady()) throw new Error('会话桥不可用');
        // 第三参传 baseSession（调用方会话）——后台场景下 caller 与「当前视图根」可能不是
        // 同一个仓库，新会话必须落在 caller 的仓库里。
        const session = deps.createSession(title || undefined, {
            scope: resolvedScope,
            ...(resolvedModel ? {model: resolvedModel} : {}),
            group: resolvedGroup,
        }, baseSession);
        if (override) session.reasoningOverride = override;
        if (ctxLimit !== undefined) receipt.contextWindow = applyWindow(session, ctxLimit);
        deps.registerSession(session);
        deps.persist();
        deps.ui.renderSessionList();
        let turn: any = null;
        if (message) {
            // 后台路径恒是「新会话 + 调用方会话」两个不同对象，来源标记直接带上。
            const cross = crossSourceOf(session, baseSession);
            turn = await deps.startTurn(session, message, cross ? {crossSession: cross} : undefined);
        }
        return {
            id: session.id,
            title: session.title,
            scope: deps.scopeOf(session),
            group: session.group || '',
            model: modelSummary(session), ...receipt,
            ...(turn ? {turn: {ok: !!turn.ok, reason: turn.reason || ''}} : {}),
        };
    }

    return {createSession: createSessionCommand};
}
