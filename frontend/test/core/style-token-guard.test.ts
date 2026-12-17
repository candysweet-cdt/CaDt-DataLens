// 几何令牌护栏（方案见 docs/unfinished-plans/ui-modernization.md §7 第 1 条）。
//
// 规则：`border-radius` / `font-size` / `box-shadow` / `z-index` 四个属性不得出现白名单外的裸值。
// 白名单取值形式（方案 §7 第 1 条）：任何含 `var(--…)` 的值（含 `calc(var(--x) * 1.2)` 这类算式）、
//       `0`（含 `0px` / `0%` 等价写法）、`50%`、`999px`，以及不带几何信息的 CSS 关键字（none / auto / inherit / …）。
// 判据按「声明的值形态」走：只要引用了令牌就算过；完全不含 `var()` 的声明里出现白名单外数字即红。
//
// 基线 `fixtures/style-token-baseline.txt` 按文件记录当前裸值数，**只许减不许增**：
//   · 某文件计数 > 基线 → 红；
//   · 基线里没有的新文件必须为 0（等于新文件直接红）；
//   · 迁移存量后把对应数字调小，永远不要调大。
// 重新打印快照：`PRINT_TOKEN_BASELINE=1 node --test test/core/style-token-guard.test.ts`
//
// 存量规模很大（app.css / ai.css / settings.css 各几百处），P1 只做「令牌层 + 关键组件」，
// 存量由 P2 / P3 逐类收敛；本护栏的作用是**从现在起不许再新增**。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {join, dirname, relative, sep} from 'node:path';
import {fileURLToPath} from 'node:url';

const FRONTEND = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = join(FRONTEND, 'src');
const BASELINE_PATH = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'style-token-baseline.txt');

const PROPS = ['border-radius', 'font-size', 'box-shadow', 'z-index'];
const ALLOWED_NUMBERS = new Set(['0', '50%', '999px']);

function walkCss(dir: string, acc: string[] = []): string[] {
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walkCss(full, acc);
        else if (entry.name.endsWith('.css')) acc.push(full);
    }
    return acc;
}

/** 去掉注释与字符串，避免把注释里的示例数值、url("…") 里的数字当成声明值。 */
function stripNoise(css: string): string {
    return css
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/"(?:[^"\\]|\\.)*"/g, '""')
        .replace(/'(?:[^'\\]|\\.)*'/g, "''");
}

/** 去掉颜色函数 / var() / url()，只留下真正的长度与数字。 */
function stripNonLength(value: string): string {
    return value
        .replace(/var\(--[\w-]+\s*(?:,[^()]*)?\)/g, ' ')
        .replace(/url\([^)]*\)/g, ' ')
        .replace(/color-mix\([^()]*\)/g, ' ')
        .replace(/(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\([^()]*\)/g, ' ')
        .replace(/!important/g, ' ');
}

/** 值里是否含有白名单外的裸几何值。 */
function hasBareValue(rawValue: string): boolean {
    const raw = rawValue.trim();
    if (!raw) return false;
    // 引用了令牌（含 calc(var(--x) …) 算式）即视为走令牌层，放行。
    if (/var\(--/.test(raw)) return false;
    const value = stripNonLength(raw).trim();
    if (!value) return false;
    const tokens = value.match(/-?\d*\.?\d+(?:px|rem|em|%|pt|vh|vw|ch|ex)?/gi) || [];
    for (const token of tokens) {
        if (ALLOWED_NUMBERS.has(token)) continue;
        // 单位为 0 的写法（0px / 0%）等价于 0
        if (/^-?0*\.?0+(px|rem|em|%|pt|vh|vw|ch|ex)?$/i.test(token)) continue;
        return true;
    }
    // 剩下的只有关键字（none / auto / inset / …）或已放行的数字，不带几何信息。
    return false;
}

function countBareValues(css: string): number {
    const text = stripNoise(css);
    const declRe = /(?:^|[;{}])\s*(-?(?:border-radius|font-size|box-shadow|z-index))\s*:\s*([^;{}]*)/gi;
    let count = 0;
    let match: RegExpExecArray | null;
    while ((match = declRe.exec(text))) {
        const prop = match[1].toLowerCase();
        if (!PROPS.includes(prop)) continue;
        if (hasBareValue(match[2])) count++;
    }
    return count;
}

function scanAll(): Map<string, number> {
    const out = new Map<string, number>();
    for (const file of walkCss(SRC)) {
        const rel = relative(FRONTEND, file).split(sep).join('/');
        out.set(rel, countBareValues(readFileSync(file, 'utf8')));
    }
    return out;
}

function readBaseline(): Map<string, number> {
    const out = new Map<string, number>();
    for (const line of readFileSync(BASELINE_PATH, 'utf8').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const idx = trimmed.lastIndexOf('\t');
        if (idx < 0) continue;
        out.set(trimmed.slice(0, idx), Number(trimmed.slice(idx + 1)));
    }
    return out;
}

const current = scanAll();

if (process.env.PRINT_TOKEN_BASELINE) {
    const lines = [...current.entries()].sort((a, b) => a[0].localeCompare(b[0]))
        .map(([file, count]) => file + '\t' + count);
    console.error(lines.join('\n'));
}

test('几何裸值不得超出基线（只减不增）', () => {
    const baseline = readBaseline();
    const offenders: string[] = [];
    for (const [file, count] of current) {
        const limit = baseline.get(file);
        if (limit === undefined) {
            if (count > 0) offenders.push(`${file}: 新文件出现 ${count} 处裸值（基线未登记，必须为 0）`);
            continue;
        }
        if (count > limit) offenders.push(`${file}: ${count} 处裸值 > 基线 ${limit}`);
    }
    for (const file of baseline.keys()) {
        if (!current.has(file)) offenders.push(`${file}: 基线里有、源码里已不存在，请同步删掉该行`);
    }
    assert.deepEqual(offenders, [],
        '以下文件新增了白名单外的几何裸值（border-radius / font-size / box-shadow / z-index），\n' +
        '请改用 styles/tokens.css 的 --r-* / --fs-* / --ctl-h-* / --elev-* / --z-* 令牌：\n' + offenders.join('\n'));
});

test('tokens.css 定义齐全且自身零裸值', () => {
    const tokens = readFileSync(join(SRC, 'styles', 'tokens.css'), 'utf8');
    const required = [
        '--sp-1', '--sp-2', '--sp-3', '--sp-4', '--sp-5', '--sp-6', '--sp-7', '--sp-8',
        '--r-xs', '--r-sm', '--r-md', '--r-lg', '--r-xl', '--r-full',
        '--fs-11', '--fs-12', '--fs-13', '--fs-14', '--fs-15', '--fs-16', '--fs-20',
        '--ctl-h-xs', '--ctl-h-sm', '--ctl-h-md', '--ctl-h-lg',
        '--ctl-w-xs', '--ctl-w-md', '--ctl-w-lg',
        '--dur-1', '--dur-2', '--dur-3', '--ease-out',
        '--z-bar', '--z-lightbox', '--z-dialog', '--z-modal', '--z-popover', '--z-menu',
        '--z-toast', '--z-tooltip',
    ];
    for (const token of required) {
        assert.match(tokens, new RegExp(token.replace(/[-]/g, '\\-') + '\\s*:'), `${token} 未在 tokens.css 定义`);
    }
    assert.equal(current.get('src/styles/tokens.css'), 0, 'tokens.css 自身不得出现裸几何值');
});

test('z 档位令牌与 core/overlay-stack.ts 的档位表一致', async () => {
    const source = readFileSync(join(SRC, 'core', 'ui', 'overlay-stack.ts'), 'utf8');
    const tiers: Record<string, string> = {};
    const block = source.match(/OVERLAY_TIERS[^=]*=\s*Object\.freeze\(\{([\s\S]*?)\}\)/);
    assert.ok(block, '读不到 OVERLAY_TIERS 档位表');
    for (const m of block![1].matchAll(/(\w+)\s*:\s*(\d+)/g)) tiers[m[1]] = m[2];
    const tokens = readFileSync(join(SRC, 'styles', 'tokens.css'), 'utf8');
    for (const [kind, z] of Object.entries(tiers)) {
        assert.match(tokens, new RegExp('--z-' + kind + '\\s*:\\s*' + z + '\\s*;'),
            `--z-${kind} 必须等于 overlay-stack 的 ${z}`);
    }
});
