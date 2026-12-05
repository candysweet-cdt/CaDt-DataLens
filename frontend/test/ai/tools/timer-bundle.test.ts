// timer-bundle.test.ts —— 计时器 / 定时任务工具族的行为测试。
//
// 现有覆盖只有 3 个文件的源码切片（`assert.match(bundle, /timerMod.snapshot/)`），
// 那只能证明「代码还在」。本文件测行为，重点在两条容易写错却不会报错的语义：
//   ① **抑制器是跨节共享状态**：工具侧写、事件侧读。写错一次就是「停止后收到两条通知」
//      或「该通知的没通知」，两种情况都不报错。
//   ② **stop_timer 的会话边界**：只能停本会话树的。写漏这一条，一个会话就能掐掉
//      另一个会话的计时器，并且把对方应得的停止通知一起抑制掉。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createCountupStopSuppressor, createTimerToolHandlers} from '../../../src/ai/tools/bundles/timer-bundle.ts';

/** 造一套宿主：记录调用，便于断言「调了没调」。 */
function makeDeps(over = {}) {
    // 调用记录表按需加键（suppressorUsed 等）→ 放宽
    const calls: any = {stop: [], start: [], snapshot: [], flash: [], render: [], schedule: []};
    const deps = {
        backend: {
            AIScheduleCreate: async (payload) => {
                calls.schedule.push(payload);
                return {id: 'sch-1', name: payload.name, kind: payload.kind, scope: payload.scope,
                    sessionId: payload.sessionId, runCount: 0};
            },
            AIScheduleList: async () => [],
            AIScheduleDelete: async (id) => { calls.schedule.push({deleted: id}); },
            AIScheduleToggle: async (id, on) => ({id, name: 'S', enabled: on}),
        },
        timer: {
            snapshot: (ids) => { calls.snapshot.push(ids); return []; },
            start: async (mode, seconds, label, ownerId) => {
                calls.start.push({mode, seconds, label, ownerId});
                return {id: 't-1', label, mode, startMs: 1000, endMs: 1000 + seconds * 1000};
            },
            stop: async (id) => {
                calls.stop.push(id);
                return {id, label: 'L', mode: 'countdown', startMs: Date.now(), marks: []};
            },
        },
        session: {
            current: () => ({id: 'viewer'}),
            titleById: (id) => 'T-' + id,
        },
        ui: {
            flash: (m, e) => { calls.flash.push([m, e]); },
            renderSchedules: () => { calls.render.push(1); },
        },
        stopSuppressor: createCountupStopSuppressor(),
        ...over,
    };
    return {deps, calls, h: createTimerToolHandlers(deps)};
}

// ---------- 抑制器：跨节共享状态的语义 ----------

test('抑制器：suppress 后 consume 返回 false（AI 已经报过，事件侧不要再通知）', () => {
    const s = createCountupStopSuppressor();
    s.suppress('t1');
    assert.equal(s.consume('t1'), false);
});

test('抑制器：未登记时 consume 返回 true（这条停止要通知）', () => {
    assert.equal(createCountupStopSuppressor().consume('t1'), true);
});

test('抑制器：consume 是**消费**语义，同一个 id 第二次要通知', () => {
    const s = createCountupStopSuppressor();
    s.suppress('t1');
    assert.equal(s.consume('t1'), false, '第一次消费掉');
    assert.equal(s.consume('t1'), true, '已经消费过，事件不会再来第二次；再来就该通知');
});

test('抑制器：release 回收标记（停止失败时事件不会来，标记必须撤）', () => {
    const s = createCountupStopSuppressor();
    s.suppress('t1');
    s.release('t1');
    assert.equal(s.consume('t1'), true, '撤掉后应通知——否则这条停止永远等不到通知');
});

test('抑制器：空 id 一律不登记，consume 空 id 恒 true', () => {
    const s = createCountupStopSuppressor();
    s.suppress('');
    s.release('');
    assert.equal(s.consume(''), true);
});

test('抑制器：两个实例互不干扰（防止误做成模块级单例）', () => {
    const a = createCountupStopSuppressor();
    const b = createCountupStopSuppressor();
    a.suppress('t1');
    assert.equal(b.consume('t1'), true, 'B 不该看见 A 的登记——它们代表不同宿主的会话集合');
});

// ---------- timer_list ----------

test('timer_list：空列表给明确文案，而不是空串', async () => {
    const {h} = makeDeps();
    const text = await h.timer_list({}, {session: {id: 's1'}});
    assert.match(text, /没有运行中的计时器/);
    assert.match(text, /不跨应用重启/, '要说明重启即消失，否则模型会以为能长期依赖');
});

test('timer_list：只列本会话树（snapshot 收到的是本会话的树 id）', async () => {
    const {deps, calls} = makeDeps();
    const h = createTimerToolHandlers(deps);
    await h.timer_list({}, {session: {id: 's1'}});
    assert.equal(calls.snapshot.length, 1, '按会话树取，不是取全表');
});

test('timer_list：正计时显示已计与自动停止时刻，倒计时显示剩余', async () => {
    const {deps} = makeDeps({
        timer: {
            snapshot: () => [
                {id: 'a', mode: 'countup', label: '甲', elapsedMs: 65000, autoStopMs: Date.now() + 60000},
                {id: 'b', mode: 'countdown', label: '乙', remainingMs: 30000},
            ],
        },
    });
    const text = await createTimerToolHandlers(deps).timer_list({}, {session: {}});
    assert.match(text, /\[a\] 正计时「甲」：已计 1 分 5 秒/);
    assert.match(text, /\[b\] 倒计时「乙」：剩余 30 秒/);
});

// ---------- start_timer ----------

test('start_timer：label 为空直接抛错', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.start_timer({label: '  ', seconds: 10}, {session: {}}), /不能为空/);
});

test('start_timer：倒计时秒数 < 1 直接抛错', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.start_timer({label: 'x', mode: 'countdown', seconds: 0}, {session: {}}), /大于 0/);
});

test('start_timer：归属取**发起调用的会话**，不是当前查看的会话', async () => {
    const {deps, calls} = makeDeps();
    await createTimerToolHandlers(deps).start_timer({label: 'x', seconds: 60}, {session: {id: 'caller'}});
    assert.equal(calls.start[0].ownerId, 'caller',
        '后台会话建的计时器要到点唤醒它自己，不能绑到用户正看着的会话上');
});

test('start_timer：ctx 没有会话时回落到当前会话', async () => {
    const {deps, calls} = makeDeps();
    await createTimerToolHandlers(deps).start_timer({label: 'x', seconds: 60}, {});
    assert.equal(calls.start[0].ownerId, 'viewer');
});

test('start_timer：返回值必须带 id（多计时器并存时 stop_timer 按 id 停）', async () => {
    const {h} = makeDeps();
    const text = await h.start_timer({label: 'x', seconds: 60}, {session: {}});
    assert.match(text, /\[id: t-1\]/);
});

// ---------- stop_timer（会话边界是重点）----------

test('stop_timer：没有 id 且没有运行中的计时器 → 抛错', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.stop_timer({}, {session: {}}), /没有运行中/);
});

test('stop_timer：有多个计时器却没给 id → 抛错并提示去取 id', async () => {
    const {deps} = makeDeps({timer: {snapshot: () => [{id: 'a'}, {id: 'b'}], stop: async () => ({})}});
    await assert.rejects(() => createTimerToolHandlers(deps).stop_timer({}, {session: {}}), /请指定 id/);
});

test('stop_timer：**别的会话的 id 一律拒绝，且不真的去停**', async () => {
    const {deps, calls} = makeDeps();
    const h = createTimerToolHandlers(deps);
    // snapshot 返回空 = 本会话树没有这个 id
    const text = await h.stop_timer({id: 'other-session-timer'}, {session: {id: 'mine'}});
    assert.match(text, /不属于当前会话/);
    assert.deepEqual(calls.stop, [], '不能掐掉别人的计时器');
    assert.equal(calls.suppressorUsed, undefined);
});

test('stop_timer：成功停止后抑制标记留下（事件晚于 await 到达，由事件侧消费）', async () => {
    const s = createCountupStopSuppressor();
    const {deps} = makeDeps({
        stopSuppressor: s,
        timer: {snapshot: () => [{id: 't1'}], stop: async () => ({id: 't1', label: 'L', mode: 'countdown', startMs: Date.now()})},
    });
    await createTimerToolHandlers(deps).stop_timer({id: 't1'}, {session: {}});
    assert.equal(s.consume('t1'), false, '停止成功后事件侧应当被抑制');
});

test('stop_timer：停止抛错时回收抑制标记（事件不会来，不能留着永久抑制）', async () => {
    const s = createCountupStopSuppressor();
    const {deps} = makeDeps({
        stopSuppressor: s,
        timer: {snapshot: () => [{id: 't1'}], stop: async () => { throw new Error('boom'); }},
    });
    await assert.rejects(() => createTimerToolHandlers(deps).stop_timer({id: 't1'}, {session: {}}), /boom/);
    assert.equal(s.consume('t1'), true, '没停成还留着标记 = 这条计时器永远收不到停止通知');
});

// ---------- 定时任务 ----------

test('schedule_create：缺后端绑定 → 抛错并说明版本不支持', async () => {
    const {deps} = makeDeps({backend: {}});
    await assert.rejects(() => createTimerToolHandlers(deps).schedule_create({name: 'x'}, {}), /不支持定时任务/);
});

test('schedule_create：默认绑定**发起调用的会话**', async () => {
    const {deps, calls} = makeDeps();
    await createTimerToolHandlers(deps).schedule_create({name: 'x', prompt: 'p'}, {session: {id: 'caller'}});
    assert.equal(calls.schedule[0].sessionId, 'caller');
});

test('schedule_create：newSession=true 时不绑定会话', async () => {
    const {deps, calls} = makeDeps();
    await createTimerToolHandlers(deps).schedule_create({name: 'x', prompt: 'p', newSession: true}, {session: {id: 'caller'}});
    assert.equal(calls.schedule[0].sessionId, '');
});

test('schedule_create：edit / full 档必须给出风险提醒', async () => {
    const {deps} = makeDeps();
    const h = createTimerToolHandlers(deps);

    const editText = await h.schedule_create({name: 'x', prompt: 'p', scope: 'edit'}, {session: {}});
    assert.match(editText, /挂起/, 'edit 档无人处理写审批会一直挂起，必须说清');

    const fullText = await h.schedule_create({name: 'x', prompt: 'p', scope: 'full'}, {session: {}});
    assert.match(fullText, /完全权限/);
    assert.match(fullText, /不进审批/);
});

test('schedule_delete / schedule_toggle：空 id 抛错', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.schedule_delete({id: '  '}, {}), /id 不能为空/);
    await assert.rejects(() => h.schedule_toggle({id: ''}, {}), /id 不能为空/);
});

test('schedule_list：空列表给出可操作提示，而不是空串', async () => {
    const {h} = makeDeps();
    const text = await h.schedule_list({}, {});
    assert.match(text, /当前没有定时任务/);
    assert.match(text, /schedule_create/, '空态要指向创建入口');
});
