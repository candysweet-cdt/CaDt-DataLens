// html-preview-anchor.test.ts —— HTML 预览 iframe 页内锚点（`#xxx`）跳转守卫。
//
// 背景（用户实测，2026-12-21）：预览 CaDt-Plan.html 点侧栏 `#progress-board` 链接，
// 弹出系统浏览器访问 http://wails.localhost/__local/<token>/#progress-board → 拒绝连接。
// 根因：HTML 预览往 srcdoc 注入 `<base href="/__local/<token>/" target="_blank">`，
// 页内 `#锚点` 被解析成绝对 URL 并在新窗口打开。
// 修法：随 <base> 一起注入锚点守卫脚本（sandbox 不透明源，宿主碰不到 iframe DOM），
// 点击 `#` 链接时 preventDefault 并在 iframe 内 scrollIntoView。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const srcRoot = fileURLToPath(new URL('../../src/', import.meta.url));
const splitSrc = readFileSync(join(srcRoot, 'editor/views/editor-split-preview.ts'), 'utf8');

function slice(text: string, signature: string, nextSignature: string | null = null): string {
    const start = text.indexOf(signature);
    assert.ok(start >= 0, '找不到：' + signature);
    const rest = text.slice(start + signature.length);
    const next = nextSignature ? rest.indexOf(nextSignature) : -1;
    return next >= 0 ? rest.slice(0, next) : rest;
}

/** 从源码里抠出注入脚本的脚本体（去掉 <script> 包装）便于在假 DOM 上执行。 */
function guardScriptBody(): string {
    const m = /const HTML_PREVIEW_ANCHOR_GUARD = ([\s\S]*?);\r?\n\r?\n/.exec(splitSrc);
    assert.ok(m, '必须定义 HTML_PREVIEW_ANCHOR_GUARD 常量（声明结尾留空行）');
    const literal = new Function('return ' + m[1])();
    assert.ok(typeof literal === 'string', 'HTML_PREVIEW_ANCHOR_GUARD 必须是字符串字面量拼接');
    assert.ok(literal.startsWith('<script>') && literal.endsWith('</script>'), '必须是内联 <script> 包裹');
    return literal.slice('<script>'.length, -'</script>'.length);
}

function makeEnv(hits: Record<string, any> = {}) {
    const handlers: Record<string, Function[]> = {};
    const doc: any = {
        addEventListener(type: string, fn: Function, capture?: boolean) {
            assert.equal(capture, true, '锚点守卫必须在捕获阶段注册，才能赶在页面自身处理器之前阻止默认导航');
            (handlers[type] = handlers[type] || []).push(fn);
        },
        getElementById: (id: string) => hits[id] || null,
        getElementsByName: () => [],
    };
    const win: any = {scrollTo: (...args: any[]) => { win.scrolled = args; }};
    const body = guardScriptBody();
    new Function('document', 'window', body)(doc, win);
    return {doc, win, handlers};
}

function makeLink(href: string | null) {
    const link: any = {
        tagName: 'A',
        parentNode: null,
        getAttribute: (name: string) => (name === 'href' ? href : null),
    };
    const span: any = {tagName: 'SPAN', parentNode: link};
    return {link, span};
}

function clickEvent(target: any, extra: Record<string, any> = {}) {
    return {
        target,
        button: 0,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; },
        ...extra,
    };
}

test('HTML 预览：srcdoc 把锚点守卫随 <base> 一起注入', () => {
    const renderBody = slice(splitSrc, 'function renderHtmlPreview(doc: any) {', '// ---- HTML 纯预览视图');
    assert.ok(renderBody.includes('HTML_PREVIEW_ANCHOR_GUARD'), 'renderHtmlPreview 必须把守卫脚本并入 srcdoc');
    assert.ok(renderBody.includes('base + HTML_PREVIEW_ANCHOR_GUARD'), '守卫必须紧跟 <base> 注入');
    assert.ok(renderBody.includes("target=\"_blank\""), '<base target="_blank"> 仍需保留（非锚点链接照旧新窗口打开）');
    assert.ok(renderBody.includes('/__local/'), '<base href> 仍应指向本地预览资源根');
});

test('锚点守卫：点击 #锚点阻止默认导航并在 iframe 内滚动到目标', () => {
    let scrolledTo = '';
    const target: any = {scrollIntoView: (opts: any) => { scrolledTo = JSON.stringify(opts); }};
    const {handlers, win} = makeEnv({'progress-board': target});
    const {link, span} = makeLink('#progress-board');
    link.parentNode = null;
    const ev = clickEvent(span);
    handlers.click[0](ev);
    assert.equal(ev.defaultPrevented, true, '#锚点必须 preventDefault（否则 WebView2 解析成 wails.localhost 新窗口）');
    assert.ok(scrolledTo.includes('block'), '必须滚动到目标元素');
    assert.equal(win.scrolled, undefined, '命中目标时不应退回滚到顶部');
});

test('锚点守卫：目标缺失时滚到顶部；编码过的锚点先解码', () => {
    const {handlers, win} = makeEnv({});
    const {link} = makeLink('#%E5%BC%80%E5%8F%91%E8%BF%9B%E5%BA%A6');
    const ev = clickEvent(link);
    handlers.click[0](ev);
    assert.equal(ev.defaultPrevented, true);
    assert.deepEqual(win.scrolled, [0, 0], '找不到目标时回到顶部');

    let hit = false;
    const {handlers: h2} = makeEnv({'开发进度': {scrollIntoView: () => { hit = true; }}});
    const ev2 = clickEvent(makeLink('#%E5%BC%80%E5%8F%91%E8%BF%9B%E5%BA%A6').link);
    h2.click[0](ev2);
    assert.equal(hit, true, '#锚点要先 decodeURIComponent 再查元素');
});

test('锚点守卫：非 # 链接不拦截（保留 base 的新窗口打开行为）', () => {
    const {handlers} = makeEnv({});
    const ev = clickEvent(makeLink('https://example.com/docs#x').link);
    handlers.click[0](ev);
    assert.equal(ev.defaultPrevented, false, '外链 / 相对链接不能吞掉默认行为');
    const ev2 = clickEvent(makeLink(null).link);
    handlers.click[0](ev2);
    assert.equal(ev2.defaultPrevented, false, '没有 href 的链接不拦截');
    const ev3 = clickEvent({tagName: 'DIV', parentNode: null});
    handlers.click[0](ev3);
    assert.equal(ev3.defaultPrevented, false, '非链接节点不拦截');
});

test('锚点守卫：中键（auxclick）点 #锚点也不弹新窗口', () => {
    const {handlers} = makeEnv({'progress-board': {scrollIntoView: () => {}}});
    const {link} = makeLink('#progress-board');
    const ev = clickEvent(link, {button: 1});
    handlers.auxclick[0](ev);
    assert.equal(ev.defaultPrevented, true, '中键点击锚点必须 preventDefault');
    const ev2 = clickEvent(makeLink('https://example.com').link, {button: 1});
    handlers.auxclick[0](ev2);
    assert.equal(ev2.defaultPrevented, false, '中键点外链保持原行为');
});
