// 归档侧车（.archive.jsonl）的分页读取（B45）。
//
// 侧车按页读回（默认 100 条/页），「更多」按钮就地追加。原先这段在 ai-panel.js 闭包里，
// 状态是一张 Map + 一次 await，两个入口同时点同一会话时，第二个调用会在 `loading` 为真时
// **立刻拿到 `{loading:true, messages:[]}`**——调用方据此算「还剩 N 条」，于是按钮看起来
// 没反应（实际是拿到了一份空快照）。现在同一页的调用共享在途 Promise。
//
// 状态随逻辑搬到模块：panel 只留 ensure / stateOf / drop 三个出口。

export type AIArchivePagesDeps = {
    /** 单页读取（会话 id、起始偏移、页大小）→ {messages, total}。 */
    readPage: (sessionId: string, offset: number, limit: number) => Promise<any>;
    pageSize: number;
    /** 后端是否提供归档读取能力（没有就整块不工作，连占位都不建）。 */
    canRead: () => boolean;
    sessions: {isOpen: () => boolean; currentId: () => string};
    ui: {renderMessages: (keepScroll?: boolean) => void};
};

export type AIArchivePageState = {
    messages: any[];
    total: number;
    loading: boolean;
    error?: string;
    /** 在途读取：同一页的并发调用共享它，避免第二个调用拿到空快照。 */
    pending?: Promise<AIArchivePageState> | null;
};

export type AIArchivePages = {
    ensure: (session: any, options?: {quiet?: boolean}) => Promise<AIArchivePageState | null>;
    /**
     * 打开会话时把侧车里的压缩前原文**整段**读回（不是只读一页）：
     * 归档原文要像普通消息一样铺在对话流里，不能停在「点击展开 / 再点更多」的占位态。
     */
    fillAll: (session: any) => Promise<AIArchivePageState | null>;
    stateOf: (sessionId: string) => AIArchivePageState | undefined;
    drop: (sessionId: string) => void;
};

/** 自动回放的页数上限：异常后端（total 永远比实际多）不许把界面拖进死循环。 */
const AUTO_FILL_MAX_PAGES = 50;

export function createAIArchivePages(deps: AIArchivePagesDeps): AIArchivePages {
    const pages = new Map<string, AIArchivePageState>();
    /** 每会话在途的「读满」任务：渲染可能被反复触发，不能并发跑多轮。 */
    const fills = new Map<string, Promise<AIArchivePageState | null>>();
    /**
     * 每会话「已自动回放到多少条」= 自动回放的防抖记录。
     * 消息流每次重绘都会问一次 fillAll，读满 / 后端不再给更多 / 读失败之后必须能立刻返回，
     * 否则一次失败的侧车会让每次重绘都再打一次失败请求。侧车增长（再次压缩）时 declared 变大，自动重跑。
     */
    const autoFilled = new Map<string, number>();

    function paintIfVisible(sessionId: string): void {
        if (deps.sessions.isOpen() && deps.sessions.currentId() === sessionId) deps.ui.renderMessages(true);
    }

    function ensure(session: any, options?: {quiet?: boolean}): Promise<AIArchivePageState | null> {
        if (!session || !deps.canRead()) return Promise.resolve(null);
        const key = session.id;
        let state = pages.get(key);
        // 同一页正在读：共享在途 Promise（原先直接返回空快照，调用方会以为「一条都没有」）
        if (state && state.loading && state.pending) return state.pending;
        // 上次读取失败（error 非空）时即使「条数已够」也要重试：否则一次瞬时失败就把这一页钉死
        if (state && !state.error && !state.loading && state.messages.length >= state.total) return Promise.resolve(state);
        if (!state) {
            state = {messages: [], total: Math.max(0, Number(session._archiveSidecarTotal) || 0), loading: false, pending: null};
            pages.set(key, state);
        }
        const target = state;
        target.loading = true;
        const task = (async () => {
            try {
                const page = await deps.readPage(key, target.messages.length, deps.pageSize);
                target.messages = target.messages.concat((page && page.messages) || []);
                target.total = Math.max(target.messages.length, Math.max(0, Number(page && page.total) || 0));
                target.error = '';
            } catch (e: any) {
                target.error = String((e && e.message) || e);
            } finally {
                target.loading = false;
                target.pending = null;
            }
            // 只在「这条会话正显示」时重绘；后台会话等切回来按状态恢复。
            // quiet 是 fillAll 的逐页请求：中间页不重绘，由 fillAll 读完统一次。
            if (!(options && options.quiet)) paintIfVisible(key);
            return target;
        })();
        target.pending = task;
        return task;
    }

    function fillAll(session: any): Promise<AIArchivePageState | null> {
        if (!session || !deps.canRead()) return Promise.resolve(null);
        const key = session.id;
        const declared = Math.max(0, Number(session._archiveSidecarTotal) || 0);
        const auto = autoFilled.get(key);
        if (auto !== undefined && declared <= auto) return Promise.resolve(pages.get(key) || null);
        const inflight = fills.get(key);
        if (inflight) return inflight;
        const task = (async () => {
            let state: AIArchivePageState | null = null;
            let grew = false;
            for (let i = 0; i < AUTO_FILL_MAX_PAGES; i++) {
                const before = state ? state.messages.length : 0;
                state = await ensure(session, {quiet: true});
                if (!state) return null;
                if (state.error) break;
                if (state.messages.length > before) grew = true;
                if (state.messages.length >= state.total) break;
                // 后端没吐出更多（total 虚高 / 旧后端）就停，避免空转
                if (state.messages.length <= before) break;
            }
            // 读满、放弃（total 虚高）或读失败都记一笔：自动回放不再反复触发，手动「读取更多」仍可重试
            autoFilled.set(key, Math.max(declared, state ? state.total : declared));
            if (grew) paintIfVisible(key);
            return state;
        })().finally(() => { fills.delete(key); });
        fills.set(key, task);
        return task;
    }

    return {
        ensure,
        fillAll,
        stateOf: (sessionId) => pages.get(sessionId),
        drop: (sessionId) => { pages.delete(sessionId); fills.delete(sessionId); autoFilled.delete(sessionId); },
    };
}
