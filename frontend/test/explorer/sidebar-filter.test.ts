// sidebar-filter.test.ts：侧栏过滤框的行为契约——
// 打开聚焦全选、连续输入 150ms 防抖、Escape 关闭并清空、过滤打到「当前」文件树实例。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createSidebarFilter} from '../../src/explorer/sidebar-filter.ts';

// 极简 DOM 桩：只带本用例会读的字段，按 any 返回（不是完整 HTMLElement）
function fakeEl(hidden = false): any {
    const classes = new Set(hidden ? ['hidden'] : []);
    const attrs = new Map();
    const listeners = new Map();
    const el = {
        value: '',
        focusCalls: 0,
        selectCalls: 0,
        classList: {
            contains: (name) => classes.has(name),
            has: (name) => classes.has(name),
            add: (name) => classes.add(name),
            remove: (name) => classes.delete(name),
            toggle: (name, force) => {
                const next = force === undefined ? !classes.has(name) : !!force;
                if (next) classes.add(name);
                else classes.delete(name);
                return next;
            },
        },
        setAttribute: (key, value) => attrs.set(key, String(value)),
        getAttribute: (key) => (attrs.has(key) ? attrs.get(key) : null),
        addEventListener: (type, handler) => listeners.set(type, handler),
        dispatch: (type, event) => listeners.get(type)(event),
        focus: () => { el.focusCalls += 1; },
        select: () => { el.selectCalls += 1; },
    };
    return el;
}

function treeStub(name) {
    const calls = [];
    return {name, calls, setFilter: (text) => calls.push(text)};
}

function setup({hidden = false, tree = null, getTree}: any = {}) {
    const row = fakeEl(hidden);
    const input = fakeEl();
    const button = fakeEl();
    const ui = createSidebarFilter({
        row, input, button,
        getTree: getTree || (() => tree),
        debounceMs: 150,
    });
    return {ui, row, input, button};
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('打开过滤框：显示行、按钮 active、aria-pressed 同步并聚焦全选', () => {
    const {ui, row, input, button} = setup({hidden: true});
    ui.toggle();

    assert.equal(row.classList.has('hidden'), false, '过滤行应显示');
    assert.equal(button.classList.has('active'), true, '按钮应高亮');
    assert.equal(button.getAttribute('aria-pressed'), 'true', 'aria-pressed 要跟着显隐');
    assert.equal(input.focusCalls, 1, '打开时聚焦输入框');
    assert.equal(input.selectCalls, 1, '打开时全选已有词');
});

test('连续输入只按最后一次应用（150ms 防抖）', async () => {
    const tree = treeStub('tree');
    const {ui, input} = setup({tree});
    ui.install();

    input.value = 'a';
    input.dispatch('input', undefined);
    input.value = 'ab';
    input.dispatch('input', undefined);
    input.value = 'abc';
    input.dispatch('input', undefined);
    assert.deepEqual(tree.calls, [], '防抖窗口内不应触发过滤');

    await wait(190);
    assert.deepEqual(tree.calls, ['abc'], '只应用最后一次输入');
});

test('Escape：停传播、收起、清空输入与过滤词', () => {
    const tree = treeStub('tree');
    const {ui, row, input, button} = setup({tree});
    ui.install();
    // 先打开并输入，模拟用户正在过滤
    ui.toggle(true);
    input.value = 'model';

    let stopped = 0;
    input.dispatch('keydown', {key: 'Escape', stopPropagation: () => { stopped += 1; }});

    assert.equal(stopped, 1, '局部 Escape 必须先停传播，避免被全局 Escape 再吃一次');
    assert.equal(row.classList.has('hidden'), true, '过滤行应收起');
    assert.equal(button.getAttribute('aria-pressed'), 'false');
    assert.equal(input.value, '', '收起要清空输入框');
    assert.deepEqual(tree.calls, [''], '收起要把树上的过滤词清掉');
});

test('过滤打到当前实例：实例替换后新树收到调用，旧树不再收到', async () => {
    const oldTree = treeStub('old');
    const newTree = treeStub('new');
    let current = oldTree;
    const {ui, input} = setup({getTree: () => current});
    ui.install();

    input.value = 'old';
    input.dispatch('input', undefined);
    await wait(190);
    assert.deepEqual(oldTree.calls, ['old'], '替换前打到旧树');

    current = newTree;                 // 工作区切换：组合根重新 bind 了新实例
    input.value = 'new';
    input.dispatch('input', undefined);
    await wait(190);
    assert.deepEqual(newTree.calls, ['new'], '替换后必须打到新树');
    assert.deepEqual(oldTree.calls, ['old'], '旧树不得再收到过滤调用（缓存快照的典型故障）');
});

test('尚未初始化文件树时收起不清输入框（保持拆分前行为）', () => {
    const {ui, row, input} = setup({tree: null});
    ui.toggle(true);
    input.value = 'draft';
    ui.toggle(false);
    assert.equal(row.classList.has('hidden'), true);
    assert.equal(input.value, 'draft', '没有树可清时就别动用户的输入');
});
