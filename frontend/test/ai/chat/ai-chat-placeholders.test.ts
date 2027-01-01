// ai-chat-placeholders.test.ts —— 空态与拒载卡的行为（B47）。
//
// 原先只能靠源码切片断言「有没有那个按钮」，现在用假 DOM 真跑分支：
// 没配模型给「打开 AI 设置」、正常空态给看板娘 + 助手名、整理失败给「重试整理」、
// 整理完成但 live 段仍超限给「临时加载」。两者都只返回子树，不碰宿主状态。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIChatPlaceholders} from '../../../src/ai/chat/ai-chat-placeholders.ts';

// 桩节点：带 handlers 等探针，形状对不上真 HTMLElement → 按 any 视图使用
function node(tag: any): any {
    return {
        tag,
        className: '',
        textContent: '',
        type: '',
        src: '',
        alt: '',
        draggable: true,
        dataset: {},
        style: {},
        children: [],
        handlers: {},
        append(...items) { this.children.push(...items); },
        appendChild(item) { this.children.push(item); },
        addEventListener(name, fn) { this.handlers[name] = fn; },
    };
}

function makeEnv(overrides = {}) {
    const calls = {settings: [], tidy: [], force: []};
    const state = {assistantName: '甜澄', ...overrides};
    const ui = createAIChatPlaceholders({
        dom: {create: node},
        ui: {
            openSettings: (pane) => calls.settings.push(pane),
            assistantName: () => state.assistantName,
        },
        recovery: {
            retryTidy: (session) => calls.tidy.push(session.id || session),
            forceLoad: (session) => calls.force.push(session.id || session),
        },
    });
    return {ui, calls};
}

const byTag = (box, tag) => box.children.filter((child) => child.tag === tag);

test('空态（未配模型）：标题 + 副标题 + 打开设置的按钮', () => {
    const {ui, calls} = makeEnv();
    const box = ui.emptyState('no-profile');
    assert.equal(box.className, 'ai-empty');
    assert.equal(byTag(box, 'strong')[0].textContent, '尚未配置 AI');
    assert.equal(byTag(box, 'span')[0].textContent, '未配置模型');
    const button = byTag(box, 'button')[0];
    assert.equal(button.textContent, '打开 AI 设置');
    assert.equal(button.className, 'dlg-btn primary');
    button.handlers.click();
    assert.deepEqual(calls.settings, ['models'], '按钮要落到模型设置页');
});

test('空态（正常）：看板娘带 data-default-src，副标题含助手名', () => {
    const {ui} = makeEnv({assistantName: '甜澄'});
    const box = ui.emptyState();
    const mascot = byTag(box, 'img')[0];
    assert.equal(mascot.className, 'ai-empty-mascot');
    assert.equal(mascot.src, '/brand/mascot-empty.webp');
    assert.equal(mascot.dataset.defaultSrc, '/brand/mascot-empty.webp',
        'mascot-wardrobe 插件靠 data-default-src 做换装与恢复');
    assert.equal(mascot.draggable, false);
    const title = byTag(box, 'strong')[0].textContent;
    assert.match(title, /^(今天想构建什么|今天想先完成哪件事|.+想做点什么)？$/);
    assert.equal(byTag(ui.emptyState(), 'strong')[0].textContent, title);
    assert.equal(byTag(box, 'span')[0].textContent, '甜澄已准备就绪，与你一起完成下一项工作。');
    assert.equal(byTag(box, 'button').length, 0, '正常空态不该有按钮');
});

test('改名只影响主会话副标题，聊天和侧聊共用看板娘', () => {
    const {ui} = makeEnv({assistantName: '小橘'});
    assert.equal(byTag(ui.emptyState(), 'span')[0].textContent, '小橘已准备就绪，与你一起完成下一项工作。');
    const chat = ui.emptyState('chat');
    assert.equal(chat.children[0].className, 'ai-empty-mascot');
    assert.match(chat.children[1].textContent, /聊|新发现/);
    assert.equal(chat.children.length, 2);
    const side = ui.emptyState('side');
    assert.equal(side.children[0].className, 'ai-empty-mascot');
    assert.equal(side.children[1].textContent, '侧边聊天');
    assert.equal(side.children[2].textContent, '随时展开新的讨论，不打断主会话的工作');
});

test('拒载卡（整理失败）：标题 + 原始错误 + 「重试整理」', () => {
    const {ui, calls} = makeEnv();
    const session = {id: 's1', _tidyFailed: true, _loadError: '正文 12MB 超过上限'};
    const box = ui.loadFailureCard(session);
    assert.equal(byTag(box, 'strong')[0].textContent, '会话正文超限，自动整理未完成');
    assert.equal(byTag(box, 'div')[0].textContent, '正文 12MB 超过上限', '把原始错误给用户，别只说「失败」');
    const buttons = byTag(box, 'div')[1];
    const retry = buttons.children[0];
    assert.equal(retry.textContent, '重试整理');
    retry.handlers.click();
    assert.deepEqual(calls.tidy, ['s1'], '重试必须带着这条会话');
    assert.equal(calls.force.length, 0);
});

test('拒载卡（live 段超限）：「临时加载」而不是重试整理', () => {
    const {ui, calls} = makeEnv();
    const session = {id: 's2', _liveDominant: true};
    const box = ui.loadFailureCard(session);
    assert.match(byTag(box, 'strong')[0].textContent, /live 段/);
    assert.match(byTag(box, 'div')[0].textContent, /临时整份载入/);
    const load = byTag(box, 'div')[1].children[0];
    assert.equal(load.textContent, '临时加载');
    load.handlers.click();
    assert.deepEqual(calls.force, ['s2']);
    assert.equal(calls.tidy.length, 0);
});

test('拒载卡（无标记）：只有容器与说明，不给任何出口', () => {
    const {ui, calls} = makeEnv();
    const box = ui.loadFailureCard({id: 's3'});
    const buttons = byTag(box, 'div')[1];
    assert.equal(buttons.children.length, 0, '两种失败都不成立时不该出现按钮');
    assert.equal(calls.tidy.length + calls.force.length, 0);
    // 按钮容器样式仍在（保持版式一致，不因无按钮而塌）
    assert.equal(buttons.style.display, 'flex');
});
