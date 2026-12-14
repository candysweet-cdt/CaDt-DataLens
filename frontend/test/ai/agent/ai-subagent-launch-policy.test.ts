// ai-subagent-launch-policy.test.ts：不启动模型或工具，覆盖派单前的纯决策。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    resolveSubAgentRounds, resolveSubAgentLaunchRounds, resolveSubAgentLaunchDepth, subAgentCapacityAction,
    AI_SUB_ROUNDS_MIN, AI_SUB_ROUNDS_MAX, AI_SUB_ROUNDS_DEFAULT, AI_SUB_ROUNDS_UNLIMITED,
} from '../../../src/ai/agent/ai-subagent-launch-policy.ts';
import * as legacy from '../../../src/ai/agent/ai-subagents.ts';

test('旧入口保留值与函数身份，面板默认值和续跑不会各自漂移', () => {
    assert.equal(legacy.resolveSubAgentRounds, resolveSubAgentRounds);
    assert.deepEqual([legacy.AI_SUB_ROUNDS_MIN, legacy.AI_SUB_ROUNDS_MAX, legacy.AI_SUB_ROUNDS_DEFAULT, legacy.AI_SUB_ROUNDS_UNLIMITED],
        [AI_SUB_ROUNDS_MIN, AI_SUB_ROUNDS_MAX, AI_SUB_ROUNDS_DEFAULT, AI_SUB_ROUNDS_UNLIMITED]);
});

test('点名优先于继承；缺值、非法值和显式 0 含义不同', () => {
    const launch = (explicit: unknown, inherited: unknown, configured: unknown = 50) =>
        resolveSubAgentLaunchRounds({mode: 'background', explicit, inherited, configured});
    for (const absent of [null, undefined, '']) {
        assert.equal(launch(absent, 80), 80);
        assert.equal(launch(absent, 0), 0);
        assert.equal(launch(absent, undefined), 50);
        assert.equal(launch(absent, undefined, 0), 3);
    }
    assert.equal(launch(12, 80), 12);
    assert.equal(launch('abc', 80), 50);
    assert.equal(launch(undefined, 900), 200);
    assert.equal(launch('0', 80), 0);
    assert.equal(launch(12, 0), 12);
});

test('阻塞模式无论点名还是继承都不接受无限轮次', () => {
    for (const [explicit, inherited] of [[0, 30], ['0', 12], [null, 0]]) {
        assert.throws(() => resolveSubAgentLaunchRounds({mode: 'blocking', explicit, inherited, configured: 20}), /maxRounds=0.*background/);
    }
});

test('层号含主代理，双端上限有 0 时忽略该端，否则取更严者', () => {
    for (const parent of [0, 1, 2, 3, 19, 20]) {
        for (const global of [0, 1, 2, 3, 20]) {
            for (const cap of [0, 1, 2, 3, 20]) {
                const launch = () => resolveSubAgentLaunchDepth(parent, global, cap);
                if ([global, cap].some((n) => n > 0 && parent + 2 > n)) {
                    assert.throws(launch, /子代理层级已达上限/);
                } else {
                    assert.equal(launch(), parent + 1);
                }
            }
        }
    }
});

test('满员只允许主代理阻塞排队，嵌套后台同时超限时保留嵌套错误优先级', () => {
    for (const mode of ['background','blocking'] as const) {
        assert.equal(subAgentCapacityAction(mode, 2, 1, 2), 'start');
        assert.throws(() => subAgentCapacityAction(mode, 2, 2, 2), /含各层级运行中的/);
    }
    assert.equal(subAgentCapacityAction('blocking', 1, 2, 2), 'wait');
    assert.throws(() => subAgentCapacityAction('background', 1, 3, 2), /无法派出后台子代理/);
});
