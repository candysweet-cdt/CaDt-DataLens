// ai-user-fold.test.ts —— 用户超长消息折叠的行为（B48）。
//
// 判定阈值与折叠 UI 搬进 chat/ai-user-fold.ts 后，三条此前只能靠源码切片断言的规则
// 可以真跑：阈值口径、点击切换、重渲染不弹回（foldKey 记忆跨实例共享——同一模块单例）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {attachUserFold, isLongUserMessage, AI_USER_FOLD_PX} from '../../../src/ai/chat/ai-user-fold.ts';

// document 在 node 里不存在：给模块一个最小createElement
// 桩：只实现被测代码用到的 createElement，不是完整 Document —— 故走 any。
globalThis.document = {createElement: (tag) => makeNode(tag)} as any;

function makeNode(tag): any {
    const node = {
        tag,
        type: '',
        className: '',
        innerHTML: '',
        children: [],
        handlers: {},
        classList: null,
        dataset: {},
        appendChild(child) { node.children.push(child); },
        addEventListener(name, fn) { node.handlers[name] = fn; },
    };
    const classes = new Set();
    node.classList = {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
        toggle: (c, force) => {
            const next = force === undefined ? !classes.has(c) : !!force;
            if (next) classes.add(c); else classes.delete(c);
            return next;
        },
    };
    Object.defineProperty(node, 'firstElementChild', {
        get: () => ({style: {}}),
    });
    return node;
}

test('isLongUserMessage：行数 >12 或字符 >800 才算长，短消息不折叠', () => {
    assert.equal(isLongUserMessage('短消息'), false);
    assert.equal(isLongUserMessage('一'.repeat(801)), true, '字符超 800');
    assert.equal(isLongUserMessage(Array.from({length: 13}, () => '行').join('\n')), true, '行数超 12');
    assert.equal(isLongUserMessage(Array.from({length: 12}, () => '行').join('\n')), false, '恰好 12 行不算');
    assert.equal(isLongUserMessage(null), false, '空内容不折叠');
});

test('attachUserFold：初始折叠态 +「展开全文」按钮，点击后翻转并记忆', () => {
    const bubble = makeNode('div');
    const text = makeNode('div');
    const toggle: any = attachUserFold(bubble, text, 'k1');
    assert.equal(text.classList.contains('foldable'), true);
    assert.equal(text.classList.contains('folded'), true, '默认折叠');
    assert.equal(bubble.children.includes(toggle), true, '按钮要挂进气泡');
    assert.match(toggle.innerHTML, /展开全文/);

    toggle.handlers.click();
    assert.equal(text.classList.contains('folded'), false, '点一下展开');
    assert.match(toggle.innerHTML, /收起/);

    // 重渲染（重新 attach 同一个 foldKey）：记忆保留，不弹回折叠态
    const bubble2 = makeNode('div');
    const text2 = makeNode('div');
    attachUserFold(bubble2, text2, 'k1');
    assert.equal(text2.classList.contains('folded'), false, 'foldKey 记住展开态，重渲染不弹回');
});

test('attachUserFold：再点一次收起，另一个 foldKey 互不影响', () => {
    attachUserFold(makeNode('div'), makeNode('div'), 'k2');
    const textB = makeNode('div');
    const toggleB: any = attachUserFold(makeNode('div'), textB, 'k2');
    toggleB.handlers.click();
    assert.equal(textB.classList.contains('folded'), false);
    toggleB.handlers.click();
    assert.equal(textB.classList.contains('folded'), true, '再点收起');

    const textC = makeNode('div');
    attachUserFold(makeNode('div'), textC, 'k3');
    assert.equal(textC.classList.contains('folded'), true, '不同 foldKey 不共享状态');
});

test('AI_USER_FOLD_PX：进 DOM 后按渲染高度补判的阈值常量随模块导出', () => {
    assert.equal(AI_USER_FOLD_PX, 240, '窄面板下 400 字就能占十几行，阈值兜底字符判定');
});
