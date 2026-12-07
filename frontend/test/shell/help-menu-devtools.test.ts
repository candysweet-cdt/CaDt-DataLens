// 帮助菜单图标与开发者工具入口位置护栏。
// 背景：帮助菜单里「快捷键 / 关于」长期缺图标（菜单项没写 icon 字段，渲染层
// 静默留空）；「开发者工具」原在帮助菜单，2026-12 起移到调试控制台工具栏
// 最右侧图标按钮（terminal/debugconsole.ts 的 devtools 按钮），帮助菜单不再放它。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const menuSrc = readFileSync(join(root, 'src', 'shell', 'titlebar', 'menu-items.ts'), 'utf8');
const dbgSrc = readFileSync(join(root, 'src', 'terminal', 'debugconsole.ts'), 'utf8');
const mainSrc = readFileSync(join(root, 'src', 'main.ts'), 'utf8');

test('帮助菜单：快捷键与关于带图标，开发者工具不在帮助菜单', () => {
    assert.match(menuSrc, /\{label: '快捷键', icon: 'keyboard'/);
    assert.match(menuSrc, /\{label: '关于 CaDt-DataLens', icon: 'info'/);
    assert.doesNotMatch(menuSrc, /label: '开发者工具'/, '开发者工具应只在调试控制台工具栏，不在帮助菜单');
    assert.doesNotMatch(menuSrc, /openDevTools/, 'menu-items 不应再依赖 openDevTools');
});

test('调试控制台工具栏：开发者工具图标按钮在关闭按钮之前（最右侧区域）', () => {
    const devAt = dbgSrc.indexOf('data-act="devtools"');
    const closeAt = dbgSrc.indexOf('data-act="close"');
    assert.ok(devAt > 0, '调试台应有 devtools 按钮');
    assert.ok(closeAt > devAt, 'devtools 按钮应在 close 按钮之前渲染（工具栏右侧）');
    assert.match(dbgSrc, /iconSvg\('code', 12\)/, 'devtools 按钮用 code 图标');
    assert.match(dbgSrc, /act === 'devtools'/, '点击 devtools 应有处理分支');
    assert.match(dbgSrc, /onDevTools/, '按钮应经 onDevTools 宿主回调');
});

test('main.ts：停靠调试台注入 onDevTools 且不再把 openDevTools 塞进菜单 deps', () => {
    assert.match(mainSrc, /onDevTools: \(\) => \{/, 'createDebugConsole 应注入 onDevTools');
    assert.doesNotMatch(mainSrc, /openDevTools: \(\.\.\.a: any\[\]\) => \(openDevTools as any\)\(\.\.\.a\)/,
        '菜单 deps 不应再有 openDevTools 薄转发');
});
