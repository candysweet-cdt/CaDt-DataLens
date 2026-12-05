// empty-catch-guard.test.ts：「空 catch 必须写明忽略原因」护栏（基线只减不增）。
//
// 为什么要有它：AGENTS.md「错误处理」要求 `.catch(() => {})` 仅限尽力而为路径**并注明忽略原因**，
// 但这条一直靠自觉——2026-12 全量审查在 src/ 数出 200+ 处空 catch，人工逐个审不可行，
// 而重构期最常见的静默吞错形态正是「异常被吃掉、功能停在半应用状态、没有任何日志」。
//
// 口径：抓两类
//   ① `catch (e) {}` / `catch {}` / `catch (e: any) {}`——块体为空（允许换行）；
//   ② `.catch(() => {})` / `.catch(() => void 0)` 之外的空箭头体（同样视为空处理）。
// 判定「已注明原因」：同一行或紧邻上一行出现 `//` 或 `/*` 注释。
// 存量按**文件**记基线（行号会漂，文件计数不会）：新文件一律 0，存量只减不增。
// 需要临时新增时改基线并写清原因——那正是这条守卫想要的一次人工判断。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync, readdirSync, statSync, existsSync, writeFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const FRONTEND = join(HERE, '..', '..');
const SRC = join(FRONTEND, 'src');
const BASELINE = join(HERE, 'fixtures', 'empty-catch-baseline.txt');
const UPDATE = process.env.UPDATE_EMPTY_CATCH_BASELINE === '1';

function listSources(dir = SRC, acc = []) {
    for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (statSync(path).isDirectory()) listSources(path, acc);
        else if (name.endsWith('.ts') && !name.endsWith('.d.ts')) acc.push(path);
    }
    return acc;
}

/** 去掉字符串字面量（保留换行），避免文案里的 `catch` 字样干扰。注释保留（要判断有无）。 */
function stripStrings(text) {
    let out = '';
    let i = 0;
    while (i < text.length) {
        const ch = text[i];
        if (ch === '/' && text[i + 1] === '/') {
            while (i < text.length && text[i] !== '\n') { out += text[i]; i += 1; }
            continue;
        }
        if (ch === '/' && text[i + 1] === '*') {
            out += '/*';
            i += 2;
            while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) { out += text[i] === '\n' ? '\n' : ' '; i += 1; }
            out += '*/';
            i += 2;
            continue;
        }
        if (ch === "'" || ch === '"' || ch === '`') {
            const quote = ch;
            out += quote;
            i += 1;
            while (i < text.length) {
                if (text[i] === '\\') { out += '  '; i += 2; continue; }
                if (text[i] === quote) { out += quote; i += 1; break; }
                out += text[i] === '\n' ? '\n' : ' ';
                i += 1;
            }
            continue;
        }
        out += ch;
        i += 1;
    }
    return out;
}

/** 返回文件里「空 catch 且未注明原因」的 [{line, text}]。 */
export function findUncommentedEmptyCatches(raw) {
    const code = stripStrings(raw);
    const lines = code.split('\n');
    const hits = [];
    // catch (…) { 只有空白 }：跨行也算
    const reCatch = /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
    // .catch(() => { }) / .catch(function () { })：块体同样只允许空白
    const reArrow = /\.catch\s*\(\s*(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*\{\s*\}\s*\)/g;
    for (const re of [reCatch, reArrow]) {
        let m;
        while ((m = re.exec(code))) {
            const line = code.slice(0, m.index).split('\n').length;
            const prev = lines[line - 2] || '';
            const same = lines[line - 1] || '';
            const annotated = /\/\/|\/\*/.test(prev) || /\/\/|\/\*/.test(same.slice(0, m.index - code.lastIndexOf('\n', m.index - 1) - 1));
            if (!annotated) hits.push({line, text: m[0].replace(/\s+/g, ' ').slice(0, 40)});
        }
    }
    return hits.sort((a, b) => a.line - b.line);
}

function scanAll() {
    const perFile = new Map();
    for (const file of listSources()) {
        const rel = file.slice(SRC.length + 1).replace(/\\/g, '/');
        const hits = findUncommentedEmptyCatches(readFileSync(file, 'utf8'));
        if (hits.length) perFile.set(rel, hits);
    }
    return perFile;
}

function readBaseline() {
    if (!existsSync(BASELINE)) return new Map();
    const map = new Map();
    for (const line of readFileSync(BASELINE, 'utf8').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const [rel, count] = trimmed.split(/\s+/);
        map.set(rel, Number(count) || 0);
    }
    return map;
}

test('空 catch 必须写明忽略原因（存量基线只减不增）', () => {
    const found = scanAll();
    if (UPDATE) {
        const lines = [
            '# 空 catch（无忽略原因注释）基线：<src 相对路径> <允许条数>',
            '# 由 test/core/empty-catch-guard.test.ts 校验；只减不增，新增文件一律 0 条。',
            '# 更新：UPDATE_EMPTY_CATCH_BASELINE=1 node --test test/core/empty-catch-guard.test.ts',
        ];
        for (const rel of [...found.keys()].sort()) lines.push(rel + ' ' + found.get(rel).length);
        writeFileSync(BASELINE, lines.join('\n') + '\n');
        process.stderr.write('[empty-catch] 已更新基线：' + found.size + ' 个文件\n');
        return;
    }
    const baseline = readBaseline();
    const problems = [];
    for (const [rel, hits] of found) {
        const allowed = baseline.get(rel) || 0;
        if (hits.length <= allowed) continue;
        const extra = hits.slice(allowed).map((h) => '  ' + rel + ':' + h.line + '  ' + h.text);
        problems.push(rel + '：' + hits.length + ' 处，基线 ' + allowed + '\n' + extra.join('\n'));
    }
    // 基线里已经不再超标的条目只提示、不判死（清理基线是另一件事，不阻断本次改动）
    const stale = [...baseline.keys()].filter((rel) => (found.get(rel) || []).length < (baseline.get(rel) || 0));
    if (stale.length) process.stderr.write('[empty-catch] 基线可收紧：' + stale.join(', ') + '\n');
    assert.deepEqual(problems, [],
        '新增了没有忽略原因的空 catch（吞错后问题无法定位）：\n' + problems.join('\n')
        + '\n修法：补一行 // 忽略原因：…，或改为 console.warn / flash 让失败可见。');
    process.stderr.write('[empty-catch] 扫描 ' + listSources().length + ' 个文件，空 catch（无注释）'
        + [...found.values()].reduce((n, h) => n + h.length, 0) + ' 处 / 基线 ' + baseline.size + ' 个文件\n');
});
