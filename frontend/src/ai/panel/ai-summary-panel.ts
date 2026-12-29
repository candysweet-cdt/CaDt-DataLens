// ai-summary-panel.ts：AI 面板右侧「摘要」面板（docs/unfinished-plans/ai-summary-panel.md）。
//
// 设计要点（与修订版方案一一对应）：
//   · 纯文字手风琴分区，不渲染胶囊；原胶囊 DOM 保留在 #ai-head-chips 原位，摘要实际打开时仅隐藏它。
//   · 并排 / 抽屉按「剩余聊天宽度 ≥ 380px」判定：并排偏好 aiSummaryOpen 与临时抽屉 drawerOpen 分离。
//     临时抽屉经 overlayStack 注册（kind: 'bar'：层级高于底栏 25、低于面板内 modal 遮罩 3100），
//     外点 / Esc / 层级 / 焦点归还全部交给弹层栈，不自挂 document 级 Esc 或外点监听。
//   · 业务状态只算一次：HUD / 计时 / 信箱 / 定时 / 待答经 AIUiPort.onSummaryInvalidate 推送失效，
//     摘要只从业务 getter 取只读状态，不从隐藏胶囊 DOM 反推文本，也不用 MutationObserver 盯胶囊。
//   · 「变更」固定在底部按钮（DOM 移入 #ai-summary-foot，id 与 #ai-changes-count 不变），列表在按钮上方文档流内展开；
//     零条禁用常显，列表数据与按钮计数同源（ai-changes-ui.ts）。

import {iconSvg} from '../../core/icons.ts';
import {createButton, createIconButton, attachDismissibleLayer} from '../../core/ui/public.ts';
import {normalizeWorktreeState} from '../tools/ai-worktree.ts';
import {isSnapshot} from '../tools/isolation-provider.ts';
import {isChatSession} from '../session/ai-session-scope.ts';
import {appendAITodoRows} from '../chat/ai-todos.ts';

export const SUMMARY_MIN_WIDTH = 250;
export const SUMMARY_MAX_WIDTH = 440;
export const SUMMARY_DEFAULT_WIDTH = 300;
export const SUMMARY_MIN_CHAT_WIDTH = 380;
export const SUMMARY_DRAWER_MAX_WIDTH = 300;
export const SUMMARY_DRAWER_RATIO = 0.86;

export type SummaryLayoutMode = 'split' | 'drawer';
export type SummarySectionKind = 'pending' | 'todos' | 'desktop' | 'agents' | 'terms' | 'timers' | 'mailbox' | 'schedules' | 'worktree';

export function clampSummaryWidth(value: unknown): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return SUMMARY_DEFAULT_WIDTH;
    return Math.min(SUMMARY_MAX_WIDTH, Math.max(SUMMARY_MIN_WIDTH, Math.round(n)));
}

export function drawerWidthFor(panelWidth: number): number {
    const w = Math.max(0, Math.floor(Number(panelWidth) || 0));
    return Math.max(1, Math.min(SUMMARY_DRAWER_MAX_WIDTH, Math.round(w * SUMMARY_DRAWER_RATIO)));
}

export function resolveSummaryMode(panelWidth: number, prefWidth: unknown): SummaryLayoutMode {
    return panelWidth - clampSummaryWidth(prefWidth) >= SUMMARY_MIN_CHAT_WIDTH ? 'split' : 'drawer';
}

/** 并排拖宽手柄上限：440 与「面板宽 − 380」的较小值（保证拖动途中不跨模式）。 */
export function maxSplitDragWidth(panelWidth: number): number {
    return Math.max(SUMMARY_MIN_WIDTH, Math.min(SUMMARY_MAX_WIDTH, Math.floor(panelWidth) - SUMMARY_MIN_CHAT_WIDTH));
}

export type SummaryContextSnapshot = {
    panelVisible: boolean;
    panelWidth: number;
    groupMode: boolean;
    floatCollapsed: boolean;
    prefOpen: boolean;
    drawerOpen: boolean;
    prefWidth: number;
};

/**
 * 有效可见性推导（纯函数，供 §4.1 / §6.1 表驱动单测）：
 *   · 并排可见 = 上下文可用 且 当前宽度满足并排 且 用户并排偏好为开；
 *   · 抽屉可见 = 上下文可用 且 当前宽度不满足并排 且 临时抽屉已打开（不自动因窄屏弹抽屉）；
 *   · 窄屏且偏好为开时：分栏暂不显示，但 prefOpen 原样保留，切回宽屏自动恢复。
 */
export function deriveSummaryVisibility(input: SummaryContextSnapshot): {
    available: boolean;
    effectiveOpen: boolean;
    mode: SummaryLayoutMode | null;
    width: number;
} {
    const s = clampSummaryWidth(input.prefWidth);
    const available = !!input.panelVisible && !input.groupMode && !input.floatCollapsed && input.panelWidth > 0;
    if (!available) return {available: false, effectiveOpen: false, mode: null, width: s};
    const candidate = resolveSummaryMode(input.panelWidth, s);
    if (candidate === 'split') {
        // 宽屏只并排（临时抽屉在切到宽屏时释放），窄屏不自动遮挡。
        return {available: true, effectiveOpen: !!input.prefOpen, mode: 'split', width: s};
    }
    return {
        available: true,
        effectiveOpen: !!input.drawerOpen,
        mode: 'drawer',
        width: drawerWidthFor(input.panelWidth),
    };
}

/**
 * 「待处理提问」按会话记忆的开合与 0 → 正数批次周期（纯状态，可独立单测）。
 *   · 初次进入某会话默认展开；手动折叠后同批新增不强开；
 *   · 清零后下一批再自动展开一次；关闭摘要期间照常更新周期，收到问题不自动打开整个摘要。
 */
export function createPendingCycleTracker() {
    const sessions = new Map<string, {open: boolean; lastCount: number}>();
    const apply = (entry: {open: boolean}, openSet: Set<string>) => {
        if (entry.open) openSet.add('pending');
        else openSet.delete('pending');
    };
    return {
        observe(sessionId: string, count: number, openSet: Set<string>) {
            const key = String(sessionId || '');
            let entry = sessions.get(key);
            if (!entry) {
                entry = {open: true, lastCount: count};
                sessions.set(key, entry);
            } else if (entry.lastCount === 0 && count > 0) {
                entry.open = true;
            }
            entry.lastCount = count;
            apply(entry, openSet);
            return entry.open;
        },
        setManual(sessionId: string, open: boolean, count: number) {
            const key = String(sessionId || '');
            const entry = sessions.get(key) || {open, lastCount: count};
            entry.open = !!open;
            entry.lastCount = count;
            sessions.set(key, entry);
            return entry.open;
        },
        clear() {
            sessions.clear();
        },
    };
}

export type AISummaryPanelDeps = {
    elements: {panel: HTMLElement; root: HTMLElement; toggleBtn: HTMLElement};
    settings: Record<string, any>;
    persistLight: () => void;
    currentSession: () => any;
    subagents: {
        hudSummaryStats: () => {agentsTotal: number; agentsRunning: number; termsTotal: number; termsRunning: number};
        renderChipsPop: (kind: string, opts?: {host?: HTMLElement; showTitle?: boolean; onNavigate?: () => void}) => void;
        prepareSummaryTerms: () => Promise<boolean | void>;
        hideChipsPop: () => void;
    };
    timers: {
        renderPop: (host: HTMLElement, opts?: {showTitle?: boolean}) => void;
        unmountPop: (host: HTMLElement) => void;
        summaryState: () => {visible: boolean; count: number; timeText: string};
    };
    schedules: {
        renderSchedulePop: (host: HTMLElement, opts?: {showTitle?: boolean; currentSessionOnly?: boolean}) => void;
        summaryState: () => {visible: boolean; count: number; text: string};
        renderChip: () => void;
    };
    mailbox: {count: () => number; renderInto: (host: HTMLElement) => void};
    pending: {
        list: () => Array<any>;
        renderPop: (host: HTMLElement, opts?: {showTitle?: boolean; onNavigate?: () => void}) => void;
    };
    changes: {
        updateChangesUI: () => void;
        renderChangesListInto: (host: HTMLElement) => void;
        setChangesViewListener: (fn: (() => void) | null) => void;
    };
    worktree: {openChipDialog: () => unknown};
    desktop: {
        enabledOn: (session: any) => boolean;
        activeOn: (session: any) => boolean;
        openTab: () => unknown;
        toggle: () => unknown;
    };
    hideLegacyOverlays: () => void;
    /** 摘要让位宽变化后请宿主重排 JS 定位的浮层（回到底部按钮等按 composer 中心写内联坐标）。 */
    onLayout?: () => void;
};

export type AISummaryPanelHandle = {
    isOpen: () => boolean;
    mode: () => SummaryLayoutMode | null;
    toggle: () => void;
    close: (restoreFocus?: boolean) => void;
    openSection: (kind: string) => void;
    openFromExternal: (kind: string) => boolean;
    toggleChanges: () => void;
    invalidate: (kind: string) => void;
    relayout: () => void;
    syncNow: () => void;
    dispose: () => void;
};

const SECTION_DEFS: Array<{kind: SummarySectionKind; title: string}> = [
    {kind: 'pending', title: '待处理提问'},
    {kind: 'todos', title: '任务列表'},
    {kind: 'desktop', title: '桌面控制'},
    {kind: 'agents', title: '智能体团队'},
    {kind: 'terms', title: '后台终端'},
    {kind: 'timers', title: '计时器'},
    {kind: 'mailbox', title: '信箱'},
    {kind: 'schedules', title: '定时'},
    {kind: 'worktree', title: '隔离区'},
];

const INTERCEPTABLE_KINDS = new Set(['pending', 'agents', 'terms', 'timers', 'mailbox', 'schedules']);

function setClass(el: {classList: DOMTokenList}, name: string, on: boolean) {
    if (el.classList.contains(name) !== on) el.classList.toggle(name, on);
}

function focusSafely(el: {focus?: (opts?: any) => void} | null) {
    if (!el || typeof el.focus !== 'function') return;
    try {
        el.focus({preventScroll: true});
    } catch (e) {
        // 部分测试假节点不支持 focus 选项
        try {
            el.focus();
        } catch (err) {
            // 忽略：焦点补偿失败不影响面板功能
        }
    }
}

export function createAiSummaryPanel(deps: AISummaryPanelDeps): AISummaryPanelHandle {
    const {panel, root, toggleBtn} = deps.elements;
    const settings = deps.settings;
    const closeBtn = createIconButton({
        icon: 'close', accessibleName: '收起摘要面板',
        tip: '收起摘要', appearance: 'plain', className: 'ai-icon-btn',
    });
    closeBtn.id = 'ai-summary-close';
    root.querySelector('.ai-summary-head')?.appendChild(closeBtn);

    const bodyRoot = root.querySelector<HTMLElement>('.ai-summary-body') || root;
    const changesBtn = root.querySelector<HTMLButtonElement>('#ai-changes') || root.querySelector<HTMLElement>('#ai-changes');
    const changesCountEl = root.querySelector<HTMLElement>('#ai-changes-count');
    const changesListEl = root.querySelector<HTMLElement>('#ai-sum-changes-list');
    const changesChevEl = root.querySelector<HTMLElement>('.ai-sum-changes-chev');
    const changesIcoEl = root.querySelector<HTMLElement>('.ai-sum-changes-ico');
    const resizer = root.querySelector<HTMLElement>('.ai-summary-resizer');

    // 底部变更按钮内部图标经 iconSvg 注入（开关与收起按钮图标已由工厂设置）。
    if (changesIcoEl) changesIcoEl.innerHTML = iconSvg('diff', 14);
    if (changesChevEl) changesChevEl.innerHTML = iconSvg('chevron-right', 12);

    let drawerOpen = false;
    let effectiveOpen = false;
    let appliedMode: SummaryLayoutMode | null = null;
    let appliedWidth = clampSummaryWidth(settings.aiSummaryWidth);
    // 抽屉经公开封装 attachDismissibleLayer 进弹层栈：kind 'lightbox'（基准 1100）在 #ai-panel
    // 局部层叠上下文内约为 1101 —— 高于底栏 25 与小浮层 40、低于 modal-shell 对话框 3100，
    // 且因面板自身 stacking context 不外溢。dispose 函数与 AbortController 双保险幂等释放。
    let drawerDispose: (() => void) | null = null;
    let drawerAbort: AbortController | null = null;
    let disposed = false;
    let changesOpen = false;

    const openSet = new Set<string>(['pending']);
    const pendingCycles = createPendingCycleTracker();
    let lastSessionId: string | null = null;

    // 刷新合并：同帧同分区多次失效只重绘一次正文；收起/关闭时清空待执行任务。
    const dirtySections = new Set<string>();
    let flushQueued = false;
    let tickTimer: ReturnType<typeof setInterval> | 0 = 0;

    // 终端异步对账令牌：切会话 / 收起 / 重开自增，迟到回包直接丢弃。
    let termsSeq = 0;
    let termsError = false;

    type SectionRefs = {
        section: HTMLElement;
        head: HTMLElement;
        meta: HTMLElement;
        chev: HTMLElement;
        body: HTMLElement;
        lastOpen: boolean | null;
        mounted: boolean;
    };
    const sectionRefs = new Map<SummarySectionKind, SectionRefs>();

    for (const def of SECTION_DEFS) {
        const section = document.createElement('section');
        section.className = 'ai-sum-sec';
        section.dataset.kind = def.kind;
        section.dataset.open = 'false';

        const head = createButton({label: def.title, appearance: 'plain', className: 'ai-sum-sec-head'});
        head.textContent = '';
        head.setAttribute('aria-controls', 'ai-sum-sec-body-' + def.kind);
        const nameSpan = document.createElement('span');
        nameSpan.className = 'ai-sum-sec-name';
        nameSpan.textContent = def.title;
        const metaSpan = document.createElement('span');
        metaSpan.className = 'ai-sum-sec-meta';
        const chevSpan = document.createElement('span');
        chevSpan.className = 'ai-sum-sec-chev';
        chevSpan.setAttribute('aria-hidden', 'true');
        chevSpan.innerHTML = iconSvg('chevron-right', 12);
        head.append(nameSpan, metaSpan, chevSpan);
        head.addEventListener('click', () => toggleSection(def.kind));

        const body = document.createElement('div');
        body.className = 'ai-sum-sec-body hidden';
        body.id = 'ai-sum-sec-body-' + def.kind;

        section.append(head, body);
        bodyRoot.appendChild(section);
        sectionRefs.set(def.kind, {section, head, meta: metaSpan, chev: chevSpan, body, lastOpen: null, mounted: false});
    }

    // ---------- 业务只读状态 ----------

    function sessionIdNow(): string {
        const session = deps.currentSession();
        return session && session.id ? String(session.id) : '';
    }

    function worktreeInfo() {
        const session = deps.currentSession();
        const wt = normalizeWorktreeState(session && session.worktree);
        if (!wt || !wt.name) return null;
        return {
            name: String(wt.name),
            snapshot: isSnapshot(wt),
            exported: !!wt.lastExportReport,
            branch: String(wt.branch || ''),
        };
    }

    function chatTodos(): {status: string; content: string}[] {
        const session = deps.currentSession();
        return isChatSession(session) && Array.isArray(session.todos) ? session.todos : [];
    }

    function sectionMeta(kind: SummarySectionKind): {visible: boolean; meta: string} {
        const session = deps.currentSession();
        switch (kind) {
        case 'todos': {
            const list = chatTodos();
            const done = list.filter(item => item.status === 'completed').length;
            return {visible: list.length > 0, meta: '已完成 ' + done + '/' + list.length};
        }
        case 'pending': {
            const count = deps.pending.list().length;
            return {visible: true, meta: count > 0 ? String(count) : '0'};
        }
        case 'desktop': {
            const enabled = !!(session && deps.desktop.enabledOn(session));
            const active = !!(session && enabled && deps.desktop.activeOn(session));
            return {visible: enabled, meta: active ? '控制中' : ''};
        }
        case 'agents': {
            const s = deps.subagents.hudSummaryStats();
            return {visible: true, meta: s.agentsRunning + ' 运行 · 共 ' + s.agentsTotal};
        }
        case 'terms': {
            const s = deps.subagents.hudSummaryStats();
            return {visible: true, meta: s.termsRunning + ' 运行 · 共 ' + s.termsTotal};
        }
        case 'timers': {
            const t = deps.timers.summaryState();
            return {visible: t.visible, meta: t.timeText || (t.count ? String(t.count) : '')};
        }
        case 'mailbox': {
            const count = deps.mailbox.count();
            return {visible: count > 0, meta: count > 0 ? String(count) : ''};
        }
        case 'schedules': {
            const s = deps.schedules.summaryState();
            return {visible: s.visible, meta: s.text || ''};
        }
        case 'worktree': {
            const wt = worktreeInfo();
            return {visible: !!wt, meta: wt ? wt.name + (wt.exported ? ' · 已导出' : '') : ''};
        }
        default:
            return {visible: false, meta: ''};
        }
    }

    // ---------- 分区开合与正文渲染 ----------

    function makeActionButton(label: string, onClick: () => void): HTMLButtonElement {
        return createButton({label, appearance: 'plain', className: 'ai-sum-action-btn', onClick});
    }

    function unmountSectionBody(kind: SummarySectionKind) {
        const ref = sectionRefs.get(kind as SummarySectionKind);
        if (!ref) return;
        if (kind === 'timers') deps.timers.unmountPop(ref.body);
        if (kind === 'terms') termsSeq++;
        ref.body.textContent = '';
        ref.mounted = false;
    }

    function unmountAllBodies() {
        for (const kind of sectionRefs.keys()) unmountSectionBody(kind);
    }

    function onBusinessNavigate() {
        // 抽屉态跳到别的视图（子代理详情 / 终端标签 / 浏览器标签）时收起抽屉让位；
        // 并排态保留摘要，方便边对照边查看。切回标题栏开关不强制拉焦点。
        deps.subagents.hideChipsPop();
        if (effectiveOpen && appliedMode === 'drawer') {
            closeDrawerInternal(false);
            relayout();
        }
    }

    function onPendingNavigate() {
        deps.subagents.hideChipsPop();
        if (effectiveOpen && appliedMode === 'drawer') {
            closeDrawerInternal(false);
            relayout();
        }
        // 行点击随后同步执行 openAsk/jumpToAsk 挂载并定位提问卡：推迟到微任务再聚焦，避免落到旧审批按钮或输入框。
        queueMicrotask(() => {
            if (disposed) return;
            const focusTarget = panel.querySelector<HTMLElement>('#ai-takeover button, #ai-takeover textarea, #ai-takeover [tabindex]');
            focusSafely(focusTarget || panel.querySelector<HTMLElement>('#ai-input'));
        });
    }

    function renderCustomSection(kind: SummarySectionKind, body: HTMLElement): boolean {
        body.textContent = '';
        if (kind === 'desktop') {
            const session = deps.currentSession();
            const active = !!(session && deps.desktop.activeOn(session));
            const kv = document.createElement('div');
            kv.className = 'ai-sum-kv';
            kv.textContent = active ? 'AI 正在控制你的电脑。' : '本会话已启用桌面控制，AI 尚未进入控制模式。';
            const actions = document.createElement('div');
            actions.className = 'ai-sum-actions';
            actions.append(
                makeActionButton('打开桌面控制标签', () => { deps.desktop.openTab(); }),
                makeActionButton('收回桌面控制', () => { deps.desktop.toggle(); }),
            );
            body.append(kv, actions);
            return true;
        }
        if (kind === 'worktree') {
            const wt = worktreeInfo();
            if (!wt) return true;
            const kv = document.createElement('div');
            kv.className = 'ai-sum-kv';
            kv.textContent = (wt.snapshot ? '目录快照：' : '隔离工作区：') + wt.name
                + (wt.branch ? '（分支 ' + wt.branch + '）' : '')
                + (wt.exported ? ' · 已导出过' : '') + '。';
            const actions = document.createElement('div');
            actions.className = 'ai-sum-actions';
            actions.append(makeActionButton('查看详情与丢弃…', () => { deps.worktree.openChipDialog(); }));
            body.append(kv, actions);
            return true;
        }
        return false;
    }

    function renderSectionBody(kind: SummarySectionKind) {
        const ref = sectionRefs.get(kind as SummarySectionKind);
        if (!ref || !effectiveOpen) return;
        const meta = sectionMeta(kind);
        if (!meta.visible || !openSet.has(kind)) return;

        // 保留摘要滚动容器位置与区内焦点（按行 key / agent key 找回，焦点属于本区才恢复）。
        const scroller = bodyRoot;
        const scrollTop = scroller.scrollTop;
        const doc = root.ownerDocument || document;
        const active = doc ? doc.activeElement as HTMLElement | null : null;
        let focusSel = '';
        const hadFocusInside = !!(active && ref.body.contains(active));
        if (hadFocusInside && active && active.dataset) {
            if (active.dataset.rowKey) {
                focusSel = '[data-row-key="' + active.dataset.rowKey.replace(/["\\]/g, '') + '"]';
            } else if (active.dataset.agentKey) {
                // HUD 折叠箭头与主按钮共用 data-agent-key：按原元素角色找回，避免焦点串到折叠箭头。
                const cls = active.classList.contains('ai-chips-toggle') ? '.ai-chips-toggle' : '.ai-chips-row-main';
                focusSel = cls + '[data-agent-key="' + active.dataset.agentKey.replace(/["\\]/g, '') + '"]';
            }
        }

        if (kind === 'pending' && deps.pending.list().length === 0) {
            ref.body.textContent = '';
            const empty = document.createElement('div');
            empty.className = 'ai-chips-empty';
            empty.textContent = '暂无待处理提问';
            ref.body.appendChild(empty);
        } else if (kind === 'pending') {
            ref.body.textContent = '';
            deps.pending.renderPop(ref.body, {showTitle: false, onNavigate: onPendingNavigate});
        } else if (kind === 'todos') {
            ref.body.textContent = '';
            appendAITodoRows(ref.body, chatTodos());
        } else if (kind === 'agents') {
            deps.subagents.renderChipsPop('agents', {host: ref.body, showTitle: false, onNavigate: onBusinessNavigate});
        } else if (kind === 'terms') {
            deps.subagents.renderChipsPop('terms', {host: ref.body, showTitle: false, onNavigate: onBusinessNavigate});
            if (termsError) {
                const bar = document.createElement('div');
                bar.className = 'ai-sum-actions';
                bar.append(makeActionButton('后台任务对账失败，点击重试', () => { void runTermsReconcile(); }));
                ref.body.insertBefore(bar, ref.body.firstChild);
            }
        } else if (kind === 'timers') {
            deps.timers.renderPop(ref.body, {showTitle: false});
        } else if (kind === 'mailbox') {
            deps.mailbox.renderInto(ref.body);
        } else if (kind === 'schedules') {
            deps.schedules.renderSchedulePop(ref.body, {showTitle: false, currentSessionOnly: true});
        } else {
            renderCustomSection(kind, ref.body);
        }
        ref.mounted = true;

        scroller.scrollTop = scrollTop;
        if (hadFocusInside) {
            let next: HTMLElement | null = null;
            if (focusSel) {
                try {
                    next = ref.body.querySelector<HTMLElement>(focusSel);
                } catch (e) {
                    next = null;
                }
            }
            // 无行 key 的可交互按钮或原目标已消失时，回退到分区头，避免焦点掉到 body。
            focusSafely(next || ref.head);
        }
    }

    function syncSectionChrome(kind: SummarySectionKind) {
        const ref = sectionRefs.get(kind);
        if (!ref) return;
        const meta = sectionMeta(kind);
        // 条件分区隐藏时卸载正文并从 openSet 移除：再出现时默认折叠（§6.2）。
        if (!meta.visible && (openSet.has(kind) || ref.mounted)) {
            openSet.delete(kind);
            unmountSectionBody(kind);
        }
        setClass(ref.section, 'hidden', !meta.visible);
        if (ref.meta.textContent !== meta.meta) ref.meta.textContent = meta.meta;
        const open = meta.visible && openSet.has(kind);
        ref.section.dataset.open = String(open);
        ref.head.setAttribute('aria-expanded', String(open));
        setClass(ref.body, 'hidden', !open);
        if (ref.lastOpen !== open) {
            ref.chev.innerHTML = iconSvg(open ? 'chevron-down' : 'chevron-right', 12);
            ref.lastOpen = open;
        }
    }

    function syncAllSectionChrome() {
        for (const kind of sectionRefs.keys()) syncSectionChrome(kind);
    }

    function runTermsReconcile() {
        if (!openSet.has('terms') || !effectiveOpen) return Promise.resolve();
        const token = ++termsSeq;
        const sid = sessionIdNow();
        const settle = (ok: boolean) => {
            if (token !== termsSeq || sid !== sessionIdNow() || !effectiveOpen || !openSet.has('terms')) return;
            termsError = !ok;
            renderSectionBody('terms');
        };
        return Promise.resolve(deps.subagents.prepareSummaryTerms())
            .then(ok => settle(ok !== false), () => settle(false));
    }

    function renderOpenBodiesNow() {
        for (const kind of sectionRefs.keys()) {
            if (openSet.has(kind)) renderSectionBody(kind);
        }
        syncChangesFooter();
    }

    function expandSection(kind: SummarySectionKind) {
        // 所有已注册分区（含 desktop / worktree 自定义分区）都可手动展开；INTERCEPTABLE_KINDS 只用于外部浮层请求拦截。
        if (!sectionRefs.has(kind)) return;
        const meta = sectionMeta(kind as SummarySectionKind);
        if (!meta.visible) return;
        openSet.add(kind);
        if (kind === 'pending') pendingCycles.setManual(sessionIdNow(), true, deps.pending.list().length);
        renderSectionBody(kind as SummarySectionKind);
        syncSectionChrome(kind as SummarySectionKind);
        if (kind === 'terms') void runTermsReconcile();
        if (kind === 'schedules') deps.schedules.renderChip();
    }

    function toggleSection(kind: SummarySectionKind) {
        if (openSet.has(kind)) {
            openSet.delete(kind);
            unmountSectionBody(kind);
            if (kind === 'pending') pendingCycles.setManual(sessionIdNow(), false, deps.pending.list().length);
            syncSectionChrome(kind);
            return;
        }
        expandSection(kind);
    }

    // ---------- 底部「变更」内嵌列表 ----------

    function currentChangeCount(): number {
        const session = deps.currentSession();
        return session && Array.isArray(session.changes) ? session.changes.length : 0;
    }

    function syncChangesListGeometry() {
        if (!changesListEl) return;
        // 抽屉 root 为 height:auto，展开前量它只会拿到未展开高度；以面板可用高度作基准，卡片总高仍由 CSS flex 收缩约束。
        const h = panel.clientHeight || root.clientHeight || 600;
        const maxH = Math.max(80, Math.min(420, Math.round(h * 0.55)));
        root.style.setProperty('--ai-sum-changes-max', maxH + 'px');
    }

    function syncChangesFooter() {
        if (!changesBtn || !changesListEl) return;
        const count = currentChangeCount();
        if (changesCountEl && changesCountEl.textContent !== String(count)) changesCountEl.textContent = String(count);
        const btn = changesBtn as HTMLButtonElement;
        btn.disabled = count === 0;
        btn.setAttribute('aria-disabled', String(count === 0));
        setClass(btn, 'hidden', false);
        if (count === 0 && changesOpen) changesOpen = false;
        const showList = changesOpen && count > 0;
        setClass(changesListEl, 'hidden', !showList);
        changesBtn.setAttribute('aria-expanded', String(showList));
        if (changesChevEl) changesChevEl.innerHTML = iconSvg(showList ? 'chevron-down' : 'chevron-right', 12);
        if (showList) {
            deps.changes.renderChangesListInto(changesListEl);
            syncChangesListGeometry();
        } else {
            changesListEl.textContent = '';
        }
    }

    function toggleChanges() {
        if (currentChangeCount() === 0) {
            if (changesOpen) {
                changesOpen = false;
                syncChangesFooter();
            }
            return;
        }
        changesOpen = !changesOpen;
        syncChangesFooter();
    }

    // ---------- 抽屉浮层栈与有效可见性同步 ----------

    function disposeDrawerHandle() {
        if (!drawerDispose) return;
        const disposeFn = drawerDispose;
        drawerDispose = null;
        const controller = drawerAbort;
        drawerAbort = null;
        controller?.abort();
        disposeFn();
    }

    function syncDrawerStack() {
        const wantDrawerStack = effectiveOpen && appliedMode === 'drawer';
        if (wantDrawerStack && !drawerDispose) {
            const controller = new AbortController();
            // attachDismissibleLayer 的 close 不区分 Esc 与外点：用最近一次 pointerdown 时间戳区分，
            // 外点关闭尊重点击目标焦点，Esc 才把焦点还给标题栏开关。
            let lastPointerDownAt = -1e9;
            const onAnyPointerDown = () => { lastPointerDownAt = Date.now(); };
            try {
                winTarget?.addEventListener?.('pointerdown', onAnyPointerDown, {capture: true, passive: true, signal: controller.signal});
            } catch (e) {
                // 旧内核不支持 signal 选项时由 disposeDrawerHandle 的 removeEventListener 兜底
                winTarget?.addEventListener?.('pointerdown', onAnyPointerDown, true);
            }
            const disposeLayer = attachDismissibleLayer({
                id: 'ai-summary-drawer',
                kind: 'lightbox',
                element: root,
                anchor: toggleBtn,
                outside: true,
                alive: () => !disposed && effectiveOpen && appliedMode === 'drawer',
                close: () => { closeDrawerInternal(Date.now() - lastPointerDownAt >= 80); },
            }, controller.signal);
            const disposeFn = () => {
                winTarget?.removeEventListener?.('pointerdown', onAnyPointerDown, true);
                disposeLayer();
            };
            let closed = false;
            drawerAbort = controller;
            drawerDispose = () => {
                if (closed) return;
                closed = true;
                controller.abort();
                disposeFn();
            };
        } else if (!wantDrawerStack && drawerDispose) {
            disposeDrawerHandle();
        }
    }

    function closeDrawerInternal(restoreFocus: boolean) {
        const hadDrawer = effectiveOpen && appliedMode === 'drawer';
        drawerOpen = false;
        effectiveOpen = false;
        appliedMode = null;
        applyVisualState();
        if (restoreFocus && hadDrawer) {
            if (!toggleBtn.classList.contains('hidden')) focusSafely(toggleBtn);
        }
    }

    function closeFromUser(restoreFocus = false) {
        if (!effectiveOpen) return;
        if (appliedMode === 'drawer') {
            closeDrawerInternal(restoreFocus);
        } else {
            settings.aiSummaryOpen = false;
            deps.persistLight();
            drawerOpen = false;
            effectiveOpen = false;
            appliedMode = null;
            applyVisualState();
            if (restoreFocus && !toggleBtn.classList.contains('hidden')) focusSafely(toggleBtn);
        }
    }

    function applyVisualState() {
        const rootEl = root as HTMLElement;
        setClass(panel, 'ai-summary-open', effectiveOpen);
        setClass(panel, 'ai-summary-drawer', effectiveOpen && appliedMode === 'drawer');
        rootEl.setAttribute('aria-hidden', String(!effectiveOpen));
        toggleBtn.setAttribute('aria-expanded', String(effectiveOpen));
        toggleBtn.classList.toggle('active', effectiveOpen);

        panel.style.setProperty('--ai-summary-w', (effectiveOpen ? appliedWidth : clampSummaryWidth(settings.aiSummaryWidth)) + 'px');
        rootEl.style.width = appliedWidth + 'px';

        syncDrawerStack();
        deps.onLayout?.();

        if (!effectiveOpen) {
            dirtySections.clear();
            if (tickTimer) {
                clearInterval(tickTimer);
                tickTimer = 0;
            }
            unmountAllBodies();
            return;
        }

        // 摘要打开与旧胶囊浮层互斥：先收起旧浮层。
        deps.hideLegacyOverlays();
        deps.changes.updateChangesUI();
        syncAllSectionChrome();
        for (const kind of sectionRefs.keys()) {
            if (openSet.has(kind)) renderSectionBody(kind);
        }
        if (changesOpen && currentChangeCount() === 0) changesOpen = false;
        syncChangesFooter();

        if (!tickTimer) {
            tickTimer = setInterval(() => {
                if (disposed || !effectiveOpen) return;
                const changed = checkSessionChange();
                syncAllSectionChrome();
                if (changed) {
                    renderOpenBodiesNow();
                    if (openSet.has('terms')) void runTermsReconcile();
                }
            }, 1000);
            const t: any = tickTimer;
            if (t && typeof t.unref === 'function') t.unref();
        }
    }

    function measurePanelWidth(): number {
        const rect = typeof panel.getBoundingClientRect === 'function' ? panel.getBoundingClientRect() : null;
        return Math.floor(panel.clientWidth || (rect && rect.width) || 0);
    }

    function checkSessionChange(): boolean {
        const sid = sessionIdNow();
        if (sid === lastSessionId) return false;
        lastSessionId = sid;
        termsSeq++;
        termsError = false;
        pendingCycles.observe(sid, deps.pending.list().length, openSet);
        changesOpen = false;
        unmountAllBodies();
        if (changesListEl) {
            changesListEl.textContent = '';
            changesListEl.scrollTop = 0;
        }
        bodyRoot.scrollTop = 0;
        return true;
    }

    function relayout() {
        if (disposed) return;
        const sessionChanged = checkSessionChange();

        const w = measurePanelWidth();
        const groupMode = panel.classList.contains('ai-group-mode');
        const bodyEl = panel.ownerDocument ? panel.ownerDocument.body : document.body;
        const floatCollapsed = panel.classList.contains('ai-float-collapsed') || !!(bodyEl && bodyEl.classList.contains('ai-float-collapsed'));
        const panelHidden = panel.classList.contains('hidden');
        const available = !panelHidden && !groupMode && !floatCollapsed && w > 0;

        setClass(toggleBtn, 'hidden', groupMode || floatCollapsed);

        const prevEffective = effectiveOpen;
        const prevMode = appliedMode;

        if (!available) {
            // 群聊 / 浮窗折叠 / 面板隐藏：收起分栏视觉与临时抽屉，不改持久化的并排偏好。
            drawerOpen = false;
            effectiveOpen = false;
            appliedMode = null;
        } else {
            const prefW = clampSummaryWidth(settings.aiSummaryWidth);
            const candidate = resolveSummaryMode(w, prefW);
            // 抽屉态跨到宽屏并排区间：释放临时抽屉，按已保存的并排偏好恢复（§6.1）。
            if (drawerOpen && candidate === 'split') drawerOpen = false;
            const prefOpen = settings.aiSummaryOpen === true;
            effectiveOpen = candidate === 'split' ? prefOpen : drawerOpen;
            appliedMode = effectiveOpen ? candidate : null;
            appliedWidth = effectiveOpen
                ? (candidate === 'split' ? prefW : drawerWidthFor(w))
                : prefW;
        }

        if (effectiveOpen !== prevEffective || appliedMode !== prevMode) {
            applyVisualState();
            if (sessionChanged && effectiveOpen && openSet.has('terms')) void runTermsReconcile();
            return;
        }

        if (effectiveOpen) {
            panel.style.setProperty('--ai-summary-w', appliedWidth + 'px');
            root.style.width = appliedWidth + 'px';
            deps.onLayout?.();
            syncAllSectionChrome();
            if (sessionChanged) {
                renderOpenBodiesNow();
                if (openSet.has('terms')) void runTermsReconcile();
            } else if (changesOpen) {
                syncChangesFooter();
            }
        }
    }

    function toggleFromUser() {
        relayout();
        if (effectiveOpen) {
            closeFromUser(true);
            return;
        }
        const w = measurePanelWidth();
        const prefW = clampSummaryWidth(settings.aiSummaryWidth);
        if (w > 0 && resolveSummaryMode(w, prefW) === 'split') {
            settings.aiSummaryOpen = true;
            deps.persistLight();
        } else {
            // 临时抽屉不写 aiSummaryOpen、不落盘（§7.1）。
            drawerOpen = true;
        }
        relayout();
    }

    // ---------- 失效通知与同帧合并刷新 ----------

    function invalidate(kind: string) {
        if (disposed) return;
        // 待答周期在摘要关闭期间也要更新；变更按钮可用态由 ai-changes-ui 同步。
        if (kind === 'pending') {
            pendingCycles.observe(sessionIdNow(), deps.pending.list().length, openSet);
        }
        if (!effectiveOpen) return;

        if (kind === 'timers-meta') {
            syncSectionChrome('timers');
            return;
        }
        if (kind === 'changes') {
            syncChangesFooter();
            return;
        }
        // 切会话：checkSessionChange 已卸载全部正文，必须立即把仍展开的分区（含 desktop）重绘出来，
        // 不能依赖后续某个业务恰好发来对应分区的 invalidate。
        const sessionChanged = checkSessionChange();
        if (sessionChanged || kind === 'session') {
            dirtySections.clear();
            if (sessionChanged && openSet.has('terms')) void runTermsReconcile();
            syncAllSectionChrome();
            renderOpenBodiesNow();
            return;
        }
        if (kind === 'hud') {
            dirtySections.add('agents');
            dirtySections.add('terms');
            checkSessionChange();
            syncAllSectionChrome();
        } else if (sectionRefs.has(kind as SummarySectionKind)) {
            dirtySections.add(kind);
        } else {
            // 未识别的 kind 兜底只刷分区头
            syncAllSectionChrome();
            return;
        }
        // 其余分区头（信箱/计时/桌面/隔离区/定时）每次顺带同步一次纯文本 meta
        if (kind !== 'hud') syncAllSectionChrome();

        if (!flushQueued && dirtySections.size) {
            flushQueued = true;
            queueMicrotask(() => {
                flushQueued = false;
                if (disposed || !effectiveOpen || !dirtySections.size) return;
                const kinds = [...dirtySections];
                dirtySections.clear();
                for (const k of kinds) {
                    if (openSet.has(k)) renderSectionBody(k as SummarySectionKind);
                    syncSectionChrome(k as SummarySectionKind);
                }
            });
        }
    }

    function openFromExternal(kind: string): boolean {
        if (!effectiveOpen || !INTERCEPTABLE_KINDS.has(kind)) return false;
        // 摘要可见期间始终消费同类浮层请求：分区暂不可见时也不放行旧浮层（否则锚点是隐藏的标题栏胶囊导致错位）。
        deps.subagents.hideChipsPop();
        const meta = sectionMeta(kind as SummarySectionKind);
        if (!meta.visible) return true;
        expandSection(kind as SummarySectionKind);
        const ref = sectionRefs.get(kind as SummarySectionKind);
        if (ref && typeof (ref.section as any).scrollIntoView === 'function') {
            try {
                (ref.section as any).scrollIntoView({block: 'nearest'});
            } catch (e) {
                // 测试假节点不支持 scrollIntoView
            }
        }
        return true;
    }

    // ---------- 拖拽调宽（仅并排态；只在拖动结束保存） ----------

    const winTarget: any = (panel.ownerDocument && panel.ownerDocument.defaultView)
        || (typeof window !== 'undefined' ? window : null);
    let dragState: {pointerId: number; startX: number; startW: number; liveW: number} | null = null;

    function sameDragPointer(e: PointerEvent): boolean {
        if (!dragState) return false;
        return e.pointerId == null || e.pointerId === dragState.pointerId;
    }

    function unbindDragWindowListeners() {
        winTarget?.removeEventListener?.('pointermove', onResizeMove);
        winTarget?.removeEventListener?.('pointerup', onResizeUp);
        winTarget?.removeEventListener?.('pointercancel', onResizeCancel);
        winTarget?.removeEventListener?.('blur', onResizeCancel);
    }

    function onResizeMove(e: PointerEvent) {
        if (!dragState || !sameDragPointer(e)) return;
        const maxW = maxSplitDragWidth(measurePanelWidth());
        const next = Math.min(maxW, clampSummaryWidth(dragState.startW + (dragState.startX - e.clientX)));
        dragState.liveW = next;
        appliedWidth = next;
        panel.style.setProperty('--ai-summary-w', next + 'px');
        root.style.width = next + 'px';
    }

    function onResizeUp(e: PointerEvent) {
        if (!dragState || !sameDragPointer(e)) return;
        const pid = dragState.pointerId;
        const finalW = dragState.liveW;
        dragState = null;
        unbindDragWindowListeners();
        if (resizer && pid != null) {
            try { resizer.releasePointerCapture?.(pid); } catch (err) { /* 已释放时忽略 */ }
        }
        settings.aiSummaryWidth = finalW;
        appliedWidth = finalW;
        deps.persistLight();
        relayout();
    }

    function onResizeCancel(e?: PointerEvent) {
        if (!dragState) return;
        if (e && e.type !== 'blur' && !sameDragPointer(e)) return;
        const pid = dragState.pointerId;
        const startW = dragState.startW;
        dragState = null;
        unbindDragWindowListeners();
        if (resizer && pid != null) {
            try { resizer.releasePointerCapture?.(pid); } catch (err) { /* 已释放时忽略 */ }
        }
        // 取消拖拽：还原起始宽度，不写入设置也不落盘。
        appliedWidth = startW;
        relayout();
    }

    function onResizeStart(e: PointerEvent) {
        if (e.button !== undefined && e.button !== 0) return;
        if (!effectiveOpen || appliedMode !== 'split') return;
        e.preventDefault?.();
        const startW = appliedWidth;
        const pid = e.pointerId ?? 1;
        dragState = {pointerId: pid, startX: e.clientX, startW, liveW: startW};
        if (resizer && pid != null) {
            try { resizer.setPointerCapture?.(pid); } catch (err) { /* 测试环境或不支持捕获时走 window 兜底 */ }
        }
        winTarget?.addEventListener?.('pointermove', onResizeMove);
        winTarget?.addEventListener?.('pointerup', onResizeUp);
        winTarget?.addEventListener?.('pointercancel', onResizeCancel);
        winTarget?.addEventListener?.('blur', onResizeCancel);
    }

    if (resizer) {
        resizer.addEventListener('pointerdown', onResizeStart);
    }

    // ---------- 绑定与生命周期 ----------

    const onToggleBtnClick = (e: MouseEvent) => {
        e.stopPropagation();
        toggleFromUser();
    };
    const onCloseBtnClick = () => closeFromUser(true);
    const onChangesBtnClick = (e: MouseEvent) => {
        e.stopPropagation();
        toggleChanges();
    };
    toggleBtn.addEventListener('click', onToggleBtnClick);
    closeBtn.addEventListener('click', onCloseBtnClick);
    if (changesBtn) changesBtn.addEventListener('click', onChangesBtnClick);
    deps.changes.setChangesViewListener(() => syncChangesFooter());

    let sizeObserver: ResizeObserver | null = null;
    let classObserver: MutationObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
        sizeObserver = new ResizeObserver(() => relayout());
        sizeObserver.observe(panel);
    }
    if (typeof MutationObserver !== 'undefined') {
        classObserver = new MutationObserver((records) => {
            for (const rec of records) {
                if (rec.target === panel || rec.target === (root.ownerDocument && root.ownerDocument.body)) {
                    relayout();
                    return;
                }
            }
        });
        classObserver.observe(panel, {attributes: true, attributeFilter: ['class']});
        const b = panel.ownerDocument ? panel.ownerDocument.body : null;
        if (b) classObserver.observe(b, {attributes: true, attributeFilter: ['class']});
    }

    // 首次挂载：恢复持久化并排偏好（仅当前宽度满足并排时打开；窄屏不自动弹抽屉）。
    lastSessionId = sessionIdNow();
    pendingCycles.observe(lastSessionId, deps.pending.list().length, openSet);
    syncChangesFooter();
    relayout();

    function dispose() {
        if (disposed) return;
        onResizeCancel();
        disposed = true;
        effectiveOpen = false;
        drawerOpen = false;
        appliedMode = null;
        dirtySections.clear();
        if (tickTimer) {
            clearInterval(tickTimer);
            tickTimer = 0;
        }
        disposeDrawerHandle();
        unbindDragWindowListeners();
        toggleBtn.removeEventListener?.('click', onToggleBtnClick);
        closeBtn.removeEventListener?.('click', onCloseBtnClick);
        if (changesBtn) changesBtn.removeEventListener?.('click', onChangesBtnClick);
        if (resizer) resizer.removeEventListener?.('pointerdown', onResizeStart);
        deps.changes.setChangesViewListener(null);
        unmountAllBodies();
        bodyRoot.textContent = '';
        sectionRefs.clear();
        sizeObserver?.disconnect();
        classObserver?.disconnect();
        setClass(panel, 'ai-summary-open', false);
        setClass(panel, 'ai-summary-drawer', false);
        root.setAttribute('aria-hidden', 'true');
        toggleBtn.setAttribute('aria-expanded', 'false');
        toggleBtn.classList.remove('active');
    }

    return {
        isOpen: () => effectiveOpen,
        mode: () => appliedMode,
        toggle: toggleFromUser,
        close: (restoreFocus = false) => closeFromUser(restoreFocus),
        openSection: (kind: string) => expandSection(kind as SummarySectionKind),
        openFromExternal,
        toggleChanges,
        invalidate,
        relayout,
        syncNow: () => {
            if (!effectiveOpen) return;
            syncAllSectionChrome();
            for (const kind of sectionRefs.keys()) if (openSet.has(kind)) renderSectionBody(kind);
            syncChangesFooter();
        },
        dispose,
    };
}
