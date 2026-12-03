// ai-session-queries.ts：面板对外暴露的三个「会话 / 工作区」只读查询。
//
// 2026-12-03 按架构评估第一批拆出（原 ai-panel.js:16372-16462，90 行）。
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
//     docs/unfinished-plans/ai-module-dependency-inversion.md）。
import {aiWorkspaceName} from '../panel/pure-imports.ts';
import {workspaceKey} from './ai-session-scope.ts';

/** 简表里「运行中会话」的条数上限（身份会话之外补的最多条数）。 */
export const AI_BRIEF_RUNNING_LIMIT = 20;
/** 简表的合计上限（身份会话 ≤2 + 运行中 ≤20）。 */
export const AI_BRIEF_TOTAL_LIMIT = 22;
/** 工作区聚合的上限。 */
export const AI_WORKSPACES_LIMIT = 8;

export type AISessionQueryDeps = {
    /** 全部会话（含未水合的桩）——每次调用现取，不缓存列表。 */
    sessionList: () => any[];
    /** 面板当前查看的会话 id（不是「调用者」）。 */
    activeSessionId: () => string;
    /** 面板当前查看的会话对象。 */
    currentSession: () => any;
    /** 会话是否正在流式生成。 */
    streaming: (sessionId: string) => boolean;
    /** 会话是否正在压缩上下文。 */
    compacting: (sessionId: string) => boolean;
    /** 现在能不能自动起一轮（起轮中 / 资源重读中也算忙，不能误报 idle）。 */
    canStartTurn: (sessionId: string) => boolean;    /** 会话的消息条数（未水合时可能来自桩上的计数）。 */
    messageCount: (session: any) => number;
    /** 会话归属的工作区根路径（无归属返回空串）。 */
    workspacePathOf: (session: any) => string;
    /** 本窗口绑定的工作区（只用于标 `current`；多工作区下可能为空，别拿它当会话根）。 */
    windowWorkspace: () => string;
};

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
    function stateOf(session: any) {
        if (deps.streaming(session.id)) return 'streaming';
        if (deps.compacting(session.id)) return 'compacting';
        return deps.canStartTurn(session.id) ? 'idle' : 'streaming';
    }

    /** 全量会话列表（字段是跨域契约：编排页 / 窗口列表 / 工作区导航都读）。 */
    function listSessions(callerSessionId?: string) {
        const caller = String(callerSessionId || '').trim();
        const activeId = deps.activeSessionId();
        return (deps.sessionList() || []).map((s: any) => ({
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
        const identity: any[] = [];
        const running: any[] = [];
        for (const id of [caller, activeId]) {
            if (!id || seen.has(id)) continue;
            const s = all.find((item: any) => item && item.id === id);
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

    /**
     * `get_state` 专用工作区聚合：让模型知道「有哪些根可用」而不必背下整张会话表。
     *
     * 按 `workspaceKey` 去重（同一条路径的斜杠 / 大小写差异算同一个根），
     * 按最近更新排序取前 8；`current` = 本窗口工作区，`active` = 面板当前会话所在根。
     */
    function listWorkspaces() {
        const current = workspaceKey(deps.windowWorkspace());
        const activeWs = workspaceKey(deps.workspacePathOf(deps.currentSession()));
        const best = new Map<string, any>();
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

    return {listSessions, listSessionsBrief, listWorkspaces, stateOf};
}
