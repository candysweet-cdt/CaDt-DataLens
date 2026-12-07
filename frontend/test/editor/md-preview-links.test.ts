// md-preview-links.test.ts —— Markdown 预览 / 阅读模式「链接点了干什么」的接线守卫。
//
// 背景（用户实测，2026-12-06）：README.md 里的 https 链接点了直接弹外置浏览器、
// 相对链接（README.en.md / CHANGELOG.md / docs/… 图片）点了没反应。
// 修法：点击语义统一走 core/markdown.ts 的 classifyMarkdownLink / resolveMarkdownLocalPath，
// 本地文件链接渲染后由 neutralizeLocalLinkTargets 把 href 搬成 data-md-href
// （WebView2 会把相对 href 解析成 http://wails.localhost/…，悬停/右键复制/中键都成假 URL），
// http(s) 优先内置浏览器标签页，其余本地引用按文档目录解析后走打开族。
// 这些接线容易在后续重构里被顺手改回 rt.BrowserOpenURL，用源码守卫钉住。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

const srcRoot = fileURLToPath(new URL('../../src/', import.meta.url));
const splitSrc = readFileSync(join(srcRoot, 'editor/views/editor-split-preview.ts'), 'utf8');
const readingSrc = readFileSync(join(srcRoot, 'reading/reading.ts'), 'utf8');
const readingRenderSrc = readFileSync(join(srcRoot, 'reading/reading-render.ts'), 'utf8');
const menusSrc = readFileSync(join(srcRoot, 'editor/menus/editor-menus.ts'), 'utf8');
const mdSrc = readFileSync(join(srcRoot, 'core/render/markdown.ts'), 'utf8');
const appCss = readFileSync(join(srcRoot, 'styles/app.css'), 'utf8');
const readingCss = readFileSync(join(srcRoot, 'reading.css'), 'utf8');

function slice(text: string, signature: string, nextSignature: string | null = null): string {
    const start = text.indexOf(signature);
    assert.ok(start >= 0, '找不到：' + signature);
    const rest = text.slice(start + signature.length);
    const next = nextSignature ? rest.indexOf(nextSignature) : -1;
    return next >= 0 ? rest.slice(0, next) : rest;
}

test('编辑器预览：外链优先内置浏览器，本地相对链接走打开族', () => {
    assert.ok(splitSrc.includes("classifyMarkdownLink, neutralizeLocalLinkTargets, resolveMarkdownLocalPath} from '../../core/render/markdown.ts'"),
        '必须复用 core/markdown.ts 的链接判定');
    const clickBody = slice(splitSrc, "wrap.addEventListener('click', (e: any) => {", 'function renderMarkdownPreview');
    assert.ok(clickBody.includes('classifyMarkdownLink('), 'click 必须按归类结果分派');
    assert.ok(clickBody.includes("a.getAttribute('data-md-href')"), '本地链接的 href 已被搬走，click 必须读 data-md-href');
    assert.ok(clickBody.includes('deps.openBrowserTab('), 'http(s) 链接必须交给内置浏览器标签页');
    const tabAt = clickBody.indexOf('deps.openBrowserTab(');
    const sysAt = clickBody.indexOf('deps.rt.BrowserOpenURL');
    assert.ok(tabAt >= 0, '缺少内置浏览器打开');
    assert.ok(sysAt > tabAt, '系统浏览器只能作为内置浏览器缺失时的兜底');
    assert.ok(clickBody.includes('resolveMarkdownLocalPath(doc.path'), '相对链接必须按当前文档目录解析');
    assert.ok(clickBody.includes('deps.openPath('), '解析出的本地路径必须交给打开族');
});

test('渲染后剥掉本地链接的 href（不让 WebView2 解析成 wails.localhost 假 URL）', () => {
    // 预览：整页 / 增量两种渲染后都要归一
    const renderBody = slice(splitSrc, 'function renderMarkdownPreview(doc: any, opts: any = {})', 'if (doc.previewScroll)');
    assert.ok(renderBody.includes('neutralizeLocalLinkTargets(doc.previewBody)'), '预览渲染后必须剥离本地 href');
    // 阅读模式：postProcess 里同一口径
    assert.ok(readingRenderSrc.includes('neutralizeLocalLinkTargets(container)'), '阅读渲染后必须剥离本地 href');
    assert.ok(mdSrc.includes('export function neutralizeLocalLinkTargets'), 'helpers 必须只有一个实现');
    assert.ok(mdSrc.includes("a.setAttribute('data-md-href', href)"), '原值必须留成 data-md-href');
    assert.ok(mdSrc.includes("a.removeAttribute('href')"), '必须删掉 href');
    // 剥离后手型光标与配色会丢失，样式要补回来
    assert.ok(appCss.includes('.md-preview a { color: var(--accent); text-decoration: none; cursor: pointer; }'),
        '预览链接样式必须补 cursor: pointer');
    assert.ok(readingCss.includes('.rd-reader a { color: var(--rd-accent); text-decoration: none; cursor: pointer; }'),
        '阅读模式链接样式必须补配色与手型光标');
});

test('阅读模式：同样把 Markdown 链接算进来', () => {
    assert.ok(readingSrc.includes("from '../core/render/markdown.ts'"), '阅读模式必须复用同一套判定');
    const clickBody = slice(readingSrc, 'els.reader.addEventListener(\'click\', (e: any) => {', '// 阅读区右键菜单');
    assert.ok(clickBody.includes('classifyMarkdownLink('), '阅读区点击必须按归类结果分派');
    assert.ok(clickBody.includes("link.getAttribute('data-md-href')"), '本地链接的 href 已被搬走，click 必须读 data-md-href');
    assert.ok(clickBody.includes('deps.openBrowserTab('), '外链必须走内置浏览器标签页');
    assert.ok(clickBody.includes('resolveMarkdownLocalPath('), '相对链接必须解析成本地绝对路径');
    assert.ok(clickBody.includes('deps.openInEditor('), '解析结果必须交给编辑器打开');
});

test('阅读模式的 openBrowserTab 由 editor-menus 注入', () => {
    assert.ok(/openBrowserTab:\s*\(url: any\)\s*=>\s*deps\.openBrowserTab\(url, ''\)/.test(menusSrc),
        'createReadingMode 的 deps 必须注入 openBrowserTab');
});
