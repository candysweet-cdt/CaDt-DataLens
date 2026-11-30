// ai-browser-act.test.mjs —— 页面交互审批的文案与站点键（纯函数）。
//
// 钉子：
//   ① browser_type 的输入内容绝不回显（只给字数）——审批卡会落进会话 JSONL；
//   ② 同站点才有意义：origin 解析、file:// 单独归组、解析不出返回 ''（每次都问）。

import test from 'node:test';
import assert from 'node:assert/strict';

import {browserActSummary, browserOriginFromState, browserOriginOf} from '../../../src/ai/tools/ai-browser-act.ts';

test('browser_type：只给字数，绝不回显输入内容', () => {
    const secret = 'hunter2-我的密码';
    const text = browserActSummary('browser_type', {selector: '#pwd', text: secret});
    assert.ok(text.includes('输入 ' + secret.length + ' 个字符'), text);
    assert.ok(!text.includes('hunter2'), '不得回显输入内容：' + text);
    assert.ok(text.includes('#pwd'), '应给出目标元素，便于用户核对：' + text);
});

test('点击 / 悬停：给可核对的元素信息', () => {
    assert.equal(browserActSummary('browser_click', {selector: '#submit'}), '选择器 #submit');
    assert.ok(browserActSummary('browser_click', {text: '提交订单'}).includes('提交订单'));
    assert.equal(browserActSummary('browser_hover', {selector: '.menu'}), '选择器 .menu');
});

test('按键 / 视口 / 下拉：各自的可读摘要', () => {
    assert.ok(browserActSummary('browser_press_key', {key: 'Enter'}).includes('Enter'));
    assert.ok(browserActSummary('browser_press_key', {key: 'Enter', modifiers: ['Ctrl']}).includes('修饰键'));
    assert.equal(browserActSummary('browser_resize', {width: 1280, height: 720}), '视口 1280×720');
    assert.ok(browserActSummary('browser_select', {selector: '#city', value: 'sh'}).includes('#city'));
});

test('空输入不编造文案', () => {
    assert.equal(browserActSummary('browser_click', {}), '');
    assert.equal(browserActSummary('browser_click', null), '');
});

test('origin：https / http / file / 不可解析', () => {
    assert.equal(browserOriginFromState({url: 'https://oa.example.com/app?x=1#h'}), 'https://oa.example.com');
    assert.equal(browserOriginFromState({url: 'http://127.0.0.1:8080/x'}), 'http://127.0.0.1:8080');
    assert.equal(browserOriginFromState({url: 'file:///D:/repo/a.html'}), 'file://');
    assert.equal(browserOriginFromState({url: 'about:blank'}), '');
    assert.equal(browserOriginFromState({url: ''}), '');
    assert.equal(browserOriginFromState(null), '');
});

test('browserOriginOf：优先现取状态，取不到退回快照，抛错也退回', async () => {
    const tab = {id: 't1', state: {url: 'https://old.example.com'}};
    assert.equal(await browserOriginOf(tab, async () => ({url: 'https://new.example.com/x'})), 'https://new.example.com');
    assert.equal(await browserOriginOf(tab, async () => null), 'https://old.example.com');
    assert.equal(await browserOriginOf(tab, async () => { throw new Error('boom'); }), 'https://old.example.com');
    assert.equal(await browserOriginOf({id: 't2', state: null}, null), '');
});
