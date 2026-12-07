// 主题对称护栏（方案见 docs/unfinished-plans/ui-modernization.md §7 第 2 条）。
//
// 三条判据：
//   ① theme-light.css 里「非 AI」的 `html[data-theme="light"]` 选择器补丁 ≤ 10 条（目标是把
//      浅色差异翻译成 themes.json 的变量差，而不是继续堆选择器）；AI 侧单独记基线，只许减。
//   ② 内置 dark / light 两套界面主题的**声明键集**必须对称，差异只能出现在下方白名单里并写明理由；
//      **展开后**（extends 合并完）的键集必须完全相等。
//   ③ 几何令牌（--r-* / --sp-* / --fs-* / --ctl-h-* / --dur-* / --z-*）**不得**出现在 themes.json——
//      几何与主题无关，只住在 styles/tokens.css 的 :root 里（方案 §3.0 第 1 条）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {BUILTIN_UI_THEMES} from '../../src/core/theme/theme-model.ts';

const HERE = dirname(fileURLToPath(import.meta.url));
const FRONTEND = join(HERE, '..', '..');
const LIGHT_CSS = join(FRONTEND, 'src', 'styles', 'theme-light.css');
const THEMES_JSON = join(FRONTEND, 'src', 'core', 'theme', 'themes.json');

/** 非 AI 浅色选择器补丁上限（方案 §3.4 的验收口径）。 */
const NON_AI_LIGHT_LIMIT = 10;
/**
 * AI 侧浅色选择器补丁存量基线，只许减不许增。
 * 2026-12-06 P1 实测 35 → P3b（AI 面板深浅令牌化）后实测 7 → P3c（剩余接线）后实测 2：
 * 气泡 / 卡片 / 代码条 / composer / pill / 发送键 / usage 三色 / ctx 两色全部翻成
 * themes.json 的 --ai-* 组件令牌，几何差异（消息区 padding / gap、气泡内边距与圆角、
 * 正文行高、--ai-chat-font）两套统一后删除补丁；会话列表选中行（基线在 app.css）与
 * 会话/群聊分段控件（基线在 overlay.css）改成直接吃 --ai-row-selected-* / --ai-seg-*
 * 令牌后，又删掉 5 条。剩下 2 条是底栏胶囊禁用态的**状态机差异**（浅色 disabled 不吃
 * hover 反馈），不是颜色差异，无法令牌化——在 theme-light.css 里写明了理由。
 */
const AI_LIGHT_BASELINE = 2;

/** 只在 dark 声明、light 靠 extends 继承的键；每条都要写理由。 */
const DARK_ONLY = new Map<string, string>([
    ['--ui-font', '字体族与配色无关，浅色沿用深色声明；P2 可考虑下沉到 styles/tokens.css'],
    ['--editor-font-family', '同上，编辑器字体族不随明暗变'],
    ['--diff-del-bg', '差异视图底色按深色编辑器调校，浅色沿用；浅色要改时必须同时从本白名单移除'],
    ['--diff-add-bg', '同上'],
]);
/** 只在 light 声明、dark 没有的键；当前应为空。 */
const LIGHT_ONLY = new Map<string, string>();

const GEOMETRY_KEY = /^--(?:r|sp|fs|ctl-h|dur|z)-/;

function stripComments(css: string): string {
    return css.replace(/\/\*[\s\S]*?\*\//g, ' ');
}

/** 取出所有「选择器列表 + {」块，返回其中带 html[data-theme="light"] 的选择器。 */
function lightSelectors(css: string): string[] {
    const text = stripComments(css);
    const out: string[] = [];
    for (const match of text.matchAll(/([^{}]+)\{/g)) {
        for (const raw of match[1].split(',')) {
            const selector = raw.trim();
            if (selector.includes('html[data-theme="light"]')) out.push(selector);
        }
    }
    return out;
}

const AI_SELECTOR = /(?:^|[\s>+~])(?:#ai-[\w-]+|\.ai-[\w-]+)/;

test('theme-light.css 的非 AI 浅色补丁 ≤ 10 条，AI 侧不得超出基线', () => {
    const selectors = lightSelectors(readFileSync(LIGHT_CSS, 'utf8'));
    const ai = selectors.filter((selector) => AI_SELECTOR.test(selector));
    const nonAi = selectors.filter((selector) => !AI_SELECTOR.test(selector));

    assert.ok(nonAi.length <= NON_AI_LIGHT_LIMIT,
        `非 AI 浅色选择器补丁 ${nonAi.length} 条 > 上限 ${NON_AI_LIGHT_LIMIT}：\n` +
        nonAi.join('\n') +
        '\n浅色差异请翻译成 themes.json 的 light 变量 / 组件令牌（--surface-* / --line-* / --tab-* / --tip-* / --dialog-* / --card-bg …），' +
        '几何差异一律删除（几何只住在 styles/tokens.css）。');
    assert.ok(ai.length <= AI_LIGHT_BASELINE,
        `AI 浅色选择器补丁 ${ai.length} 条 > 基线 ${AI_LIGHT_BASELINE}（只许减）：\n` + ai.join('\n'));
});

test('内置 dark / light 界面主题的变量键集对称', () => {
    const definitions = JSON.parse(readFileSync(THEMES_JSON, 'utf8'));
    const darkSpec = definitions.uiThemes.find((theme: any) => theme.id === 'dark');
    const lightSpec = definitions.uiThemes.find((theme: any) => theme.id === 'light');
    assert.ok(darkSpec && lightSpec, 'themes.json 必须同时内置 dark 与 light 界面主题');

    const darkKeys = new Set<string>(Object.keys(darkSpec.vars || {}));
    const lightKeys = new Set<string>(Object.keys(lightSpec.vars || {}));

    const darkOnly = [...darkKeys].filter((key) => !lightKeys.has(key));
    const lightOnly = [...lightKeys].filter((key) => !darkKeys.has(key));
    const problems: string[] = [];
    for (const key of darkOnly) {
        if (!DARK_ONLY.has(key)) problems.push(`dark 独有关键 ${key}：要么在 light 显式声明，要么登记进 DARK_ONLY 并写理由`);
    }
    for (const key of DARK_ONLY.keys()) {
        if (!darkOnly.includes(key)) problems.push(`DARK_ONLY 里的 ${key} 已不是 dark 独有，请同步删掉白名单条目`);
    }
    for (const key of lightOnly) {
        if (!LIGHT_ONLY.has(key)) problems.push(`light 独有关键 ${key}：要么在 dark 显式声明，要么登记进 LIGHT_ONLY 并写理由`);
    }
    for (const key of LIGHT_ONLY.keys()) {
        if (!lightOnly.includes(key)) problems.push(`LIGHT_ONLY 里的 ${key} 已不是 light 独有，请同步删掉白名单条目`);
    }
    assert.deepEqual(problems, [], problems.join('\n'));

    // 展开后（extends 合并完）必须完全对称：插件主题会继承内置 dark 的全部键。
    const dark = BUILTIN_UI_THEMES.find((theme) => theme.id === 'dark');
    const light = BUILTIN_UI_THEMES.find((theme) => theme.id === 'light');
    assert.ok(dark && light, 'BUILTIN_UI_THEMES 里必须能取到 dark 与 light');
    assert.deepEqual([...Object.keys(light!.vars)].sort(), [...Object.keys(dark!.vars)].sort(),
        '展开后的 light 键集必须与 dark 完全一致（light 依赖 extends 继承，缺 extends 会让插件主题掉键）');
});

test('themes.json 不得声明几何令牌（几何只住在 styles/tokens.css）', () => {
    const definitions = JSON.parse(readFileSync(THEMES_JSON, 'utf8'));
    const offenders: string[] = [];
    for (const kind of ['uiThemes', 'codeThemes']) {
        for (const theme of definitions[kind] || []) {
            for (const key of Object.keys(theme.vars || {})) {
                if (GEOMETRY_KEY.test(key)) offenders.push(`${kind}/${theme.id}: ${key}`);
            }
        }
    }
    assert.deepEqual(offenders, [],
        '以下主题变量是几何令牌，必须移出 themes.json（改放 styles/tokens.css 的 :root）：\n' + offenders.join('\n'));
});
