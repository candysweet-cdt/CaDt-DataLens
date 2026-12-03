#!/usr/bin/env node
// scripts/move-frontend-dir.mjs —— 前端目录搬家的机械工人（方案见 docs/unfinished-plans/frontend-structure-v2.md §9）。
//
// 职责：把「一批文件从旧路径搬到新路径」做干净，两件事一次做完：
//   1. git mv 移动（保留历史，不用 cp + 删）；
//   2. 重写全仓相对路径字面量——`from '…'`、`export … from '…'`、`import('…')`、
//      `new URL('…', import.meta.url)`、副作用 `import '…'`，覆盖 src / test / scripts / 根配置。
// arch-baseline.json 的重投影不在这里做（它要重算违规边，交给 scripts/arch-baseline-resync.mjs）。
//
// 用法：
//   node scripts/move-frontend-dir.mjs --map moves.json            # dry-run，只报告
//   node scripts/move-frontend-dir.mjs --map moves.json --apply     # 真搬 + 改写
//
// moves.json 形如 {"settings/settings-ui.ts": "settings/settings-ui.ts", …}，
// 键值都是相对 frontend/src 的 posix 路径。值可与键相同（登记在册，不移动）。
//
// 退出码：0 = 成功 / dry-run 无冲突；1 = 前置校验失败或有解析不到的说明符。
// 只处理相对路径，不做语义判断——「哪一批、按什么簇分」留在批次计划里。

import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync} from 'node:fs';
import {dirname, join, relative, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = dirname(HERE);
const FRONTEND = join(REPO, 'frontend');
const SRC = join(FRONTEND, 'src');

const args = process.argv.slice(2);
const apply = args.includes('--apply');
const literalsOnly = args.includes('--literals-only'); // 只补跑「测试里的路径字面量」那一趟
const mapArg = args.indexOf('--map');
if (mapArg < 0 || !args[mapArg + 1]) {
    console.error('用法：node scripts/move-frontend-dir.mjs --map <moves.json> [--apply]');
    process.exit(1);
}
const moves = JSON.parse(readFileSync(args[mapArg + 1], 'utf8'));
const posix = (p) => p.split('\\').join('/');

// ── 1. 前置校验：源存在、目标不冲突、不跨出 src ─────────────────────────────
const problems = [];
for (const [from, to] of Object.entries(moves)) {
    if (from.includes('..') || to.includes('..')) problems.push(`路径越界：${from} → ${to}`);
    const srcExists = existsSync(join(SRC, from));
    const dstExists = from !== to && existsSync(join(SRC, to));
    if (!srcExists && !dstExists) problems.push(`源不存在：${from}`);
    if (srcExists && dstExists) problems.push(`目标已存在：${to}`);
}
if (problems.length) {
    console.error('前置校验失败：\n' + problems.map((p) => '  · ' + p).join('\n'));
    process.exit(1);
}

const movedAll = Object.entries(moves).filter(([f, t]) => f !== t);
// 幂等到「重跑」：上次半途失败已搬走的文件不再搬（源没了、目标在）
const moved = movedAll.filter(([f, t]) => existsSync(join(SRC, f)));

// ── 2. 先搬（apply 时） ────────────────────────────────────────────────────
if (apply && !literalsOnly) {
    for (const [from, to] of moved) {
        mkdirSync(dirname(join(SRC, to)), {recursive: true});
        execFileSync('git', ['mv', '--', posix(join('frontend/src', from)), posix(join('frontend/src', to))], {
            cwd: REPO,
            stdio: 'pipe',
        });
    }
}

// ── 3. 搬后视角：反向映射（新路径 → 旧路径）用于还原 importee 的旧坐标 ──────
const reverse = new Map();
for (const [from, to] of moved) reverse.set(posix(join(SRC, to)), posix(join(SRC, from)));
const forward = new Map(moved.map(([f, t]) => [posix(join(SRC, f)), posix(join(SRC, t))]));

function walk(dir, out = []) {
    for (const e of readdirSync(dir, {withFileTypes: true})) {
        const p = join(dir, e.name);
        if (e.isDirectory()) {
            if (e.name !== 'node_modules' && e.name !== 'dist') walk(p, out);
        } else if (/\.(ts|js|mjs|cjs)$/.test(e.name)) out.push(p);
    }
    return out;
}

const scanFiles = [];
for (const root of [SRC, join(FRONTEND, 'test'), join(FRONTEND, 'scripts')]) {
    if (existsSync(root)) scanFiles.push(...walk(root));
}
for (const extra of ['vite.config.js', 'arch-policy.mjs']) {
    const p = join(FRONTEND, extra);
    if (existsSync(p)) scanFiles.push(p);
}

const CANDIDATE_EXT = ['', '.ts', '.js', '.mjs', '.cjs', '.d.ts'];
const cleanSpec = (spec) => spec.replace(/[?#].*$/, ''); // 去 ?raw / ?url 后缀（vite 资源导入）
function resolveSpec(oldImporter, spec) {
    const base = resolve(dirname(oldImporter), cleanSpec(spec));
    for (const ext of CANDIDATE_EXT) {
        const p = base + ext;
        // apply 模式下文件已经搬走：存在性判断要认「搬前坐标命中 forward 表」这一种。
        if (forward.has(posix(p))) return posix(p);
        if (existsSync(p) && statSync(p).isFile()) return posix(p);
    }
    return null;
}

function isDirectoryRef(oldImporter, spec) {
    const base = resolve(dirname(oldImporter), cleanSpec(spec));
    return existsSync(base) && statSync(base).isDirectory();
}

const SPEC_RE = /(?:\bfrom\s*|\bimport\s*\(\s*|new URL\(\s*|^[ \t]*import\s*)(['"])([^'"\n]+)\1/gm;
const rewritten = new Map();
const warnings = [];

for (const abs of literalsOnly ? [] : scanFiles) {
    const realRel = posix(abs);
    const oldSelf = reverse.get(realRel) || realRel; // 文件「搬前」的坐标（importee 解析基准）
    const selfMoved = oldSelf !== realRel;
    const text = readFileSync(abs, 'utf8');
    if (!text.includes('.')) continue;

    const repl = [];
    for (const m of text.matchAll(SPEC_RE)) {
        const spec = m[2];
        if (!spec.startsWith('.')) continue;
        const targetOld = resolveSpec(oldSelf, spec);
        if (!targetOld) {
            // 目录引用（new URL('../../src/') 这类扫描根）：只有它自己搬了才需要人工看一眼；
            // 字符串里的合成路径（守卫的假数据）不报，免得把噪声当信号。
            if (selfMoved && isDirectoryRef(oldSelf, spec)) {
                warnings.push(`${posix(relative(FRONTEND, abs))}：目录引用可能失效 ${spec}`);
            }
            continue;
        }
        const targetNew = forward.get(targetOld);
        if (!targetNew && !selfMoved) continue; // 双方都没搬，说明符保持原样
        const newTarget = targetNew || targetOld;

        const hadExt = /\.(ts|js|mjs|cjs)$/.test(spec);
        const suffix = spec.slice(cleanSpec(spec).length); // ?raw / ?url 必须原样带回（vite 资源导入）
        let next = posix(relative(dirname(realRel), newTarget));
        if (!next.startsWith('.')) next = './' + next;
        if (!hadExt) next = next.replace(/\.(ts|js|mjs|cjs)$/, '');
        next += suffix;
        if (next === spec) continue;
        // 只替换说明符本体（不含引号）
        const specStart = m.index + m[0].length - spec.length - 1;
        repl.push({start: specStart, end: specStart + spec.length, next});
    }
    if (!repl.length) continue;

    let out = text;
    for (const r of repl.reverse()) out = out.slice(0, r.start) + r.next + out.slice(r.end);
    rewritten.set(posix(relative(FRONTEND, abs)), repl.length);
    if (apply) writeFileSync(abs, out, 'utf8');
}

// ── 4. 测试/脚本里的「路径字面量」（不是 import，是 read('src/x.ts') 这类守卫入参） ──────
// 说明符改写管不到这些：它们是把路径当字符串用。按四种常见形态做纯文本替换：
//   `src/<旧>`（'src/x.ts'、'../../../src/x.ts'）、`../<旧>`（'../settings/x.ts'，相对 src 的简写）、
//   `'<旧>'` / `"<旧>"`（裸 'settings/x.ts'）。只匹配完整旧路径，不会误伤同名前缀。
let literalFiles = 0;
let literalHits = 0;
if (movedAll.length) {
    const literalTargets = [];
    for (const root of [join(FRONTEND, 'test'), join(FRONTEND, 'scripts'), join(REPO, 'scripts')]) {
        if (existsSync(root)) literalTargets.push(...walk(root).filter((f) => /\.(mjs|js|ts)$/.test(f)));
    }
    for (const abs of literalTargets) {
        const before = readFileSync(abs, 'utf8');
        let after = before;
        let hits = 0;
        for (const [from, to] of movedAll) {
            for (const [needle, replacement] of [
                [`src/${from}`, `src/${to}`],
                [`../${from}`, `../${to}`],
                [`'${from}'`, `'${to}'`],
                [`"${from}"`, `"${to}"`],
            ]) {
                const n = after.split(needle).length - 1;
                if (!n) continue;
                hits += n;
                after = after.split(needle).join(replacement);
            }
        }
        if (!hits) continue;
        literalFiles += 1;
        literalHits += hits;
        if (apply) writeFileSync(abs, after, 'utf8');
    }
}

// ── 5. 报告 ────────────────────────────────────────────────────────────────
const total = [...rewritten.values()].reduce((a, b) => a + b, 0);
console.log(`移动 ${moved.length} 个文件；${apply ? '改写' : '将改写'} ${rewritten.size} 个文件的 ${total} 处相对路径`);
console.log(`测试/脚本路径字面量：${literalFiles} 个文件 ${literalHits} 处`);
if (apply) {
    for (const [f, n] of [...rewritten].sort()) console.log(`  ${f}  (${n})`);
}
if (warnings.length) {
    console.log(`\n需人工确认 ${warnings.length} 处：`);
    for (const w of warnings.slice(0, 40)) console.log('  · ' + w);
}
if (!apply) console.log('\n（dry-run：未改动任何文件）');

process.exit(warnings.length ? 1 : 0);
