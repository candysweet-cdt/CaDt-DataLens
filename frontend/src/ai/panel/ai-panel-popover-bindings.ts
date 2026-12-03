// ai-panel-popover-bindings.ts：统计 / 上下文 / 额度弹层与两个 document 级监听的绑定。
//
// 2026-12-03 架构评估提交 12 第 2 组（原 ai-panel.js 的 bindPanelInteractions 后段，9 条 + 2 个监听）。
//
// **这两个 document 级监听为什么还在面板内自管、没进 overlay-stack**（写在这里免得下次被
// 当成"漏改"）：
//   · 用量 / 上下文 / 变更弹层活在**面板自己的层叠上下文**里（面板可能是停靠侧栏或悬浮窗，
//     不是页面级浮层）。走全局档位反而会盖过面板内的对话框。
//   · 三个弹层共用一个 document `pointerdown`：按「当前开着哪个」判断，收起逻辑集中一次，
//     而不是每开一次挂一个监听（后者会随开关次数累积）。
//   · Esc 那一处只在**弹层栈空/让路**时才会到达（栈消费时会 stopImmediatePropagation），
//     所以它只负责收这几个不进栈的小浮层——真正的 Esc 层序仍由 overlay-stack 决定。
//
// 两条逐字保留的语义：
//   ① 额度胶囊：无缓存（或上次报错）时点一下触发查询并**把事件对象传进去**——查询函数会在
//      await 之前同步捕获 `currentTarget` 当锚点；有缓存才直接出详情弹层。
//   ② 统计 / 上下文按钮都要 `stopPropagation()`：否则同一次点击会先冒到面板，被外点关闭逻辑
//      当成"点在弹层外"立刻收起（点开即关）。
export type AIPanelPopoverBindingsDeps = {
    /** 面板 DOM 引用表（statsSessionBtn / statsTokenBtn / ctxBtn / quotaPill / changesPop / …）。 */
    el: any;
    /** 文档对象（测试注入；默认 globalThis.document）。 */
    document: any;
    currentSession: () => any;
    /** 会话模型引用（取绑定账号）。 */
    sessionModelRef: (session: any) => any;
    quota: {
        peek: (profileId: string) => any;
        query: (profile: any, event: any) => void;
        show: (profile: any, snapshot: any, anchor: any) => void;
    };
    /** 统计弹层（会话 / 令牌两档共用一个开关）。 */
    statsPop: {
        toggle: (kind: string) => void;
        elementOf: (kind: string) => any;
        hideAll: () => void;
        openKind: () => string;
    };
    /** 上下文弹层。 */
    ctxPop: {toggle: () => void; hide: () => void};
    changesPop: {show: () => void; hide: () => void};
    closeDialog: () => void;
    startCompact: () => void;
};

export type AIPanelPopoverBindings = { bind: () => void };

export function createAIPanelPopoverBindings(deps: AIPanelPopoverBindingsDeps): AIPanelPopoverBindings {
    function bind(): void {
        const el = deps.el;
        const doc = deps.document;

        if (el.statsSessionBtn) el.statsSessionBtn.addEventListener('click', (e: any) => {
            e.stopPropagation();
            deps.statsPop.toggle('session');
        });
        if (el.statsTokenBtn) el.statsTokenBtn.addEventListener('click', (e: any) => {
            e.stopPropagation();
            deps.statsPop.toggle('token');
        });
        if (el.ctxBtn) el.ctxBtn.addEventListener('click', (e: any) => {
            e.stopPropagation();
            deps.ctxPop.toggle();
        });
        // 额度胶囊：取当前会话绑定账号；无缓存点一次触发查询，有缓存直接出详情弹层。
        if (el.quotaPill) el.quotaPill.addEventListener('click', (e: any) => {
            e.stopPropagation();
            const session = deps.currentSession();
            const profile = session ? deps.sessionModelRef(session).profile : null;
            if (!profile) return;
            const snapshot = deps.quota.peek(profile.id);
            if (!snapshot || snapshot.state === 'error' || !(snapshot.items || []).length) {
                // 传事件对象，queryUsageForAccount 会在 await 前同步捕获 currentTarget 作锚点
                void deps.quota.query(profile, e);
            } else {
                deps.quota.show(profile, snapshot, el.quotaPill);
            }
        });
        if (el.ctxPopCompact) el.ctxPopCompact.addEventListener('click', () => {
            deps.ctxPop.hide();
            deps.startCompact();
        });
        if (el.dialogClose) el.dialogClose.addEventListener('click', () => deps.closeDialog());
        if (el.changesBtn) {
            el.changesBtn.addEventListener('click', (e: any) => {
                e.stopPropagation();
                if (el.changesPop && el.changesPop.classList.contains('hidden')) deps.changesPop.show();
                else deps.changesPop.hide();
            });
        }

        // ---- 外点关闭这三个面板内浮层（共用一次监听，见文件头说明） ----
        doc.addEventListener('pointerdown', (e: any) => {
            const popKind = deps.statsPop.openKind();
            if (popKind) {
                const pop = deps.statsPop.elementOf(popKind);
                const inPop = pop && pop.contains(e.target);
                const onTrigger = e.target.closest('#ai-ctx-btn') || e.target.closest('#ai-stats-session') || e.target.closest('#ai-stats-token');
                if (!inPop && !onTrigger) deps.statsPop.hideAll();
            }
            if (!el.changesPop || el.changesPop.classList.contains('hidden')) return;
            if (e.target.closest('#ai-changes') || e.target.closest('#ai-changes-pop')) return;
            deps.changesPop.hide();
        });
        doc.addEventListener('keydown', (e: any) => {
            // AI 弹窗本体已进全局弹层栈（core/overlay-stack.js），Esc 由栈按层序退——
            // 栈消费时会 stopImmediatePropagation，这里的监听只在栈空/让路时到达，
            // 因此只负责收面板内自管的小浮层（ctx/changes pop 不进栈：它们活在面板
            // 层叠上下文里，走全局档位反而会盖过面板内的对话框）。
            if (e.key === 'Escape') {
                deps.ctxPop.hide();
                deps.changesPop.hide();
            }
        });
    }

    return {bind};
}
