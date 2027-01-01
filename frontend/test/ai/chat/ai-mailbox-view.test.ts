// ai-mailbox-view.test.ts：会话信箱的胶囊与弹层（B30b）。
//
// 两条语义最要紧：
//   ① 只列**当前会话**（作者裁定）——后台会话的通知不串到本面板；
//   ② 弹层开着时后台冲刷消费了条目，内容与角标必须**原位刷新**（否则角标变了、列表还是旧的）。
//
// DOM 用极简桩：只实现 createElement / append / classList.toggle / dataset / addEventListener，
// 断言结构与文案，不测样式。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIMailboxView} from '../../../src/ai/chat/ai-mailbox-view.ts';
import {stripTypes} from '../../_helpers/source-normalize.ts';

function makeEl(tag = 'div') {
    const el: any = {
        tagName: tag, className: '', textContent: '', innerHTML: '',
        dataset: {}, children: [], listeners: {}, classes: new Set(),
        append(...nodes) { this.children.push(...nodes); },
        appendChild(node) { this.children.push(node); return node; },
        addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
        click() { for (const fn of this.listeners.click || []) fn(); },
    };
    el.classList = {
        toggle(name, on) { if (on) el.classes.add(name); else el.classes.delete(name); },
        has(name) { return el.classes.has(name); },
    };
    return el;
}

function installDoc() {
    const prev = globalThis.document;
    // 桩：只实现被测视图用到的 createElement，不是完整 Document —— 故走 any。
    globalThis.document = {createElement: (tag) => makeEl(tag)} as any;
    return () => { globalThis.document = prev; };
}

const notice = (extra = {}) => ({kind: 'bgjob', content: 'npm run build\n第二行', state: 'queued', ...extra});

function makeEnv(over: any = {}) {
    const chip = over.chip === undefined ? makeEl() : over.chip;
    if (chip) chip.classes.add('hidden');
    const calls = {counts: [], pops: [], hides: [], switches: []};
    const pending = over.pending || [];
    const view = createAIMailboxView({
        // 桩：被测视图只读 chipQueue 这一个 DOM 引用，不是完整 AIDomRefs —— 故走 any。
        el: {chipQueue: chip} as any,
        notices: {listPending: () => pending},
        session: {
            current: () => (over.current === undefined ? {id: 's1'} : over.current),
            byId: (id) => (over.sessions || {})[id] || null,
        },
        setChipCount: (node, n, level) => calls.counts.push({node, n, level}),
        popKind: () => over.popKind || '',
        renderPop: (kind) => calls.pops.push(kind),
        hidePop: () => calls.hides.push(true),
        switchSession: (id, reason) => calls.switches.push({id, reason}),
    });
    return {view, calls, chip};
}

// ── 角标 ───────────────────────────────────────────────────────────────────

test('只数当前会话的通知：后台会话的条目不进角标', () => {
    const {view} = makeEnv({
        current: {id: 's1'},
        pending: [
            {sessionId: 's1', items: [notice(), notice()]},
            {sessionId: 's2', items: [notice(), notice(), notice()]},
        ],
    });
    assert.equal(view.count(), 2);
    assert.deepEqual(view.groups().map((g) => g.sessionId), ['s1']);
});

test('没有当前会话时角标为 0（不遍历列表）', () => {
    const {view} = makeEnv({current: null, pending: [{sessionId: 's1', items: [notice()]}]});
    assert.equal(view.count(), 0);
    assert.deepEqual(view.groups(), []);
});

test('角标：0 条隐藏胶囊，有数据才显示并写数字', () => {
    const {view, calls, chip} = makeEnv({pending: []});
    view.updateChip();
    assert.equal(chip.classes.has('hidden'), true, '初始 hidden，0 条必须保持隐藏');
    assert.equal(calls.counts[0].n, 0);

    const env2 = makeEnv({pending: [{sessionId: 's1', items: [notice()]}]});
    env2.view.updateChip();
    assert.equal(env2.chip.classes.has('hidden'), false, '有数据必须摘掉 hidden');
    assert.equal(env2.calls.counts[0].n, 1);
});

test('角标：弹层正开着 mailbox 时原位重绘，别的类别不动', () => {
    const open = makeEnv({pending: [{sessionId: 's1', items: [notice()]}], popKind: 'mailbox'});
    open.view.updateChip();
    assert.deepEqual(open.calls.pops, ['mailbox']);

    const other = makeEnv({pending: [], popKind: 'timers'});
    other.view.updateChip();
    assert.deepEqual(other.calls.pops, [], '展开的是计时器时不该重画信箱');
});

test('没有胶囊节点时 updateChip 静默返回（浮窗可能没有这个节点）', () => {
    const {view, calls} = makeEnv({chip: null});
    view.updateChip();
    assert.deepEqual(calls.counts, []);
});

// ── 弹层内容 ───────────────────────────────────────────────────────────────

test('弹层：逐条渲染当前会话的通知，会话名取 byId，摘要取 content 首行', () => {
    const restore = installDoc();
    try {
        const {view} = makeEnv({
            pending: [{sessionId: 's1', items: [notice()]}],
            sessions: {s1: {id: 's1', title: '构建排查'}},
        });
        const host = makeEl();
        view.renderInto(host);
        const row = host.children[0];
        assert.equal(row.className, 'ai-mailbox-row ai-mailbox-bgjob');
        const meta = row.children[0].children[0];
        assert.deepEqual(meta.children.map((n) => n.textContent), ['构建排查', '后台命令', '待投递']);
        const text = row.children[0].children[1];
        assert.equal(text.textContent, 'npm run build', '摘要取第一行，不带换行后的内容');
    } finally { restore(); }
});

test('弹层：未知 kind 落「通知」且不加类别 class（外部数据不拼进 class）', () => {
    const restore = installDoc();
    try {
        const {view} = makeEnv({pending: [{sessionId: 's1', items: [notice({kind: 'evil" onclick="x'})]}]});
        const host = makeEl();
        view.renderInto(host);
        const row = host.children[0];
        assert.equal(row.className, 'ai-mailbox-row', '未知类别不加 class');
        assert.equal(row.children[0].children[0].children[1].textContent, '通知');
    } finally { restore(); }
});

test('弹层：停泊原因翻译成短文案，未知原因原样显示', () => {
    const restore = installDoc();
    try {
        const {view} = makeEnv({
            pending: [{sessionId: 's1', items: [
                notice({state: 'parked', parkedReason: 'over_budget'}),
                notice({state: 'parked', parkedReason: 'custom_reason'}),
            ]}],
        });
        const host = makeEl();
        view.renderInto(host);
        const stateOf = (row) => row.children[0].children[0].children[2].textContent;
        assert.equal(stateOf(host.children[0]), '已停泊 · 上下文超阈');
        assert.equal(stateOf(host.children[1]), '已停泊 · custom_reason');
    } finally { restore(); }
});

test('弹层：queued 且带阻断原因时 meta 有 tooltip', () => {
    const restore = installDoc();
    try {
        const {view} = makeEnv({pending: [{sessionId: 's1', items: [notice({blockReason: '轮到边界'})]}]});
        const host = makeEl();
        view.renderInto(host);
        const stateEl = host.children[0].children[0].children[0].children[2];
        assert.equal(stateEl.dataset.tip, '等待原因：轮到边界');
    } finally { restore(); }
});

test('弹层：空态文案只在一条都没有时出现', () => {
    const restore = installDoc();
    try {
        const empty = makeEnv({pending: []});
        const host = makeEl();
        empty.view.renderInto(host);
        assert.equal(host.children.length, 1);
        assert.equal(host.children[0].textContent, '信箱空：当前会话没有挂着待注入的消息');

        const filled = makeEnv({pending: [{sessionId: 's1', items: [notice()]}]});
        const host2 = makeEl();
        filled.view.renderInto(host2);
        assert.equal(host2.children.length, 1);
        assert.ok(!/信箱空/.test(host2.children[0].textContent || ''));
    } finally { restore(); }
});

test('弹层：点一行先关弹层再切会话（reason=mailbox-click）', () => {
    const restore = installDoc();
    try {
        const {view, calls} = makeEnv({pending: [{sessionId: 's1', items: [notice()]}]});
        const host = makeEl();
        view.renderInto(host);
        host.children[0].click();
        assert.deepEqual(calls.hides, [true]);
        assert.deepEqual(calls.switches, [{id: 's1', reason: 'mailbox-click'}]);
    } finally { restore(); }
});

test('弹层：host 为空时直接返回', () => {
    const {view} = makeEnv();
    view.renderInto(null);
});

test('类别标签：已知类别给短标签，未知回「通知」', () => {
    const {view} = makeEnv();
    assert.equal(view.kindLabel('bgterm'), '后台终端');
    assert.equal(view.kindLabel('unknown-kind'), '通知');
});

// ── 接线守卫（B30b）─────────────────────────────────────────────────────────

test('B30b 接线：面板只留两个薄转发，视图与类别表都在模块里', async () => {
    const {readFileSync} = await import('node:fs');
    const panel = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'));
    assert.ok(!/function pendingMailboxGroups|function pendingMailboxCount/.test(panel),
        '信箱分组与计数已迁出，宿主不该再自己算');
    assert.ok(!/MAILBOX_KIND_LABEL/.test(panel), '类别标签表已迁进模块');
    assert.ok(!/function mailboxRow/.test(panel), '行构造已迁出');
    assert.match(panel, /createAIInputStack\(\{/);
    const input = stripTypes(readFileSync(new URL('../../../src/ai/chat/ai-input-stack.ts', import.meta.url), 'utf8'));
    assert.match(input, /createAIMailboxView\(\{/, '面板必须装配信箱视图');
    assert.match(input, /function updateMailboxChip\(\) \{\s*\n\s*return mailboxView\.updateChip\(\);/, '角标只许转发');
    assert.match(input, /function renderMailboxPopInto\(host\) \{\s*\n\s*return mailboxView\.renderInto\(host\);/, '弹层内容只许转发');
});

test('标签页摘要只读取绑定会话信箱，点击通知不切换主会话', () => {
    const restore = installDoc();
    try {
        const {view,calls} = makeEnv({pending:[{sessionId:'tab',items:[notice()]}]});
        const host = makeEl();
        const session = {id:'tab'} as any;
        let navigated = false;
        view.renderInto(host,session,()=>{navigated=true;});
        assert.equal(view.count(),0);
        assert.equal(view.count(session),1);
        host.children[0].click();
        assert.ok(navigated);
        assert.deepEqual(calls.switches,[]);
    } finally { restore(); }
});
