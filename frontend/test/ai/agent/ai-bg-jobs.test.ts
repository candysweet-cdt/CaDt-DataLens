// ai-bg-jobs.test.ts —— 后台作业表的唯一写口（B25，从 ai-panel + ai-subagents 收口）。
//
// 三条最容易被「收口」改坏的老语义，直接对着实现跑：
//   ① **完全没有输出的作业也要能结算**（如 `sleep 2; exit 0`）：live 表里没有它，必须退回
//      index 取消息对象，否则卡片永远停在「后台运行中…」；
//   ② **迟到 / 重复退出不改已定状态**（stopped 不能被后来的 exited 覆盖）；
//   ③ **查询不消费输出游标**：reconcile 只是问真实状态，cursor 读走会吞掉模型端未读输出。
// 另钉：唤醒只在「真实退出 + 状态刚翻转 + code≠-1 + 有作业条目」四条同时成立时发一次。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIBgJobs} from '../../../src/ai/agent/ai-bg-jobs.ts';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeEnv({status}: any = {}) {
    const log = {refresh: [], activity: 0, exits: [], statusCalls: []};
    const jobs = createAIBgJobs({
        backend: {
            AICommandStatus: async (jobId, cursor) => {
                log.statusCalls.push({jobId, cursor});
                return status ? status(jobId, cursor) : {state: 'running'};
            },
            AICommandStop: async (jobId) => {
                log.statusCalls.push({stopped: jobId});
                return {state: 'exited', code: -1, cursor: 42};
            },
        },
        refreshToolWrap: (session, message) => log.refresh.push({session, message}),
        notifyBackgroundActivity: () => { log.activity += 1; },
        onExit: (entry, info) => log.exits.push({entry, info}),
    });
    return {jobs, log};
}

function makeJob(id = 'job-1', over: any = {}) {
    const message = {bg: {jobId: id, state: 'running', code: null, ...over.bg}};
    const session = {id: 's1'};
    return {session, message, command: 'sleep 2', cwd: 'D:/ws', startedAt: 1000, ...over.entry};
}

// ── 追加输出 ──────────────────────────────────────────────────────────────

test('append：同步写 message.bgLog，250ms 内多次追加只重渲一次', async () => {
    const {jobs, log} = makeEnv();
    const job = makeJob();
    jobs.register('job-1', job);
    jobs.append(job.session, job.message, 'out', '第一行');
    jobs.append(job.session, job.message, 'err', '第二行');
    assert.equal(job.message.bgLog, '第一行\n[stderr] 第二行', 'bgLog 同步可读（面板关闭时也要有数据）');
    assert.equal(log.refresh.length, 0, '节流窗口内不重渲');
    await sleep(300);
    assert.equal(log.refresh.length, 1, '250ms 节流只重渲一次');
});

test('append：超长输出保留尾段并加省略提示', () => {
    const {jobs} = makeEnv();
    const job = makeJob();
    jobs.register('job-1', job);
    // 每行 120 字符 × 300 行：先按 200 行截断，剩下的 200×120 = 24k 再触发 8192 字符上限
    for (let i = 0; i < 300; i += 1) jobs.append(job.session, job.message, 'out', String(i).padStart(4, '0') + '-' + 'y'.repeat(115));
    assert.match(job.message.bgLog, /^…（早期输出已省略）\n/, '超出字符上限时加省略前缀');
    assert.ok(job.message.bgLog.length <= 8192 + 20, '保留的正文不超过上限');
    assert.match(job.message.bgLog, /0299-y+$/, '保留的是最近的输出');
});

// ── 结算 ──────────────────────────────────────────────────────────────────

test('finish：完全没有输出的作业也能结算（退回 index 取消息对象）', () => {
    const {jobs, log} = makeEnv();
    const job = makeJob();
    jobs.register('job-1', job);
    // 从未 append：live 表里没有这个作业
    jobs.finish('job-1', 0, {wake: true});
    assert.equal(job.message.bg.state, 'exited', '必须翻状态，否则卡片永远 running');
    assert.equal(job.message.bg.code, 0);
    assert.equal(log.refresh.length, 1);
    assert.equal(log.exits.length, 1, '有作业条目 + 真实退出 → 唤醒一次');
    assert.equal(log.exits[0].info.jobId, 'job-1');
});

test('finish：迟到 / 重复退出只补退出码，不改已定状态，也不再唤醒', () => {
    const {jobs, log} = makeEnv();
    const job = makeJob();
    jobs.register('job-1', job);
    jobs.finish('job-1', 0, {wake: true});
    jobs.finish('job-1', 1, {wake: true}); // 迟到的另一条退出事件
    assert.equal(job.message.bg.state, 'exited', '已定状态不被重复事件改写');
    assert.equal(job.message.bg.code, 1, '退出码以后到者为准（原实现如此）');
    assert.equal(log.exits.length, 1, '唤醒只发一次');
});

test('finish：退出码 -1 记为 stopped，且不唤醒（用户主动停止 / 杀进程）', () => {
    const {jobs, log} = makeEnv();
    const job = makeJob();
    jobs.register('job-1', job);
    jobs.finish('job-1', '-1', {wake: true});
    assert.equal(job.message.bg.state, 'stopped');
    assert.equal(job.message.bg.code, -1, '字符串退出码要换算成数字');
    assert.equal(log.exits.length, 0, '被停止的作业不投「已完成」');
});

test('finish：不带 wake 的路径（check_command 轮询 / 弹层对账）不唤醒', () => {
    const {jobs, log} = makeEnv();
    const job = makeJob();
    jobs.register('job-1', job);
    jobs.finish('job-1', 0);
    assert.equal(job.message.bg.state, 'exited');
    assert.equal(log.exits.length, 0, '模型已主动查询，不再打扰');
});

test('finish：未知 jobId 静默返回（不抛、不刷新）', () => {
    const {jobs, log} = makeEnv();
    assert.doesNotThrow(() => jobs.finish('nope', 0, {wake: true}));
    assert.equal(log.refresh.length, 0);
    assert.equal(log.exits.length, 0);
});

// ── 停止 ──────────────────────────────────────────────────────────────────

test('stop：设游标 + 回写卡片；被停止走 stopped 且不唤醒', async () => {
    const {jobs, log} = makeEnv();
    const job = makeJob();
    jobs.register('job-1', job);
    const st = await jobs.stop('job-1');
    assert.equal(st.code, -1);
    assert.equal(jobs.cursorOf('job-1'), 42, '停止后后端游标必须落到表里');
    assert.equal(job.message.bg.state, 'stopped');
    assert.equal(log.exits.length, 0);
});

test('stop：后端不支持停止时显式报错（不静默）', async () => {
    const jobs = createAIBgJobs({
        backend: {},
        refreshToolWrap: () => {},
        notifyBackgroundActivity: () => {},
        onExit: () => {},
    });
    await assert.rejects(() => jobs.stop('x'), /不支持停止后台命令/);
});

// ── 对账 ──────────────────────────────────────────────────────────────────

test('reconcile：补上错过的退出事件；不推进输出游标；1 秒内重入不再问后端', async () => {
    const {jobs, log} = makeEnv({status: () => ({state: 'exited', code: 0, cursor: 999})});
    const job = makeJob();
    jobs.register('job-1', job);
    jobs.setCursor('job-1', 7);

    await jobs.reconcile();
    assert.equal(job.message.bg.state, 'exited', '错过的退出事件靠对账收敛');
    assert.equal(job.message.bg.code, 0);
    assert.equal(log.statusCalls[0].cursor, 7, '问后端时带的是 check_command 的游标');
    assert.equal(jobs.cursorOf('job-1'), 7, '对账拿到的 cursor 不落地：读走会吞掉模型端未读输出');

    const before = log.statusCalls.length;
    jobs.register('job-2', makeJob('job-2'));
    await jobs.reconcile();
    assert.equal(log.statusCalls.length, before, '1 秒重入闸门内不再问后端');
});

test('reconcile：notfound 收敛为 stopped（应用重启后作业表已清空）', async () => {
    await sleep(1100); // 跨过模块级 1 秒重入闸门（上一条测试刚用过）
    const {jobs, log} = makeEnv({status: () => ({state: 'notfound'})});
    const job = makeJob();
    jobs.register('job-1', job);
    await jobs.reconcile();
    assert.equal(job.message.bg.state, 'stopped');
    assert.equal(job.message.bg.code, -1);
    assert.equal(log.activity, 1, '状态变了要刷徽标');
});

test('reconcile：后端查询抛错时保持原状（下次打开弹层再试）', async () => {
    await sleep(1100); // 同上：闸门是模块级全局
    const jobs = createAIBgJobs({
        backend: {AICommandStatus: async () => { throw new Error('ipc down'); }},
        refreshToolWrap: () => {},
        notifyBackgroundActivity: () => {},
        onExit: () => {},
    });
    const job = makeJob();
    jobs.register('job-1', job);
    const r = await jobs.reconcile();
    assert.equal(job.message.bg.state, 'running', '查询失败不改状态');
    assert.equal(r.ok, false, '查询失败回报 ok:false 供摘要提示重试');
    assert.equal(r.failed, 1);
});

// ── 查询面 ────────────────────────────────────────────────────────────────

test('snapshot / entries / sessionIds / subscribe：只给数据与订阅，不外泄表', async () => {
    const {jobs} = makeEnv();
    const job = makeJob();
    jobs.register('job-1', job);
    jobs.append(job.session, job.message, 'out', 'hello');
    const snap = jobs.snapshot('job-1');
    assert.equal(snap.jobId, 'job-1');
    assert.equal(snap.command, 'sleep 2');
    assert.equal(snap.state, 'running');
    assert.equal(snap.log, 'hello', '快照优先用实时输出');
    assert.equal(jobs.snapshot('nope'), null);
    assert.equal(jobs.entries().length, 1);
    assert.deepEqual(jobs.sessionIds(), ['s1']);

    const seen = [];
    const off = jobs.subscribe((jobId) => seen.push(jobId));
    jobs.finish('job-1', 0);
    assert.deepEqual(seen, ['job-1'], '结算通知订阅者');
    off();
    jobs.register('job-2', makeJob('job-2'));
    jobs.finish('job-2', 0);
    assert.deepEqual(seen, ['job-1'], '取消订阅后不再收到');
});
