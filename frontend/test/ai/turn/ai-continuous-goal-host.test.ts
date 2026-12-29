// 持续模式运行宿主：只调度本面板激活的版本，结束后退避、提交时写盘。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createContinuousGoalHost} from '../../../src/ai/turn/ai-continuous-goal-host.ts';
import {GOAL_TOOL} from '../../../src/ai/core/ai-continuous-goal.ts';

function world() {
    const timers = new Map<number, {at: number; fn: () => void}>();
    let serial = 0;
    let now = 1_000_000;
    const session: any = {id: 's1', continuousGoal: null};
    const calls: any = {start: [], stopped: [], changed: []};
    let gate: any = null;
    let persisted = true;
    let activeStream: any = null;
    const deps: any = {
        get: (id: string) => id === session.id ? session : null,
        supported: (s: any) => s === session,
        gate: () => gate,
        start: async (s: any, text: string, options: any) => {
            if (options.prepareGoal && !options.prepareGoal(s)) return {ok: false, reason: 'cancelled'};
            calls.start.push({text, options});
            activeStream = {baseRound: (activeStream?.baseRound || 0) + 1, continuousGoalRun: s._continuousGoalRun,
                continuousGoalWake: !!options.app, startedAt: now, goalStop: false, stopped: false};
            return {ok: true};
        },
        persist: async () => persisted,
        mutateIdle: async (s: any, change: () => boolean) => { if (!change()) throw new Error('stale'); },
        stop: (s: any) => calls.stopped.push(s.id),
        canSubmit: (s: any, stream: any) => !stream.finished && !stream.stopped && !!s._continuousGoalRun,
        redact: (_s: any, text: string) => text.slice(0, 20),
        changed: (s: any) => calls.changed.push(s.id),
        clock: {
            now: () => now,
            set: (fn: () => void, ms: number) => { const id = ++serial; timers.set(id, {at: now + ms, fn}); return id; },
            clear: (id: number) => { timers.delete(id); },
        },
    };
    const host = createContinuousGoalHost(deps);
    async function start() { await host.start(session, '修复导入 <tag>', '测试通过\n写入说明'); }
    function end(overrides: any = {}) {
        const stream = activeStream;
        Object.assign(stream, overrides);
        host.afterTurn(session, stream);
    }
    async function advance(ms: number) {
        now += ms;
        const due = [...timers.entries()].filter(([, t]) => t.at <= now).sort((a, b) => a[1].at - b[1].at);
        for (const [id, t] of due) { if (timers.get(id) !== t) continue; timers.delete(id); t.fn(); }
        for (let i = 0; i < 5; i++) await Promise.resolve();
    }
    return {session, calls, timers, host, start, end, advance, setGate: (g: any) => gate = g,
        failPersist: () => persisted = false, stream: () => activeStream, now: () => now};
}

test('开始→未提交→30秒应用消息→短轮退避→提交后不再起轮', async () => {
    const w = world();
    await w.start();
    assert.equal(w.session.continuousGoal.status, 'active');
    assert.equal(w.session._continuousGoalRun, w.session.continuousGoal.id);
    assert.equal(w.calls.start[0].options.app.kind, 'continuous-goal');
    w.end();
    assert.equal(w.timers.size, 1);
    assert.equal([...w.timers.values()][0].at - w.now(), 30_000);

    await w.advance(30_000);
    assert.equal(w.calls.start.length, 2);
    assert.match(w.calls.start[1].text, /尚未提交完成/);
    assert.match(w.calls.start[1].text, /不要直接重复/);
    assert.equal(w.stream().continuousGoalWake, true);
    assert.equal(w.timers.size, 0, '发出请求后等回合终态，不以固定间隔并行起轮');

    w.end();
    assert.equal([...w.timers.values()][0].at - w.now(), 60_000);
    await w.advance(60_000);
    assert.equal(w.calls.start.length, 3);
    const goalId = w.session.continuousGoal.id;
    w.stream().continuousGoalOnlyTool = true;
    const result = await w.host.submit({goalId, summary: '改完并验证', verification: [
        {criterion: '写入说明', evidence: 'README'}, {criterion: '测试通过', evidence: '测试 118 通过'},
    ]}, {session: w.session, stream: w.stream()});
    assert.match(String(result), /目标已完成/);
    assert.equal(w.session.continuousGoal.status, 'completed');
    assert.equal(w.session.continuousGoal.verification[0].criterion, '测试通过');
    assert.equal(w.stream().goalStop, true);
    assert.equal(w.timers.size, 0);
    w.end();
    assert.equal(w.timers.size, 0, '已完成的目标即使再收到终态通知也不续跑');
    await w.advance(300_000);
    assert.equal(w.calls.start.length, 3);
});

test('完成证据不全或写盘失败绝不标完成，失败仍可续跑', async () => {
    const w = world();
    await w.start();
    const stream = w.stream();
    stream.continuousGoalOnlyTool = true;
    const goalId = w.session.continuousGoal.id;
    await assert.rejects(w.host.submit({goalId, summary: '好了', verification: []}, {session: w.session, stream}), /逐条/);
    assert.equal(w.session.continuousGoal.status, 'active');
    assert.equal(stream.goalStop, false);
    w.failPersist();
    await assert.rejects(w.host.submit({goalId, summary: '好了', verification: [
        {criterion: '测试通过', evidence: '绿'}, {criterion: '写入说明', evidence: '写了'},
    ]}, {session: w.session, stream}), /保存失败/);
    assert.notEqual(w.session.continuousGoal.status, 'completed');
    assert.equal(stream.goalStop, true);
    assert.equal(w.timers.size, 0);
});

test('只有当前运行、单独一次工具调用才能提交；重复提交不续跑', async () => {
    const w = world();
    await w.start();
    const stream = w.stream();
    stream.continuousGoalOnlyTool = true;
    const goalId = w.session.continuousGoal.id;
    const payload = {goalId, summary: '好', verification: [{criterion: '测试通过', evidence: 'x'}, {criterion: '写入说明', evidence: 'x'}]};
    await assert.rejects(w.host.submit(payload, {session: w.session, stream: {...stream, continuousGoalOnlyTool: false}}), /单独/);
    // 只允许与当前目标 ID 一致的提交。
    await assert.rejects(w.host.submit({...payload, goalId: 'other'}, {session: w.session, stream}), /本轮/);
    await w.host.submit(payload, {session: w.session, stream});
    assert.match(String(await w.host.submit(payload, {session: w.session, stream})), /已经提交/);
    assert.equal(w.session.continuousGoal.status, 'completed');
});

test('用户停止立即撤销计时器；瞬态错误退避，Retry-After 可延长', async () => {
    const w = world();
    await w.start();
    w.end();
    await w.host.pause(w.session);
    assert.equal(w.session.continuousGoal.status, 'paused');
    assert.equal(w.timers.size, 0);
    assert.deepEqual(w.calls.stopped, ['s1']);
    await w.host.resume(w.session);
    assert.equal(w.timers.size, 0);
    const stream = w.stream();
    stream.goalFailure = {kind: 'transient', retryAfterMs: 120_000};
    w.end({startedAt: w.now() - 1_000});
    assert.equal([...w.timers.values()][0].at - w.now(), 120_000);
    w.host.halt('s1');
    assert.equal(w.timers.size, 0);
    assert.equal(w.session.continuousGoal.status, 'paused');
});

test('不可恢复错误与预算停轮进入阻塞；安全停轮不重启', async () => {
    const w = world();
    await w.start();
    const stream = w.stream();
    stream.assistant = {error: '私密密钥错误的正文超过截断长度'};
    stream.goalFailure = {kind: 'fatal'};
    w.end();
    assert.equal(w.session.continuousGoal.status, 'blocked');
    assert.ok(w.session.continuousGoal.reason.includes('私密密钥'));
    assert.equal(w.timers.size, 0);
    await w.host.resume(w.session);
    w.end({stopped: true, goalFailure: undefined});
    assert.equal(w.session.continuousGoal.status, 'paused');
    assert.equal(w.timers.size, 0);
    await w.host.resume(w.session);
    w.end({budgetPaused: true});
    assert.equal(w.session.continuousGoal.status, 'blocked');
    assert.equal(w.timers.size, 0);
});

test('审批/提问挂起时只记原因，不设空转计时，不自行起轮', async () => {
    const w = world();
    await w.start();
    w.end();
    w.setGate({reason: '等待你的确认或回答。', park: true});
    await w.advance(30_000);
    assert.equal(w.calls.start.length, 1);
    assert.equal(w.timers.size, 0);
    assert.equal(w.host.snapshot(w.session).waiting, '等待你的确认或回答。');
    w.setGate(null);
    w.host.reconcile();
    assert.equal(w.timers.size, 1);
    assert.equal([...w.timers.values()][0].at - w.now(), 30_000);
});

test('旧会话、重启记录与另一窗口的流都不能自行起轮', async () => {
    const w = world();
    const disk: any = {id: 's1', continuousGoal: {id: 'goal-old', title: '老目标', status: 'active', criteria: ['完成']}};
    assert.equal(w.host.snapshot(disk).goal.status, 'paused');
    assert.equal(w.host.snapshot(disk).goal.reason, '此窗口未运行目标；点「继续」恢复。');
    w.host.afterTurn(disk, {baseRound: 9, continuousGoalRun: 'goal-old'});
    assert.equal(w.timers.size, 0);
    assert.equal(w.calls.start.length, 0);
    await w.start();
    const other = {...w.stream(), baseRound: 89, continuousGoalRun: 'other'};
    w.host.afterTurn(w.session, other);
    assert.equal(w.timers.size, 0, '旧版本或其他运行的终态不能安排续跑');
    assert.equal(GOAL_TOOL, 'submit_goal_completion');
});
