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
    ensure: (session: any) => Promise<AIArchivePageState | null>;
    stateOf: (sessionId: string) => AIArchivePageState | undefined;
    drop: (sessionId: string) => void;
};

export function createAIArchivePages(deps: AIArchivePagesDeps): AIArchivePages {
    const pages = new Map<string, AIArchivePageState>();

    function ensure(session: any): Promise<AIArchivePageState | null> {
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
            // 只在「这条会话正显示」时重绘；后台会话等切回来按状态恢复
            if (deps.sessions.isOpen() && deps.sessions.currentId() === session.id) deps.ui.renderMessages(true);
            return target;
        })();
        target.pending = task;
        return task;
    }

    return {ensure, stateOf: (sessionId) => pages.get(sessionId), drop: (sessionId) => { pages.delete(sessionId); }};
}
