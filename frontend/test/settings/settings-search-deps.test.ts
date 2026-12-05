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
