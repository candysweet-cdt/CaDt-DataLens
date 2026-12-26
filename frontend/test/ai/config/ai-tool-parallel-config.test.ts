// ai-tool-parallel-config.test.ts：工具并行等级上限在 AI 配置归一化里的默认值与钳位。
import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeAIConfig} from '../../../src/ai/config/ai-config-normalize.ts';
import {
    PARALLEL_TIER_LIMITS,
    TOOL_PARALLEL_LIMIT_MAX,
} from '../../../src/ai/tools/ai-tool-schedule.ts';

test('normalizeAIConfig：工具并行上限缺省用默认值，越界钳位、坏值回落', () => {
    const defaults = normalizeAIConfig({});
    assert.equal(defaults.toolParallelLiteRead, PARALLEL_TIER_LIMITS['lite-read']);
    assert.equal(defaults.toolParallelScan, PARALLEL_TIER_LIMITS.scan);
    assert.equal(defaults.toolParallelWeb, PARALLEL_TIER_LIMITS.web);
    assert.equal(defaults.toolParallelWrite, PARALLEL_TIER_LIMITS.write);
    assert.equal(defaults.toolParallelSpawn, PARALLEL_TIER_LIMITS.spawn);

    const custom = normalizeAIConfig({
        toolParallelLiteRead: 20,
        toolParallelScan: 0,
        toolParallelWeb: 999,
        toolParallelWrite: '6',
        toolParallelSpawn: 'bad',
    });
    assert.equal(custom.toolParallelLiteRead, 20);
    assert.equal(custom.toolParallelScan, 1, '低于下限钳到 1');
    assert.equal(custom.toolParallelWeb, TOOL_PARALLEL_LIMIT_MAX, '高于上限钳到最大值');
    assert.equal(custom.toolParallelWrite, 6, '数字字符串可用');
    assert.equal(custom.toolParallelSpawn, PARALLEL_TIER_LIMITS.spawn, '非法值回落默认');
});

test('normalizeAIConfig：工具执行总开关默认开启，显式关闭保留', () => {
    assert.equal(normalizeAIConfig({}).toolExecEnabled, true, '缺省默认开启');
    assert.equal(normalizeAIConfig({toolExecEnabled: false}).toolExecEnabled, false, '显式 false 保留');
    assert.equal(normalizeAIConfig({toolExecEnabled: true}).toolExecEnabled, true);
    assert.equal(normalizeAIConfig({toolExecEnabled: 'nope'}).toolExecEnabled, true, '非 false 一律按开启');
});
