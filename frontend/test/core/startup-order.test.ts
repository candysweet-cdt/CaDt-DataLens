// 启动顺序护栏：避免设置快照、插件导入器与 Vite 别名回归到 TDZ / 常量赋值 / CJS 默认导出问题。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const frontend = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const main = readFileSync(join(frontend, 'src', 'main.ts'), 'utf8');
const settingsUi = readFileSync(join(frontend, 'src', 'settings', 'settings-ui.ts'), 'utf8');
const bridgeUi = readFileSync(join(frontend, 'src', 'bridge', 'bridge-ui.ts'), 'utf8');
const vite = readFileSync(join(frontend, 'vite.config.js'), 'utf8');

test('设置窗只预加载主模块及静态依赖，保留动态分支懒加载', async () => {
    const {loadConfigFromFile} = await import('vite');
    const loaded = await loadConfigFromFile({command:'build', mode:'production'}, join(frontend, 'vite.config.js'));
    const plugin = loaded?.config.plugins?.find((p: any) => p.name === 'cadt-preload-settings') as any;
    const bundle = {
        'entry.js': {type:'chunk', modules:{'/src/main.ts':{}}, fileName:'entry.js', imports:['shared.js'], dynamicImports:['lazy.js']},
        'shared.js': {type:'chunk', modules:{}},
        'lazy.js': {type:'chunk', modules:{}},
    };
    const tags = plugin.transformIndexHtml('', {path:'/settings.html', bundle});
    assert.deepEqual(tags.map((tag: any) => tag.attrs.href), ['/entry.js', '/shared.js']);
    assert.equal(plugin.transformIndexHtml('other', {path:'/memo.html', bundle}), 'other');
});

test('两个设置入口在面板前内联主题和骨架，允许慢启动重载', async () => {
    const {loadConfigFromFile} = await import('vite');
    const loaded = await loadConfigFromFile({command:'build', mode:'production'}, join(frontend, 'vite.config.js'));
    for (const [file, name] of [['settings.html', 'cadt-settings-entry'], ['settings-standalone.html', 'cadt-settings-standalone']]) {
        const entry = loaded?.config.plugins?.find((p: any) => p.name === name) as any;
        const html = entry.transformIndexHtml.handler(readFileSync(join(frontend, file), 'utf8'), {path: '/' + file});
        const boot = html.indexOf('<script data-boot-theme>');
        const skeleton = html.indexOf('id="settings-start"');
        assert.ok(boot >= 0 && boot < skeleton && skeleton < html.indexOf('id="dlg-settings"'), file);
        for (const token of ['--settings-content-bg', '--settings-nav-bg', '--card-bg']) {
            assert.ok(html.slice(0, skeleton).includes('var(' + token), file + ': ' + token);
        }
        assert.match(html, /<a [^>]*hidden>重新加载<\/a>/);
    }
});

test('打开方式同步走显式 setter，不赋值给 const 快照', () => {
    assert.ok(settingsUi.includes('function setSyncedOpenMode(value: string | null)'));
    assert.ok(settingsUi.includes('setSyncedOpenMode, setTheme'));
    // main.js 的解构块自 起是多行排版，不再钉单行相邻串；改为定位 settingsUI
    // 的解构块并要求同时出现这两个导出——契约是「显式 setter 经解构注入活引用」，与排版无关。
    const settingsUICase = main.slice(
        main.lastIndexOf('const {', main.indexOf('} = settingsUI;')),
        main.indexOf('} = settingsUI;'));
    assert.ok(settingsUICase.includes('setSyncedOpenMode') && settingsUICase.includes('toggleAlwaysOnTop'),
        'main.js 应从 settingsUI 解构 setSyncedOpenMode（显式 setter 活引用，不许 const 快照）');
    assert.ok(!main.includes('set syncedOpenMode(v)'));
    assert.ok(bridgeUi.includes('deps.setSyncedOpenMode(mode);'));
});

test('插件导入器惰性调用 openVirtualDoc，避免 bridgeUI 解构前 TDZ', () => {
    const block = main.slice(main.indexOf('const pluginImporter = createPluginImporter({'), main.indexOf('const {openWithPluginImporter}'));
    assert.ok(block.includes('openVirtualDoc: (...args: any[]) => (openVirtualDoc as any)(...args)'));
    assert.ok(!/^\s*openVirtualDoc,\s*$/m.test(block));
});

test('highlight.js 在 Vite 层固定映射到官方 ESM 入口', () => {
    assert.ok(vite.includes('highlight\\.js\\/lib\\/common'));
    assert.ok(vite.includes('./node_modules/highlight.js/es/common.js'));
});
