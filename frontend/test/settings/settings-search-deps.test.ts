// settings-search-deps.test.ts：设置搜索的 deps 接线对账。
//
// 为什么要有这条：`createSettingsSearch` 的 deps 来自 `Object.create(deps)`（返回 any），
// 工厂读到的每个键要么在 settings-ui 里显式搬平、要么在 main.ts 的 createSettingsUI deps
// 顶层存在。搬漏了不会报错——typeof 守卫把「点了没反应」降级成静默失效，输入框那次连守卫
// 都没有，直接 TypeError（2026-12 全量审查实测：allFormatDefs / LANG_DEFS / APP_PAGES /
// openAppPageTab 四项都住在 deps.host 下，全都没搬）。
//
// 口径：settings-search.ts 里出现的 `deps.X` 必须 ∈ (searchDeps 的赋值/defineProperty 键 ∪
// main.ts 传给 createSettingsUI 的顶层键)。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {dirname, join} from 'node:path';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const read = (rel) => readFileSync(join(SRC, rel), 'utf8');

/** 工厂体内读到的 deps 键（去重）。 */
function depsKeysReadBy(factorySrc) {
    const keys = new Set();
    const re = /\bdeps\.([A-Za-z_][A-Za-z0-9_]*)/g;
    let m;
    while ((m = re.exec(factorySrc))) keys.add(m[1]);
    return keys;
}

/** settings-ui 里给委身对象补的键：`x.key = …` 与 `defineProperty(x, 'key', …)`。 */
function keysSuppliedByWiring(src) {
    const keys = new Set();
    for (const m of src.matchAll(/\bsearchDeps\.([A-Za-z_][A-Za-z0-9_]*)\s*=/g)) keys.add(m[1]);
    for (const m of src.matchAll(/Object\.defineProperty\(searchDeps,\s*'([A-Za-z_][A-Za-z0-9_]*)'/g)) keys.add(m[1]);
    return keys;
}

/** main.ts 里 createSettingsUI({...}) 的**顶层**键（按花括号深度跳过嵌套分组）。 */
function settingsUiTopLevelKeys(mainSrc) {
    const start = mainSrc.indexOf('createSettingsUI({');
    assert.ok(start >= 0, 'main.ts 里找不到 createSettingsUI({ 调用');
    const open = mainSrc.indexOf('{', start);
    const keys = new Set();
    let depth = 0;
    let lineStart = open + 1;
    const body = mainSrc.slice(open);
    const lines = body.split('\n');
    for (const line of lines) {
        const trimmed = line.trim();
        if (depth === 1) {
            const m = trimmed.match(/^(?:get\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[:(]/);
            if (m && !trimmed.startsWith('}')) keys.add(m[1]);
        }
        for (const ch of line) {
            if (ch === '{' || ch === '(') depth++;
            else if (ch === '}' || ch === ')') depth--;
        }
        if (depth <= 0) break;
        lineStart = 0;
    }
    return keys;
}

test('settings-search 读到的每个 deps 键都有来源（settings-ui 搬平 或 main.ts 顶层传入）', () => {
    const factory = read('settings/runtime/settings-search.ts');
    const wired = keysSuppliedByWiring(read('settings/settings-ui.ts'));
    const hostKeys = settingsUiTopLevelKeys(read('main.ts'));
    const missing = [...depsKeysReadBy(factory)].filter((k) => !wired.has(k) && !hostKeys.has(k)).sort();
    assert.deepEqual(
        missing,
        [],
        'settings-search 的 deps 键没有来源（会静默失效或 TypeError）：' + missing.join(', ')
        + '\n修法：在 settings-ui.ts 的 searchDeps 上用 Object.defineProperty 搬平（不要普通赋值撞 getter-only）。',
    );
});

test('设置搜索真实 DOM：跳过无标题脚注/纯按钮行与隐藏行，收录行标题与子页父组路径', async (t) => {
    const {inBrowser} = await import('../_helpers/ui-browser.ts');
    const fixture = '<div class="settings-nav">' +
        '<div class="snav-section">Agent Harness</div>' +
        '<div class="snav-group expanded"><button type="button" class="snav-item snav-parent" aria-expanded="true"><span>AI 助手</span></button>' +
        '<div class="snav-children"><button type="button" class="snav-item snav-child" data-pane="ai"><span>对话与显示</span></button></div></div></div>' +
        '<div class="settings-content"><div class="settings-pane" data-pane="ai">' +
        '<div class="set-group-title">界面</div>' +
        '<div class="set-card">' +
        '<div class="set-row"><div class="set-main"><div class="set-title">正常开关</div><div class="set-desc">描述不搜</div></div></div>' +
        '<div class="set-row hidden"><div class="set-main"><div class="set-title">隐藏死项</div></div></div>' +
        '<div class="set-row"><div class="set-main"><div class="set-desc">纯脚注说明</div></div></div>' +
        '<div class="set-row ghk-footer"><button type="button">恢复默认</button></div>' +
        '<div class="set-row-top"><div class="set-main"><div class="set-title">已授权路径</div></div></div>' +
        '</div></div></div>' +
        '<input id="s"><div id="sr"></div>';
    inBrowser(t, ['./src/settings/runtime/settings-search.ts'], async ({createSettingsSearch}, check) => {
        const selected = [];
        const mod = createSettingsSearch({
            elsSettings: {settingsSearch: document.getElementById('s'), settingsSearchResults: document.getElementById('sr')},
            selectSettingsPane: (p) => selected.push(p),
            closeSettings: () => {},
            openAppPageTab: () => {},
            settings: {},
            allFormatDefs: () => [],
            LANG_DEFS: [],
            APP_PAGES: [],
        });
        const idx = mod.buildSettingsSearchIndex();
        const texts = idx.entries.map(e => e.text);
        check(texts.includes('正常开关') && texts.includes('界面') && texts.includes('已授权路径'), '正常行标题、组标题与 set-row-top 都入索引');
        for (const bad of ['隐藏死项', '纯脚注说明', '恢复默认']) check(!texts.includes(bad), '不入索引：' + bad);
        mod.renderSettingsSearch('恢复默认');
        check((document.getElementById('sr')?.textContent || '').includes('没有匹配的设置'), '搜恢复默认不再命中快捷键脚注按钮');
        mod.renderSettingsSearch('隐藏死项');
        check((document.getElementById('sr')?.textContent || '').includes('没有匹配的设置'), '隐藏行搜不到');
        mod.renderSettingsSearch('AI 助手');
        const items = document.querySelectorAll('#sr .settings-search-item');
        check(items.length > 0, '按父组名 AI 助手可搜到子页条目');
        check((items[0].querySelector('.settings-search-nav')?.textContent || '').includes('AI 助手 · 对话与显示'), '子页面包屑为 父组 · 子页');
        mod.renderSettingsSearch('正常开关');
        (document.querySelector('#sr .settings-search-item') as HTMLElement).click();
        check(selected.join(',') === 'ai', '点击结果跳回对应面板');
    }, '', fixture, {strict: true});
});
