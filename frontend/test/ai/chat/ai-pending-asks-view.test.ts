// ai-pending-asks-view.test.ts —— 头部「待处理」胶囊与弹层（当前会话里等回答的非阻塞提问）。
//
// 钉住三件事：
//   ① 列表只认当前会话现行消息里的 pending + async 提问（不靠内存记录，重启 / 切会话也准）；
//   ② 胶囊由本模块经 core/ui 工厂创建并插入 #ai-head-chips；显隐 / 角标与弹层原位刷新，清空时收起弹层；
//   ③ 每行两个动作：主按钮「回到问题」（打开接管卡 + 跳到原消息），行尾按钮「关掉问题」。
import test, {after} from 'node:test';
import assert from 'node:assert/strict';
import {createAIPendingAsksView} from '../../../src/ai/chat/ai-pending-asks-view.ts';

function makeEl(tag = 'div') {
    const el: any = {
        tagName: tag, className: '', textContent: '', innerHTML: '',
        dataset: {}, children: [], attrs: {}, listeners: {}, classes: new Set(),
        append(...nodes) { this.children.push(...nodes); },
        appendChild(node) { this.children.push(node); return node; },
        insertBefore(node) { this.children.push(node); return node; },
        setAttribute(name, value) { this.attrs[name] = String(value); },
        addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn); },
        click(event?: any) { for (const fn of this.listeners.click || []) fn(event); },
    };
    el.classList = {
        toggle(name, on) { if (on) el.classes.add(name); else el.classes.delete(name); },
        has(name) { return el.classes.has(name); },
        contains(name) { return el.classes.has(name); },
    };
    return el;
}

function installDoc() {
    const prev = globalThis.document;
    // 桩：只实现被测视图与 core/ui 按钮工厂用到的 createElement，不是完整 Document —— 故走 any。
    globalThis.document = {createElement: (tag) => makeEl(tag)} as any;
    return () => { globalThis.document = prev; };
}

const restoreDoc = installDoc();
after(() => restoreDoc());

function makeHost() {
    const host: any = makeEl('div');
    host.querySelector = () => null;
    return host;
}

const pendingAsk = (extra: any = {}) => ({
    async: true,
    state: 'pending',
    key: 'c1',
    questions: [{id: 'q1', question: '用哪个数据库？'}, {id: 'q2', question: '要不要迁移？'}],
    ...extra,
});

function makeEnv(over: any = {}) {
    const host = over.chipHost === undefined ? makeHost() : over.chipHost;
    const session = over.session === undefined
        ? {id: 's1', messages: [
            {role: 'tool', toolCallId: 'c1', ask: pendingAsk()},
            {role: 'tool', toolCallId: 'c2', ask: pendingAsk({state: 'answered', key: 'c2'})},
            {role: 'tool', toolCallId: 'c3', ask: {state: 'pending', questions: [{id: 'x', question: '阻塞提问'}]}},
            {role: 'tool', toolCallId: '', ask: pendingAsk({key: 'c4', questions: [{id: 'q', question: '第二批'}]})},
        ]}
        : over.session;
    const calls = {
        pops: [] as any[], toggles: [] as any[], hides: 0,
        opened: [] as any[], jumped: [] as any[], dismissed: [] as any[],
    };
    const view = createAIPendingAsksView({
        chipHost: host,
        currentSession: () => session,
        popKind: () => over.popKind || '',
        renderPop: (kind) => calls.pops.push(kind),
        togglePop: (node) => calls.toggles.push(node),
        hidePop: () => { calls.hides += 1; },
        openAsk: (message, owner) => calls.opened.push([message, owner]),
        jumpToAsk: (index) => calls.jumped.push(index),
        dismissAsk: (message, owner) => calls.dismissed.push([message, owner]),
    });
    const chip = host ? host.children.find((node: any) => String(node.className || '').includes('ai-chip')) : null;
    const iconEl = chip ? chip.children[0] : null;
    const countEl = chip ? chip.children[2] : null;
    return {view, calls, host, chip, iconEl, countEl, session};
}

test('列表：只取当前会话 pending 且 async 的提问；结算 / 阻塞提问不算，键回落 ask.key', () => {
    const {view} = makeEnv();
    const items = view.list();
    assert.deepEqual(items.map((item) => [item.key, item.question, item.count, item.index]),
        [['c1', '用哪个数据库？', 2, 0], ['c4', '第二批', 1, 3]]);
    const empty = makeEnv({session: null});
    assert.deepEqual(empty.view.list(), []);
});

test('胶囊：无待答隐藏、有数据才显示并写角标；弹层开着时原位刷新，清空时收起', () => {
    const none = makeEnv({session: {id: 's1', messages: []}});
    none.view.updateChip();
    assert.equal(none.chip.classes.has('hidden'), true);
    assert.equal(none.countEl.classes.has('hidden'), true);

    const open = makeEnv({popKind: 'pending'});
    open.view.updateChip();
    assert.equal(open.chip.classes.has('hidden'), false);
    assert.equal(open.countEl.textContent, '2');
    assert.equal(open.countEl.classes.has('hidden'), false);
    assert.deepEqual(open.calls.pops, ['pending'], '弹层开着时原位重绘');
    assert.equal(open.calls.hides, 0);

    // 列表清空：弹层开着也要收起
    const emptied = makeEnv({popKind: 'pending', session: {id: 's1', messages: []}});
    emptied.view.updateChip();
    assert.equal(emptied.chip.classes.has('hidden'), true);
    assert.equal(emptied.calls.hides, 1);
    assert.deepEqual(emptied.calls.pops, []);

    // 别的弹层开着时不碰
    const other = makeEnv({popKind: 'mailbox'});
    other.view.updateChip();
    assert.deepEqual(other.calls.pops, []);

    // 没有胶囊容器（悬浮窗缺节点等）：静默返回
    const noHost = makeEnv({chipHost: null});
    noHost.view.updateChip();
    assert.equal(noHost.calls.hides, 0);
});

test('弹层：标题 + 每行首题 / 题数，主按钮回到问题并跳转，行尾按钮关掉问题', () => {
    const env = makeEnv();
    const host = makeEl();
    env.view.renderPop(host);
    assert.equal(host.children[0].className, 'ai-chips-pop-title');
    assert.equal(host.children[0].children[0].textContent, '待处理提问');
    assert.equal(host.children.length, 3, '标题 + 两行');

    const row = host.children[1];
    assert.equal(row.className, 'ai-chips-row ai-pending-ask-row');
    const main = row.children[0];
    assert.equal(main.className, 'ai-chips-row-main');
    assert.equal(main.dataset.rowKey, 'ask:c1');
    assert.equal(main.children[1].children[0].textContent, '用哪个数据库？');
    assert.equal(main.children[1].children[1].textContent, '共 2 个问题');
    main.click();
    assert.equal(env.calls.hides, 1, '点行先收起弹层');
    assert.equal(env.calls.opened.length, 1);
    assert.equal(env.calls.opened[0][0], env.session.messages[0]);
    assert.equal(env.calls.opened[0][1], env.session);
    assert.deepEqual(env.calls.jumped, [0]);

    const dismiss = row.children[1];
    assert.equal(dismiss.className, 'ai-chips-stop');
    assert.equal(dismiss.attrs['aria-label'], '关掉问题');
    let stopped = false;
    dismiss.click({preventDefault() {}, stopPropagation() { stopped = true; }});
    assert.equal(stopped, true);
    assert.equal(env.calls.dismissed.length, 1);
    assert.equal(env.calls.dismissed[0][0], env.session.messages[0]);

    // 单题行没有副标题
    const second = host.children[2];
    assert.equal(second.children[0].children[1].children.length, 1);
});

test('弹层空态 / 胶囊图标 / 点击开关弹层', () => {
    const env = makeEnv({session: {id: 's1', messages: []}});
    const host = makeEl();
    env.view.renderPop(host);
    assert.equal(host.children[1].className, 'ai-chips-empty');
    assert.equal(host.children[1].textContent, '没有待回答的提问');
    assert.match(env.iconEl.innerHTML, /<svg|viewBox|<circle/i);
    assert.equal(env.chip.children[1].textContent, '待处理');
    env.chip.click();
    assert.equal(env.calls.toggles.length, 1);
    assert.equal(env.calls.toggles[0], env.chip);
});

test('侧聊摘要的提问定位和关闭均绑定到本栏', () => {
    const {view,calls} = makeEnv();
    const session = {id:'side',messages:[{}, {toolCallId:'side-ask',ask:pendingAsk()}]};
    const host = makeHost();
    let jumped = -1;
    view.renderPop(host,{showTitle:false,session,jumpToAsk:index=>{jumped=index;}});
    assert.equal(host.children.length,1);
    host.children[0].children[0].click();
    host.children[0].children[1].click();
    assert.equal(jumped,1);
    assert.equal(calls.opened[0][1],session);
    assert.equal(calls.dismissed[0][1],session);
    assert.deepEqual(calls.jumped,[]);
});
