// CLI 无头会话：临时创建、起轮与失败清理。续跑和分叉仍由目标解析器负责。
// 只允许清理尚未起轮、没有消息的占位会话。
import {AI_SCOPES} from '../core/ai-constants.ts';
import {SCOPE_RANK} from './ai-session-create-command.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';

/** 会话对象（值类型暂标 any：会话模型尚未收口到单一类型）。 */
type SessionLike = any;
/** 模型引用 {account, entry}。 */
type ModelRef = {account: any; entry: any};

export type AIExecutionSessionsDeps = {
    /** 宿主界面重绘出口（D 类共享端口）：本模块只用 renderSessionList。 */
    ui: AIUiPort;
    sessionList: () => SessionLike[];
    sessionById: (id: string) => SessionLike | null;
    currentSession: () => SessionLike | null;
    /** 读会话的权限档。 */
    scopeOf: (session: SessionLike | null) => string;
    /** 显式 model 的白名单校验；没点名返回 null。 */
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
    /** 补懒加载会话的正文；成功返回 true。 */
    loadSession: (session: SessionLike) => Promise<boolean>;
    /** 启动会话回合。 */
    startTurn: (session: SessionLike, prompt: string) => Promise<any>;
    /** 该会话当前在跑的流（没有则 falsy）。 */
    streamOf: (sessionId: string) => any;
};

export function createAIExecutionSessions(deps: AIExecutionSessionsDeps) {
    const starting = new Set<string>();
    /**
     * 建一个无头执行会话。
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
            throw new Error('无头执行会话不能比发起会话更宽（只能继承或更严）');
        }
        let modelTarget: ModelRef | null = o.modelRef
            ? deps.resolveModelRef(String(o.modelRef))
            : (o.model ? deps.pickModel(o.model) : null);
        if (o.modelRef && !modelTarget) throw new Error('无头指定的模型 ref 已失效：' + o.modelRef);
        // 无头未指定模型且调用方在后台时，继承调用方的模型而不是面板当前会话的模型。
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
        const session = deps.createSession(String(o.title || '无头会话').slice(0, 60), {
            scope: wanted,
            ...(modelTarget ? {model: modelTarget} : {}),
            group,
        }, baseSession);
        // 无头的归属工作区是硬约束：不能因为父会话被删就回落到面板当前仓库。
        if (o.workspace) session.workspace = String(o.workspace);
        session._executionDiscardable = true;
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

    /**
     * 起轮前基础设施失败：刚建、尚未起轮的占位会话直接摘掉，避免列表里留垃圾。
     *
     * **只有 `_executionDiscardable` 的会话能摘**——这是善后通道，不是通用删除入口。
     * 查找用 `findIndex`（与 `byId` 在空 id 上的语义不同，别改）；删除走注册表。
     */
    function discard(sessionId: unknown) {
        const id = String(sessionId || '');
        const at = deps.sessionList().findIndex((s) => s && s.id === id);
        if (at < 0) return false;
        const session = deps.sessionList()[at];
        if (!session._executionDiscardable || starting.has(id) || deps.streamOf(id) || session.messages?.length) return false;
        deps.removeSession(session);
        deps.persist();
        deps.ui.renderSessionList();
        return true;
    }

    /** 给无头执行会话起一轮（懒加载会话先补正文，读不出正文不许起轮）。 */
    async function startTurnOn(sessionId: unknown, prompt: unknown) {
        const session = deps.sessionById(String(sessionId || ''));
        if (!session) throw new Error('无头执行会话不存在：' + sessionId);
        if (starting.has(session.id)) return {ok: false, reason: 'busy'};
        starting.add(session.id);
        try {
            if (session._stub && !(await deps.loadSession(session))) {
                throw new Error('执行会话正文读取失败：' + (session._loadError || '未知原因'));
            }
            const result = await deps.startTurn(session, String(prompt || ''));
            if (result?.ok !== false) session._executionDiscardable = false;
            return result;
        } finally {
            starting.delete(session.id);
        }
    }

    return {create, discard, startTurnOn};
}
