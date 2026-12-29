// ai-summary-panel.test.ts：AI 面板右侧摘要面板（docs/unfinished-plans/ai-summary-panel.md）。
//
// 覆盖：
//   ① 宽度/模式/拖拽上限/有效可见性纯函数与 §4.1 边界表（380/640/679/680/760px）；
//   ② 待处理提问按会话记忆的批次周期（0 → 正数自动展开一次、同批手动折叠不强开）；
//   ③ 摘要 DOM 行为（纯文字无胶囊、仅待答默认展开、多分区并存、业务状态 meta、抽屉走 overlayStack、
//      并排偏好与临时抽屉隔离、宽窄切换保留偏好、底部变更 0 条禁用与展开、群聊/切会话清理、异步对账迟到丢弃）；
//   ④ 静态 index.html 模板结构（按钮 ID 唯一、#ai-changes 离开标题栏进入摘要底栏）；
//   ⑤ ai-changes-ui.ts 的变更底部与内嵌列表渲染复用（倒序、汇总、零条禁用、点击 openPath 不收起）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
    SUMMARY_DEFAULT_WIDTH,
    clampSummaryWidth,
    drawerWidthFor,
    maxSplitDragWidth,
    resolveSummaryMode,
    deriveSummaryVisibility,
    createPendingCycleTracker,
    createAiSummaryPanel,
    type AISummaryPanelDeps,
} from '../../../src/ai/panel/ai-summary-panel.ts';
import {createAIChangesUI, summarizeChangeRecords} from '../../../src/ai/chat/ai-changes-ui.ts';
import {createAIDomRefs} from '../../../src/ai/panel/ai-dom-refs.ts';
import {overlayStack} from '../../../src/core/ui/overlay-stack.ts';

// ---------- 极简 DOM 桩（支持 classList 与 className 同步、id/类/属性/后代选择器、事件派发） ----------

function camel(name: string): string {
    return name.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
}

function matchSimple(el: any, simple: string): boolean {
    if (!el || !simple) return false;
    const attrRe = /\[([a-zA-Z-]+)(?:="([^"]*)")?\]/g;
    for (const m of simple.matchAll(attrRe)) {
        const key = m[1].startsWith('data-') ? camel(m[1].slice(5)) : m[1];
        const val = key in el.dataset ? String(el.dataset[key]) : el.attrs?.[key];
        if (val === undefined) return false;
        if (m[2] !== undefined && String(val) !== m[2]) return false;
    }
    const cleaned = simple.replace(attrRe, '');
    for (const m of cleaned.matchAll(/#([\w-]+)|\.([\w-]+)|^([a-zA-Z]+)/g)) {
        if (m[1] && el.id !== m[1]) return false;
        if (m[2] && !el.classList.contains(m[2])) return false;
        if (m[3] && el.tagName !== m[3].toLowerCase()) return false;
    }
    return true;
}

function matches(el: any, selector: string): boolean {
    return selector.split(',').some((raw) => {
        const parts = raw.trim().split(/\s+/).filter(Boolean);
        if (!parts.length || !matchSimple(el, parts[parts.length - 1])) return false;
        let parent = el.parentElement;
        for (let i = parts.length - 2; i >= 0; i -= 1) {
            while (parent && !matchSimple(parent, parts[i])) parent = parent.parentElement;
            if (!parent) return false;
            parent = parent.parentElement;
        }
        return true;
    });
}

function makeEl(tag = 'div', doc: any = null): any {
    const classes = new Set<string>();
    const listeners: Record<string, Function[]> = {};
    const el: any = {
        tagName: tag.toLowerCase(),
        ownerDocument: doc,
        id: '',
        parentElement: null,
        parentNode: null,
        children: [],
        dataset: {},
        attrs: {},
        styleMap: new Map<string, string>(),
        style: {
            setProperty: (k: string, v: string) => { el.styleMap.set(k, String(v)); },
            removeProperty: (k: string) => { el.styleMap.delete(k); },
            getPropertyValue: (k: string) => el.styleMap.get(k) || '',
        },
        isConnected: true,
        scrollTop: 0,
        clientWidth: 0,
        clientHeight: 0,
        disabled: false,
        _text: '',
        _html: '',
        get textContent() { return this._text; },
        set textContent(v: string) { this._text = String(v); this.children = []; },
        get innerHTML() { return this._html; },
        set innerHTML(v: string) { this._html = String(v); this.children = []; },
        get className() { return [...classes].join(' '); },
        set className(v: string) {
            classes.clear();
            for (const c of String(v).split(/\s+/).filter(Boolean)) classes.add(c);
        },
        classList: {
            add(...names: string[]) { for (const n of names) classes.add(n); },
            remove(...names: string[]) { for (const n of names) classes.delete(n); },
            contains(n: string) { return classes.has(n); },
            toggle(n: string, on?: boolean) {
                const next = on === undefined ? !classes.has(n) : !!on;
                if (next) classes.add(n); else classes.delete(n);
                return next;
            },
        },
        append(...nodes: any[]) { for (const n of nodes) el.appendChild(n); },
        after(node: any) {
            if (!el.parentElement) return;
            el.parentElement.insertBefore(node, el.parentElement.children[el.parentElement.children.indexOf(el) + 1] || null);
            // insertBefore 把目标放在 ref 之前：无 ref 即追加到末尾
        },
        appendChild(node: any) {
            if (node.parentElement) node.parentElement.children = node.parentElement.children.filter((c: any) => c !== node);
            node.parentElement = el;
            node.parentNode = el;
            el.children.push(node);
            return node;
        },
        insertBefore(node: any, ref: any) {
            node.parentElement = el;
            node.parentNode = el;
            const at = el.children.indexOf(ref);
            if (at < 0) el.children.push(node);
            else el.children.splice(at, 0, node);
            return node;
        },
        contains(other: any) {
            let cur = other;
            while (cur) {
                if (cur === el) return true;
                cur = cur.parentElement;
            }
            return false;
        },
        setAttribute(name: string, val: any) { el.attrs[name] = String(val); if (name === 'id') el.id = String(val); },
        getAttribute(name: string) { return name in el.attrs ? el.attrs[name] : null; },
        removeAttribute(name: string) { delete el.attrs[name]; },
        addEventListener(type: string, fn: Function) { (listeners[type] = listeners[type] || []).push(fn); },
        removeEventListener(type: string, fn?: Function) {
            if (!fn) { listeners[type] = []; return; }
            listeners[type] = (listeners[type] || []).filter(f => f !== fn);
        },
        focus() { if (el.ownerDocument) el.ownerDocument.activeElement = el; el.focused = (el.focused || 0) + 1; },
        scrollIntoView() {},
        getBoundingClientRect() {
            return {width: el.clientWidth, height: el.clientHeight, left: 0, top: 0, right: el.clientWidth, bottom: el.clientHeight};
        },
        querySelector(sel: string) { return el.querySelectorAll(sel)[0] || null; },
        querySelectorAll(sel: string) {
            const out: any[] = [];
            const walk = (node: any) => {
                for (const child of node.children) {
                    if (matches(child, sel)) out.push(child);
                    walk(child);
                }
            };
            walk(el);
            return out;
        },
        fire(type: string, event: any = {}) {
            const ev = {stopPropagation() {}, preventDefault() {}, button: 0, ...event};
            for (const fn of listeners[type] || []) fn(ev);
            return ev;
        },
    };
    return el;
}

function installDom() {
    const prevDoc = globalThis.document;
    const prevRO = (globalThis as any).ResizeObserver;
    const prevMO = (globalThis as any).MutationObserver;
    const roInstances: any[] = [];
    const doc: any = {
        createElement: (tag: string) => makeEl(tag, doc),
        body: null,
        activeElement: null,
        defaultView: null,
    };
    doc.defaultView = makeEl('window', doc);
    doc.body = makeEl('body', doc);
    globalThis.document = doc as any;
    (globalThis as any).ResizeObserver = class {
        cb: any;
        constructor(cb: any) { this.cb = cb; roInstances.push(this); }
        observe() {}
        disconnect() {}
    };
    (globalThis as any).MutationObserver = class {
        observe() {}
        disconnect() {}
    };
    return {
        doc,
        roInstances,
        restore() {
            globalThis.document = prevDoc;
            (globalThis as any).ResizeObserver = prevRO;
            (globalThis as any).MutationObserver = prevMO;
        },
    };
}

const flushMicro = () => new Promise((resolve) => setTimeout(resolve, 0));

function makeStaticTree(doc: any, panelWidth: number) {
    const panel = makeEl('aside', doc);
    panel.id = 'ai-panel';
    panel.clientWidth = panelWidth;
    panel.clientHeight = 700;
    const head = makeEl('div', doc);
    head.className = 'ai-head';
    const titleRow = makeEl('div', doc);
    titleRow.className = 'ai-head-title-row';
    const chips = makeEl('div', doc);
    chips.id = 'ai-head-chips';
    const actions = makeEl('div', doc);
    actions.className = 'ai-head-actions';
    const sideBtn = makeEl('button', doc);
    sideBtn.id = 'ai-side-btn';
    actions.appendChild(sideBtn);
    titleRow.append(chips, actions);
    head.appendChild(titleRow);
    // createAIDomRefs 中 required() 的必需节点
    const ids = ['#ai-messages', '#ai-slash', '#ai-dialog', '#ai-queue', '#ai-takeover', '#ai-input', '#ai-suggestion'];
    const requiredEls = ids.map((sel) => {
        const d = makeEl('div', doc);
        d.id = sel.slice(1);
        panel.appendChild(d);
        return d;
    });
    const root = makeEl('aside', doc);
    root.id = 'ai-summary-panel';
    root.clientHeight = 700;
    const resizer = makeEl('div', doc);
    resizer.className = 'ai-summary-resizer';
    const sumHead = makeEl('div', doc);
    sumHead.className = 'ai-summary-head';
    const sumTitle = makeEl('span', doc);
    sumTitle.className = 'ai-summary-title';
    sumTitle.textContent = '摘要';
    sumHead.appendChild(sumTitle);
    const bodyRoot = makeEl('div', doc);
    bodyRoot.className = 'ai-summary-body';
    bodyRoot.clientHeight = 560;
    const foot = makeEl('div', doc);
    foot.className = 'ai-summary-foot';
    const list = makeEl('div', doc);
    list.id = 'ai-sum-changes-list';
    list.className = 'ai-sum-changes-list hidden';
    foot.appendChild(list);
    root.append(resizer, sumHead, bodyRoot, foot);
    panel.append(head, root);
    // 用真实 createAIDomRefs 装配（内部经工厂创建 #ai-summary-btn 与 #ai-changes）
    const el = createAIDomRefs(panel);
    return {
        panel, root, el, toggleBtn: el.summaryBtn as any, changesBtn: el.changesBtn as any, changesCount: el.changesCount as any,
        changesList: list as any, bodyRoot, sideBtn, actions,
    };
}

function makeEnv(over: any = {}) {
    const env = installDom();
    const tree = makeStaticTree(env.doc, over.width || 380);
    let session: any = over.session || {id: 's1', title: '会话 1', changes: [], messages: []};
    const settings: Record<string, any> = {aiSummaryOpen: over.aiSummaryOpen === true, aiSummaryWidth: over.widthPref ?? 300};
    const persistCalls: number[] = [];
    const legacyHidden: string[] = [];
    const openedPaths: string[] = [];

    let agentsStats = over.agentsStats || {agentsTotal: 4, agentsRunning: 2, termsTotal: 3, termsRunning: 1};
    const timersState = {visible: false, count: 0, timeText: '', ...(over.timers || {})};
    const mailboxState = {count: over.mailboxCount || 0};
    const schedulesState = {visible: !!over.scheduleCount, count: over.scheduleCount || 0, text: over.scheduleCount ? String(over.scheduleCount) : ''};

    let termsDeferred: {resolve: (v?: boolean) => void; reject: (e?: any) => void}[] = [];
    const renderPopCalls: string[] = [];
    const schedulePopOpts: any[] = [];

    // 变更部分用真实 ai-changes-ui 模块，与摘要底部内嵌列表端到端联动
    const changesReal = createAIChangesUI({
        backend: {} as any,
        currentSession: () => session,
        el: tree.el,
        flash: () => {},
        getScopeRoot: () => '/root',
        openPath: (p) => { openedPaths.push(String(p)); },
        openVirtualDoc: null,
        panel: tree.panel,
        scopeRootOf: null,
    });
    changesReal.updateChangesUI();

    const deps: AISummaryPanelDeps = {
        elements: {panel: tree.panel, root: tree.root, toggleBtn: tree.toggleBtn},
        settings, persistLight: () => { persistCalls.push(settings.aiSummaryOpen); },
        currentSession: () => session,
        subagents: {
            hudSummaryStats: () => agentsStats,
            renderChipsPop: (kind, opts) => {
                renderPopCalls.push(kind);
                const host = opts?.host;
                if (host) {
                    host.textContent = '';
                    const row = makeEl('div', env.doc);
                    row.className = 'ai-chips-row';
                    row.dataset.rowKey = kind + '-row-1';
                    host.appendChild(row);
                }
            },
            prepareSummaryTerms: () => new Promise<boolean | void>((resolve, reject) => { termsDeferred.push({resolve, reject}); }),
            hideChipsPop: () => { legacyHidden.push('chips'); },
        },
        timers: {
            renderPop: (host) => { host.textContent = ''; const r = makeEl('div', env.doc); r.className = 'ai-timer-row'; host.appendChild(r); },
            unmountPop: () => { renderPopCalls.push('unmount-timers'); },
            summaryState: () => ({...timersState}),
        },
        schedules: {
            renderSchedulePop: (host, opts) => { host.textContent = ''; schedulePopOpts.push(opts); },
            summaryState: () => ({...schedulesState}),
            renderChip: () => { renderPopCalls.push('refresh-schedules'); },
        },
        mailbox: {count: () => mailboxState.count, renderInto: (host) => { host.textContent = ''; }},
        pending: {
            list: () => (session.pendingAsks || []),
            renderPop: (host) => {
                host.textContent = '';
                for (const item of (session.pendingAsks || [])) {
                    const btn = makeEl('button', env.doc);
                    btn.className = 'ai-chips-row-main';
                    btn.dataset.rowKey = 'ask:' + item.key;
                    btn.textContent = item.question;
                    host.appendChild(btn);
                }
            },
        },
        changes: changesReal,
        worktree: {openChipDialog: () => {}},
        desktop: {
            enabledOn: () => !!session.desktopEnabled,
            activeOn: () => !!session.desktopActive,
            openTab: () => {},
            toggle: () => {},
        },
        hideLegacyOverlays: () => { legacyHidden.push('all'); },
    };

    const handle = createAiSummaryPanel(deps);
    const secEl = (kind: string) => tree.root.querySelector(`.ai-sum-sec[data-kind="${kind}"]`);
    const secBody = (kind: string) => tree.root.querySelector(`#ai-sum-sec-body-${kind}`);
    const secMeta = (kind: string) => {
        const s = secEl(kind);
        return s ? s.querySelector('.ai-sum-sec-meta').textContent : null;
    };

    return {
        ...env, tree, handle, deps, settings, persistCalls, legacyHidden,
        secEl, secBody, secMeta, openedPaths, changesReal,
        stackSize: () => overlayStack.size(),
        stackHasDrawer: () => overlayStack.has('ai-summary-drawer'),
        dispatchEsc: () => overlayStack.dispatchEscape({
            key: 'Escape', shiftKey: false, defaultPrevented: false,
            preventDefault() { (this as any).defaultPrevented = true; },
            stopImmediatePropagation() {},
        } as any),
        getRenderPopCalls: () => renderPopCalls,
        getTermsDeferred: () => termsDeferred,
        schedulePopOpts,
        setSession: (s: any) => { session = s; changesReal.updateChangesUI(); },
        setAgentsStats: (s: any) => { agentsStats = s; },
        timersState, mailboxState, schedulesState,
        cleanup: () => { handle.dispose(); env.restore(); },
    };
}

// ---------- ① 纯函数与宽度边界 ----------

test('宽度与模式纯函数：250–440 钳制、抽屉宽上限与比例、拖拽上限', () => {
    assert.equal(clampSummaryWidth(undefined), SUMMARY_DEFAULT_WIDTH);
    assert.equal(clampSummaryWidth('abc'), 300);
    assert.equal(clampSummaryWidth(100), 250);
    assert.equal(clampSummaryWidth(999), 440);
    assert.equal(clampSummaryWidth(333.4), 333);
    assert.equal(drawerWidthFor(380), 300);
    assert.equal(drawerWidthFor(200), 172);
    assert.equal(maxSplitDragWidth(760), 380);
    assert.equal(maxSplitDragWidth(1000), 440);
});

test('§4.1 宽度判定表：W−S ≥ 380 并排，否则抽屉', () => {
    assert.equal(resolveSummaryMode(380, 300), 'drawer');
    assert.equal(resolveSummaryMode(640, 260), 'split');
    assert.equal(resolveSummaryMode(679, 300), 'drawer');
    assert.equal(resolveSummaryMode(680, 300), 'split');
    assert.equal(resolveSummaryMode(760, 440), 'drawer');

    const base = {panelVisible: true, groupMode: false, floatCollapsed: false, prefOpen: true, drawerOpen: false, prefWidth: 300};
    assert.deepEqual(deriveSummaryVisibility({...base, panelWidth: 760}), {available: true, effectiveOpen: true, mode: 'split', width: 300});
    assert.deepEqual(deriveSummaryVisibility({...base, panelWidth: 679}), {available: true, effectiveOpen: false, mode: 'drawer', width: 300});
    assert.deepEqual(deriveSummaryVisibility({...base, panelWidth: 679, drawerOpen: true}), {available: true, effectiveOpen: true, mode: 'drawer', width: 300});
    assert.equal(deriveSummaryVisibility({...base, panelWidth: 760, groupMode: true}).available, false);
});

// ---------- ② 待答周期 ----------

test('待处理提问周期：初次默认展开、同批手动折叠不强开、清零后下一批再展开一次', () => {
    const tracker = createPendingCycleTracker();
    const openSet = new Set<string>();
    assert.equal(tracker.observe('A', 2, openSet), true);
    assert.ok(openSet.has('pending'));

    tracker.setManual('A', false, 2);
    assert.equal(tracker.observe('A', 3, openSet), false, '同批增加不强开');
    tracker.observe('A', 0, openSet);
    assert.equal(tracker.observe('A', 1, openSet), true, '清零后下一批再自动展开');
    tracker.setManual('A', false, 1);

    // 切到会话 B 初次默认展开，切回 A 恢复 A 的记忆
    assert.equal(tracker.observe('B', 0, openSet), true);
    assert.equal(tracker.observe('A', 1, openSet), false);
});

// ---------- ③ 摘要 DOM 行为 ----------

test('聊天摘要展示全部任务和实时进度，清空或切回工作会话时隐藏', async () => {
    const session = {id:'chat', mode:'chat', workTools:true, todos:[
        {status:'completed', content:'第一步'}, {status:'in_progress', content:'第二步'}, {status:'pending', content:'第三步'},
    ]};
    const e = makeEnv({width:900, aiSummaryOpen:true, session});
    try {
        assert.equal(e.secMeta('todos'), '已完成 1/3');
        e.secEl('todos').querySelector('.ai-sum-sec-head').fire('click');
        const texts = () => Array.from(e.secBody('todos').querySelectorAll('.ai-todo-text'), (n:any) => n.textContent);
        assert.deepEqual(texts(), ['第一步','第二步','第三步']);
        session.todos = [{status:'completed', content:'收尾'}];
        e.handle.invalidate('todos');
        await flushMicro();
        assert.equal(e.secMeta('todos'), '已完成 1/1');
        assert.deepEqual(texts(), ['收尾']);
        session.todos = [];
        e.handle.invalidate('todos');
        assert.ok(e.secEl('todos').classList.contains('hidden'));
        assert.deepEqual(texts(), []);
        e.setSession({id:'work', mode:'work', todos:[{status:'pending',content:'工作任务'}]});
        e.handle.invalidate('session');
        assert.ok(e.secEl('todos').classList.contains('hidden'));
    } finally {
        e.cleanup();
    }
});

test('默认折叠：仅待处理提问展开，其余分区与底部变更全部折叠，且无胶囊元素', () => {
    const e = makeEnv({width: 900, aiSummaryOpen: true});
    try {
        assert.equal(e.handle.isOpen(), true);
        assert.equal(e.handle.mode(), 'split');
        for (const kind of ['pending', 'desktop', 'agents', 'terms', 'timers', 'mailbox', 'schedules', 'worktree']) {
            const s = e.secEl(kind);
            const expectedOpen = kind === 'pending';
            assert.equal(s.dataset.open, String(expectedOpen), kind + ' 默认开合不符');
            assert.equal(e.secBody(kind).classList.contains('hidden'), !expectedOpen);
        }
        assert.ok(e.tree.changesList.classList.contains('hidden'), '底部变更默认折叠');
        assert.equal(e.tree.root.querySelectorAll('.ai-chip').length, 0, '摘要内不得出现 .ai-chip');
        assert.equal(e.tree.panel.classList.contains('ai-summary-open'), true);
    } finally {
        e.cleanup();
    }
});

test('业务状态 meta 来自业务 getter 而非隐藏胶囊 DOM；多分区可同时展开', () => {
    const e = makeEnv({
        width: 900, aiSummaryOpen: true, timers: {visible: true, count: 1, timeText: '04:32'},
    });
    try {
        // 故意在隐藏胶囊容器里塞旧值：摘要 meta 不读它
        const stale = makeEl('span', e.doc);
        stale.textContent = '999';
        e.tree.panel.querySelector('#ai-head-chips').appendChild(stale);

        assert.equal(e.secMeta('agents'), '2 运行 · 共 4');
        assert.equal(e.secMeta('terms'), '1 运行 · 共 3');
        assert.equal(e.secMeta('timers'), '04:32');

        // 手动展开 agents 和 terms：pending 保持展开（手风琴多开不互斥）
        e.secEl('agents').querySelector('.ai-sum-sec-head').fire('click');
        e.secEl('terms').querySelector('.ai-sum-sec-head').fire('click');
        assert.equal(e.secEl('agents').dataset.open, 'true');
        assert.equal(e.secEl('terms').dataset.open, 'true');
        assert.equal(e.secEl('pending').dataset.open, 'true');

        e.secEl('pending').querySelector('.ai-sum-sec-head').fire('click');
        assert.equal(e.secEl('pending').dataset.open, 'false');
        assert.equal(e.secEl('agents').dataset.open, 'true');
    } finally {
        e.cleanup();
    }
});

test('条件分区隐藏时卸载正文并退出展开态，再次出现时默认折叠', async () => {
    const e = makeEnv({width: 900, aiSummaryOpen: true, timers: {visible: true, count: 1, timeText: '01:00'}});
    try {
        e.secEl('timers').querySelector('.ai-sum-sec-head').fire('click');
        assert.equal(e.secEl('timers').dataset.open, 'true');
        e.timersState.visible = false;
        e.timersState.count = 0;
        e.handle.invalidate('timers');
        await flushMicro();
        assert.ok(e.secEl('timers').classList.contains('hidden'));
        e.timersState.visible = true;
        e.timersState.count = 2;
        e.handle.invalidate('timers');
        await flushMicro();
        assert.ok(!e.secEl('timers').classList.contains('hidden'));
        assert.equal(e.secEl('timers').dataset.open, 'false', '条件分区重现时默认折叠');
    } finally {
        e.cleanup();
    }
});

test('默认 380px 停靠：打开走临时抽屉并经 attachDismissibleLayer 进真实弹层栈；Esc 由栈分发关闭且层级介于底栏与对话框之间', () => {
    const e = makeEnv({width: 380});
    try {
        const size0 = e.stackSize();
        assert.equal(e.handle.isOpen(), false, '首次默认关闭');
        e.tree.toggleBtn.fire('click');
        assert.equal(e.handle.isOpen(), true);
        assert.equal(e.handle.mode(), 'drawer');
        assert.equal(e.settings.aiSummaryOpen, false, '临时抽屉不改 aiSummaryOpen 偏好');
        assert.equal(e.persistCalls.length, 0, '临时抽屉不落盘');
        assert.equal(e.stackHasDrawer(), true);
        assert.equal(e.stackSize(), size0 + 1, '恰好注册一个栈条目');
        const inlineZ = Number(e.tree.root.style.getPropertyValue('z-index'));
        assert.ok(inlineZ >= 1100 && inlineZ < 3100, '抽屉内联层级应高于底栏 25 且低于 modal-shell 对话框 3100，实际 ' + inlineZ);
        assert.ok(e.legacyHidden.includes('all'), '打开摘要先收起旧浮层');

        // 摘要打开期间请求旧同类浮层被拦截到对应分区
        assert.equal(e.handle.openFromExternal('agents'), true);
        assert.equal(e.secEl('agents').dataset.open, 'true');
        assert.equal(e.tree.changesBtn.getAttribute('aria-expanded'), 'false');

        // Esc 由真实弹层栈 dispatchEscape 分发
        assert.equal(e.dispatchEsc(), true);
        assert.equal(e.handle.isOpen(), false);
        assert.equal(e.stackHasDrawer(), false, '栈条目已移除');
        assert.equal(e.stackSize(), size0);
        assert.equal(e.tree.root.style.getPropertyValue('z-index'), '', '关闭后还原内联 z-index，回到并排 CSS 层级');
        assert.equal(e.settings.aiSummaryOpen, false);
        assert.equal(e.tree.toggleBtn.attrs['aria-expanded'], 'false');
        assert.equal(e.tree.panel.classList.contains('ai-summary-open'), false);
    } finally {
        e.cleanup();
    }
});

test('并排偏好在宽→窄→宽切换中保留：窄屏不自动弹抽屉，恢复宽屏按偏好重新并排', () => {
    const e = makeEnv({width: 760, aiSummaryOpen: true});
    try {
        assert.equal(e.handle.isOpen(), true);
        assert.equal(e.handle.mode(), 'split');

        // 缩到 679px（679-300=379 < 380）：收起分栏，偏好仍是 true，不弹抽屉，不再写设置
        e.tree.panel.clientWidth = 679;
        e.roInstances[0].cb();
        assert.equal(e.handle.isOpen(), false);
        assert.equal(e.settings.aiSummaryOpen, true);
        assert.equal(e.persistCalls.length, 0);
        assert.equal(e.stackHasDrawer(), false, '窄屏不自动弹抽屉');

        // 回到 680px（680-300=380）：恢复并排
        e.tree.panel.clientWidth = 680;
        e.roInstances[0].cb();
        assert.equal(e.handle.isOpen(), true);
        assert.equal(e.handle.mode(), 'split');

        // 宽屏手动关闭后写设置并落盘
        e.tree.toggleBtn.fire('click');
        assert.equal(e.handle.isOpen(), false);
        assert.equal(e.settings.aiSummaryOpen, false);
        assert.deepEqual(e.persistCalls, [false]);
    } finally {
        e.cleanup();
    }
});

test('摘要打开期间开关不重复入栈、连续开关 50 次无残留栈条目', () => {
    const e = makeEnv({width: 380});
    try {
        const size0 = e.stackSize();
        for (let i = 0; i < 25; i++) {
            e.handle.toggle();
            assert.equal(e.handle.isOpen(), true);
            assert.equal(e.stackSize(), size0 + 1, '每次打开恰好一个栈条目');
            e.handle.toggle();
            assert.equal(e.handle.isOpen(), false);
            assert.equal(e.stackSize(), size0, '经开关按钮关闭无残留栈条目');
        }
        for (let i = 0; i < 25; i++) {
            e.handle.toggle();
            assert.equal(e.handle.isOpen(), true);
            assert.equal(e.stackSize(), size0 + 1);
            e.handle.close();
            assert.equal(e.handle.isOpen(), false);
            assert.equal(e.stackSize(), size0, '第 ' + i + ' 次经 close 接口关闭无残留栈条目');
        }
    } finally {
        e.cleanup();
    }
});

test('底部变更：展开显示倒序记录、0 条禁用常显并收起清空、恢复记录重新可用但保持折叠', () => {
    const session = {
        id: 's1',
        changes: [
            {path: '/a.ts', added: 10, removed: 2, time: 1},
            {path: '/b.ts', added: 5, removed: 3, time: 2},
        ],
    };
    const e = makeEnv({width: 900, aiSummaryOpen: true, session});
    try {
        assert.equal(e.tree.changesBtn.disabled, false);
        e.tree.changesBtn.fire('click');
        assert.equal(e.tree.changesList.classList.contains('hidden'), false);
        assert.equal(e.tree.changesList.children.length, 2);
        assert.equal(e.tree.changesList.children[0].dataset.changePath, '/b.ts', '最新记录在前');
        assert.equal(e.tree.changesBtn.getAttribute('aria-expanded'), 'true');
        e.tree.changesList.children[0].fire('click');
        assert.deepEqual(e.openedPaths, ['/b.ts']);
        assert.equal(e.tree.changesList.classList.contains('hidden'), false, '点击文件后列表保持展开');

        session.changes = [];
        e.changesReal.updateChangesUI();
        assert.equal(e.tree.changesBtn.disabled, true);
        assert.equal(e.tree.changesList.classList.contains('hidden'), true);
        assert.equal(e.tree.changesList.children.length, 0);

        session.changes = [{path: '/c.ts', added: 1, removed: 0, time: 3}];
        e.changesReal.updateChangesUI();
        assert.equal(e.tree.changesBtn.disabled, false);
        assert.equal(e.tree.changesList.classList.contains('hidden'), true, '恢复记录时仍默认折叠');
    } finally {
        e.cleanup();
    }
});

test('群聊模式隐藏开关与面板并撤销并排让位；切会话折叠变更列表并清旧正文', () => {
    const sessionA = {id: 'A', changes: [{path: '/a.ts', added: 1, removed: 0}], pendingAsks: [{key: 'k1', question: 'Q1'}]};
    const e = makeEnv({width: 900, aiSummaryOpen: true, session: sessionA});
    try {
        e.tree.changesBtn.fire('click');
        assert.equal(e.tree.changesList.classList.contains('hidden'), false);

        // 切会话到 B（B 首次进入待答默认展开，旧会话变更列表收起）
        e.setSession({id: 'B', changes: [], pendingAsks: []});
        e.handle.invalidate('session');
        assert.equal(e.tree.changesList.classList.contains('hidden'), true);
        assert.equal(e.secMeta('pending'), '0');
        assert.equal(e.secEl('pending').dataset.open, 'true');

        // 切群聊
        e.tree.panel.classList.add('ai-group-mode');
        e.handle.relayout();
        assert.equal(e.handle.isOpen(), false);
        assert.ok(e.tree.toggleBtn.classList.contains('hidden'));
        assert.equal(e.tree.panel.classList.contains('ai-summary-open'), false);

        // 退出群聊：偏好 aiSummaryOpen 仍为 true，宽屏恢复并排
        e.tree.panel.classList.remove('ai-group-mode');
        e.handle.relayout();
        assert.equal(e.handle.isOpen(), true);
        assert.ok(!e.tree.toggleBtn.classList.contains('hidden'));
    } finally {
        e.cleanup();
    }
});

test('后台终端展开触发对账；收起后迟到的对账回包不重绘该分区', async () => {
    const e = makeEnv({width: 900, aiSummaryOpen: true});
    try {
        e.secEl('terms').querySelector('.ai-sum-sec-head').fire('click');
        assert.equal(e.getTermsDeferred().length, 1, '展开触发 prepareSummaryTerms');
        const rendersBefore = e.getRenderPopCalls().filter(k => k === 'terms').length;

        // 在回包前收起分区：收起清理会使旧请求序号失效
        e.secEl('terms').querySelector('.ai-sum-sec-head').fire('click');
        e.getTermsDeferred()[0].resolve();
        await flushMicro();
        const rendersAfter = e.getRenderPopCalls().filter(k => k === 'terms').length;
        assert.equal(rendersAfter, rendersBefore, '收起后迟到回包不重绘正文');
        assert.equal(e.secEl('terms').dataset.open, 'false');
    } finally {
        e.cleanup();
    }
});

// ---------- ④ 静态 HTML 模板结构 ----------

test('index.html 静态模板与 createAIDomRefs 集成：无新增静态裸 button，摘要骨架 ID 唯一，#ai-changes 只由工厂放进摘要底栏', () => {
    const html = readFileSync(new URL('../../../index.html', import.meta.url), 'utf8');
    assert.equal((html.match(/id="ai-summary-panel"/g) || []).length, 1, '摘要骨架 ID 唯一');
    assert.ok(!html.includes('id="ai-changes"'), '模板里不再有旧的静态 #ai-changes 按钮');
    assert.ok(!html.includes('id="ai-summary-btn"'), '模板里不写静态 #ai-summary-btn，避免裸 button');

    const asideMatch = /<aside id="ai-summary-panel"[\s\S]*?<\/aside>/.exec(html);
    assert.ok(asideMatch, '找到 #ai-summary-panel 静态结构');
    assert.ok(!/<button\b/.test(asideMatch[0]), '摘要静态骨架内无 <button>（按钮统一经 core/ui 工厂创建）');

    // 用模板片段 + createAIDomRefs 实跑一遍挂载位置（createAiSummaryPanel 内部再挂收起按钮与列表监听）
    const env = installDom();
    try {
        const tree = makeStaticTree(env.doc, 900);
        assert.equal(tree.el.changesBtn.parentElement, tree.root.querySelector('.ai-summary-foot'));
        assert.equal(tree.el.changesBtn.type, 'button');
        assert.equal(tree.el.changesBtn.disabled, true);
        assert.ok(tree.el.changesBtn.querySelector('#ai-changes-count'));
        assert.equal(tree.el.summaryBtn.parentElement, tree.actions);
        assert.equal(tree.actions.children[tree.actions.children.indexOf(tree.sideBtn) + 1], tree.el.summaryBtn, '开关紧挨 #ai-side-btn');
    } finally {
        env.restore();
    }
});

// ---------- ⑤ ai-changes-ui 真实模块：计数、禁用、汇总与内嵌列表 ----------

test('summarizeChangeRecords：按记录条数与增删行数求和', () => {
    assert.deepEqual(summarizeChangeRecords(null), {count: 0, added: 0, removed: 0});
    assert.deepEqual(summarizeChangeRecords([
        {path: '/a', added: 8, removed: 1}, {path: '/a', added: 4, removed: 2},
    ]), {count: 2, added: 12, removed: 3});
});

test('ai-changes-ui：底部按钮去胶囊隐藏逻辑、0 条禁用、内嵌列表倒序且点击 openPath 保持展开', () => {
    const env = installDom();
    try {
        const session: any = {id: 's1', changes: []};
        const panel = makeEl('div', env.doc);
        const changesBtn = makeEl('button', env.doc);
        const changesCount = makeEl('span', env.doc);
        const changesStat = makeEl('span', env.doc);
        changesStat.className = 'ai-sum-changes-stat';
        changesBtn.append(changesCount, changesStat);
        const changesPop = makeEl('div', env.doc);
        changesPop.className = 'ai-popover hidden';
        const host = makeEl('div', env.doc);
        const opened: string[] = [];

        const mod = createAIChangesUI({
            backend: {} as any,
            currentSession: () => session,
            el: {changesBtn, changesCount, changesPop} as any,
            flash: () => {},
            getScopeRoot: () => '/root',
            openPath: (p) => { opened.push(String(p)); },
            openVirtualDoc: null,
            panel,
            scopeRootOf: null,
        });

        let listenerHits = 0;
        mod.setChangesViewListener(() => { listenerHits++; });

        mod.updateChangesUI();
        assert.equal(changesBtn.disabled, true);
        assert.equal(changesCount.textContent, '0');
        assert.ok(!changesBtn.classList.contains('hidden'), '0 条也保持显示');
        assert.equal(changesStat.children.length, 0, '0 条清空增删汇总');

        session.changes = [
            {path: '/root/src/a.ts', relPath: 'src/a.ts', added: 10, removed: 2, time: 1000},
            {path: '/root/src/b.ts', relPath: 'src/b.ts', added: 3, removed: 1, time: 2000},
        ];
        mod.updateChangesUI();
        assert.equal(changesBtn.disabled, false);
        assert.equal(changesCount.textContent, '2');
        assert.equal(changesStat.children[0].textContent, '+13');
        assert.equal(changesStat.children[1].textContent, '−3');
        assert.ok(listenerHits >= 2);

        mod.renderChangesListInto(host);
        assert.equal(host.children.length, 2);
        assert.ok(host.children[0].textContent === '' || host.children[0].querySelector('.ai-change-path').textContent.includes('b.ts'));
        host.children[0].fire('click');
        assert.deepEqual(opened, ['/root/src/b.ts']);
        assert.equal(host.children.length, 2, '点击打开文件后内嵌列表不被收起清空');
    } finally {
        env.restore();
    }
});

// ---------- 子代理审查修复回归 ----------

test('切会话即使只收到 hud 失效或 relayout（无单独 session 失效）也立即重绘所有仍展开分区（含 desktop）', () => {
    const e = makeEnv({
        width: 1200, aiSummaryOpen: true,
        session: {id: 's1', changes: [], desktopEnabled: true, desktopActive: true},
    });
    try {
        assert.equal(e.handle.mode(), 'split');
        e.handle.openSection('desktop');
        e.handle.openSection('agents');
        assert.ok(e.secBody('desktop').querySelector('.ai-sum-kv'), 's1 桌面控制正文已渲染');

        e.setSession({id: 's2', title: '会话 2', changes: [], desktopEnabled: true, desktopActive: false, messages: []});
        e.handle.invalidate('hud');
        const kv2 = e.secBody('desktop').querySelector('.ai-sum-kv');
        assert.ok(kv2, '切会话后 desktop 正文不空白');
        assert.ok(kv2.textContent.includes('尚未进入控制模式'), '正文内容属于新会话 s2');
        assert.ok(e.secBody('agents').querySelector('.ai-chips-row'), 'agents 正文同样重绘');

        e.setSession({id: 's3', title: '会话 3', changes: [], desktopEnabled: true, desktopActive: true, messages: []});
        e.handle.relayout();
        const kv3 = e.secBody('desktop').querySelector('.ai-sum-kv');
        assert.ok(kv3 && kv3.textContent.includes('正在控制你的电脑'), 'relayout 先发现切会话时也立即重绘');
    } finally {
        e.cleanup();
    }
});

test('摘要定时分区固定按当前会话渲染（currentSessionOnly: true）', () => {
    const e = makeEnv({width: 1200, aiSummaryOpen: true, scheduleCount: 2});
    try {
        e.handle.openSection('schedules');
        const last = e.schedulePopOpts[e.schedulePopOpts.length - 1];
        assert.ok(last && last.currentSessionOnly === true && last.showTitle === false);
    } finally {
        e.cleanup();
    }
});

test('摘要打开时不可见分区的外部请求仍消费拦截（返回 true 不回落旧浮层）', () => {
    const e = makeEnv({width: 1200, aiSummaryOpen: true, mailboxCount: 0});
    try {
        assert.equal(e.secEl('mailbox').classList.contains('hidden'), true, '信箱 0 条时整区隐藏');
        assert.equal(e.handle.openFromExternal('mailbox'), true, '返回 true 阻止 toggleChipsPop 弹旧浮层');
        assert.equal(e.secEl('mailbox').dataset.open, 'false');
        assert.equal(e.handle.isOpen(), true);
    } finally {
        e.cleanup();
    }
});

test('后台终端对账返回 false 时展示重试入口，点击重试成功后移除', async () => {
    const e = makeEnv({width: 1200, aiSummaryOpen: true});
    try {
        e.handle.openSection('terms');
        assert.equal(e.getTermsDeferred().length, 1);
        e.getTermsDeferred()[0].resolve(false);
        await flushMicro();
        await flushMicro();
        const retry = e.secBody('terms').querySelector('.ai-sum-action-btn');
        assert.ok(retry && retry.textContent.includes('后台任务对账失败'), '显示对账失败重试条');

        retry.fire('click');
        assert.equal(e.getTermsDeferred().length, 2, '点击重试触发第二次对账');
        e.getTermsDeferred()[1].resolve(true);
        await flushMicro();
        await flushMicro();
        assert.equal(e.secBody('terms').querySelector('.ai-sum-action-btn'), null, '对账恢复成功后重试条消失');
    } finally {
        e.cleanup();
    }
});

test('拖拽调宽：忽略非本次指针、pointercancel 还原不落盘、正常 pointerup 只保存一次', () => {
    const e = makeEnv({width: 1200, aiSummaryOpen: true});
    try {
        const win = e.doc.defaultView;
        const resizer = e.tree.root.querySelector('.ai-summary-resizer');
        resizer.fire('pointerdown', {pointerId: 11, clientX: 500, button: 0});
        win.fire('pointermove', {pointerId: 99, clientX: 420});
        assert.equal(e.tree.root.style.width, '300px', '第二根手指 move 不影响拖拽');
        win.fire('pointermove', {pointerId: 11, clientX: 450});
        assert.equal(e.tree.root.style.width, '350px');
        assert.equal(e.settings.aiSummaryWidth, 300, '拖动中途不改设置');
        win.fire('pointercancel', {pointerId: 11});
        assert.equal(e.tree.root.style.width, '300px', '取消拖拽还原起始宽度');
        assert.equal(e.settings.aiSummaryWidth, 300, '取消拖拽不落盘');
        assert.equal(e.persistCalls.length, 0);

        resizer.fire('pointerdown', {pointerId: 12, clientX: 500, button: 0});
        win.fire('pointermove', {pointerId: 12, clientX: 470});
        assert.equal(e.tree.root.style.width, '330px');
        win.fire('pointerup', {pointerId: 99, clientX: 470});
        assert.equal(e.settings.aiSummaryWidth, 300, '非本次指针的 pointerup 不结束拖拽');
        win.fire('pointerup', {pointerId: 12, clientX: 470});
        assert.equal(e.settings.aiSummaryWidth, 330, '松手保存最终宽度');
        assert.equal(e.persistCalls.length, 1);
        win.fire('pointerup', {pointerId: 12, clientX: 470});
        assert.equal(e.persistCalls.length, 1, '重复 pointerup 不重复落盘');
    } finally {
        e.cleanup();
    }
});

test('dispose 后外部按钮与拖拽监听全部解绑、内部节点清空、可重复调用', () => {
    const e = makeEnv({width: 1200, aiSummaryOpen: true});
    try {
        e.tree.bodyRoot.children.length;
        assert.ok(e.tree.bodyRoot.children.length > 0);
        const persistBefore = e.persistCalls.length;
        e.handle.dispose();
        e.handle.dispose();
        e.tree.toggleBtn.fire('click');
        assert.equal(e.handle.isOpen(), false);
        assert.equal(e.persistCalls.length, persistBefore, 'dispose 后点标题栏开关不再改设置或落盘');
        assert.equal(e.tree.bodyRoot.children.length, 0, '摘要内部分区节点已清理');
        assert.equal(e.tree.panel.classList.contains('ai-summary-open'), false);
    } finally {
        (e.tree.el.summaryBtn as any).fire('click');
        e.cleanup();
    }
});

test('抽屉悬浮卡变更列表 max-height 以面板高度为基准（不被展开前 auto 高度压扁）', () => {
    const e = makeEnv({
        width: 380,
        session: {id: 's1', changes: [{path: '/a.ts', added: 1, removed: 0, time: 1}], messages: []},
    });
    try {
        e.handle.toggle();
        assert.equal(e.handle.mode(), 'drawer');
        e.tree.root.clientHeight = 120; // 模拟 height:auto 卡片在列表展开前的实际高度
        e.handle.toggleChanges();
        assert.equal(e.tree.root.styleMap.get('--ai-sum-changes-max'), '385px', '700 * 0.55 = 385，而非 120 * 0.55');
    } finally {
        e.cleanup();
    }
});

test('Esc 关闭抽屉把焦点还给标题栏开关（restoreFocus 路径）', () => {
    const e = makeEnv({width: 380});
    try {
        e.tree.toggleBtn.fire('click');
        assert.equal(e.handle.mode(), 'drawer');
        const before = e.tree.toggleBtn.focused || 0;
        assert.equal(e.dispatchEsc(), true);
        assert.equal(e.handle.isOpen(), false);
        assert.ok((e.tree.toggleBtn.focused || 0) > before, 'Esc 关闭后焦点回到摘要开关');
    } finally {
        e.cleanup();
    }
});
