// 对比度护栏（方案见 docs/unfinished-plans/ui-modernization.md §2.4 / §3.0 硬底线）。
//
// 钉死「前景 / 背景」组合的 WCAG 2.2 对比度：正文 ≥ 4.5:1，边界 / gutter / 非文本 ≥ 3:1。
// 只查**内置界面主题**（dark / light）自己的变量——9 套代码主题（jetbrains-dark / darcula /
// tokyo-night / jetbrains-light / github-light / shiki / newsprint / pixyll / whitey）的色板
// 是作者逐主题对照 IDEA 校准过的，本测试**一律不碰**（只读 UI 主题的 --syn-* / --py-* / --ace-gutter）。
//
// 取值可能写成 `var(--x)` 链甚至 `color-mix(in srgb, …)`，这里做解析；解析不了的组合会被跳过，
// 但必须登记进 SKIPPED 并写理由，否则直接红——不让「解析失败」变成静默放行。
import test from 'node:test';
import assert from 'node:assert/strict';
import {BUILTIN_UI_THEMES} from '../../src/core/theme-model.ts';

type Rgba = [number, number, number, number]; // r,g,b ∈ 0..255；a ∈ 0..1

const NAMED: Record<string, string> = {
    white: '#ffffff',
    black: '#000000',
    transparent: '#00000000',
};

/** 已知无法解析 / 刻意不钉的组合：键 = `${themeId} ${fg} on ${bg}`，值 = 理由。 */
const SKIPPED = new Map<string, string>();

function parseHex(value: string): Rgba | null {
    const hex = value.slice(1);
    if (hex.length === 3 || hex.length === 4) {
        const [r, g, b, a] = hex.split('');
        return [
            parseInt(r + r, 16), parseInt(g + g, 16), parseInt(b + b, 16),
            a === undefined ? 1 : parseInt(a + a, 16) / 255,
        ];
    }
    if (hex.length === 6 || hex.length === 8) {
        return [
            parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16),
            hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1,
        ];
    }
    return null;
}

/** 解析颜色值，支持 #hex / rgb() / rgba() / 具名色 / var() 链 / color-mix(in srgb, …)。 */
function resolveColor(value: string, vars: Record<string, string>, seen: string[] = []): Rgba | null {
    const raw = String(value || '').trim();
    if (!raw) return null;

    const varMatch = raw.match(/^var\(\s*(--[\w-]+)\s*(?:,([\s\S]*))?\)$/);
    if (varMatch) {
        const name = varMatch[1];
        if (seen.includes(name)) return null; // 引用环
        const next = vars[name] !== undefined ? vars[name] : (varMatch[2] ? varMatch[2].trim() : '');
        if (!next) return null;
        return resolveColor(next, vars, [...seen, name]);
    }

    const mixMatch = raw.match(/^color-mix\(\s*in\s+srgb\s*,\s*([\s\S]+?)\s+([\d.]+)%\s*,\s*([\s\S]+?)\s+([\d.]+)%\s*\)$/i);
    if (mixMatch) {
        const a = resolveColor(mixMatch[1], vars, seen);
        const b = resolveColor(mixMatch[3], vars, seen);
        if (!a || !b) return null;
        const wa = Number(mixMatch[2]);
        const wb = Number(mixMatch[4]);
        const total = wa + wb || 100;
        const mix = (i: 0 | 1 | 2 | 3) => (a[i] * wa + b[i] * wb) / total;
        return [mix(0), mix(1), mix(2), mix(3)];
    }

    if (raw.startsWith('#')) return parseHex(raw);

    const fnMatch = raw.match(/^(rgba?)\(([\s\S]*)\)$/i);
    if (fnMatch) {
        const parts = fnMatch[2].split(/[\s,/]+/).filter(Boolean);
        if (parts.length < 3) return null;
        const channel = (token: string) => token.endsWith('%')
            ? (Number(token.slice(0, -1)) / 100) * 255
            : Number(token);
        const r = channel(parts[0]);
        const g = channel(parts[1]);
        const b = channel(parts[2]);
        if ([r, g, b].some((n) => !Number.isFinite(n))) return null;
        const alphaToken = parts[3];
        const alpha = alphaToken === undefined
            ? 1
            : (alphaToken.endsWith('%') ? Number(alphaToken.slice(0, -1)) / 100 : Number(alphaToken));
        if (!Number.isFinite(alpha)) return null;
        return [r, g, b, alpha];
    }

    const named = NAMED[raw.toLowerCase()];
    return named ? parseHex(named) : null;
}

/** 半透明前景压在不透明背景上。 */
function flatten(fg: Rgba, bg: Rgba): Rgba {
    const a = fg[3];
    return [
        fg[0] * a + bg[0] * (1 - a),
        fg[1] * a + bg[1] * (1 - a),
        fg[2] * a + bg[2] * (1 - a),
        1,
    ];
}

function luminance(color: Rgba): number {
    const channel = (value: number) => {
        const c = value / 255;
        return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
    };
    return 0.2126 * channel(color[0]) + 0.7152 * channel(color[1]) + 0.0722 * channel(color[2]);
}

function contrast(fg: Rgba, bg: Rgba): number {
    const a = luminance(fg);
    const b = luminance(bg);
    const light = Math.max(a, b);
    const dark = Math.min(a, b);
    return (light + 0.05) / (dark + 0.05);
}

const TEXT_VARS = ['--text', '--text-2', '--text-3'];
const SEMANTIC_VARS = ['--accent', '--success', '--warn', '--danger'];
/** 承载正文的三档表面（内容区 / 面板与 chrome / 卡片与浮层）。 */
const TEXT_SURFACES = ['--surface-0', '--surface-1', '--surface-2'];
/** 控件边界用的实线档；--line / --line-subtle 是装饰分隔线，不承载控件边界，不钉。 */
const BORDER_VAR = '--line-strong';
const BORDER_SURFACES = ['--surface-0', '--surface-1', '--surface-2'];
const ON_PAIRS: [string, string][] = [
    ['--accent-on', '--accent'],
    ['--success-on', '--success'],
    ['--warn-on', '--warn'],
    ['--danger-on', '--danger'],
    ['--on-accent-fill', '--accent-fill'],
    ['--on-danger-fill', '--danger-fill'],
];

/**
 * P3b 新增的 AI 组件令牌（--ai-*）前景 / 背景组合。
 * 逐条钉住「本次令牌化引入的取值」，深浅两套都必须过；不允许靠 SKIPPED 放行。
 * min 取值口径：承载文字的组合 ≥4.5；输入框边界 / 图标 / 分段条这类非文本 ≥3。
 * 注意：--ai-pill-line / --ai-bubble-line 在浅色是 transparent（无边框设计），
 * 因此不钉这两条——没有边界就没有边界对比度可言，钉的是文字与其真实底色。
 */
const AI_PAIRS: {fg: string; bg: string; min: number; why: string}[] = [
    {fg: '--ai-bubble-fg', bg: '--ai-bubble-bg', min: 4.5, why: '用户气泡正文'},
    {fg: '--text', bg: '--ai-card-bg', min: 4.5, why: 'AI 卡片正文'},
    {fg: '--text-2', bg: '--ai-code-bar-bg', min: 4.5, why: '代码条语言标签'},
    {fg: '--ai-composer-line', bg: '--ai-composer-bg', min: 3, why: '输入框边界（对自身底色）'},
    {fg: '--ai-composer-line', bg: '--surface-1', min: 3, why: '输入框边界（对外侧面板）'},
    {fg: '--ai-pill-fg', bg: '--ai-pill-bg', min: 4.5, why: '底栏胶囊文字'},
    {fg: '--text', bg: '--ai-pill-hover-bg', min: 4.5, why: '底栏胶囊 hover 文字'},
    {fg: '--ai-pill-active-fg', bg: '--ai-pill-active-bg', min: 4.5, why: '底栏胶囊点亮态文字'},
    {fg: '--ai-pill-active-fg', bg: '--ai-pill-active-hover-bg', min: 4.5, why: '底栏胶囊点亮态 hover 文字'},
    {fg: '--ai-pill-danger-fg', bg: '--ai-pill-bg', min: 4.5, why: '危险档胶囊文字'},
    {fg: '--ai-pill-danger-fg', bg: '--ai-pill-danger-hover-bg', min: 4.5, why: '危险档胶囊 hover 文字'},
    {fg: '--ai-send-fg', bg: '--ai-send-bg', min: 4.5, why: '发送键图标'},
    {fg: '--ai-send-fg', bg: '--ai-send-hover-bg', min: 3, why: '发送键 hover 图标（非文本）'},
    {fg: '--on-danger-fill', bg: '--ai-send-stop-hover-bg', min: 3, why: '停止键 hover 图标（非文本）'},
    {fg: '--ai-usage-normal', bg: '--surface-0', min: 4.5, why: '额度数值（正常档）'},
    {fg: '--ai-usage-warning', bg: '--surface-0', min: 4.5, why: '额度数值（警告档）'},
    {fg: '--ai-usage-danger', bg: '--surface-0', min: 4.5, why: '额度数值（危险档）'},
    {fg: '--ai-ctx-tools', bg: '--surface-1', min: 3, why: '上下文分段条 / 图例点（非文本）'},
    {fg: '--ai-ctx-saved', bg: '--surface-1', min: 4.5, why: '上下文「已节省」数值（文本）'},
    {fg: '--ai-row-selected-fg', bg: '--ai-row-selected-bg', min: 4.5, why: '会话行选中标题'},
    {fg: '--ai-seg-active-fg', bg: '--ai-seg-thumb-bg', min: 4.5, why: '会话列表分段控件选中文字'},
];

function checkCombos(): {failures: string[]; checked: number} {
    const failures: string[] = [];
    const unresolved: string[] = [];
    const usedSkips = new Set<string>();
    let checked = 0;

    for (const theme of BUILTIN_UI_THEMES) {
        const vars = theme.vars as Record<string, string>;
        const combos: {fg: string; bg: string; min: number; why: string}[] = [];

        for (const bg of TEXT_SURFACES) {
            for (const fg of [...TEXT_VARS, ...SEMANTIC_VARS]) {
                combos.push({fg, bg, min: 4.5, why: '正文'});
            }
        }
        combos.push({fg: '--text', bg: '--surface-3', min: 4.5, why: '正文（悬停 / 选中态表面）'});
        for (const bg of BORDER_SURFACES) {
            combos.push({fg: BORDER_VAR, bg, min: 3, why: '非文本边界'});
        }
        combos.push({fg: '--editor-text', bg: '--editor-bg', min: 4.5, why: '编辑器正文'});
        combos.push({fg: '--ace-gutter', bg: '--editor-bg', min: 3, why: '行号（次要非文本）'});
        for (const key of Object.keys(vars)) {
            if (/^--(?:syn|py|code-val)-/.test(key)) {
                combos.push({fg: key, bg: '--editor-bg', min: 4.5, why: '语法高亮'});
            }
        }
        for (const [fg, bg] of ON_PAIRS) {
            combos.push({fg, bg, min: 4.5, why: '实心色块上的文字'});
        }
        for (const pair of AI_PAIRS) {
            combos.push(pair);
        }

        for (const combo of combos) {
            const label = `${theme.id} ${combo.fg} on ${combo.bg}`;
            if (SKIPPED.has(label)) {
                usedSkips.add(label);
                continue;
            }
            const fg = resolveColor(vars[combo.fg] ?? '', vars);
            const bg = resolveColor(vars[combo.bg] ?? '', vars);
            if (!fg || !bg) {
                unresolved.push(`${label}（fg=${vars[combo.fg] ?? '未声明'} / bg=${vars[combo.bg] ?? '未声明'}）`);
                continue;
            }
            const ratio = contrast(flatten(fg, bg), flatten(bg, bg));
            checked++;
            if (ratio + 1e-6 < combo.min) {
                failures.push(`${label} = ${ratio.toFixed(2)}:1 < ${combo.min}:1（${combo.why}）`);
            }
        }
    }

    for (const label of SKIPPED.keys()) {
        if (!usedSkips.has(label)) failures.push(`SKIPPED 里的「${label}」已不再被检查，请同步删掉该条目`);
    }
    for (const item of unresolved) {
        failures.push(`无法解析颜色，组合被跳过：${item}——请修好变量，或登记进 SKIPPED 并写理由`);
    }
    return {failures, checked};
}

test('内置 dark / light 界面主题的前背景组合满足对比度硬底线', () => {
    const {failures, checked} = checkCombos();
    // 每套主题 3 表面 × 7 文本/语义 + 表面-3 正文 + 3 边界 + 编辑器正文 + gutter + 6 组实心色块文字
    // + 16 个语法高亮变量 ≈ 49 条，P3b 再加 21 组 --ai-* 组件令牌组合，两套共 ≈ 140 条；
    // 远低于这个数说明取值没被真正解析。
    assert.ok(checked >= 90, `只解析出 ${checked} 个组合，说明变量取值没被真正解析，请检查 resolveColor`);
    assert.deepEqual(failures, []);
});
