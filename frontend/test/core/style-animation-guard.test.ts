// CSS 静态引用守卫：animation 名必须有 @keyframes 定义、CSS 变量必须有定义或 fallback。
//
// 背景（2026-12-06）：会话列表右侧的蓝色「运行中」圆环用 animation: ai-todo-spin，
// 但 P3c 把关键帧名收敛成 ai-spin 时漏改了这一处（连同设置页两个 running 图标，共 3 处）。
// 同日排查又发现 4 处 `color: var(--fg)` 引用了从未定义的变量（12-01 样式拆分遗留）。
// 浏览器对这两类漏引用都**静默失效**——没有报错，肉眼只看到「不转了 / 颜色不对」。
// 这组守卫把引用与定义双向核对，让这类漏改在测试阶段就红。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readAllStyles} from '../_helpers/css.ts';

const FRONTEND = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

/** 递归收集源码文件（只查项目自己的，不含 public/vendor 第三方）。 */
function walkSrc(dir: string, acc: string[] = []): string[] {
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walkSrc(full, acc);
        else if (/\.(ts|js)$/.test(entry.name)) acc.push(full);
    }
    return acc;
}

/** shorthand 里不是动画名的 token：时间、缓动、播放次数/方向/填充态等关键字。 */
const NOT_A_NAME = new Set([
    'none', 'initial', 'inherit', 'unset', 'revert',
    'linear', 'ease', 'ease-in', 'ease-out', 'ease-in-out',
    'step-start', 'step-end',
    'infinite', 'normal', 'reverse', 'alternate', 'alternate-reverse',
    'both', 'forwards', 'backwards', 'running', 'paused',
]);

function isAnimationName(token: string): boolean {
    if (!token || NOT_A_NAME.has(token)) return false;
    if (/^-?[\d.]+(ms|s)$/.test(token)) return false;       // 0.9s / 120ms
    if (/^(var|cubic-bezier|steps)\(/.test(token)) return false;
    return /^[a-zA-Z][\w-]*$/.test(token);
}

test('CSS animation 引用的关键帧必须存在（未定义会静默停帧）', () => {
    const css = readAllStyles().replace(/\/\*[\s\S]*?\*\//g, ' ');
    const defined = new Set([...css.matchAll(/@keyframes\s+([\w-]+)/g)].map((m) => m[1]));
    assert.ok(defined.size > 0, '没有找到任何 @keyframes 定义');

    const unresolved: string[] = [];
    for (const decl of css.matchAll(/\banimation(?:-name)?\s*:\s*([^;}]+)/g)) {
        for (const part of decl[1].split(',')) {
            const name = part.trim().split(/\s+/).find(isAnimationName);
            if (name && !defined.has(name)) {
                unresolved.push(`${name} ← ${decl[0].trim().slice(0, 100)}`);
            }
        }
    }
    assert.deepEqual(unresolved, [],
        '以下动画引用了不存在的 @keyframes（浏览器会静默停帧）：\n' + unresolved.join('\n'));
});

test('CSS 变量引用必须有定义、fallback 或 JS 动态设置（未定义会静默失效）', () => {
    const css = readAllStyles().replace(/\/\*[\s\S]*?\*\//g, ' ');
    const themes = readFileSync(join(FRONTEND, 'src', 'core', 'theme', 'themes.json'), 'utf8');

    // 定义来源：CSS 声明、themes.json 的主题变量、JS 里 setProperty / ['--x'] 动态写入。
    const defined = new Set([...css.matchAll(/(--[\w-]+)\s*:/g)].map((m) => m[1]));
    for (const m of themes.matchAll(/"(--[\w-]+)"\s*:/g)) defined.add(m[1]);
    const js = walkSrc(join(FRONTEND, 'src')).map((f) => readFileSync(f, 'utf8')).join('\n');
    for (const m of js.matchAll(/setProperty\(\s*['"](--[\w-]+)/g)) defined.add(m[1]);
    for (const m of js.matchAll(/\[\s*['"](--[\w-]+)['"]\s*\]/g)) defined.add(m[1]);

    // 只钉既无 fallback、又无任何定义的裸引用；带 fallback 的局部覆盖变量放行。
    const unresolved: string[] = [];
    for (const m of css.matchAll(/var\(\s*(--[\w-]+)\s*\)/g)) {
        if (!defined.has(m[1])) unresolved.push(m[1]);
    }
    assert.deepEqual([...new Set(unresolved)], [],
        '以下 CSS 变量无定义且无 fallback（浏览器会静默失效）：\n' + [...new Set(unresolved)].join('\n'));
});
