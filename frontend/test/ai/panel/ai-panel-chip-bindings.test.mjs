// ai-panel-chip-bindings.test.mjs —— 头顶气片（放大镜 / 更多 / 附件 / 权限 / 桌面 / 计划 / 模型 / 压缩 / 取消归档）。
//
// 2026-12-03 从 bindPanelInteractions 中段搬出（12 条绑定）。
// 断言重点是两条容易在搬家途中被"顺手改掉"的语义：
//   ① 放大镜先 ensureOpen 再交给宿主开全局搜索，且宿主没注入时不许炸；
//   ② 取消归档只在当前会话确实归档时才动（否则会在普通会话上误触发一次落盘）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIPanelChipBindings} from '../../../src/ai/panel/ai-panel-chip-bindings.ts';

function fakeEl(extra = {}) {
    const listeners = {};
    return Object.assign({
        listeners,
        addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
        fire(type, event = {}) {
            for (const fn of listeners[type] || []) fn(event);
        },
    }, extra);
}

function makeEnv(over = {}) {
    const calls = [];
    const el = {
        headSearch: fakeEl(),
        moreBtn: fakeEl(),
        attachBtn: fakeEl(),
        permission: fakeEl(),
        chipDesktop: fakeEl(),
        desktopMarquee: fakeEl(),
        plan: fakeEl(),
        modelChip: fakeEl(),
        ctxCompact: fakeEl(),
        ctxBannerClose: fakeEl(),
        unarchiveBtn: fakeEl(),
    };
    const deps = {
        el,
        sessionMoreBtn: fakeEl(),
        ensureOpen: () => calls.push('ensureOpen'),
        onHeadSearch: over.noHeadSearch ? undefined : () => calls.push('headSearch'),
        showMoreMenu: () => calls.push('moreMenu'),
        showAttachMenu: () => calls.push('attachMenu'),
        showPermissionMenu: () => calls.push('permissionMenu'),
        toggleDesktopControl: () => calls.push('desktop'),
        togglePlanMode: () => calls.push('plan'),
        showModelPicker: () => calls.push('modelPicker'),
        showSessionListMenu: () => calls.push('sessionListMenu'),
        startCompact: () => calls.push('compact'),
        dismissCtxBanner: () => calls.push('dismissBanner'),
        currentSession: () => over.session || {id: 's1'},
        archiveSession: (session, archived) => calls.push('archive:' + session.id + ':' + archived),
    };
    Object.assign(deps, over.deps);
    createAIPanelChipBindings(deps).bind();
    return {calls, el, deps};
}

test('放大镜：先开面板再交宿主开全局搜索', () => {
    const {calls, el} = makeEnv();
    el.headSearch.fire('click');
    assert.deepEqual(calls, ['ensureOpen', 'headSearch']);
});

test('放大镜：宿主没注入 onHeadSearch 时只开面板、不报错', () => {
    const {calls, el} = makeEnv({noHeadSearch: true});
    assert.doesNotThrow(() => el.headSearch.fire('click'));
    assert.deepEqual(calls, ['ensureOpen']);
});

test('各气片各自转调（桌面控制两个入口指向同一个开关）', () => {
    const {calls, el} = makeEnv();
    el.moreBtn.fire('click');
    el.attachBtn.fire('click');
    el.permission.fire('click');
    el.chipDesktop.fire('click');
    el.desktopMarquee.fire('click');
    el.plan.fire('click');
    el.modelChip.fire('click');
    assert.deepEqual(calls, [
        'moreMenu', 'attachMenu', 'permissionMenu', 'desktop', 'desktop', 'plan', 'modelPicker',
    ]);
});

test('压缩与横幅关闭', () => {
    const {calls, el} = makeEnv();
    el.ctxCompact.fire('click');
    el.ctxBannerClose.fire('click');
    assert.deepEqual(calls, ['compact', 'dismissBanner']);
});

test('会话列表「⋯」按钮转调菜单', () => {
    const {calls, deps} = makeEnv();
    deps.sessionMoreBtn.fire('click');
    assert.deepEqual(calls, ['sessionListMenu']);
});

test('取消归档：只在当前会话确实归档时动手', () => {
    const archived = makeEnv({session: {id: 's2', archivedAt: 123}});
    archived.el.unarchiveBtn.fire('click');
    assert.deepEqual(archived.calls, ['archive:s2:false']);

    const normal = makeEnv({session: {id: 's3'}});
    normal.el.unarchiveBtn.fire('click');
    assert.deepEqual(normal.calls, [], '普通会话不该触发归档写入');

    const none = makeEnv({session: null});
    none.el.unarchiveBtn.fire('click');
    assert.deepEqual(none.calls, []);
});

test('节点缺失时静默（不同窗口形态下这些气片可能不存在）', () => {
    const calls = [];
    const deps = {
        el: {},
        sessionMoreBtn: null,
        ensureOpen: () => calls.push('ensureOpen'),
        showMoreMenu: () => {}, showAttachMenu: () => {}, showPermissionMenu: () => {},
        toggleDesktopControl: () => {}, togglePlanMode: () => {}, showModelPicker: () => {},
        showSessionListMenu: () => {}, startCompact: () => {}, dismissCtxBanner: () => {},
        currentSession: () => null, archiveSession: () => {},
    };
    assert.doesNotThrow(() => createAIPanelChipBindings(deps).bind());
    assert.deepEqual(calls, []);
});
