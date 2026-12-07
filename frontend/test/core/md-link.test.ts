// md-link.test.ts —— Markdown 链接归类 / 本地路径解析的单元测试（实现落在 core/markdown.ts）。
//
// 背景（用户实测）：Markdown 预览里 https 链接直接弹外置浏览器、相对链接（README.en.md /
// CHANGELOG.md / 图片）点了没反应。修法是把「点哪个链接干什么」收敛成两个纯函数，
// 编辑器预览与阅读模式共用，这里钉住它们的判定与路径拼接口径。

import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyMarkdownLink, neutralizeLocalLinkTargets, resolveMarkdownLocalPath} from '../../src/core/render/markdown.ts';

test('外链 / 邮件 / 锚点 / 本地路径的归类', () => {
    assert.deepEqual(classifyMarkdownLink('https://gitee.com/candysweet-cdt/CaDt-DataLens'),
        {kind: 'external', value: 'https://gitee.com/candysweet-cdt/CaDt-DataLens'});
    assert.equal(classifyMarkdownLink('http://example.com').kind, 'external');
    assert.equal(classifyMarkdownLink('HTTPS://EXAMPLE.COM').kind, 'external');
    assert.equal(classifyMarkdownLink('mailto:a@b.com').kind, 'mailto');
    assert.equal(classifyMarkdownLink('README.en.md').kind, 'local');
    assert.equal(classifyMarkdownLink('docs/screenshots/main-dark.png').kind, 'local');
    assert.equal(classifyMarkdownLink('C:\\repo\\README.md').kind, 'local');
    assert.equal(classifyMarkdownLink('file:///C:/repo/README.md').kind, 'local');
    assert.equal(classifyMarkdownLink('').kind, 'empty');
    assert.equal(classifyMarkdownLink('   ').kind, 'empty');
});

test('锚点 id 做百分号解码，危险协议与预览资源不处理', () => {
    assert.deepEqual(classifyMarkdownLink('#%E7%AE%80%E4%BB%8B'), {kind: 'anchor', value: '简介'});
    assert.equal(classifyMarkdownLink('javascript:alert(1)').kind, 'unsupported');
    assert.equal(classifyMarkdownLink('data:text/html,x').kind, 'unsupported');
    assert.equal(classifyMarkdownLink('/__local/tok/a.png').kind, 'unsupported');
});

test('相对路径按文档目录解析（Windows 分隔符回写）', () => {
    const doc = 'D:\\repo\\README.md';
    assert.equal(resolveMarkdownLocalPath(doc, 'README.en.md'), 'D:\\repo\\README.en.md');
    assert.equal(resolveMarkdownLocalPath(doc, 'docs/screenshots/main-dark.png'), 'D:\\repo\\docs\\screenshots\\main-dark.png');
    assert.equal(resolveMarkdownLocalPath(doc, './LICENSE'), 'D:\\repo\\LICENSE');
    assert.equal(resolveMarkdownLocalPath('D:\\repo\\docs\\a.md', '../CHANGELOG.md'), 'D:\\repo\\CHANGELOG.md');
    assert.equal(resolveMarkdownLocalPath(doc, 'docs\\sub\\b.md'), 'D:\\repo\\docs\\sub\\b.md');
});

test('正斜杠路径保留正斜杠；锚点与查询串不影响路径', () => {
    assert.equal(resolveMarkdownLocalPath('/home/u/README.md', 'docs/a.md'), '/home/u/docs/a.md');
    assert.equal(resolveMarkdownLocalPath('D:\\repo\\README.md', 'README.en.md#特性'), 'D:\\repo\\README.en.md');
    assert.equal(resolveMarkdownLocalPath('D:\\repo\\README.md', 'a.md?plain=1'), 'D:\\repo\\a.md');
    // 百分号编码的中文文件名要还原
    assert.equal(resolveMarkdownLocalPath('D:\\repo\\README.md', '%E6%96%87%E6%A1%A3.md'), 'D:\\repo\\文档.md');
});

test('绝对路径与 file: 前缀原样归一，无文档路径时相对引用解析为空', () => {
    assert.equal(resolveMarkdownLocalPath('D:\\repo\\README.md', 'C:/other/x.md'), 'C:\\other\\x.md');
    assert.equal(resolveMarkdownLocalPath('D:\\repo\\README.md', 'file:///D:/repo/y.md'), 'D:\\repo\\y.md');
    assert.equal(resolveMarkdownLocalPath('', 'README.en.md'), '');
    assert.equal(resolveMarkdownLocalPath('', ''), '');
});

// 本地文件链接必须「不像链接」：WebView2 会用页面源把相对 href 解析成
// http://wails.localhost/docs/...，悬停状态栏 / 右键复制 / 中键都拿这个假 URL。
test('neutralizeLocalLinkTargets 把本地链接的 href 搬成 data-md-href', () => {
    const makeLink = (href: string, extra: Record<string, string> = {}) => {
        const attrs = new Map<string, string>([['href', href], ...Object.entries(extra)]);
        return {
            getAttribute: (name: string) => (attrs.has(name) ? attrs.get(name)! : null),
            setAttribute: (name: string, value: string) => { attrs.set(name, value); },
            removeAttribute: (name: string) => { attrs.delete(name); },
            attr: (name: string) => attrs.get(name) ?? null,
            has: (name: string) => attrs.has(name),
        };
    };
    const local = makeLink('docs/features/data-viewing.md', {target: '_blank'});
    const abs = makeLink('D:\\repo\\a.md');
    const ext = makeLink('https://gitee.com/candysweet-cdt/CaDt-DataLens');
    const hash = makeLink('#简介');
    const mail = makeLink('mailto:a@b.com');
    // DocumentFragment / Element 的最小可替换面：只要 querySelectorAll 即可
    const root = {querySelectorAll: () => [local, abs, ext, hash, mail]};

    neutralizeLocalLinkTargets(root);

    assert.equal(local.has('href'), false, '相对链接必须去掉 href');
    assert.equal(local.attr('data-md-href'), 'docs/features/data-viewing.md', '原值必须留在 data-md-href');
    assert.equal(local.attr('role'), 'link');
    assert.equal(local.attr('tabindex'), '0');
    assert.equal(abs.has('href'), false, 'Windows 绝对路径同样按本地链接处理');
    assert.equal(abs.attr('data-md-href'), 'D:\\repo\\a.md');
    assert.equal(ext.attr('href'), 'https://gitee.com/candysweet-cdt/CaDt-DataLens', '外链保留 href');
    assert.equal(ext.has('data-md-href'), false);
    assert.equal(hash.attr('href'), '#简介', '文内锚点保留 href');
    assert.equal(mail.attr('href'), 'mailto:a@b.com', 'mailto 保留 href');
});
