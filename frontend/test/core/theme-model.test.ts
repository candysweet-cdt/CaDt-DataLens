// 统一主题数据、继承、校验与 CSS 生成的纯逻辑护栏。
import test from 'node:test';
import assert from 'node:assert/strict';
import definitions from '../../src/core/theme/themes.json' with {type: 'json'};
import {
    BUILTIN_CODE_THEMES, BUILTIN_ICON_THEMES, BUILTIN_UI_THEMES,
    CODE_TOKEN_VARS, EDITOR_CHROME_VARS, UI_THEME_VARS,
    compileBuiltInThemeCss, compileThemeCss, legacyThemeMap,
    normalizeCodeTheme, normalizeIconTheme, normalizeUiTheme, resolveThemeCatalog,
} from '../../src/core/theme/theme-model.ts';

test('内置主题数量与 ID 稳定', () => {
    assert.equal(BUILTIN_UI_THEMES.length, 2);
    assert.deepEqual(BUILTIN_UI_THEMES.map((theme) => theme.id), ['dark', 'light']);
    assert.equal(BUILTIN_CODE_THEMES.length, 9);
    assert.equal(BUILTIN_ICON_THEMES.length, 3);
    assert.deepEqual(BUILTIN_ICON_THEMES.map((theme) => theme.id), ['opensource', 'mono', 'plain']);
    assert.ok(UI_THEME_VARS.includes('--gg-lane-0'));
    assert.ok(UI_THEME_VARS.includes('--us-heat-4'));
});

test('所有内置界面主题可完整展开，元数据与变量一致', () => {
    const required = new Set(UI_THEME_VARS);
    for (const theme of BUILTIN_UI_THEMES) {
        for (const key of required) assert.ok(theme.vars[key], theme.id + ' 缺少 ' + key);
        assert.equal(theme.bg.toLowerCase(), theme.vars['--bg'].toLowerCase());
        assert.equal(theme.accent.toLowerCase(), theme.vars['--accent'].toLowerCase());
        assert.ok(BUILTIN_CODE_THEMES.some((style) => style.id === theme.defaultCodeStyle));
    }
});

test('浅色主题保持 harness 视觉基线：灰框架、白内容、轻描边与 JetBrains Light', () => {
    const light = BUILTIN_UI_THEMES.find((theme) => theme.id === 'light');
    assert.ok(light);
    assert.equal(light.defaultCodeStyle, 'jetbrains-light');
    assert.equal(light.vars['--bg'], '#ffffff');
    assert.equal(light.vars['--chat-bg'], '#ffffff');
    assert.notEqual(light.vars['--chat-bg'], light.vars['--panel'], '聊天区不能与侧栏同灰');
    assert.equal(light.vars['--panel'], '#f7f7f8');
    assert.equal(light.vars['--border'], '#e6e7eb');
    assert.equal(light.vars['--text'], '#1f2328');
    // P3c（方案 §3.4「几何不再随主题变」）：--ai-composer-radius（深 12px / 浅 14px）已从
    // themes.json 删除，composer 圆角统一吃 tokens.css 的 --r-lg（12px）。主题不得再声明几何。
    assert.ok(!('--ai-composer-radius' in light.vars), '--ai-composer-radius 是几何令牌，不得出现在 themes.json');
    assert.ok(!('--ai-composer-radius' in BUILTIN_UI_THEMES.find((theme) => theme.id === 'dark')!.vars),
        '深色同样不得声明 --ai-composer-radius');
});

test('所有内置代码主题具备 31 项代码变量', () => {
    for (const theme of BUILTIN_CODE_THEMES) {
        for (const key of [...CODE_TOKEN_VARS, ...EDITOR_CHROME_VARS]) {
            assert.ok(theme.vars[key], theme.id + ' 缺少 ' + key);
        }
        assert.ok(!('--bg' in theme.vars));
        assert.ok(!('--text' in theme.vars));
    }
});

test('界面主题继承只写差异项，结果与完整声明一致', () => {
    const spec = normalizeUiTheme({
        id: 'violet-night', name: '紫夜', extends: 'dark', bg: '#241f31', accent: '#c58af9',
        vars: {'--bg': '#241f31', '--text': '#e8e3f2', '--accent': '#c58af9'},
    });
    const [resolved] = resolveThemeCatalog([...definitions.uiThemes, spec], 'ui').filter((theme) => theme.id === spec.id);
    assert.equal(resolved.colorScheme, 'dark');
    assert.equal(resolved.vars['--panel'], BUILTIN_UI_THEMES[0].vars['--panel']);
    assert.equal(resolved.vars['--text'], '#e8e3f2');
    assert.equal(resolved.defaultCodeStyle, 'jetbrains-dark');
    assert.match(compileThemeCss(resolved, 'ui'), /html\[data-theme="violet-night"\]/);
});

test('代码主题继承补齐变量并拒绝覆盖界面变量', () => {
    const spec = normalizeCodeTheme({
        id: 'violet-code', name: '紫夜代码', extends: 'jetbrains-dark', group: 'dark',
        vars: {'--editor-bg': '#241f31', '--syn-keyword': '#c58af9'},
    });
    const [resolved] = resolveThemeCatalog([...definitions.codeThemes, spec], 'code').filter((theme) => theme.id === spec.id);
    // 31 = 24 项 token + 7 项编辑器观感；2026-12-06 加了 5 项 Go 语义色（包 / 类型 / 调用 / 字段 / 文档注释）与 1 项转义色
    assert.equal(Object.keys(resolved.vars).length, 31);
    assert.equal(resolved.vars['--syn-string'], BUILTIN_CODE_THEMES[0].vars['--syn-string']);
    assert.throws(() => normalizeCodeTheme({
        id: 'bad-code', name: '坏主题', extends: 'jetbrains-dark', vars: {'--bg': '#000000'},
    }), /未知变量/);
});

test('图标主题继承合并映射并保留模式', () => {
    const svg = '<svg viewBox="0 0 16 16"><path d="M0 0h16v16z"/></svg>';
    const spec = normalizeIconTheme({id: 'my-icons', name: '我的图标', extends: 'opensource', icons: {json: svg}});
    const [resolved] = resolveThemeCatalog([...definitions.iconThemes, spec], 'icon').filter((theme) => theme.id === spec.id);
    assert.equal(resolved.mode, 'opensource');
    assert.equal(resolved.icons.json, svg);
});

test('非法 ID、颜色、变量内容、缺失父主题与循环继承均拒绝', () => {
    assert.throws(() => normalizeUiTheme({id: 'BAD', name: 'x'}), /id 无效/);
    assert.throws(() => normalizeUiTheme({id: 'bad-bg', name: 'x', bg: 'red'}), /六位十六进制/);
    assert.throws(() => normalizeUiTheme({id: 'bad-var', name: 'x', vars: {'--bg': '#000; color:red'}}), /非法内容/);
    assert.throws(() => resolveThemeCatalog([{id: 'missing', name: 'x', extends: 'nope', vars: {}}], 'ui'), /继承目标不存在/);
    const cycle = [
        {id: 'cycle-a', name: 'A', extends: 'cycle-b', vars: {}},
        {id: 'cycle-b', name: 'B', extends: 'cycle-a', vars: {}},
    ];
    assert.throws(() => resolveThemeCatalog(cycle, 'ui'), /继承循环/);
});

test('bg 必须与最终 --bg 一致', () => {
    assert.throws(() => resolveThemeCatalog([{
        id: 'mismatch', name: '不一致', colorScheme: 'dark', bg: '#000000', vars: {'--bg': '#ffffff'},
    }], 'ui'), /bg 与 --bg 不一致/);
});

test('生成 CSS 包含全部内置主题且旧主题迁移只来自数据文件', () => {
    const css = compileBuiltInThemeCss();
    assert.equal([...css.matchAll(/html\[data-theme="[^"]+"\]/g)].length, 2);
    assert.equal([...css.matchAll(/html\[data-theme\]\[data-code-style=/g)].length, 9);
    assert.ok(css.includes('color-scheme: light;'));
    assert.ok(css.includes('--gg-lane-11: #5c6bc0;'));
    assert.ok(css.includes('--us-heat-4: #216e39;'));
    assert.deepEqual(legacyThemeMap(), {
        darcula: 'dark', 'idea-dark': 'dark', night: 'dark',
        'idea-light': 'light', github: 'light', newsprint: 'light',
        harness: 'light', pixyll: 'light', whitey: 'light',
    });
});

// ===== 自定义主题首帧快照（core/theme/theme-snapshot.ts + index.html 引导脚本） =====
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import vm from 'node:vm';
import {
    THEME_SNAPSHOT_KEY, normalizeThemeSnapshot, readThemeSnapshot, rememberThemeSnapshot,
    snapshotFromTheme, themeSnapshotCss,
} from '../../src/core/theme/theme-snapshot.ts';

function withFakeStorage(run: (map: Map<string, string>) => void) {
    const map = new Map<string, string>();
    const fake = {
        getItem: (k: string) => (map.has(k) ? map.get(k)! : null),
        setItem: (k: string, v: string) => { map.set(k, String(v)); },
        removeItem: (k: string) => { map.delete(k); },
    };
    const prev = (globalThis as any).localStorage;
    (globalThis as any).localStorage = fake;
    try { run(map); } finally {
        if (prev === undefined) delete (globalThis as any).localStorage;
        else (globalThis as any).localStorage = prev;
    }
}

const pluginTheme = {
    id: 'plugin-solar', name: '插件浅色', builtin: false, colorScheme: 'light', bg: '#fbfaf7',
    vars: {'--bg': '#fbfaf7', '--text': '#24292f', '--panel': '#ffffff'},
    css: '.plugin-extra { color: red; }',
};

test('快照：只保留白名单变量，不落任意 css 扩展，且能通过往返校验', () => {
    const snap = snapshotFromTheme(pluginTheme);
    assert.ok(snap);
    assert.equal(snap!.id, 'plugin-solar');
    assert.equal(snap!.colorScheme, 'light');
    assert.deepEqual(snap!.vars, {'--bg': '#fbfaf7', '--text': '#24292f', '--panel': '#ffffff'});
    assert.ok(!JSON.stringify(snap).includes('plugin-extra'), '任意 css 不得进入快照');
    withFakeStorage((map) => {
        rememberThemeSnapshot(pluginTheme);
        assert.ok(map.has(THEME_SNAPSHOT_KEY));
        assert.deepEqual(readThemeSnapshot('plugin-solar'), snap);
        assert.equal(readThemeSnapshot('light'), null, '设置切到别的主题后旧快照不得生效');
        rememberThemeSnapshot({id: 'light', builtin: true, colorScheme: 'light', bg: '#ffffff', vars: {}});
        assert.equal(map.has(THEME_SNAPSHOT_KEY), false, '切回内置主题应清掉快照');
    });
});

test('快照校验：损坏、版本不符、未知变量、危险值一律拒绝', () => {
    const good = snapshotFromTheme(pluginTheme)!;
    assert.ok(normalizeThemeSnapshot(good));
    assert.equal(normalizeThemeSnapshot({...good, v: 2}), null);
    assert.equal(normalizeThemeSnapshot({...good, id: 'BAD ID'}), null);
    assert.equal(normalizeThemeSnapshot({...good, bg: 'red'}), null);
    assert.equal(normalizeThemeSnapshot({...good, vars: {}}), null);
    assert.equal(normalizeThemeSnapshot({...good, vars: {'--not-a-var': '#fff'}}), null);
    assert.equal(normalizeThemeSnapshot({...good, vars: {'--bg': '#fff; color:red'}}), null);
    assert.equal(normalizeThemeSnapshot({...good, vars: {'--bg': 'url(https://evil/x)'}}), null);
    assert.equal(normalizeThemeSnapshot({...good, vars: {'--bg': 'expression(alert(1))'}}), null);
    assert.equal(normalizeThemeSnapshot({...good, vars: {'--bg': '<script>'}}), null);
    assert.equal(normalizeThemeSnapshot(null), null);
    assert.equal(normalizeThemeSnapshot('x'), null);
    assert.match(themeSnapshotCss(good), /^html\[data-theme="plugin-solar"\] \{ color-scheme: light; --bg: #fbfaf7;/);
});

function runBoot(settings: Record<string, unknown>, snapshot: unknown, extra = {}) {
    const html = readFileSync(fileURLToPath(new URL('../../index.html', import.meta.url)), 'utf8');
    const script = html.match(/<script data-boot-theme>([\s\S]*?)<\/script>/)?.[1];
    assert.ok(script, 'index.html 缺少主题引导脚本');
    const storage = new Map<string, string>();
    if (settings) storage.set('datalens-settings', JSON.stringify(settings));
    if (snapshot !== undefined) storage.set(THEME_SNAPSHOT_KEY, typeof snapshot === 'string' ? snapshot : JSON.stringify(snapshot));
    const appended: any[] = [];
    const document = {
        documentElement: {dataset: {} as Record<string, string>},
        head: {appendChild: (el: any) => appended.push(el)},
        createElement: (tag: string) => ({tag, attrs: {} as Record<string, string>, textContent: '',
            setAttribute(k: string, v: string) { this.attrs[k] = v; }}),
    };
    const bootstrap = {
        defaultTheme: 'dark', legacyThemes: legacyThemeMap(),
        uiThemes: definitions.uiThemes.map((t: any) => t.id), uiVars: UI_THEME_VARS, ...extra,
    };
    const window = {__CADT_THEME_BOOTSTRAP__: bootstrap};
    vm.runInNewContext(script!, {
        window, document,
        localStorage: {
            getItem: (k: string) => (storage.has(k) ? storage.get(k)! : null),
            setItem: (k: string, v: string) => storage.set(k, String(v)),
        },
    });
    return {dataset: document.documentElement.dataset, appended};
}

test('首帧引导：内置主题与旧主题名直接定色，自定义主题用受控快照', () => {
    assert.equal(runBoot({theme: 'light'}, undefined).dataset.theme, 'light');
    assert.equal(runBoot({theme: 'darcula'}, undefined).dataset.theme, 'dark');
    const plugin = snapshotFromTheme(pluginTheme)!;
    const out = runBoot({theme: 'plugin-solar'}, plugin);
    assert.equal(out.dataset.theme, 'plugin-solar');
    assert.equal(out.appended.length, 1);
    assert.match(out.appended[0].textContent, /html\[data-theme="plugin-solar"\] \{ color-scheme: light; --bg: #fbfaf7;/);
    assert.equal(out.appended[0].attrs['data-theme-snapshot'], '1');
});

test('首帧引导：快照损坏 / 主题不匹配 / 危险值 / 设置是内置主题时回落默认且不注入样式', () => {
    const plugin = snapshotFromTheme(pluginTheme)!;
    assert.equal(runBoot({theme: 'plugin-solar'}, '{broken').dataset.theme, 'dark');
    assert.equal(runBoot({theme: 'plugin-solar'}, '{broken').appended.length, 0);
    assert.equal(runBoot({theme: 'plugin-solar'}, {...plugin, id: 'other'}).dataset.theme, 'dark');
    assert.equal(runBoot({theme: 'plugin-solar'}, {...plugin, v: 9}).dataset.theme, 'dark');
    const unsafe = {...plugin, vars: {...plugin.vars, '--bg': 'url(https://evil/x)'}};
    const out = runBoot({theme: 'plugin-solar'}, unsafe);
    assert.equal(out.dataset.theme, 'dark');
    assert.equal(out.appended.length, 0);
    const unknown = {...plugin, vars: {...plugin.vars, '--evil': '#fff'}};
    assert.equal(runBoot({theme: 'plugin-solar'}, unknown).appended.length, 0);
    // 设置已是内置主题时，即便残留旧快照也不得把 dataset 设回插件主题
    const builtin = runBoot({theme: 'light'}, plugin);
    assert.equal(builtin.dataset.theme, 'light');
    assert.equal(builtin.appended.length, 0);
});
