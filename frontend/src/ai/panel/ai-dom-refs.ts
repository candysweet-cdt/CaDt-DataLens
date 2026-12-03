// ai-dom-refs.ts：AI 面板的 DOM 引用表（94 个 `querySelector` 结果 + panel 本身）。
//
// 2026-12-03 从 ai-panel.js:684-779 搬出（96 行）。搬它的理由不是「减行数」（只有 96 行），
// 而是让「面板认哪些 DOM 节点」有一处可读的单一清单：
//   · 原来这 94 行埋在 1.5 万行文件的第 684 行，改一个 id 要翻到文件顶部；
//   · 现在键名与选择器集中在此，`ai-dom-refs.test.mjs` 直接解析它做守卫。
//
// **引用点一处未改**：宿主仍是 `el.input` / `el.messages`……405 处引用保持原样，
// 因为服务化的是「这个对象怎么构造」，不是「怎么读」。所以改动的风险只有一条：
// **键名必须与搬出前完全一致**——漏一个就是那处读取变 undefined（不报错、静默失效）。
// 这条由两层守：typecheck 管本文件，`ai-dom-refs.test.mjs` 管「宿主引用的每个键这里都有」。
//
// 为什么这些查询不在构造期判空：面板 DOM 由 index.html 静态提供，缺节点是「模板改坏了」，
// 而不是运行时状态——判空只会把问题从「渲染异常」变成「某处静默无反应」。保持 null
// 原样传给调用方，谁用谁决定（与搬出前逐字一致）。

/** 面板 DOM 引用表。键名即宿主的 `el.<key>`，选择器即元素来源。 */
export type AIDomRefs = ReturnType<typeof createAIDomRefs>;

export function createAIDomRefs(panel: any) {
    return {
        panel,
        head: panel.querySelector('#ai-head'),
        headTitle: panel.querySelector('#ai-session-title'),
        chipAgents: panel.querySelector('#ai-chip-agents'),
        chipTerms: panel.querySelector('#ai-chip-terms'),
        chipTimers: panel.querySelector('#ai-chip-timers'),
        chipQueue: panel.querySelector('#ai-chip-queue'),
        chipSchedules: panel.querySelector('#ai-chip-schedules'),
        chipWorktree: panel.querySelector('#ai-chip-worktree'),
        headSearch: panel.querySelector('#ai-head-search'),
        chipsPop: panel.querySelector('#ai-chips-pop'),
        agentView: panel.querySelector('#ai-agent-view'),
        groupHost: panel.querySelector('#ai-group-host'),
        close: panel.querySelector('#ai-close'),
        newBtn: panel.querySelector('#ai-new-session'),
        gitBtn: panel.querySelector('#ai-git'),
        changesBtn: panel.querySelector('#ai-changes'),
        changesCount: panel.querySelector('#ai-changes-count'),
        moreBtn: panel.querySelector('#ai-more'),
        changesPop: panel.querySelector('#ai-changes-pop'),
        sideBtn: panel.querySelector('#ai-side-btn'),
        floatFullscreen: panel.querySelector('#ai-float-fullscreen'),
        floatCollapse: panel.querySelector('#ai-float-collapse'),
        todos: panel.querySelector('#ai-todos'),
        bottomStack: panel.querySelector('.ai-bottom-stack'),
        messages: panel.querySelector('#ai-messages'),
        scrollBtn: panel.querySelector('#ai-scroll-btn'),
        slash: panel.querySelector('#ai-slash'),
        ctxBanner: panel.querySelector('#ai-ctx-banner'),
        ctxBannerText: panel.querySelector('#ai-ctx-banner-text'),
        ctxBannerClose: panel.querySelector('#ai-ctx-close'),
        ctxCompact: panel.querySelector('#ai-ctx-compact'),
        dialog: panel.querySelector('#ai-dialog'),
        dialogTitle: panel.querySelector('#ai-dialog-title'),
        dialogBody: panel.querySelector('#ai-dialog-body'),
        dialogFoot: panel.querySelector('#ai-dialog-foot'),
        dialogClose: panel.querySelector('#ai-dialog-close'),
        dialogCard: panel.querySelector('.ai-dialog-card'),
        composer: panel.querySelector('.ai-composer'),
        archivedBanner: panel.querySelector('#ai-archived-banner'),
        unarchiveBtn: panel.querySelector('#ai-unarchive-btn'),
        queue: panel.querySelector('#ai-queue'),
        takeover: panel.querySelector('#ai-takeover'),
        attach: panel.querySelector('#ai-attach'),
        attachBtn: panel.querySelector('#ai-attach-btn'),
        permission: panel.querySelector('#ai-permission'),
        chipDesktop: panel.querySelector('#ai-chip-desktop'),
        desktopMarquee: panel.querySelector('#ai-desktop-marquee'),
        plan: panel.querySelector('#ai-plan'),
        worktreeToggle: panel.querySelector('#ai-worktree'),
        modelChip: panel.querySelector('#ai-model-chip'),
        input: panel.querySelector('#ai-input'),
        hint: panel.querySelector('#ai-hint'),
        send: panel.querySelector('#ai-send'),
        stop: panel.querySelector('#ai-stop'),
        statsWrap: panel.querySelector('.ai-stats-wrap'),
        stats: panel.querySelector('#ai-stats'),
        statsTurns: panel.querySelector('#ai-stats-turns'),
        statsSpeed: panel.querySelector('#ai-stats-speed'),
        statsTotal: panel.querySelector('#ai-stats-total'),
        statsCache: panel.querySelector('#ai-stats-cache'),
        statsSessionBtn: panel.querySelector('#ai-stats-session'),
        statsTokenBtn: panel.querySelector('#ai-stats-token'),
        statsSep: panel.querySelector('#ai-stats-sep'),
        quotaPill: panel.querySelector('#ai-quota-pill'),
        // quotaPillRing 已删（2026-12-03）：#ai-quota-pill-ring 元素还在 index.html 里，
        // 但全仓没有任何一处读 el.quotaPillRing —— 环形指示改走别的渲染，这个查询是残留。
        quotaPillText: panel.querySelector('#ai-quota-pill-text'),
        sessionPop: panel.querySelector('#ai-session-pop'),
        sessionPopTurns: panel.querySelector('#ai-session-pop-turns'),
        sessionModel: panel.querySelector('#ai-session-model'),
        sessionTools: panel.querySelector('#ai-session-tools'),
        sessionTtft: panel.querySelector('#ai-session-ttft'),
        sessionTps: panel.querySelector('#ai-session-tps'),
        tokenPop: panel.querySelector('#ai-token-pop'),
        tokenPopTotal: panel.querySelector('#ai-token-pop-total'),
        tokenHit: panel.querySelector('#ai-token-hit'),
        tokenUncached: panel.querySelector('#ai-token-uncached'),
        tokenCached: panel.querySelector('#ai-token-cached'),
        tokenOutput: panel.querySelector('#ai-token-output'),
        ctxBtn: panel.querySelector('#ai-ctx-btn'),
        ctxRing: panel.querySelector('#ai-ctx-ring'),
        statsCtxPct: panel.querySelector('#ai-stats-ctx-pct'),
        ctxPop: panel.querySelector('#ai-ctx-pop'),
        ctxPopPct: panel.querySelector('#ai-ctx-pop-pct'),
        ctxPopSize: panel.querySelector('#ai-ctx-pop-size'),
        ctxSegSystem: panel.querySelector('#ai-ctx-seg-system'),
        ctxSegTools: panel.querySelector('#ai-ctx-seg-tools'),
        ctxSegMessages: panel.querySelector('#ai-ctx-seg-messages'),
        ctxTokSystem: panel.querySelector('#ai-ctx-tok-system'),
        ctxTokTools: panel.querySelector('#ai-ctx-tok-tools'),
        ctxTokMessages: panel.querySelector('#ai-ctx-tok-messages'),
        ctxTokSaved: panel.querySelector('#ai-ctx-tok-saved'),
        ctxSavedTip: panel.querySelector('#ai-ctx-saved-tip'),
        ctxPopCompact: panel.querySelector('#ai-ctx-pop-compact'),
    };
}
