// ai-element-attachment.test.ts：内置浏览器拾取载荷的归一化 / 去重 / 序列化（纯函数）。
//
// 页面发来的东西不可信（站点脚本可以伪造 cadt-pick 消息），这里钉住三条：
// 白名单重建、所有字段截断、picks 上限。

import assert from 'node:assert/strict';
import test from 'node:test';
import {
    ELEMENT_MAX_PICKS,
    elementAttachmentOf,
    elementChipLabel,
    elementDedupKeys,
    formatElementContext,
    formatElementPreview,
    isLocalDevUrl,
    normalizeElementPayload,
} from '../../src/ai/chat/ai-element-attachment.ts';

const pick = (selector: string) => ({selector});

test('归一化：缺 selector 的项整条丢弃，其余保留', () => {
    const payload = normalizeElementPayload({
        url: 'http://localhost:5173/',
        title: 'dev',
        picks: [{selector: ''}, {selector: '#a'}, {tag: 'div'}, null],
    });
    assert.ok(payload);
    assert.equal(payload!.picks.length, 1);
    assert.equal(payload!.picks[0].selector, '#a');
});

test('归一化：picks 上限 8，字段按白名单重建并截断', () => {
    const picks = Array.from({length: 12}, (_v, i) => ({
        selector: '#' + i + 'x'.repeat(600),
        text: 't'.repeat(600),
        html: '<i>' + 'h'.repeat(1200),
        cls: 'c'.repeat(400),
        evil: 'should-be-dropped',
    }));
    const payload = normalizeElementPayload({url: 'http://localhost:5173/', picks});
    assert.ok(payload);
    assert.equal(payload!.picks.length, ELEMENT_MAX_PICKS);
    const first = payload!.picks[0] as any;
    assert.equal(first.selector.length, 500);
    assert.equal(first.text.length, 300);
    assert.equal(first.html.length, 600);
    assert.equal(first.cls.length, 200);
    assert.equal('evil' in first, false, '白名单外的字段必须丢弃');
});

test('归一化：空载荷 / 非对象返回 null', () => {
    assert.equal(normalizeElementPayload(null), null);
    assert.equal(normalizeElementPayload({picks: []}), null);
    assert.equal(normalizeElementPayload({picks: [{selector: ''}]}), null);
});

test('归一化：输入框只保留 type / placeholder，不采 value', () => {
    const payload = normalizeElementPayload({
        picks: [{selector: '#pwd', inputType: 'password', placeholder: '密码', value: 'secret'}],
    });
    const item = payload!.picks[0] as any;
    assert.equal(item.inputType, 'password');
    assert.equal(item.placeholder, '密码');
    assert.equal('value' in item, false);
});

test('isLocalDevUrl：本地开发地址判定', () => {
    const local = [
        'http://localhost:5173/',
        'http://127.0.0.1:4187/?text',
        'http://[::1]:8080/',
        'http://0.0.0.0:3000/',
        'http://app.localhost:5173/',
        'http://dev.local/',
        'http://192.168.1.5:8080/',
        'http://10.0.0.2/',
        'http://172.16.3.4/',
        'file:///D:/proj/index.html',
    ];
    for (const url of local) assert.equal(isLocalDevUrl(url), true, url + ' 应判为本地');
    const external = ['https://example.com/', 'https://172.32.0.1/', 'https://github.com/a/b'];
    for (const url of external) assert.equal(isLocalDevUrl(url), false, url + ' 应判为外部');
    assert.equal(isLocalDevUrl(''), false);
});

test('chip 文案：单选与多选', () => {
    const one = normalizeElementPayload({url: 'http://localhost:1/', picks: [{selector: '#a', tag: 'div', cls: 'card wide'}]});
    assert.equal(elementChipLabel(one!), '元素 · div.card');
    const many = normalizeElementPayload({
        url: 'http://localhost:1/',
        picks: [{selector: '#a', tag: 'div', cls: 'card'}, {selector: '#b', tag: 'span'}],
    });
    assert.equal(elementChipLabel(many!), '元素 ×2 · div.card');
});

test('正文：本地页面提示「先检索源码」，外部站点提示只能解释', () => {
    const local = normalizeElementPayload({
        url: 'http://localhost:5173/',
        title: 'dev',
        viewport: {w: 1280, h: 800},
        picks: [{selector: '#app .card', rect: {x: 1, y: 2, w: 300, h: 120}, styles: {color: 'rgb(1, 2, 3)'}, framework: {name: 'CardItem', file: 'src/components/Card.vue', line: 42}}],
    });
    const text = formatElementContext(local!);
    assert.ok(text.includes('`#app .card`'));
    assert.ok(text.includes('300×120'));
    assert.ok(text.includes('CardItem'));
    assert.ok(text.includes('src/components/Card.vue:42'));
    assert.ok(text.includes('本地开发页面'));
    assert.ok(text.includes('检索'));

    const external = normalizeElementPayload({url: 'https://example.com/', picks: [{selector: 'h1'}]});
    const extText = formatElementContext(external!);
    assert.ok(extText.includes('外部站点'));
    assert.ok(extText.includes('只能解释'));
});

test('用户口径摘要：只留拾取事实，不含模型指令与 HTML 片段', () => {
    const payload = normalizeElementPayload({
        url: 'https://example.com/',
        title: '示例页',
        picks: [{
            selector: '#u1',
            tag: 'div',
            rect: {x: 1, y: 2, w: 185, h: 60},
            styles: {color: 'rgb(0, 0, 0)'},
            ancestors: ['div#head', 'div.s-top-bar'],
            text: '设置登录',
            html: '<div id="u1">设置登录</div>',
        }],
    });
    const preview = formatElementPreview(payload!);
    assert.ok(preview.includes('示例页'));
    assert.ok(preview.includes('#u1'));
    assert.ok(preview.includes('185×60'));
    assert.ok(preview.includes('设置登录'));
    // 这三样是给模型的上下文，用户预览里不该出现
    assert.ok(!preview.includes('用户在应用内置浏览器里指出'));
    assert.ok(!preview.includes('外部站点'));
    assert.ok(!preview.includes('<div id="u1">'));
    // 附件对象带同一份摘要
    const item = elementAttachmentOf(payload!);
    assert.equal(item.preview, preview);
    assert.ok(item.content.includes('外部站点'), 'content 仍是模型口径');
});

test('附件对象：kind=element，去重键按 url + selector', () => {
    const payload = normalizeElementPayload({
        url: 'http://localhost:5173/',
        picks: [{selector: '#a'}, {selector: '#b'}],
    });
    const item = elementAttachmentOf(payload!);
    assert.equal(item.kind, 'element');
    assert.equal(item.picks.length, 2);
    assert.ok(item.label.startsWith('元素'));
    assert.deepEqual(elementDedupKeys(item), [
        'http://localhost:5173/|#a',
        'http://localhost:5173/|#b',
    ]);
});
