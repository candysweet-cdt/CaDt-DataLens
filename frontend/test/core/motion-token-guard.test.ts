// 动效令牌护栏（口径与 styles/tokens.css 的动效组注释一致）。
//
// 规则：`transition*` / `animation*` 声明里
//   1. 时长与延迟必须写 `var(--dur-*)`（含 `calc(var(--dur-*) * n)`），例外两种：
//        · ≤1ms          —— reduced-motion 的 .001ms 哨兵与 0s；
//        · ≥400ms        —— 环境类循环（脉冲 / 流光 / 呼吸）与一次性高亮，
//                           节奏是那个效果自身的设计值，不同效果刻意不同，不进交互动效档。
//   2. 缓动必须写 `var(--ease-*)`，或保留关键字 `linear`（匀速类无起止语义）；
//      `ease` / `ease-in` / `ease-out` / `ease-in-out` / `cubic-bezier(...)` 一律不许裸写。
//
// 基线 `fixtures/motion-token-baseline.txt` 按文件记违规数，**只许减不许增**；
// 重新打印快照：`PRINT_MOTION_BASELINE=1 node --test test/core/motion-token-guard.test.ts`
//
// 起因：2026-12 界面动效盘点发现 107 处硬编码时长/缓动（.06s / .1s / .12s / 110–180ms 混用，
// ease 与 cubic-bezier(.2,.8,.3,1) 并存），弹层与面板各写各的，观感不齐且改起来要满仓找。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync} from 'node:fs';
import {dirname, relative, sep, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const FRONTEND = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const SRC = join(FRONTEND, 'src');
const BASELINE_PATH = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'motion-token-baseline.txt');

// tokens.css 是令牌定义处（本身必然出现裸时长），base.css 的 reduced-motion 兜底同理。
const EXEMPT_FILES = new Set(['src/styles/tokens.css', 'src/styles/base.css']);
const BANNED_EASE = /\b(ease-in-out|ease-in|ease-out|ease)\b|cubic-bezier\s*\(/;

function walkCss(dir: string, acc: string[] = []): string[] {
    for (const entry of readdirSync(dir, {withFileTypes: true})) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) walkCss(full, acc);
        else if (entry.name.endsWith('.css')) acc.push(full);
    }
    return acc;
}

function stripNoise(css: string): string {
    return css
        .replace(/\/\*[\s\S]*?\*\//g, ' ')
        .replace(/"(?:[^"\\]|\\.)*"/g, '""')
        .replace(/'(?:[^'\\]|\\.)*'/g, "''");
}

/** 值里的裸时长（已剥掉 var(...)，故 var 回退值不计）；返回需要管制的违规值。 */
function badDurations(value: string): string[] {
    const stripped = value.replace(/var\([^)]*\)/g, ' ');
    const out: string[] = [];
    for (const m of stripped.matchAll(/(?<![\w.-])(\d*\.?\d+)\s*(ms|s)\b/gi)) {
        const n = parseFloat(m[1]);
        const ms = m[2].toLowerCase() === 'ms' ? n : n * 1000;
        if (ms <= 1 || ms >= 400) continue;
        out.push(m[0].trim());
    }
    return out;
}

function countViolations(css: string): number {
    const text = stripNoise(css);
    let count = 0;
    for (const m of text.matchAll(/(?:^|[;{}])\s*(transition|animation)(-[a-z-]+)?\s*:\s*([^;{}]+)/gi)) {
        const value = m[3];
        count += badDurations(value).length;
        if (BANNED_EASE.test(value.replace(/var\([^)]*\)/g, ' '))) count++;
    }
    return count;
}

function scanAll(): Map<string, number> {
    const out = new Map<string, number>();
    for (const file of walkCss(SRC)) {
        const rel = relative(FRONTEND, file).split(sep).join('/');
        if (EXEMPT_FILES.has(rel)) continue;
        out.set(rel, countViolations(readFileSync(file, 'utf8')));
    }
    return out;
}

function readBaseline(): Map<string, number> {
    const out = new Map<string, number>();
    const text = readFileSync(BASELINE_PATH, 'utf8');
    for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const idx = trimmed.lastIndexOf('\t');
        if (idx < 0) continue;
        out.set(trimmed.slice(0, idx), Number(trimmed.slice(idx + 1)));
    }
    return out;
}

const current = scanAll();

if (process.env.PRINT_MOTION_BASELINE) {
    const lines = [...current.entries()].sort((a, b) => a[0].localeCompare(b[0]))
        .map(([file, count]) => file + '\t' + count);
    console.error(lines.join('\n'));
}

test('动效裸值不得超出基线（只减不增）', () => {
    const baseline = readBaseline();
    const offenders: string[] = [];
    for (const [file, count] of current) {
        const limit = baseline.get(file);
        if (limit === undefined) {
            if (count > 0) offenders.push(`${file}: 新文件出现 ${count} 处裸动效值（基线未登记，必须为 0）`);
            continue;
        }
        if (count > limit) offenders.push(`${file}: ${count} 处 > 基线 ${limit}`);
    }
    for (const file of baseline.keys()) {
        if (!current.has(file)) offenders.push(`${file}: 基线里有、源码里已不存在，请同步删掉该行`);
    }
    assert.deepEqual(offenders, [],
        '以下文件新增了裸动效时长 / 缓动关键字，\n' +
        '请改用 styles/tokens.css 的 --dur-0..--dur-3 与 --ease-out / --ease-in-out（匀速类可用 linear 关键字）：\n' + offenders.join('\n'));
});

test('tokens.css 定义齐动效令牌，且档位严格递增', () => {
    const tokens = readFileSync(join(SRC, 'styles', 'tokens.css'), 'utf8');
    const ladder: Array<[string, number]> = [];
    for (const name of ['--dur-0', '--dur-1', '--dur-2', '--dur-3']) {
        const m = tokens.match(new RegExp(name.replace('-', '\\-') + '\\s*:\\s*(\\d*\\.?\\d+)(ms|s)\\s*;'));
        assert.ok(m, `${name} 未在 tokens.css 定义（或写法不是纯时长）`);
        ladder.push([name, m[2] === 'ms' ? parseFloat(m[1]) : parseFloat(m[1]) * 1000]);
    }
    for (let i = 1; i < ladder.length; i++) {
        assert.ok(ladder[i][1] > ladder[i - 1][1], `${ladder[i][0]} 必须比 ${ladder[i - 1][0]} 慢，档位不能重合`);
    }
    for (const ease of ['--ease-out', '--ease-in-out']) {
        assert.match(tokens, new RegExp(ease.replace('-', '\\-') + '\\s*:\\s*cubic-bezier\\('), `${ease} 必须是 cubic-bezier 曲线`);
    }
});
