// ai-panel-chip-bindings.ts：面板头部一排气片 / 图标按钮的点击绑定。
//
// 架构评估提交 12 第 2 组（原 ai-panel.js 的 bindPanelInteractions 中段，12 条）。
// 与第 1 组（chrome）分开的理由一样：`bindPanelInteractions` 是四十来条独立绑定的清单，
// 整块搬会造出一个四十多键、却没有名字能概括的 deps。这里只收「头顶那排气片」：
// 放大镜 / 更多 / 附件 / 权限 / 桌面控制（两处入口）/ 计划模式 / 模型 / 上下文压缩 /
// 上下文横幅关闭 / 取消归档 / 会话列表菜单。
//
// 两条逐字保留的语义：
//   ① 会话搜索框早已删除，搜索入口只有头部放大镜——它先 `ensureOpen()` 再交给宿主开全局
//      搜索（宿主注入的 `onHeadSearch` 可能不存在，必须 typeof 判过再调）；
//   ② 取消归档只在「当前会话确实处于归档态」时才动，避免在非归档会话上误触发一次落盘。
//
// 被搬的几个宿主函数都是无参函数（`function showMoreMenu() {…}`），所以「直接传引用」与
// 「箭头包一层」等价；本模块统一包一层，避免将来给它们加参数时行为悄悄改变。

export type AIPanelChipBindingsDeps = {
    /** 面板 DOM 引用表（headSearch / moreBtn / attachBtn / permission / chipDesktop / …）。 */
    el: any;
    /** 会话列表「⋯」按钮（独立节点，不在 el 表里）。 */
    sessionMoreBtn?: any;
    ensureOpen: () => void;
    /** 宿主注入的全局搜索入口（开搜索并只勾「AI 会话」分类）；未注入时不调用。 */
    onHeadSearch?: () => void;
    showMoreMenu: () => void;
    showAttachMenu: () => void;
    /** 输入区展开编辑入口（右上角 ↙↗，未注入时按钮恒隐藏由 composer 控制）。 */
    openExpandEditor?: () => void;
    showPermissionMenu: () => void;
    /** 桌面控制入口：标题胶囊看本次操作（openTab），跑马灯立即收回（toggle）。悬浮窗没有内容区时缺 openTab。 */
    desktopEntry: {toggle: () => void; openTab?: () => void};
    togglePlanMode: () => void;
    showModelPicker: () => void;
    showSessionListMenu: () => void;
    startCompact: () => void;
    dismissCtxBanner: () => void;
    currentSession: () => any;
    archiveSession: (session: any, archived: boolean) => void;
};

export type AIPanelChipBindings = { bind: () => void };

export function createAIPanelChipBindings(deps: AIPanelChipBindingsDeps): AIPanelChipBindings {
    function bind(): void {
        const el = deps.el;
        if (deps.sessionMoreBtn) deps.sessionMoreBtn.addEventListener('click', () => deps.showSessionListMenu());
        // 会话搜索框已删：搜索入口在头部放大镜（开全局搜索并只勾选「AI 会话」分类）
        if (el.headSearch) el.headSearch.addEventListener('click', () => {
            deps.ensureOpen();
            if (typeof deps.onHeadSearch === 'function') deps.onHeadSearch();
        });
        if (el.moreBtn) el.moreBtn.addEventListener('click', () => deps.showMoreMenu());
        if (el.attachBtn) el.attachBtn.addEventListener('click', () => deps.showAttachMenu());
        if (el.expandBtn && typeof deps.openExpandEditor === 'function') {
            // mousedown 先拦住，免得点按钮时 textarea 失焦（blur 会收起斜杠补全）
            el.expandBtn.addEventListener('mousedown', (e: Event) => e.preventDefault());
            el.expandBtn.addEventListener('click', () => deps.openExpandEditor!());
        }
        if (el.permission) el.permission.addEventListener('click', () => deps.showPermissionMenu());
        // 桌面控制有两个入口：标题胶囊打开「桌面控制」标签页（看本次操作），
        // 输入区上方的跑马灯保持「点此立即收回」的应急停止语义。
        if (el.chipDesktop) el.chipDesktop.addEventListener('click', () => {
            const entry = deps.desktopEntry;
            if (entry && typeof entry.openTab === 'function') entry.openTab();
            else if (entry) entry.toggle();
        });
        if (el.desktopMarquee) el.desktopMarquee.addEventListener('click', () => deps.desktopEntry.toggle());
        if (el.plan) el.plan.addEventListener('click', () => deps.togglePlanMode());
        if (el.modelChip) el.modelChip.addEventListener('click', () => deps.showModelPicker());
        // 这里原有 promptsBtn / memoryBtn / skillsBtn 三行绑定：对应的 #ai-prompts-btn 等元素
        // 与 showPromptDialog / showMemoryDialog / showSkillsDialog 三个函数**都不存在**，
        // `if (el.xxx)` 恒假，从未执行。相关入口早已收进设置页。已删除。
        if (el.ctxCompact) el.ctxCompact.addEventListener('click', () => deps.startCompact());
        if (el.ctxBannerClose) el.ctxBannerClose.addEventListener('click', () => deps.dismissCtxBanner());
        if (el.unarchiveBtn) el.unarchiveBtn.addEventListener('click', () => {
            const session = deps.currentSession();
            if (session && session.archivedAt) deps.archiveSession(session, false);
        });
    }

    return {bind};
}
