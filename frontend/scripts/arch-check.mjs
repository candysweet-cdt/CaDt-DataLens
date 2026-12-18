// scripts/arch-check.mjs：前端分层架构检查器（arch-policy.mjs 的执行面）。
//
// 可独立运行（node scripts/arch-check.mjs [--changed]），也可被测试 import：
//   import {runArchCheck} from '../scripts/arch-check.mjs'
//
// 退出码：0 = 通过；1 = 有新增违规或未登记分区。
import {readdirSync, readFileSync, existsSync} from 'node:fs';
import {join, relative, dirname, normalize} from 'node:path';
import {fileURLToPath} from 'node:url';
import {AREAS, ALLOWED_SAME_TIER, SOURCE_EXTS, SKIP_DIRS, BASELINE_FILE} from '../arch-policy.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const FRONTEND = dirname(HERE);
const SRC = join(FRONTEND, 'src');

const areaOf = (rel) => (rel.split('/').length === 1 ? '(root)' : rel.split('/')[0]);

function walk(dir, out = []) {
  for (const e of readdirSync(dir, {withFileTypes: true})) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.includes(e.name)) walk(p, out);
    } else if (SOURCE_EXTS.some((x) => e.name.endsWith(x)) && !e.name.endsWith('.test.ts') && !e.name.endsWith('.test.mjs')) {
      out.push(p);
    }
  }
  return out;
}

/** 抽 import 说明符（含 export ... from、动态 import('…')）。 */
export function importsOf(src) {
  const out = [];
  for (const m of src.matchAll(/(?:^|\n)\s*(?:import|export)\s+(?:type\s+)?[^;]*?from\s+['"]([^'"]+)['"]/g)) out.push(m[1]);
  for (const m of src.matchAll(/(?:^|\n)\s*import\s+['"]([^'"]+)['"]/g)) out.push(m[1]);
  // 动态 import('…')：懒加载重型库（ensureMermaidScript 等）是本仓明文鼓励的写法，
  // 不解析它等于把「懒加载绕开分层」留在守卫视野之外。只认字符串字面量。
  for (const m of src.matchAll(/\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) out.push(m[1]);
  return out;
}

/** 解析相对说明符到 src 下的实际文件；解析不到返回 null。 */
function resolveSpec(fromFile, spec) {
  if (!spec.startsWith('.')) return null;
  const target = normalize(join(dirname(fromFile), spec)).replace(/\\/g, '/');
  if (existsSync(target)) return target;
  for (const ext of SOURCE_EXTS) if (existsSync(target + ext)) return target + ext;
  return null;
}

/** 扫出全部跨分区边。 */
export function collectEdges() {
  const edges = [];
  const areasSeen = new Set();
  for (const abs of walk(SRC)) {
    const rel = relative(SRC, abs).replace(/\\/g, '/');
    const from = areaOf(rel);
    areasSeen.add(from);
    const src = readFileSync(abs, 'utf8');
    for (const spec of importsOf(src)) {
      const hit = resolveSpec(abs, spec);
      if (!hit) continue;
      const toRel = relative(SRC, hit).replace(/\\/g, '/');
      const to = areaOf(toRel);
      if (to !== from) edges.push({from, to, file: rel, spec});
    }
  }
  return {edges, areasSeen};
}

/** 判定一条边违反哪条规则；合规返回 null。 */
export function violationOf(edge) {
  const fa = AREAS[edge.from];
  const ta = AREAS[edge.to];
  if (!fa || !ta) return null; // 未登记分区由 R3 单独报
  if (ta.tier > fa.tier) return 'R1'; // 依赖了更上层的分区（反向分层）
  if (ta.tier === fa.tier) {
    const allowed = ALLOWED_SAME_TIER.some((e) =>
      (e.from === edge.from && e.to === edge.to) || (e.from === edge.to && e.to === edge.from));
    return allowed ? null : 'R2';
  }
  return null;
}

const edgeKey = (e) => `${e.file}|${e.spec}`;

/** 读基线（缺失视为空基线）。 */
export function loadBaseline() {
  const p = join(FRONTEND, BASELINE_FILE);
  if (!existsSync(p)) return {edges: [], cycles: []};
  try {
    const raw = JSON.parse(readFileSync(p, 'utf8'));
    // 兼容早期的纯数组格式
    if (Array.isArray(raw)) return {edges: raw, cycles: []};
    return {edges: Array.isArray(raw.edges) ? raw.edges : [], cycles: Array.isArray(raw.cycles) ? raw.cycles : []};
  } catch (e) {
    throw new Error(`${BASELINE_FILE} 解析失败：${e.message}`);
  }
}

/**
 * 跑一次架构检查。
 * @param {{changedFiles?: string[] | null}} opts changedFiles 为相对 frontend/ 的路径列表时只检查这些文件
 */
export function runArchCheck(opts = {}) {
  const {edges, areasSeen} = collectEdges();
  const baseline = loadBaseline();
  const baselineKeys = new Set(baseline.edges.map((b) => b.key));
  const scope = opts.changedFiles
    ? new Set(opts.changedFiles.map((f) => f.replace(/^frontend\//, '').replace(/^src\//, '')).map((f) => 'src/' + f))
    : null;

  // R3：未登记分区
  const unknownAreas = [...areasSeen].filter((a) => !AREAS[a]).sort();

  // R1 / R2
  const violations = [];
  for (const e of edges) {
    const rule = violationOf(e);
    if (!rule) continue;
    violations.push({...e, rule});
  }
  const inScope = (v) => !scope || scope.has(v.file);
  const fresh = violations.filter((v) => !baselineKeys.has(edgeKey(v)) && inScope(v));
  const known = violations.filter((v) => baselineKeys.has(edgeKey(v)));
  const liveKeys = new Set(violations.map(edgeKey));
  const stale = baseline.edges.filter((b) => !liveKeys.has(b.key));

  // R4：分区级环
  const graph = new Map();
  for (const e of edges) {
    if (!graph.has(e.from)) graph.set(e.from, new Set());
    graph.get(e.from).add(e.to);
  }
  const cycles = findCycles(graph);
  const cycleKeys = new Set(baseline.cycles || []);
  const freshCycles = cycles.filter((c) => !cycleKeys.has(c));
  const staleCycles = (baseline.cycles || []).filter((c) => !cycles.includes(c));

  return {edges, violations, fresh, known, stale, unknownAreas, cycles, freshCycles, staleCycles, totalEdges: edges.length};
}

/** 分区级环检测（DFS 三色）。 */
function findCycles(graph) {
  const WHITE = 0, GRAY = 1, BLACK = 2;
  const color = new Map();
  const stack = [];
  const found = new Set();
  const visit = (n) => {
    color.set(n, GRAY);
    stack.push(n);
    for (const m of graph.get(n) || []) {
      const c = color.get(m) || WHITE;
      if (c === GRAY) {
        const i = stack.indexOf(m);
        found.add(stack.slice(i).concat(m).join(' → '));
      } else if (c === WHITE) visit(m);
    }
    stack.pop();
    color.set(n, BLACK);
  };
  for (const n of graph.keys()) if ((color.get(n) || WHITE) === WHITE) visit(n);
  return [...found];
}

/** 命令行入口。 */
export async function runArchCommand() {
  const changed = process.argv.includes('--changed');
  let changedFiles = null;
  if (changed) {
    try {
      const {execSync} = require('node:child_process');
      changedFiles = execSync('git diff --name-only HEAD -- frontend/src', {cwd: join(FRONTEND, '..'), encoding: 'utf8'})
        .split('\n').filter(Boolean);
    } catch (e) {
      changedFiles = null;
    }
  }
  const r = runArchCheck({changedFiles});
  // CLI and tools/check.ps1 run the same immutable merge-base guard as test:ui-core.
  const {enforceUi} = await import('./check-ui.ts');
  enforceUi();
  const say = (s) => process.stdout.write(s + '\n');

  say(`架构检查：扫描 ${r.edges.length} 条跨分区边，违规 ${r.violations.length} 条（基线 ${r.known.length}，新增 ${r.fresh.length}）`);

  if (r.unknownAreas.length) {
    say('\n✖ R3 未登记分区：');
    for (const a of r.unknownAreas) say(`  src/${a}/ —— 请在 frontend/arch-policy.mjs 的 AREAS 登记 tier 与 role`);
  }
  if (r.freshCycles.length) {
    say('\n✖ R4 新增循环依赖：');
    for (const c of r.freshCycles) say('  ' + c);
  }
  if (r.fresh.length) {
    say('\n✖ 新增违规边（R1 反向分层 / R2 同层跨区）：');
    for (const v of r.fresh) say(`  [${v.rule}] ${v.file} → ${v.spec}`);
    say('\n修复：把该依赖改成经 deps/ctx 注入、或由组合根接线；确属设计需要则先在 arch-baseline.json 登记并写明理由。');
  }
  if (r.stale.length) {
    say(`\nℹ 基线中有 ${r.stale.length} 条已不复存在，可清理：`);
    for (const b of r.stale.slice(0, 10)) say(`  ${b.key}`);
  }
  if (!r.unknownAreas.length && !r.freshCycles.length && !r.fresh.length) {
    say('\n✓ 通过');
    return 0;
  }
  return 1;
}

if (process.argv[1] && normalize(process.argv[1]).endsWith('arch-check.mjs')) {
  process.exitCode = await runArchCommand();
}
