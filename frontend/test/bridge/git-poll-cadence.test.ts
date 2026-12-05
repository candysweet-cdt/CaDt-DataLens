// git-poll-cadence.test.ts：git 状态刷新的节奏（src/bridge/views/git-poll-cadence.ts）。
// 钉住 Gitee issue IL0NFQ 的两条口径：① 设置里的「关闭」（0）不能被吞成 3 秒；
// ② 慢仓库上「扫描耗时 > 间隔」要退避到「耗时 : 间隔 ≥ 1 : 2」，且封顶 30 秒。
// 以及之后的「事件驱动」治理：兜底轮询在监听覆盖时降到 60 秒；事件刷新的防抖 / 最大等待 /
// 最小间隔；落在被忽略条目之下的事件不触发刷新。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    GIT_EVENT_DEBOUNCE_MS,
    GIT_EVENT_FALLBACK_MS,
    GIT_EVENT_SCAN_LIMIT,
    GIT_POLL_BACKOFF_CAP_MS,
    GIT_POLL_DEFAULT_SEC,
    gitEventFlushDelayMs,
    gitEventsAllIgnored,
    gitFallbackDelayMs,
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

test('兜底节奏：监听覆盖仓库时固定 60 秒、不看耗时；覆盖不到时是原来的口径；关闭仍然优先', () => {
    assert.equal(gitFallbackDelayMs(3, 0, true), GIT_EVENT_FALLBACK_MS);
    assert.equal(gitFallbackDelayMs(10, 12000, true), GIT_EVENT_FALLBACK_MS, '覆盖时慢仓库也不往更长退避');
    assert.equal(gitFallbackDelayMs(3, 0, false), 3000);
    assert.equal(gitFallbackDelayMs(3, 5000, false), 10000, '覆盖不到时保留耗时退避');
    assert.equal(gitFallbackDelayMs(0, 0, true), 0, '设置「关闭」= 不排兜底轮询');
    assert.equal(gitFallbackDelayMs('0', 0, false), 0);
});

test('事件刷新：末次事件后静默 400ms 再刷（把一阵改动合成一次）', () => {
    // 0ms 首事件、300ms 末事件、之前从没刷过：等到 700ms
    assert.equal(gitEventFlushDelayMs(300, 0, 300, 0, 0), GIT_EVENT_DEBOUNCE_MS);
    // 已经静默够了：立刻刷
    assert.equal(gitEventFlushDelayMs(1000, 0, 300, 0, 0), 0);
    // 上次刷新很远（耗时可忽略）：只看防抖
    assert.equal(gitEventFlushDelayMs(100000, 100000, 100000, 90000, 260), 400);
});

test('事件刷新：事件一直不停时，从首个事件起最多等 3 秒', () => {
    // 首事件 0、此刻 2900、末事件 2900：防抖要等到 3300，但最大等待只到 3000
    assert.equal(gitEventFlushDelayMs(2900, 0, 2900, 0, 0), 100);
    // 已经过了最大等待：立刻刷
    assert.equal(gitEventFlushDelayMs(5000, 0, 4900, 0, 0), 0);
});

test('事件刷新：慢仓库上「耗时 : 间隔 ≥ 1:2」，最大等待不能把它截短', () => {
    // 上次刷新 0ms 发起、耗时 5s：最早 10s 才能再刷
    assert.equal(gitEventFlushDelayMs(9000, 9000, 9000, 0, 5000), 1000);
    // 刷新还在飞时（6s）就来了事件：最大等待到 9s，但最小间隔要到 10s——取 10s
    assert.equal(gitEventFlushDelayMs(6000, 6000, 6000, 0, 5000), 4000);
    // 正常仓库（260ms 耗时）且事件与上次刷新同时发生：最小间隔 520ms 晚于防抖 400ms
    assert.equal(gitEventFlushDelayMs(0, 0, 0, 0, 260), 520);
});

test('事件过滤：全部落在被忽略条目之下才算无关；任何一条在外面都要刷', () => {
    const ignored = new Set(['build', 'node_modules', 'sub/trace.log']);
    assert.equal(gitEventsAllIgnored(['build\\out\\a.o', 'build/out/b.o'], ignored), true);
    assert.equal(gitEventsAllIgnored(['node_modules\\.vite\\deps\\x.js', 'node_modules'], ignored), true, '条目自己被改也算');
    assert.equal(gitEventsAllIgnored(['sub\\trace.log'], ignored), true, '已跟踪目录里的被忽略文件');
    assert.equal(gitEventsAllIgnored(['BUILD\\x'], ignored), true, '大小写不敏感（Windows 上 git 的忽略规则也不分大小写）');
    assert.equal(gitEventsAllIgnored(['src\\a.ts'], ignored), false);
    assert.equal(gitEventsAllIgnored(['build\\a.o', 'src\\a.ts'], ignored), false, '混了一条有关的就要刷');
    assert.equal(gitEventsAllIgnored(['buildx\\a'], ignored), false, '同名前缀目录不算');
    assert.equal(gitEventsAllIgnored(['sub\\trace.log.bak'], ignored), false, '文件名前缀相同不算');
    assert.equal(gitEventsAllIgnored([], ignored), false, '没有路径信息就不下结论（overflow 由调用方单独判）');
    assert.equal(gitEventsAllIgnored(['build\\a.o'], new Set()), false, '还不知道哪些被忽略：不下结论');
});

test('事件过滤：路径多到没扫完就不下结论（按有关处理）', () => {
    const ignored = new Set(['build']);
    const many = Array.from({length: GIT_EVENT_SCAN_LIMIT + 1}, (_, i) => 'build\\f' + i);
    assert.equal(gitEventsAllIgnored(many, ignored), false);
    assert.equal(gitEventsAllIgnored(many.slice(1), ignored), true, '恰好扫得完');
    assert.equal(gitEventsAllIgnored([null, undefined, 42], ignored), false, '脏载荷按有关处理');
});
