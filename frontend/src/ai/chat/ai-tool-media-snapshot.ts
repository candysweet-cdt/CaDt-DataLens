// 工具媒体的两个面：批次末落盘队列（pendingToolImages）+ 守卫的执行前后指纹采集。
//
// 队列：工具执行期间产生的图片消息（read_image / generate_image review / 桌面截图）不立即 push——
// 直接插进去会落在 assistant(tool_calls) 与后续 tool 结果之间，OpenAI 侧会以「must be followed by
// tool messages」拒收整轮请求。统一排到工具批次结束，由 flush 在轮边界连同新 assistant 的
// renderMessages 一起挂上并落盘。
//
// 采集：截图类工具（browser_screenshot / app_control screenshot / read_image / read_video）的真实
// 结果是挂到会话上的图片/视频，返回文本恒为一句固定文案；浏览器动作类（click / type / press_key /
// navigate…）的真实效果在页面上，返回文本同样恒定。守卫只看文本签名，就会把「连截三次」
// 「连按回车确认」判成同结果重复调用。executeToolInner 执行前记基线、执行后取增量交给
// recordCall 混进签名：图/页面变了 → 签名不同 → 放行；真原地打转 → 签名相同 → 照常拦。
//
// 两条落点都要覆盖：browser_screenshot / app_control 直接 push 会话消息，read_image 等走队列。
// 采集只读不消费，flush 照常进行；取不到会话返回空数组、页面状态查不到返回 null（守卫按无指纹
// 处理，签名回到旧口径）。采集失败绝不抛错——采集是旁路，不能反过来弄坏工具执行。

export type AIToolMediaDeps = {
    /** 队列落盘（flush 之后调用，宿主是 persistSessions）。 */
    persist: () => void;
    /** 按标签取浏览器状态（{title, url}）：宿主转 backend.BrowserState，不支持时返回 null。 */
    browserState: (tabId: any) => any;
};

/** 执行前基线：会话 + 消息数 + 队列长度（WeakMap 拿不到枚举，只能按长度取增量）。 */
export type AIToolMediaBaseline = {session: any; msgBase: number; queueBase: number};

export type AIToolMedia = {
    /** 排队一条图片消息（批次末 flush 才落盘）。 */
    queue: (session: any, message: any) => void;
    /** 把队列挂到会话消息上并落盘，返回挂上的条数。 */
    flush: (session: any) => number;
    /** 执行前取基线。 */
    begin: (session: any) => AIToolMediaBaseline;
    /** 执行后取 [本次新附加的媒体, 页面状态]，供 recordCall 用展开语法消费。 */
    attach: (toolName: any, base: AIToolMediaBaseline) => Promise<[any[], any]>;
};

export function createAIToolMedia(deps: AIToolMediaDeps): AIToolMedia {
    const pending = new WeakMap(); // session -> [message]

    function queue(session: any, message: any): void {
        if (!session || !message) return;
        const list = pending.get(session);
        if (list) list.push(message);
        else pending.set(session, [message]);
    }

    function flush(session: any): number {
        const list = session && pending.get(session);
        if (!list || !list.length) return 0;
        pending.delete(session);
        for (const message of list) session.messages.push(message);
        deps.persist();
        return list.length;
    }

    function begin(session: any): AIToolMediaBaseline {
        const messages = session && Array.isArray(session.messages) ? session.messages : [];
        const queued = (session && pending.get(session)) || [];
        return {session, msgBase: messages.length, queueBase: Array.isArray(queued) ? queued.length : 0};
    }

    function snapshotAttachedMedia(base: AIToolMediaBaseline): any[] {
        const out: any[] = [];
        const session = base && base.session;
        if (!session) return out;
        const queued = pending.get(session);
        if (Array.isArray(queued)) {
            for (let i = Math.max(0, base.queueBase); i < queued.length; i += 1) out.push(queued[i]);
        }
        const messages = Array.isArray(session.messages) ? session.messages : [];
        for (let i = Math.max(0, base.msgBase); i < messages.length; i += 1) out.push(messages[i]);
        return out;
    }

    // 隐藏只读实例与可见标签没有关联，绝不把用户当前页面拼到隐藏读取的回执中。
    async function snapshotPageState(toolName: any, session: any): Promise<any> {
        const tool = String(toolName || '');
        if (!tool.startsWith('browser_')) return null;
        const tabId = session && session.browserTabId;
        if (!tabId) return null;
        try {
            const st = await deps.browserState(tabId);
            return st && typeof st === 'object' ? {title: st.title || '', url: st.url || ''} : null;
        } catch {
            // 状态查不到就按无指纹记账，工具结果本身不受影响
            return null;
        }
    }

    async function attach(toolName: any, base: AIToolMediaBaseline): Promise<[any[], any]> {
        if (toolName === 'hidden_browser_read') return [[], null];
        return [snapshotAttachedMedia(base), await snapshotPageState(toolName, base && base.session)];
    }

    return {queue, flush, begin, attach};
}
