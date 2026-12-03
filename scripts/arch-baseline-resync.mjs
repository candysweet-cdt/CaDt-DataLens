#!/usr/bin/env node
// scripts/arch-baseline-resync.mjs —— 搬家后重投影 frontend/arch-baseline.json。
//
// 背景：`arch-baseline.json` 的 key 是「文件路径|spec」**字面量**，另带 from / to / rule。
// 文件一搬，key 必然失效；目标域一变，from / to 要改；层级一变，rule 可能从 R2 变 R1。
// 本脚本按「同一条违规边」而不是「同一个字符串」来对齐：
//   · 老条目 → 解析出它指向的目标文件 → 在搬家映射下算出新坐标 → 去新违规集合里认领；
//   · 认领到 → 用新的 key / from / to / rule 覆盖；
//   · 认领不到 → 这条边已经合规或已转域内，删除（基线只减不增）；
//   · 有新增违规没有老条目认领 → 报错退出（说明这次搬家恶化了架构，必须改设计）。
//
// 用法：
//   node scripts/arch-baseline-resync.mjs --map moves.json           # dry-run
//   node scripts/arch-baseline-resync.mjs --map moves.json --apply
//
// 退出码：0 = 对齐成功；1 = 出现无法解释的新增违规 / 参数错误。

import {readFileSync, writeFileSync} from 'node:fs';
import {dirname, relative, resolve} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(HERE);
const FRONTEND = resolve(REPO, 'frontend');

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const mapArg = args.indexOf('--map');
const moves = mapArg >= 0 && args[mapArg + 1] ? JSON.parse(readFileSync(args[mapArg + 1], 'utf8')) : {};
const posix = (p) => p.split('\\').join('/');

const {runArchCheck, loadBaseline, violationOf} = await import(
    pathToFileURL(resolve(FRONTEND, 'scripts/arch-check.mjs')).href
);

const forward = new Map(Object.entries(moves).map(([f, t]) => [posix(f), posix(t)]));
const mapFile = (rel) => forward.get(posix(rel)) || posix(rel);

/** 把一条「文件|spec」解析成目标文件（相对 src），用于跨搬家对齐。 */
const SRC_ROOT = resolve(FRONTEND, 'src');
const targetOf = (fileRel, spec) => {
    if (!spec.startsWith('.')) return null;
    const base = resolve(SRC_ROOT, dirname(fileRel), spec);
    for (const ext of ['', '.ts', '.js', '.mjs', '.cjs', '.d.ts']) {
        try {
            readFileSync(base + ext);
            // 目标文件可能已经被搬走：老坐标算出来后立刻映射到当前坐标
            return mapFile(posix(relative(SRC_ROOT, base + ext)));
        } catch {
            /* 试下一个扩展名 */
        }
    }
    return null;
};

const baseline = loadBaseline();
const r = runArchCheck();

// 新增违规按「文件 + 目标文件」建索引（spec 字符串会随搬家改变，索引不能用它）
const key2 = (file, target) => `${posix(file)}|${target}`;
// 对齐目标是「当前仍然违规的全部边」而不是 r.fresh：没搬过的边本来就在基线里，
// 用 fresh 会把它们全判成「已合规」而误删（第一次跑就这么错过，25 条被清空）。
const freshIndex = new Map();
for (const v of r.violations) freshIndex.set(key2(v.file, targetOf(v.file, v.spec)), v);

// 被搬走的文件按 basename 建索引：老条目的 spec 指向的文件已经不在原处，
// 解析老坐标（readFileSync）探不到，只能靠「同名文件的新坐标」认领。
const byBasename = new Map();
for (const [from, to] of forward) byBasename.set(posix(from).split('/').pop(), to);

const kept = [];
const dropped = [];
const unmatched = new Set(freshIndex.keys());

for (const entry of baseline.edges) {
    const [oldFile, oldSpec] = entry.key.split('|');
    const newFile = mapFile(oldFile);
    const base = posix(oldSpec).split('/').pop();
    const newTarget = byBasename.get(base) || targetOf(oldFile, oldSpec);
    const hit = newTarget ? freshIndex.get(key2(newFile, newTarget)) : undefined;
    if (!hit) {
        dropped.push(`${entry.rule} ${entry.key}`);
        continue;
    }
    unmatched.delete(key2(hit.file, targetOf(hit.file, hit.spec)));
    const rule = violationOf({from: hit.from, to: hit.to}) || hit.rule;
    kept.push({key: `${hit.file}|${hit.spec}`, rule, from: hit.from, to: hit.to, reason: entry.reason});
}

if (unmatched.size) {
    console.error('出现无法解释的新增违规（搬家恶化了架构，必须改设计而不是加基线）：');
    for (const k of unmatched) console.error('  · ' + k);
    process.exit(1);
}

const next = {edges: kept, cycles: baseline.cycles || []};
const sorted = {...next, edges: kept.slice().sort((a, b) => (a.key < b.key ? -1 : 1))};

console.log(`基线条目 ${baseline.edges.length} → ${kept.length}（保留 ${kept.length}，删除 ${dropped.length}）`);
for (const d of dropped) console.log('  删除 ' + d);
const changed = kept.filter((e) => !baseline.edges.some((o) => o.key === e.key));
for (const c of changed) console.log(`  改写 ${c.rule} ${c.from}->${c.to}  ${c.key}`);

if (apply) {
    writeFileSync(resolve(FRONTEND, 'arch-baseline.json'), JSON.stringify(sorted, null, 2) + '\n', 'utf8');
    console.log('已写入 frontend/arch-baseline.json');
} else {
    console.log('（dry-run：未写入）');
}
