// editor/editor-collapse.ts：编辑区收起 / 展开（把内容区位置让给 AI 助手）。
//
// 从 main.js 搬出（2026-12 P2）。这里是一个完整的**状态簇**：三个状态只被本节函数
// 读写，外部一律经 api 调用——按 arch-policy.mjs 的判据，这类「状态 + 行为」一起走的
// 整域搬迁是零风险的（对照：ai-group-runtime 的状态被 9 个分节共享，就不能这么搬）。
//
// 三条语义（改之前先读）：
//   1. 收起有**两个原因**（手动点收起条 / AI 工作时自动让位），必须分开记账——
//      AI 回合结束时只还原「自己收起的」，绝不把用户刻意收起的编辑区顶开（反之亦然）。
//   2. 自动让位有**粘性位**：用户手动展开过之后，当前这次让位过程内不再自动收起
//      （不跟用户抢）。回合开始与切会话都会清零——它不是固定锁。
//   3. 会话态不持久化：AI 面板是惰性初始化，重启后未打开则自然回到展开态。
export type EditorCollapseDeps = {
    /** 确保 AI 面板已创建并返回（惰性初始化，幂等）。 */
    ensurePanel: () => any;
    /** 只读当前面板，不初始化。 */
    getPanel: () => any;
    flash: (message: string, isError?: boolean) => void;
    /** 编辑区收起条的 DOM。 */
    strip: () => HTMLElement | null;
    /** 展开瞬间重量标签条 spacer。 */
    refreshTabStripSpacers: () => void;
    updateAiWidthWidget: () => void;
    /** 当前编辑器实例（resize 用）。 */
    getEditor: () => any;
    /** 打开中的文档（判断有没有未保存改动）。 */
    getDocs: () => any[];
    /** 终端是否打开 + 适配当前终端（收起改变内容区高度）。 */
    isTerminalOpen: () => boolean;
    fitActiveTerm: () => void;
    settings: () => any;
    /**
     * 两个纯判定函数由组合根注入（editor 是 tier 2、ai 是 tier 3，不能反向 import）。
     * 判定逻辑本身在 ai/chat/ai-auto-collapse.ts，只收数据、不碰 DOM。
     */
    decideAutoCollapse: (input: any) => string;
    shouldExpandEditorOnTab: (input: any) => boolean;
};

export function createEditorCollapse(deps: EditorCollapseDeps) {
    let editorCollapseReason = ''; // '' 展开 | 'manual' 用户收起 | 'auto' AI 让位
    // 自动让位的粘性位：用户手动展开过之后，**当前这次让位过程**内不再自动收起（不跟用户抢）。
    // 回合开始与切会话都会清零——它不是固定锁，只保护「用户刚表达过要看的这一刻」。
    // 「始终不要自动收起」是开关 settings.aiAutoCollapseEditor 的事。
    let autoCollapseSuppressed = false;
    let autoCollapseSessionId = '';

    function isEditorCollapsed() {
        return !!editorCollapseReason;
    }

    function setEditorCollapsed(next: boolean, reason?: string) {
        const target = !!next;
        const was = !!editorCollapseReason;
        if (target) {
            let panel = deps.getPanel();
            if (!panel) panel = deps.ensurePanel();
            if (!panel) { deps.flash('AI 面板不可用', true); return; }
            if (panel.isOpen && !panel.isOpen()) panel.open(true);
            editorCollapseReason = reason === 'auto' ? 'auto' : 'manual';
        } else {
            editorCollapseReason = '';
        }
        const topRow = document.getElementById('top-row');
        if (topRow) topRow.classList.toggle('ai-editor-collapsed', target);
        // 状态栏是 top-row 的兄弟节点（同在 #body-col 下），收起态要隐藏文件/标签信息
        // 必须把标记也挂到它自己身上，见 app.css 的 #statusbar.editor-collapsed 规则。
        const statusbar = document.getElementById('statusbar');
        if (statusbar) statusbar.classList.toggle('editor-collapsed', target);
        // 展开瞬间（收起→展开的真实过渡）重量标签条 spacer 并按需补发激活标签定位：
        // 收起期间 #main-pane display:none，期间打开文件 / 重建标签条（AI 面板点文件链接）
        // 量不到右侧工具区宽度，spacer 被记成 0，展开后末尾标签被工具区盖住滚不出来。
        // 收起方向不用管——hidden 态里量了也是 0，保持展开前的旧值即可。
        if (!target && was) deps.refreshTabStripSpacers();
        const strip = deps.strip();
        if (strip) {
            strip.setAttribute('aria-pressed', String(target));
            strip.classList.toggle('active', target);
            strip.dataset.tip = target ? '展开编辑区' : '收起编辑区（标签页保留，位置让给 AI 助手）';
        }
        deps.updateAiWidthWidget();
        const editor = deps.getEditor();
        if (editor && editor.resize) {
            try { editor.resize(); } catch (e) {}
        }
        try { if (deps.isTerminalOpen()) deps.fitActiveTerm(); } catch (e) {}
    }

    // 收起条 / 视图菜单共用的手动开合：手动展开一律记「别再自动收我」。
    function toggleEditorCollapsed() {
        if (isEditorCollapsed()) {
            autoCollapseSuppressed = true;
            setEditorCollapsed(false, 'manual');
        } else {
            setEditorCollapsed(true, 'manual');
        }
    }

    // 内容区出现内容就解开收起态：文件、浏览器、子代理详情、后台终端……全部经
    // activateDoc → updateDocChrome 收敛到这一条路。
    // 只在「停靠分屏 + 开关打开」时展开（settings.editorExpandOnNewTab，默认开）：
    // 全屏盖住内容区、悬浮是另一个窗口，展开都看不见，没必要动布局。
    // 这里不置粘性位：下一个回合 AI 仍然可以再次让位。
    function revealEditorForContent() {
        const panel = deps.getPanel();
        const expand = deps.shouldExpandEditorOnTab({
            enabled: deps.settings().editorExpandOnNewTab !== false,
            collapsed: !!editorCollapseReason,
            mode: (panel && panel.getMode) ? panel.getMode() : 'dock',
        });
        if (expand) setEditorCollapsed(false);
    }

    // AI 回合驱动自动让位：回合开始收一次、结束还原一次。attachStream / detachStream 是
    // 按会话整轮触发（含中间多步工具调用），所以不会随流式每帧闪。
    // 判定本身在 ai/chat/ai-auto-collapse.ts（纯函数、可测），这里只做 DOM 动作。
    function applyAutoCollapse(running: boolean, sessionId: string, isCurrent: boolean) {
        // 会话归属变了 = 换了会话看：清粘性位（用户的展开意图只对本会话有效）
        if (sessionId && sessionId !== autoCollapseSessionId) {
            autoCollapseSessionId = sessionId;
            autoCollapseSuppressed = false;
        }
        // 新回合 = 重新给「自动让位」一次机会。粘性位只保护本次让位过程，
        // 不是永久锁——想长期不收请关掉 settings.aiAutoCollapseEditor。
        if (running) autoCollapseSuppressed = false;
        const panel = deps.getPanel();
        const action = deps.decideAutoCollapse({
            enabled: deps.settings().aiAutoCollapseEditor === true,
            isCurrent,
            running,
            collapseReason: editorCollapseReason,
            suppressed: autoCollapseSuppressed,
            mode: (panel && panel.getMode) ? panel.getMode() : 'dock',
            panelOpen: !!(panel && panel.isOpen && panel.isOpen()),
            hasDirtyDoc: deps.getDocs().some((doc: any) => doc && doc.dirty),
        });
        if (action === 'collapse') setEditorCollapsed(true, 'auto');
        else if (action === 'expand') setEditorCollapsed(false);
    }

    /**
     * 挂载「AI 面板一关就把编辑区还原」的兜底观察器。
     * 由组合根在 DOM 就绪后调用一次（原先是 main.js 的模块级 MutationObserver）。
     */
    function start() {
        const strip = deps.strip();
        if (!strip) return;
        const panelEl = document.getElementById('ai-panel');
        if (!panelEl) return;
        new MutationObserver(() => {
            if (editorCollapseReason && panelEl.classList.contains('hidden')) setEditorCollapsed(false);
        }).observe(panelEl, {attributes: true, attributeFilter: ['class']});
    }

    return {
        applyAutoCollapse,
        isEditorCollapsed,
        revealEditorForContent,
        setEditorCollapsed,
        start,
        toggleEditorCollapsed,
        /** 当前收起原因（''=展开 / manual / auto），只读。 */
        get editorCollapseReason() { return editorCollapseReason; },
    };
}
