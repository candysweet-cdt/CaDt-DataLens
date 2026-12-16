// ai-user-fold.test.ts —— 用户超长消息折叠的行为（B48，UI 已换成公共 createShowMore）。
//
// 判定阈值仍在 chat/ai-user-fold.ts；折叠 UI 直接使用 core/ui/public.ts 的 createShowMore，
// 这里用最小 DOM 桩断言：阈值口径、组件结构与按钮文案 / aria 状态、点击切换与 foldKey 记忆。
import test from 'node:test';
import assert from 'node:assert/strict';

import {attachUserFold, isLongUserMessage, AI_USER_FOLD_PX} from '../../../src/ai/chat/ai-user-fold.ts';

// 最小 DOM 桩：支持 createShowMore / createButton 用到的节点 API（无布局方法，
// createShowMore 的 reflow 在无 getClientRects / getComputedStyle 环境会安静跳过）。
globalThis.document = {createElement: (tag) => makeNode(tag)} as any;

function makeNode(tag): any {
    const node = {
        tag,
        type: '',
        id: '',
        className: '',
        textContent: '',
        disabled: false,
        hidden: false,
        parentNode: null,
        attrs: {},
        children: [],
        listeners: {},
        dataset: {},
        append(...kids) { for (const kid of kids) node.appendChild(kid); },
        appendChild(child) { child.parentNode = node; node.children.push(child); return child; },
        replaceChildren(...kids) {
            for (const kid of node.children) kid.parentNode = null;
            node.children = [];
            for (const kid of kids) node.appendChild(kid);
        },
        setAttribute(k, v) { node.attrs[k] = String(v); },
        getAttribute(k) { return node.attrs[k] ?? null; },
        addEventListener(name, fn) { (node.listeners[name] = node.listeners[name] || []).push(fn); },
        fire(name) { for (const fn of node.listeners[name] || []) fn({}); },
        classList: {
            add(c) { if (!node.classList.contains(c)) node.className = (node.className + ' ' + c).trim(); },
            remove(c) { node.className = String(node.className).split(/\s+/).filter((x) => x && x !== c).join(' '); },
            contains(c) { return String(node.className).split(/\s+/).includes(c); },
            toggle(c, force) {
                const want = force === undefined ? !node.classList.contains(c) : !!force;
                if (want) node.classList.add(c); else node.classList.remove(c);
                return want;
            },
        },
    };
    return node;
}

test('isLongUserMessage：行数 >12 或字符 >800 才算长，短消息不折叠', () => {
    assert.equal(isLongUserMessage('短消息'), false);
    assert.equal(isLongUserMessage('一'.repeat(801)), true, '字符超 800');
    assert.equal(isLongUserMessage(Array.from({length: 13}, () => '行').join('\n')), true, '行数超 12');
    assert.equal(isLongUserMessage(Array.from({length: 12}, () => '行').join('\n')), false, '恰好 12 行不算');
    assert.equal(isLongUserMessage(null), false, '空内容不折叠');
});

test('attachUserFold：用公共 createShowMore 包裹正文，默认折叠 +「展开全文」按钮', () => {
    const bubble = makeNode('div');
    const text = makeNode('div');
    text.textContent = '很长的正文';
    const button: any = attachUserFold(bubble, text, 'k1');
    assert.equal(bubble.children.length, 1, '气泡里换成公共组件节点');
    const element = bubble.children[0];
    assert.equal(element.classList.contains('ui-more'), true, '根元素是 .ui-more');
    assert.equal(element.classList.contains('ai-user-fold'), true, '保留业务钩子类');
    assert.equal(element.children.length, 2, 'mask + 按钮');
    assert.equal(element.children[0].classList.contains('ui-more-mask'), true);
    assert.equal(text.parentNode, element.children[0].children[0], '正文节点被移进 .ui-more-content，不复制');
    assert.equal(button, element.children[1], '返回的即展开按钮');
    assert.equal(button.classList.contains('ai-user-fold-btn'), true, '保留旧类名供主题与测试定位');
    assert.equal(button.textContent, '展开全文');
    assert.equal(button.attrs['aria-expanded'], 'false', '初始折叠态');
    assert.ok(button.attrs['aria-controls'], 'aria-controls 指向裁剪区');
});

test('attachUserFold：点击切换展开 / 收起并更新 aria 状态', () => {
    const bubble = makeNode('div');
    const text = makeNode('div');
    const button: any = attachUserFold(bubble, text, 'k-click');
    button.fire('click');
    assert.equal(button.textContent, '收起');
    assert.equal(button.attrs['aria-expanded'], 'true');
    button.fire('click');
    assert.equal(button.textContent, '展开全文');
    assert.equal(button.attrs['aria-expanded'], 'false');
});

test('attachUserFold：展开态按 foldKey 记忆，重渲染不弹回；不同 key 互不影响', () => {
    const toggleA: any = attachUserFold(makeNode('div'), makeNode('div'), 'k-a');
    toggleA.fire('click');
    assert.equal(toggleA.textContent, '收起');

    const bubble2 = makeNode('div');
    const text2 = makeNode('div');
    const toggle2: any = attachUserFold(bubble2, text2, 'k-a');
    assert.equal(toggle2.textContent, '收起', '同 foldKey 重渲染保持展开态');

    const toggleB: any = attachUserFold(makeNode('div'), makeNode('div'), 'k-b');
    assert.equal(toggleB.textContent, '展开全文', '不同 foldKey 不共享状态');
});

test('AI_USER_FOLD_PX：进 DOM 后按渲染高度补判的阈值常量随模块导出', () => {
    assert.equal(AI_USER_FOLD_PX, 240, '窄面板下 400 字就能占十几行，阈值兜底字符判定');
});
