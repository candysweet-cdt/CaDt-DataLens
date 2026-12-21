// preview-window-view：实时预览外置窗纯函数测试（形态判定与清洗口径传递）。
// 规则：原始 HTML 不执行是硬要求——FORBID 配置（script/iframe/事件属性）必须
// 随清洗调用一起传给 DOMPurify；配置留在模块（PREVIEW_SANITIZE_CONFIG），实例可注入。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {pickPreviewKind, sanitizePreviewHtml, PREVIEW_SANITIZE_CONFIG} from '../../src/editor/views/preview-window-view.ts';

const viewSrc = readFileSync(new URL('../../src/editor/views/preview-window-view.ts', import.meta.url), 'utf8');
const entrySrc = readFileSync(new URL('../../src/shell/windows/entries/preview-window.ts', import.meta.url), 'utf8');
const modesSrc = readFileSync(new URL('../../src/shell/windows/aux-window-modes.ts', import.meta.url), 'utf8');

test('pickPreviewKind：支持形态判定', () => {
    assert.equal(pickPreviewKind('notes.md'), 'markdown');
    assert.equal(pickPreviewKind('README.MD'), 'markdown'); // 大小写不敏感
    assert.equal(pickPreviewKind('page.html'), 'html');
    assert.equal(pickPreviewKind('D:\\x\\icon.svg'), 'svg');
    assert.equal(pickPreviewKind('pic.png'), 'image');
    assert.equal(pickPreviewKind('data.json'), null);
    assert.equal(pickPreviewKind('a.txt'), null);
    assert.equal(pickPreviewKind(''), null);
});

test('sanitizePreviewHtml：透传源码并携带 FORBID 配置，注入实例可测', () => {
    let seen = null;
    const fake = (html, config) => { seen = {html, config}; return '<p>clean</p>'; };
    const out = sanitizePreviewHtml('<p onclick="x()"><script>alert(1)</script></p>', fake);
    assert.equal(out, '<p>clean</p>');
    assert.equal(seen.html, '<p onclick="x()"><script>alert(1)</script></p>');
    assert.ok(seen.config.FORBID_TAGS.includes('script'), 'FORBID_TAGS 必须含 script');
    assert.ok(seen.config.FORBID_TAGS.includes('iframe'), 'FORBID_TAGS 必须含 iframe');
    assert.ok(seen.config.FORBID_ATTR.includes('onerror'), 'FORBID_ATTR 必须含 onerror');
    // 与冻结口径一致：外部拿到的 PREVIEW_SANITIZE_CONFIG 就是运行时口径
    assert.deepEqual(seen.config, PREVIEW_SANITIZE_CONFIG);
    // 无注入且无实例（Node 环境）：原样返回，不抛错
    assert.equal(sanitizePreviewHtml('<b>x</b>', null), '<b>x</b>');
});

test('实时预览窗：链接点击不让主文档导航（#锚点容器内滚动，本地链接只拦）', () => {
    assert.ok(viewSrc.includes('neutralizeLocalLinkTargets(wrap)'), 'Markdown 渲染后必须剥掉本地链接 href（防 wails.localhost 假 URL）');
    assert.ok(viewSrc.includes("bodyEl.addEventListener('click', onLinkClick)"), '必须委托 click');
    assert.ok(viewSrc.includes("bodyEl.addEventListener('auxclick', onLinkClick)"), '中键 auxclick 同样要拦');
    const clickStart = viewSrc.indexOf('function onLinkClick(');
    assert.ok(clickStart >= 0, '缺少 onLinkClick');
    const clickBody = viewSrc.slice(clickStart, viewSrc.indexOf('function renderInto'));
    assert.ok(clickBody.includes('e.preventDefault()'), '命中链接必须 preventDefault，避免相对 href 把预览窗整页导航走');
    assert.ok(clickBody.includes('classifyMarkdownLink('), '必须复用共享链接归类');
    assert.ok(clickBody.includes("target.kind === 'anchor'"), 'anchor 在容器内定位');
    assert.ok(clickBody.includes('scrollToAnchor('), 'anchor 交给 scrollToAnchor');
    assert.ok(clickBody.includes('deps.openExternalUrl'), '外链交宿主注入的出口打开');
    const scrollStart = viewSrc.indexOf('function scrollToAnchor(');
    assert.ok(scrollStart >= 0 && scrollStart < clickStart, 'scrollToAnchor 必须在 onLinkClick 之前定义');
    const scrollBody = viewSrc.slice(scrollStart, clickStart);
    assert.ok(scrollBody.includes('bodyEl!.querySelectorAll'), '锚点目标必须在预览内容容器内查找（不碰主文档其他元素）');
    assert.ok(scrollBody.includes('scrollIntoView'), '锚点滚动用 scrollIntoView');
});

test('实时预览窗：外链出口由两处宿主注入', () => {
    assert.ok(entrySrc.includes('openExternalUrl'), '独立预览入口必须注入 openExternalUrl');
    assert.ok(entrySrc.includes('rt.BrowserOpenURL'), '独立预览入口走 Wails BrowserOpenURL');
    assert.ok(modesSrc.includes('openExternalUrl'), '辅助窗模式（startPreviewWindowMode）必须注入 openExternalUrl');
    assert.ok(modesSrc.includes('deps.rt.BrowserOpenURL'), '辅助窗模式走 deps.rt.BrowserOpenURL');
});
