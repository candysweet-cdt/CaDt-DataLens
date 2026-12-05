// git-poll-cadence.test.ts：git 状态轮询节奏（src/bridge/views/git-poll-cadence.ts）。
// 钉住 Gitee issue IL0NFQ 的两条口径：① 设置里的「关闭」（0）不能被吞成 3 秒；
// ② 慢仓库上「扫描耗时 > 间隔」要退避到「耗时 : 间隔 ≥ 1 : 2」，且封顶 30 秒。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    GIT_POLL_BACKOFF_CAP_MS,
    GIT_POLL_DEFAULT_SEC,
    gitPollIntervalMs,
    nextGitPollDelayMs,
} from '../../src/bridge/views/git-poll-cadence.ts';

test('间隔换算：合法秒数转毫秒，0 = 关闭（原样返回 0，不被当成 falsy 吞成 3 秒）', () => {
    assert.equal(gitPollIntervalMs(1), 1000);
    assert.equal(gitPollIntervalMs(2), 2000);
    assert.equal(gitPollIntervalMs(3), 3000);
    assert.equal(gitPollIntervalMs(5), 5000);
    assert.equal(gitPollIntervalMs(10), 10000);
    assert.equal(gitPollIntervalMs(0), 0);
    assert.equal(gitPollIntervalMs(-1), 0, '负值按关闭处理（设置归一化之前的兜底）');
    assert.equal(gitPollIntervalMs('0'), 0, '表单值可能是字符串，0 同样要关');
    assert.equal(gitPollIntervalMs(0.4), 1000, '亚秒间隔至少 1 秒，别把事件循环打满');
});

test('缺省与非法值退回默认 3 秒（null / undefined / 空串 / NaN 不算关闭）', () => {
    const dflt = GIT_POLL_DEFAULT_SEC * 1000;
    assert.equal(dflt, 3000);
    assert.equal(gitPollIntervalMs(null), dflt);
    assert.equal(gitPollIntervalMs(undefined), dflt);
    assert.equal(gitPollIntervalMs(''), dflt);
    assert.equal(gitPollIntervalMs('abc'), dflt);
    assert.equal(gitPollIntervalMs(NaN), dflt);
});

test('关闭时不再排下一轮（返回 0，调用方据此停掉定时器）', () => {
    assert.equal(nextGitPollDelayMs(0, 0), 0);
    assert.equal(nextGitPollDelayMs(0, 60000), 0, '关闭优先于退避');
});

test('正常仓库按设置间隔排下一轮（上一次耗时不超过间隔时不退避）', () => {
    assert.equal(nextGitPollDelayMs(3, 0), 3000);
    assert.equal(nextGitPollDelayMs(3, 200), 3000);
    assert.equal(nextGitPollDelayMs(3, 3000), 3000, '恰好等于间隔仍按基准走');
    assert.equal(nextGitPollDelayMs(10, 100), 10000);
});

test('慢仓库按 2 倍耗时退避并封顶 30 秒（3s 间隔遇到 5s / 12s / 60s 的扫描）', () => {
    assert.equal(nextGitPollDelayMs(3, 5000), 10000);
    assert.equal(nextGitPollDelayMs(3, 12000), 24000);
    assert.equal(nextGitPollDelayMs(3, 60000), GIT_POLL_BACKOFF_CAP_MS);
    assert.equal(nextGitPollDelayMs(3, Number.POSITIVE_INFINITY), 3000, '非法耗时按 0 处理');
});
