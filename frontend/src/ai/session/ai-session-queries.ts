// ai-session-queries.ts：面板对外暴露的三个「会话 / 工作区」只读查询。
//
// 按架构评估第一批拆出（原 ai-panel.js:16372-16462，90 行）。
//
// 为什么先拆这三个：
//   · 调用方稳定且跨域——主窗口商品条（窗口列表）、编排页、工作区面包屑、`get_state` 都在用；
//   · 它们是**纯读视图**：不改会话状态、不碰 DOM，所以拆出来零风险；
//   · 同一段「会话运行状态」判定在 `bridgeListSessions` 与 `bridgeListSessionsBrief` 里
//     被逐字复制了两份（`streamOf → compactOf → canAutoStartTurn().ok`），收进本模块后
//     只有 `stateOf` 一处实现。
//
// 边界（别在这里加别的东西）：
//   · 本模块**不持有状态**，全部事实经 deps 取（活引用，调用时求值）；
//   · 不做排序以外的加工：字段就是对外契约，`shell/*.ts` 与 `get_state` 依赖它的形状；
//   · 新建 / 重命名 / 删除会话属于「会话命令」，另一批迁（见
//     docs/finished-plans/ai-module-dependency-inversion.md）。
import type {AIAppModelEntry, AIAppProfile, SessionLike} from '../core/ai-contract-types.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import {aiWorkspaceName} from '../panel/pure-imports.ts';
import {workspaceKey} from './ai-session-scope.ts';

/** 简表里「运行中会话」的条数上限（身份会话之外补的最多条数）。 */
export const AI_BRIEF_RUNNING_LIMIT = 20;
/** 简表的合计上限（身份会话 ≤2 + 运行中 ≤20）。 */
export const AI_BRIEF_TOTAL_LIMIT = 22;
/** 工作区聚合的上限。 */
export const AI_WORKSPACES_LIMIT = 8;

type QueryMessage = Pick<SessionLike['messages'][number], 'role'> & {
    usage?: Partial<NonNullable<SessionLike['messages'][number]['usage']>> | null;
};
type QuerySession = Pick<SessionLike, 'id' | 'title'> & Partial<Pick<SessionLike,
    'scope' | 'group' | 'workspace' | 'planMode' | 'orchestration' | 'unread' | 'updatedAt' | 'round' | 'archivedAt'>> & {
    messages?: readonly QueryMessage[];
};
type QueryProfile = Pick<AIAppProfile, 'id' | 'name' | 'provider' | 'contextWindow'>;
type QueryModel = Pick<AIAppModelEntry, 'id' | 'model' | 'contextWindow'>;
type VisibleProfile = QueryProfile & {models?: ReadonlyArray<Pick<QueryModel, 'id' | 'model'>>};
type RunState = 'streaming' | 'compacting' | 'idle';

export type AISessionQueryDeps = {
    /** 全部会话（含未水合的桩）——每次调用现取，不缓存列表。 */
    sessionList: () => QuerySession[];
    /** 面板当前查看的会话 id（不是「调用者」）。 */
    activeSessionId: () => string;
    /** 面板当前查看的会话对象。 */
    currentSession: () => QuerySession | null;
    /** 按 id 取会话（含未水合的桩；查不到返回 null）。 */
    sessionById: (sessionId: string) => QuerySession | null;
    /** 会话是否正在流式生成。 */
    streaming: (sessionId: string) => boolean;
    /** 会话是否正在压缩上下文。 */
    compacting: (sessionId: string) => boolean;
    /** 现在能不能自动起一轮（起轮中 / 资源重读中也算忙，不能误报 idle）。 */
    canStartTurn: (sessionId: string) => boolean;    /** 会话的消息条数（未水合时可能来自桩上的计数）。 */
    messageCount: (session: QuerySession) => number;
    /** 会话归属的工作区根路径（无归属返回空串）。 */
    workspacePathOf: (session: QuerySession | null) => string;
    /** 本窗口绑定的工作区（只用于标 `current`；多工作区下可能为空，别拿它当会话根）。 */
    windowWorkspace: () => string;
    /**
     * 视图态（get_state 的 open / mode / scope 字段）。
     * `mode` 是面板形态（dock / float），随浮窗折叠变化，必须活取。
     */
    view: {
        open: () => boolean;
        mode: () => string;
        scopeOf: (session: QuerySession) => string;
    };
    /** 模型取值（账号 / 条目 / 展示名）——ref / label / contextWindow 的单一来源。 */
    models: {
        profileOf: (session: QuerySession | null) => QueryProfile | null;
        entryOf: (session: QuerySession | null) => QueryModel | null;
        label: (account: QueryProfile, entry: QueryModel) => string;
    };
    /**
     * 配置的只读投影。**整份 config 不进本模块**：密钥（apiKey / extraHeaders / 代理
     * userinfo）留在宿主，这里只取五个可对外的字段，避免「顺手 return config」时把密钥
     * 漏给模型——`get_state` 是模型可见的返回值。
     */
    config: {
        activeProfileId: () => string;
        activeModelId: () => string;
        profiles: () => VisibleProfile[];
        memoryMode: () => string;
        /** 自定义偏好条数（只给数量，不给内容）。 */
        preferenceCount: () => number;
    };
};

// ===== 查询工厂与会话列表（createAISessionQueries / stateOf / listSessions / listSessionsBrief） =====
export function createAISessionQueries(deps: AISessionQueryDeps) {
    /**
     * 会话运行状态：`streaming` / `compacting` / `idle`。
     *
     * 这是**唯一实现**——原来 `bridgeListSessions` 与 `bridgeListSessionsBrief` 各写了一份。
     * 三条判定的顺序有语义：流式生成优先于压缩（压缩是流式之外的另一条通道），
     * 「不可起轮」兜底成 streaming 而不是 idle（起轮中 / 资源重读中也是忙态，
     * 对模型误报 idle 会让它以为可以立刻发消息）。
     *
     * **故意不加 try/catch**：原实现就不加，这里保持零行为变化。
     * （`ai-agent-notices.ts` 的同名逻辑自带 try/catch，两处口径不同是有意的——
     * 投递侧探测失败要按忙态退回，查询侧让错误暴露出来，别擅自统一。）
     */
    function stateOf(session: Pick<QuerySession, 'id'>): RunState {
        if (deps.streaming(session.id)) return 'streaming';
        if (deps.compacting(session.id)) return 'compacting';
        return deps.canStartTurn(session.id) ? 'idle' : 'streaming';
    }

    /** 全量会话列表（字段是跨域契约：编排页 / 窗口列表 / 工作区导航都读）。 */
    function listSessions(callerSessionId?: string) {
        const caller = String(callerSessionId || '').trim();
        const activeId = deps.activeSessionId();
        return (deps.sessionList() || []).map((s) => ({
            id: s.id,
            title: s.title,
            scope: s.scope || 'read',
            group: s.group || '',
            workspace: s.workspace || '',
            planMode: !!s.planMode,
            orchestration: s.orchestration ? Object.assign({}, s.orchestration) : null,
            messages: deps.messageCount(s),
            state: stateOf(s),
            unread: !!s.unread,
            active: s.id === activeId,
            // 「哪一个是我」：active 只是面板当前查看的会话，后台会话调用时 caller 才是自己
            caller: !!caller && s.id === caller,
        }));
    }

    /**
     * `get_state` 专用简表：身份会话（调用者自己 + 面板当前查看，最多 2 条）
     * + 运行中会话（最多 20 条），去重后合计上限 22，防上下文无界。
     *
     * 顺序有语义：身份会话**必含**（即便 idle），保证后台唤醒时「我是谁 / 用户在哪个会话」
     * 的消歧信息不丢；运行中会话只是补充。
     */
    function listSessionsBrief(callerSessionId?: string) {
        const caller = String(callerSessionId || '').trim();
        const activeId = deps.activeSessionId();
        const all = deps.sessionList() || [];
        const seen = new Set<string>();
        const identity: Array<{s: QuerySession; state: RunState}> = [];
        const running: Array<{s: QuerySession; state: RunState}> = [];
        for (const id of [caller, activeId]) {
            if (!id || seen.has(id)) continue;
            const s = all.find((item) => item && item.id === id);
            if (!s) continue;
            seen.add(id);
            identity.push({s, state: stateOf(s)});
        }
        for (const s of all) {
            if (!s || seen.has(s.id)) continue;
            const state = stateOf(s);
            if (state === 'idle') continue;
            seen.add(s.id);
            running.push({s, state});
            if (running.length >= AI_BRIEF_RUNNING_LIMIT) break;
        }
        return identity.concat(running).slice(0, AI_BRIEF_TOTAL_LIMIT).map(({s, state}) => ({
            id: s.id,
            title: s.title,
            workspace: s.workspace || '',
            state,
            active: s.id === activeId,
            caller: !!caller && s.id === caller,
        }));
    }

// ===== 工作区与用量查询（listWorkspaces / sessionModelRef / sessionUsage / getState） =====
    /**
     * `get_state` 专用工作区聚合：让模型知道「有哪些根可用」而不必背下整张会话表。
     *
     * 按 `workspaceKey` 去重（同一条路径的斜杠 / 大小写差异算同一个根），
     * 按最近更新排序取前 8；`current` = 本窗口工作区，`active` = 面板当前会话所在根。
     */
    function listWorkspaces() {
        const current = workspaceKey(deps.windowWorkspace());
        const activeWs = workspaceKey(deps.workspacePathOf(deps.currentSession()));
        const best = new Map<string, {path: string; name: string; at: number; count: number}>();
        for (const s of deps.sessionList() || []) {
            const dir = deps.workspacePathOf(s);
            if (!dir) continue;
            const key = workspaceKey(dir);
            if (!key) continue;
            const at = Number(s.updatedAt) || 0;
            const prev = best.get(key);
            if (prev) {
                prev.count++;
                // 最新的一条决定这个根展示的路径与排序时间
                if (at > prev.at) { prev.at = at; prev.path = dir; }
            } else {
                best.set(key, {path: dir, name: aiWorkspaceName(dir) || dir, at, count: 1});
            }
        }
        return [...best.values()]
            .sort((a, b) => b.at - a.at)
            .slice(0, AI_WORKSPACES_LIMIT)
            .map((entry) => ({
                path: entry.path,
                name: entry.name,
                sessions: entry.count,
                current: workspaceKey(entry.path) === current,
                active: workspaceKey(entry.path) === activeWs,
            }));
    }

    /**
     * 会话当前模型的标识（`app_control` 的 get_session_model 用）。
     *
     * B23 从 ai-panel.js 的 bridgeSessionModelRef 内联实现迁来，逐字保持
     * 「无会话 / 未选模型都返回 null」的语义——编排页按 null 判「还没配模型」。
     */
    function sessionModelRef(sessionId?: string) {
        const session = deps.sessionById(String(sessionId || ''));
        const profile = session ? deps.models.profileOf(session) : null;
        const entry = session ? deps.models.entryOf(session) : null;
        if (!profile || !entry) return null;
        return {
            ref: (aiTextOf(profile.id) || '') + '|' + (aiTextOf(entry.id) || ''),
            label: deps.models.label(profile, entry),
            model: aiTextOf(entry.model),
            contextWindow: Number(entry.contextWindow) || 0,
        };
    }

    /**
     * 会话当前上下文占用量（仲裁者预判式交接用）。
     *
     * 取**最近一次 API 实际用量**，不是整会话 token 累加：累加 totalTokens 会把历史每轮的
     * 输入输出再乘一遍（227 条消息很容易算出 1207%，触发假的交接）。取最后一条带 usage 的
     * prompt+completion 才是当前上下文窗口的近似。无会话返回 `{used:0, window:0}`。
     */
    function sessionUsage(sessionId?: string) {
        const session = deps.sessionById(String(sessionId || ''));
        if (!session) return {used: 0, window: 0};
        let used = 0;
        try {
            const messages = session.messages || [];
            for (let i = messages.length - 1; i >= 0; i -= 1) {
                const usage = messages[i] && messages[i].usage;
                if (!usage) continue;
                const prompt = Number(usage.promptTokens) || 0;
                const completion = Number(usage.completionTokens) || 0;
                used = prompt + completion > 0 ? prompt + completion : (Number(usage.totalTokens) || 0);
                break;
            }
        } catch (e) { /* 老会话的消息形态异常：按未用量处理，不阻断 get_state */ }
        const profile = deps.models.profileOf(session);
        const entry = deps.models.entryOf(session);
        const window = Number(entry && entry.contextWindow) || Number(profile && profile.contextWindow) || 0;
        return {used, window};
    }

    /**
     * `get_state`（app_control）的完整投影。
     *
     * B23 从 ai-panel.js 迁来，两个语义必须原样保留：
     *   ① **caller 与 viewing 是两个会话**——用户切走后，`session` 块是面板正在看的那个，
     *      `callerSessionId` 才是「模型自己」；`callerIsBackground` 提示它别把 session 当自己。
     *   ② **配置只出白名单字段**：id / name / provider / models(id, model)、memoryMode、
     *      偏好条数。apiKey / extraHeaders / 代理 userinfo 一律不出现——这是模型可见的返回值。
     */
    function getState(callerSessionId?: string) {
        const session = deps.currentSession();
        const profile = deps.models.profileOf(session);
        const entry = deps.models.entryOf(session);
        const caller = String(callerSessionId || '').trim();
        const callerIsBackground = !!(caller && session && caller !== session.id);
        // 「我自己所在的会话」：后台会话被用户切走时 session 块是别人，callerSession 才是自己。
        const callerSession = caller
            ? ((deps.sessionList() || []).find((s) => s && s.id === caller) || null)
            : session;
        // 调用方工作区的既有分组名（供模型复用，避免拼出近义分组）。
        const baseForGroups = callerSession || session;
        const baseKey = workspaceKey(deps.workspacePathOf(baseForGroups));
        const sessionGroups: string[] = [];
        for (const s of deps.sessionList() || []) {
            if (s.group && workspaceKey(deps.workspacePathOf(s)) === baseKey && !sessionGroups.includes(s.group)) {
                sessionGroups.push(s.group);
            }
        }
        sessionGroups.sort((a: string, b: string) => a.localeCompare(b, 'zh'));
        return {
            open: deps.view.open(),
            mode: deps.view.mode(),
            scope: session ? deps.view.scopeOf(session) : '',
            planMode: !!(session && session.planMode),
            callerSessionId: caller || (session ? session.id : ''),
            viewingSessionId: session ? session.id : '',
            callerIsBackground,
            sessionGroups,
            callerSession: callerSession ? {
                id: callerSession.id,
                title: callerSession.title,
                group: callerSession.group || '',
                scope: deps.view.scopeOf(callerSession),
                planMode: !!callerSession.planMode,
            } : null,
            profile: profile ? {
                id: profile.id,
                name: profile.name,
                provider: profile.provider,
                model: entry && entry.model ? entry.model : '',
                contextWindow: entry ? entry.contextWindow : 0,
            } : null,
            activeProfileId: deps.config.activeProfileId() || '',
            activeModelId: deps.config.activeModelId() || '',
            profiles: (deps.config.profiles() || []).map((item) => ({
                id: item.id,
                name: item.name,
                provider: item.provider,
                models: (item.models || []).map((model) => ({
                    id: model.id,
                    model: model.model,
                })),
            })),
            memoryMode: deps.config.memoryMode() === 'app' ? 'app' : 'workspace',
            preferences: deps.config.preferenceCount(),
            // session 块是「面板当前查看的会话」：调用者在后台时它与 callerSessionId 不同，
            // 模型要改自己的标题应看 callerSessionId，别拿这里的 id。
            session: session ? {
                id: session.id,
                title: session.title,
                workspace: session.workspace || '',
                group: session.group || '',
                messages: deps.messageCount(session),
                round: Number(session.round) || 0,
                archived: !!session.archivedAt,
            } : null,
        };
    }

    return {listSessions, listSessionsBrief, listWorkspaces, stateOf, sessionModelRef, sessionUsage, getState};
}
