// ai-orchestration-sessions.ts：编排执行会话的生命周期（建 / 挂 / 弃 / 起轮 / 批量停 / 快照写回）。
//
// 架构评估提交 4（原 ai-panel.js:15805-15882 + 15971-15982，88 行）。
//
// 五个桥一起搬，因为它们是**同一份会话生命周期**的五个动作：建出来、挂上编排信息、
// 基础设施失败时摘掉、起轮、批量停止。分开搬会让「谁有权摘掉一个会话」这类判断散在两处。
//
// 四条语义（改动按行为变化评审）：
//   ① **权限只许更严**：执行会话的权限档不能比发起会话宽；
//   ② **归属工作区是硬约束**：`opts.workspace` 优先，不能因为父会话被删就回落到面板当前仓库；
//   ③ **只有标记为可丢弃的占位会话能摘**（`_orchestrationDiscardable`）：这是「起轮前基础设施
//      失败」的善后通道，不能变成通用删除入口；
//   ④ 批量停止**逐条返回结果**，一条失败不影响其它条（编排要能按 id 汇总）。
import {AI_SCOPES} from '../core/ai-constants.ts';
import {SCOPE_RANK} from './ai-session-create-command.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
import {
    projectOrchestrationSnapshot, type OrchestrationProjectionInput, type OrchestrationSessionLike,
    type OrchestrationSessionUpdate,
} from './ai-orchestration-projection.ts';

type BoardSnapshot = Pick<OrchestrationProjectionInput, 'orchestrationId' | 'parentSessionId' | 'summary' | 'batches'>;
type ProjectionRuntime = {
    activeId: () => string;
    isBusy: (id: string) => boolean;
    clearMailbox: (id: string) => void;
};

/** 会话对象（值类型暂标 any：会话模型尚未收口到单一类型）。 */
type SessionLike = any;
/** 模型引用 {account, entry}。 */
type ModelRef = {account: any; entry: any};

export type AIOrchestrationSessionsDeps = {
    /** 宿主界面重绘出口（D 类共享端口）：本模块只用 renderSessionList。 */
    ui: AIUiPort;
    sessionList: () => SessionLike[];
    sessionById: (id: string) => SessionLike | null;
    currentSession: () => SessionLike | null;
    /** 读会话的权限档。 */
    scopeOf: (session: SessionLike | null) => string;
    /** 显式 model 的白名单校验（spawn_batch 的候选）；没点名返回 null。 */
    pickModel: (raw: unknown) => ModelRef | null;
    /** 把 ref 串（`账号id|条目id`）解析成 {account, entry}；失效返回 null。 */
    resolveModelRef: (ref: string) => ModelRef | null;
    /** 取会话的 {account, entry}；缺任一项返回 null。 */
    modelRefOf: (session: SessionLike | null) => ModelRef | null;
    /** 会话归属工作区的**归一化 key**（分组归一用）。 */
    workspaceKeyOf: (session: SessionLike | null) => string;
    /** 分组名归一（复用 resolveSessionGroupName）。 */
    resolveGroupName: (value: unknown, existing: string[]) => string;
    /** 建会话并补根（第三参是调用方会话，决定落在哪个仓库）。 */
    createSession: (title: string, opts: any, baseSession: SessionLike | null) => SessionLike;
    /** 登记进会话表。 */
    addSession: (session: SessionLike) => void;
    /** 从会话表移除（按对象身份）。 */
    removeSession: (session: SessionLike) => void;
    /** 落盘会话表。 */
    persist: () => void;
    /** 归一编排信息（session.orchestration 的形状）。 */
    normalizeOrchestration: (value: unknown) => any;
    /** 补懒加载会话的正文；成功返回 true。 */
    loadSession: (session: SessionLike) => Promise<boolean>;
    /** 起一轮（会话级内核）；crossSession 给会话来源标记（编排派发的批次/仲裁会话来源是发起会话）。 */
    startTurn: (session: SessionLike, prompt: string, options: {
        isCancelled: () => boolean;
        crossSession?: {fromSessionId: string; fromSessionTitle: string};
    }) => Promise<any>;
    /** 该会话当前在跑的流（没有则 falsy）。 */
    streamOf: (sessionId: string) => any;
    /** 停掉一个流的生成。 */
    stopGeneration: (stream: any) => void;
};

export function createAIOrchestrationSessions(deps: AIOrchestrationSessionsDeps) {
    const starting = new Map<string, {cancelled: boolean}>();
    /**
     * 建一个编排执行会话。
     *
     * 权限档：显式值必须合法且**不比发起会话宽**；模型：`modelRef`（精确 ref）优先于
     * `model`（白名单关键字）；两者都没给且发起会话在后台时，继承发起会话的模型
     * ——不能用面板当前会话的（那是别人的）。
     */
    async function create(opts?: any) {
        const o = opts || {};
        const callerId = String(o.callerSessionId || '').trim();
        const baseSession = (callerId ? deps.sessionById(callerId) : null) || deps.currentSession();
        const baseScope = deps.scopeOf(baseSession) || 'read';
        const wanted = String(o.scope || baseScope).trim();
        if (!AI_SCOPES.includes(wanted)) throw new Error('非法权限档：' + wanted);
        if ((SCOPE_RANK[wanted] || 0) < (SCOPE_RANK[baseScope] || 0)) {
            throw new Error('编排执行会话不能比发起会话更宽（只能继承或更严）');
        }
        let modelTarget: ModelRef | null = o.modelRef
            ? deps.resolveModelRef(String(o.modelRef))
            : (o.model ? deps.pickModel(o.model) : null);
        if (o.modelRef && !modelTarget) throw new Error('编排指定的模型 ref 已失效：' + o.modelRef);
        // 编排未指定模型且调用方在后台时，继承调用方的模型而不是面板当前会话的模型。
        if (!modelTarget && baseSession && baseSession !== deps.currentSession()) {
            const ref = deps.modelRefOf(baseSession);
            if (ref && ref.account && ref.entry) modelTarget = {account: ref.account, entry: ref.entry};
        }
        // 分组：与新建会话同口径（不排除 baseSession 自己，调用方的分组也进候选）
        const baseKey = deps.workspaceKeyOf(baseSession);
        const existingGroups: string[] = [];
        for (const s of deps.sessionList()) {
            if (!s || !s.group) continue;
            if (deps.workspaceKeyOf(s) !== baseKey) continue;
            if (!existingGroups.includes(s.group)) existingGroups.push(s.group);
        }
        const group = o.group ? deps.resolveGroupName(o.group, existingGroups) : '';
        const session = deps.createSession(String(o.title || '编排批次').slice(0, 60), {
            scope: wanted,
            ...(modelTarget ? {model: modelTarget} : {}),
            group,
        }, baseSession);
        // 编排的归属工作区是硬约束：不能因为父会话被删就回落到面板当前仓库。
        if (o.workspace) session.workspace = String(o.workspace);
        if (o.orchestration) session.orchestration = deps.normalizeOrchestration(o.orchestration);
        session._orchestrationToken = String(o.executionToken || '');
        session._orchestrationDiscardable = true;
        deps.addSession(session);
        deps.persist();
        deps.ui.renderSessionList();
        return {
            id: session.id,
            title: session.title,
            scope: deps.scopeOf(session),
            group: session.group || '',
        };
    }

    /** 把编排信息挂到一个已存在的会话上（执行会话被复用时）。 */
    function attach(sessionId: unknown, info: unknown, executionToken: unknown) {
        const session = deps.sessionById(String(sessionId || ''));
        if (!session) throw new Error('编排执行会话不存在：' + sessionId);
        session.orchestration = deps.normalizeOrchestration(info);
        session._orchestrationToken = String(executionToken || '');
        deps.persist();
        deps.ui.renderSessionList();
        return true;
    }

    /**
     * 起轮前基础设施失败：刚建、尚未起轮的占位会话直接摘掉，避免列表里留垃圾。
     *
     * **只有 `_orchestrationDiscardable` 的会话能摘**——这是善后通道，不是通用删除入口。
     * 查找用 `findIndex`（与 `byId` 在空 id 上的语义不同，别改）；删除走注册表。
     */
    function discard(sessionId: unknown) {
        const id = String(sessionId || '');
        const at = deps.sessionList().findIndex((s) => s && s.id === id);
        if (at < 0) return false;
        const session = deps.sessionList()[at];
        if (!session._orchestrationDiscardable || starting.has(id) || deps.streamOf(id) || session.messages?.length) return false;
        deps.removeSession(session);
        deps.persist();
        deps.ui.renderSessionList();
        return true;
    }

    /** 给编排执行会话起一轮（懒加载会话先补正文，读不出正文不许起轮）。 */
    async function startTurnOn(sessionId: unknown, prompt: unknown) {
        const session = deps.sessionById(String(sessionId || ''));
        if (!session) throw new Error('编排执行会话不存在：' + sessionId);
        if (starting.has(session.id)) return {ok: false, reason: 'busy'};
        const pending = {cancelled: false};
        starting.set(session.id, pending);
        try {
            if (session._stub && !(await deps.loadSession(session))) {
                throw new Error('执行会话正文读取失败：' + (session._loadError || '未知原因'));
            }
            if (pending.cancelled) return {ok: false, reason: 'cancelled'};
            // 来源会话 = 编排发起会话（attach 写入 parentSessionId）：派发批次与仲裁交接都落
            // crossSession 标记，界面画「由…从另一个会话发送」且模型可见来源头；自己发给自己不标。
            const parentId = String((session.orchestration && session.orchestration.parentSessionId) || '').trim();
            const parent = parentId && parentId !== session.id ? deps.sessionById(parentId) : null;
            const crossSession = parentId && parentId !== session.id
                ? {fromSessionId: parentId, fromSessionTitle: String((parent && parent.title) || '')}
                : undefined;
            const options: {isCancelled: () => boolean; crossSession?: {fromSessionId: string; fromSessionTitle: string}} = {
                isCancelled: () => pending.cancelled,
                ...(crossSession ? {crossSession} : {}),
            };
            const result = await deps.startTurn(session, String(prompt || ''), options);
            if (result?.ok !== false) session._orchestrationDiscardable = false;
            return result;
        } finally {
            starting.delete(session.id);
        }
    }

    /**
     * 批量停止：停的是会话当前回合（子代理子树 / 命令进程树由宿主停止接口另接）。
     * **逐条返回结果**，一条失败不影响其它条。
     */
    function stopSessions(sessionIds: unknown) {
        const out: Array<{id: unknown; stopped: boolean}> = [];
        for (const id of (Array.isArray(sessionIds) ? sessionIds : [])) {
            const pending = starting.get(String(id));
            if (pending) pending.cancelled = true;
            const target = deps.streamOf(String(id));
            if (target) {
                try {
                    deps.stopGeneration(target);
                    out.push({id, stopped: true});
                } catch (e) {
                    out.push({id, stopped: false});
                }
            } else {
                out.push({id, stopped: !!pending});
            }
        }
        return out;
    }

    // 投影只更新现存会话，不能添加、替换或删除会话。缺字段与显式清空（null）不同。
    function applyFields(updates: OrchestrationSessionUpdate[]) {
        if (!updates.length) return;
        const sessions: OrchestrationSessionLike[] = deps.sessionList();
        const byId = new Map(sessions.map((s) => [s && s.id, s]));
        for (const update of updates) {
            const session = byId.get(update.sessionId);
            if (!session) continue;
            if (Object.hasOwn(update, 'summary')) session._orchestrationSummary = update.summary;
            if (Object.hasOwn(update, 'order') && session.orchestration) session.orchestration.order = update.order;
            if (Object.hasOwn(update, 'batchStatus')) session._orchestrationBatchStatus = update.batchStatus;
        }
    }

    function archiveSuperseded(ids: string[], runtime: ProjectionRuntime) {
        if (!ids.length) return;
        const now = Date.now();
        for (const id of ids) {
            const session: OrchestrationSessionLike = deps.sessionById(id);
            if (!session) continue;
            session.archivedAt = now;
            session._orchestrationSuperseded = true;
            // 忽略原因：清信箱是尽力而为的收尾；已归档的会话不会再派发。
            try { runtime.clearMailbox(id); } catch {}
        }
    }

    // 看板是真源。摘要和批次状态只在内存中投影；仅确有归档才持久化。
    function applySnapshot(snapshot: BoardSnapshot, runtime: ProjectionRuntime): boolean {
        const result = projectOrchestrationSnapshot({
            ...snapshot, sessions: deps.sessionList(), activeSessionId: runtime.activeId(), isBusy: runtime.isBusy,
        });
        applyFields(result.updates);
        archiveSuperseded(result.archives, runtime);
        if (result.archivedAny) deps.persist();
        if (result.touched) deps.ui.renderSessionList();
        return result.touched;
    }

    return {create, attach, discard, startTurnOn, stopSessions, applySnapshot};
}
