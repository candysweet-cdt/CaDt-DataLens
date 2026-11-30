// test/core/arch-policy.test.mjs：前端分层架构契约的守卫（arch-policy.mjs + scripts/arch-check.mjs）。
//
// 契约的目的不是「今天全绿」，而是「不许变得更差」：存量违规登记在 arch-baseline.json，
// 新增违规边、新增循环依赖、未登记分区一律红。cleaning 时基线只减不增。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {AREAS, TIERS, ALLOWED_SAME_TIER, BASELINE_FILE} from '../../arch-policy.mjs';
import {runArchCheck, violationOf, loadBaseline} from '../../scripts/arch-check.mjs';

const frontend = new URL('../../', import.meta.url);

test('架构检查：无新增违规边、无新增循环依赖、无未登记分区', () => {
    const r = runArchCheck();
    assert.deepEqual(r.unknownAreas, [],
        `src/ 下出现未登记分区：${r.unknownAreas.join(', ')}；请在 frontend/arch-policy.mjs 的 AREAS 登记 tier 与 role`);
    assert.deepEqual(r.freshCycles, [],
        `出现新增分区级循环依赖：\n${r.freshCycles.join('\n')}；跨域请经 deps/ctx 注入或组合根接线`);
    assert.deepEqual(r.fresh.map((v) => `[${v.rule}] ${v.file} → ${v.spec}`), [],
        '出现新增违规依赖边；修复方式见 arch-check 输出');
});

test('规则判定：R1 反向分层 / R2 同层跨区', () => {
    // 上层依赖下层 = 合规
    assert.equal(violationOf({from: 'ai', to: 'core'}), null, 'tier 3 → tier 0 应合规');
    assert.equal(violationOf({from: '(root)', to: 'ai'}), null, '组合根可依赖一切');
    // 下层依赖上层 = R1
    assert.equal(violationOf({from: 'core', to: 'ai'}), 'R1', 'tier 0 → tier 3 是反向分层');
    assert.equal(violationOf({from: 'editor', to: 'shell'}), 'R1', '功能域不得依赖集成域');
    // 同层跨区 = R2
    assert.equal(violationOf({from: 'ai', to: 'shell'}), 'R2', '同 tier 3 跨区需显式放行');
    assert.equal(violationOf({from: 'editor', to: 'explorer'}), 'R2', '同 tier 2 跨区需显式放行');
});

test('分区定义完整：每个分区都有 tier 与 role，tier 取值在 TIERS 内', () => {
    for (const [id, def] of Object.entries(AREAS)) {
        assert.ok(Number.isInteger(def.tier), `分区 ${id} 缺少 tier`);
        assert.ok(TIERS[def.tier], `分区 ${id} 的 tier=${def.tier} 未在 TIERS 登记`);
        assert.ok(typeof def.role === 'string' && def.role.length > 0, `分区 ${id} 缺少 role`);
    }
    // 同层放行必须是成对声明且两端存在
    for (const e of ALLOWED_SAME_TIER) {
        assert.ok(AREAS[e.from] && AREAS[e.to], `ALLOWED_SAME_TIER 引用了未登记分区：${e.from} / ${e.to}`);
        assert.equal(AREAS[e.from].tier, AREAS[e.to].tier, `${e.from} 与 ${e.to} 不同层，不该走同层放行`);
    }
});

test('基线纪律：每条都写明理由，且格式可被检查器消费', () => {
    const baseline = loadBaseline();
    assert.ok(Array.isArray(baseline.edges), `${BASELINE_FILE} 缺少 edges 数组`);
    for (const b of baseline.edges) {
        assert.ok(b.key && b.rule && b.from && b.to, `基线条目字段不全：${JSON.stringify(b)}`);
        assert.ok(typeof b.reason === 'string' && b.reason.length >= 4,
            `基线条目必须写明理由（便于后续清理）：${b.key}`);
        assert.ok(['R1', 'R2'].includes(b.rule), `基线条目 rule 只能是 R1/R2：${b.key}`);
    }
    assert.ok(Array.isArray(baseline.cycles), `${BASELINE_FILE} 缺少 cycles 数组`);
});

test('基线只减不增：条目数不得超过登记时的上限', () => {
    // 收窄代码依赖后请同步下调这个数字（与 icon-guard / utility-duplication-guard 同款纪律）。
    const MAX_BASELINE_EDGES = 43;
    const MAX_BASELINE_CYCLES = 6;
    const baseline = loadBaseline();
    assert.ok(baseline.edges.length <= MAX_BASELINE_EDGES,
        `基线边数 ${baseline.edges.length} 超过上限 ${MAX_BASELINE_EDGES}：新增违规应改设计，不是往基线里塞`);
    assert.ok(baseline.cycles.length <= MAX_BASELINE_CYCLES,
        `基线环数 ${baseline.cycles.length} 超过上限 ${MAX_BASELINE_CYCLES}`);
});

test('策略文件不参与打包：arch-policy 不被 src 内任何模块 import', () => {
    const r = runArchCheck();
    const bad = r.edges.filter((e) => /arch-policy/.test(e.spec));
    assert.deepEqual(bad, [], 'src/ 不得 import arch-policy.mjs（那是构建期配置，进 bundle 会白占体积）');
    assert.ok(readFileSync(new URL('arch-policy.mjs', frontend), 'utf8').includes('export const AREAS'),
        'arch-policy.mjs 应导出 AREAS');
});
