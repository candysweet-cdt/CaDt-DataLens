// ai-panel-popover-bindings.test.mjs —— 统计 / 上下文 / 额度弹层与两个 document 级监听。
//
// 2026-12-03 从 bindPanelInteractions 后段搬出（9 条绑定 + 2 个监听）。
// 三件事错了都会在真机上表现为「点一下弹层就闪一下没了」或「点外面收不掉」：
//   ① 统计 / 上下文 / 额度按钮必须 stopPropagation——否则同一次点击会冒到 document，
//      被外点关闭逻辑当成「点在弹层外」立刻收起；
//   ② 额度胶囊无缓存时触发查询并**把事件对象传进去**（查询函数要同步捕获 currentTarget 作锚点）；
//   ③ 三个弹层共用一个 pointerdown：按「当前开着哪个」判断，而不是每开一次挂一个监听。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIPanelPopoverBindings} from '../../../src/ai/panel/ai-panel-popover-bindings.ts';

function fakeEl(extra = {}) {
    const listeners = {};
    return Object.assign({
        listeners,
        classList: {classes: new Set(['hidden']), contains(c) { return this.classes.has(c); }},
        addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
        fire(type, event = {}) {
            for (const fn of listeners[type] || []) fn(event);
        },
    }, extra);
}

function fakeDoc() {
    const listeners = {};
    return {
        listeners,
        addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
        fire(type, event) {
            for (const fn of listeners[type] || []) fn(event);
        },
    };
}

function makeEnv(over = {}) {
    const calls = [];
    const el = {
        statsSessionBtn: fakeEl(),
        statsTokenBtn: fakeEl(),
        ctxBtn: fakeEl(),
        quotaPill: fakeEl(),
        ctxPopCompact: fakeEl(),
        dialogClose: fakeEl(),
        changesBtn: fakeEl(),
        changesPop: fakeEl(),
    };
    const doc = fakeDoc();
    const deps = {
        el,
        document: doc,
        currentSession: () => (over.session === undefined ? {id: 's1'} : over.session),
        sessionModelRef: () => ({profile: over.noProfile ? null : {id: 'p1'}}),
        quota: {
            peek: () => over.snapshot,
            query: (profile, event) => calls.push('query:' + profile.id + ':' + (event ? 'event' : 'none')),
            show: (profile, snapshot, anchor) => calls.push('showQuota:' + profile.id + ':' + (anchor === el.quotaPill ? 'pill' : 'other')),
        },
        statsPop: {
            toggle: (kind) => calls.push('toggleStats:' + kind),
            elementOf: () => over.popEl || null,
            hideAll: () => calls.push('hideStats'),
            openKind: () => over.popKind || '',
        },
        ctxPop: {toggle: () => calls.push('toggleCtx'), hide: () => calls.push('hideCtx')},
        changesPop: {show: () => calls.push('showChanges'), hide: () => calls.push('hideChanges')},
        closeDialog: () => calls.push('closeDialog'),
        startCompact: () => calls.push('compact'),
    };
    Object.assign(deps, over.deps);
    createAIPanelPopoverBindings(deps).bind();
    return {calls, el, doc, deps};
}

function clickEvent(target = {closest: () => null}) {
    let stopped = false;
    return {target, stopPropagation: () => { stopped = true; }, get stopped() { return stopped; }};
}

// ---------- 按钮 ----------

test('统计 / 上下文 / 额度按钮都 stopPropagation（否则点开即被外点逻辑收起）', () => {
    const {calls, el} = makeEnv();
    const events = [clickEvent(), clickEvent(), clickEvent()];
    el.statsSessionBtn.fire('click', events[0]);
    el.statsTokenBtn.fire('click', events[1]);
    el.ctxBtn.fire('click', events[2]);
    assert.ok(events.every((e) => e.stopped), '三个触发器都要阻止冒泡');
    assert.deepEqual(calls.slice(0, 3), ['toggleStats:session', 'toggleStats:token', 'toggleCtx']);
});

test('额度胶囊：有缓存直接出详情弹层', () => {
    const {calls, el} = makeEnv({snapshot: {state: 'ok', items: [{name: 'x'}]}});
    el.quotaPill.fire('click', clickEvent());
    assert.deepEqual(calls, ['showQuota:p1:pill']);
});

test('额度胶囊：无缓存 / 报错 / 空条目都触发查询，且把事件对象传进去（锚点要在 await 前捕获）', () => {
    for (const snapshot of [undefined, {state: 'error', items: []}, {state: 'ok', items: []}]) {
        const {calls, el} = makeEnv({snapshot});
        const ev = clickEvent();
        el.quotaPill.fire('click', ev);
        assert.deepEqual(calls, ['query:p1:event']);
        assert.ok(ev.stopped);
    }
});

test('额度胶囊：当前会话没有绑定账号时什么都不做', () => {
    const {calls, el} = makeEnv({noProfile: true});
    el.quotaPill.fire('click', clickEvent());
    assert.deepEqual(calls, []);
});

test('会话为空时额度胶囊静默', () => {
    const {calls, el} = makeEnv({session: null});
    el.quotaPill.fire('click', clickEvent());
    assert.deepEqual(calls, []);
});

test('上下文弹层里的压缩按钮：先收起弹层再压缩', () => {
    const {calls, el} = makeEnv();
    el.ctxPopCompact.fire('click');
    assert.deepEqual(calls, ['hideCtx', 'compact']);
});

test('对话框关闭按钮转调', () => {
    const {calls, el} = makeEnv();
    el.dialogClose.fire('click');
    assert.deepEqual(calls, ['closeDialog']);
});

test('变更按钮：浮层开着就收起，藏着就打开', () => {
    const open = makeEnv();
    open.el.changesBtn.fire('click', clickEvent());
    assert.deepEqual(open.calls, ['showChanges']);

    const closed = makeEnv();
    closed.el.changesPop.classList.classes.clear(); // 不含 hidden = 已打开
    closed.el.changesBtn.fire('click', clickEvent());
    assert.deepEqual(closed.calls, ['hideChanges']);
});

test('变更按钮也 stopPropagation', () => {
    const {el} = makeEnv();
    const ev = clickEvent();
    el.changesBtn.fire('click', ev);
    assert.ok(ev.stopped);
});

// ---------- document 级监听 ----------

test('外点：点弹层外且不在触发器上时收起统计弹层', () => {
    const popEl = {contains: () => false};
    const {calls, doc} = makeEnv({popKind: 'session', popEl});
    doc.fire('pointerdown', {target: {closest: () => null}});
    assert.ok(calls.includes('hideStats'));
});

test('外点：点在弹层内或触发器上都不收', () => {
    const inside = makeEnv({popKind: 'session', popEl: {contains: () => true}});
    inside.doc.fire('pointerdown', {target: {closest: () => null}});
    assert.ok(!inside.calls.includes('hideStats'));

    const onTrigger = makeEnv({popKind: 'session', popEl: {contains: () => false}});
    onTrigger.doc.fire('pointerdown', {target: {closest: (sel) => (sel === '#ai-ctx-btn' ? {} : null)}});
    assert.ok(!onTrigger.calls.includes('hideStats'));
});

test('外点：没有统计弹层开着时不动它', () => {
    const {calls, doc} = makeEnv();
    doc.fire('pointerdown', {target: {closest: () => null}});
    assert.ok(!calls.includes('hideStats'));
});

test('外点：变更浮层开着且点在外部才收起', () => {
    const open = makeEnv();
    open.el.changesPop.classList.classes.clear(); // 已打开
    open.doc.fire('pointerdown', {target: {closest: () => null}});
    assert.ok(open.calls.includes('hideChanges'));

    const inPop = makeEnv();
    inPop.el.changesPop.classList.classes.clear();
    inPop.doc.fire('pointerdown', {target: {closest: (sel) => (sel === '#ai-changes-pop' ? {} : null)}});
    assert.ok(!inPop.calls.includes('hideChanges'));

    const hidden = makeEnv(); // 默认含 hidden
    hidden.doc.fire('pointerdown', {target: {closest: () => null}});
    assert.ok(!hidden.calls.includes('hideChanges'));
});

test('Esc：只收这两个不进栈的小浮层', () => {
    const {calls, doc} = makeEnv();
    doc.fire('keydown', {key: 'Escape'});
    assert.deepEqual(calls, ['hideCtx', 'hideChanges']);

    const other = makeEnv();
    other.doc.fire('keydown', {key: 'a'});
    assert.deepEqual(other.calls, [], '非 Esc 不处理');
});

test('两个 document 监听都只挂一次（面板初始化调用一次 bind）', () => {
    const {doc} = makeEnv();
    assert.equal((doc.listeners.pointerdown || []).length, 1);
    assert.equal((doc.listeners.keydown || []).length, 1);
});
