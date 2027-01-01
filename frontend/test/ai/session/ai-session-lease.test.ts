// ai-session-lease.test.ts —— 多实例回合租约的**行为**测试（不是源码切片）。
//
// 为什么单独补：这个模块是 AP-16a 从 ai-panel.ts 搬出来的（141 行）。搬家前它的
// 行为只被 ai-agent-notices 的源码切片断言覆盖——那些断言验证「重试与分区守卫的代码还在」，
// **不验证行为对不对**。搬完模块后可以直接 import 测，这是搬迁真正能拿到的收益。
//
// 覆盖的是三条最容易在搬迁中悄悄改坏的性质：
// ① 写盘失败时**保持租约**并按 3 秒退避重排（不是放弃、也不是忙等）
// ② 同一会话的释放循环只跑一个，每次调用对应一次持有计数的释放
// ③ 收尾回调逐个隔离：一个抛错不影响其他回调，也不影响 flushAgentNotices
//
// 计时器用 node:test 的 mock timers；Promise 链用 tick() 手工推进（两者互不影响）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createSessionLease} from '../../../src/ai/session/ai-session-lease.ts';

/** 推进 Promise 微任务链（mock 掉的 setTimeout 不在此列）。 */
async function tick(rounds = 12) {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

// 依赖倒置后 deps 是嵌套端口（sessions.store / sessions.byId / sessions.flushNotices / ui.note）。
// 测试的 overrides 仍按搬家前的平铺键书写，这里统一翻译，避免逐处改调用点。
// sessionStore → sessions.store（整组替换），其余三个是函数槽。
const FLAT_TO_NESTED = {
    sessionStore: ['sessions', 'store'],
    sessionById: ['sessions', 'byId'],
    flushAgentNotices: ['sessions', 'flushNotices'],
    showNote: ['ui', 'note'],
};
function makeDeps(overrides = {}) {
    const calls = {release: [], persist: [], note: [], cleared: [], flush: []};
    const deps = {
        backend: {
            AISessionLeaseRelease: async (id) => { calls.release.push(id); },
        },
        sessions: {
            store: {
                whenIdle: async () => ({ok: true}),
                persistSession: async (session) => { calls.persist.push(session.id); },
            },
            byId: (id) => ({id}),
            flushNotices: (id) => { calls.flush.push(id); },
        },
        ui: {
            note: (id, text) => { calls.note.push({id, text}); },
            clearNote: id => { calls.cleared.push(id); },
        },
    };
    for (const [flat, [group, slot]] of Object.entries(FLAT_TO_NESTED)) {
        if (flat in overrides) {
            if (slot === 'store') deps.sessions.store = overrides[flat];
            else deps[group][slot] = overrides[flat];
            delete overrides[flat];
        }
    }
    Object.assign(deps, overrides);
    return {deps, calls};
}

test('releaseTurnLease：落盘空闲后释放租约，回调与通知投递各一次', async () => {
    const {deps, calls} = makeDeps();
    const lease = createSessionLease(deps);
    let released = 0;

    lease.releaseTurnLease('s1', () => { released += 1; });
    await tick();

    assert.deepEqual(calls.release, ['s1'], '释放走后端绑定');
    assert.equal(released, 1, '回调执行一次');
    assert.deepEqual(calls.flush, ['s1'], '收尾顺手冲刷挂起的代理通知');
    assert.deepEqual(calls.note, [], '正常路径不提示');
});

test('releaseTurnLease：后端没有租约绑定时直接放行回调（不卡调用方）', () => {
    const {deps} = makeDeps({backend: {}});
    const lease = createSessionLease(deps);
    let released = 0;

    lease.releaseTurnLease('s1', () => { released += 1; });

    assert.equal(released, 1, '缺绑定是同步放行，不排进重试循环');
});

test('releaseTurnLease：会话已被删除（session-gone）时直接释放，不刷保存失败提示', async () => {
    const {deps, calls} = makeDeps({
        sessionStore: {whenIdle: async () => ({ok: false, error: 'session-gone: no such session'}), persistSession: async () => {}},
    });
    const lease = createSessionLease(deps);

    lease.releaseTurnLease('s1');
    await tick();

    assert.deepEqual(calls.release, ['s1'], '会话没了就别再等了，直接放租约');
    assert.deepEqual(calls.persist, [], '不尝试续命落盘');
    assert.deepEqual(calls.note, [], '这不是「保存失败」，不该打扰用户');
});

test('releaseTurnLease：落盘失败时保持租约、3 秒后重试，提示只出一次', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let attempts = 0;
    const {deps, calls} = makeDeps({
        sessionStore: {
            whenIdle: async () => { attempts += 1; return {ok: false, error: 'write-failed'}; },
            persistSession: async (session) => { calls.persist.push(session.id); },
        },
    });
    const lease = createSessionLease(deps);

    lease.releaseTurnLease('s1');
    await tick();

    assert.equal(attempts, 1, '第一次尝试失败');
    assert.deepEqual(calls.release, [], '租约仍被持有——宁可暂时不可写，也不交接半成品');
    assert.deepEqual(calls.persist, ['s1'], '失败时先尽力重存一次会话');
    assert.equal(calls.note.length, 1, '提示一次');
    assert.equal(calls.note[0].id, 's1', '携带保存失败的会话');

    // 3 秒退避后重排；第二次仍失败，但不重复提示
    t.mock.timers.tick(3000);
    await tick();
    assert.equal(attempts, 2, '按 3 秒退避重试');
    assert.equal(calls.note.length, 1, '同一段失败不刷屏');
});

test('releaseTurnLease：重试若干次后落盘恢复，正常释放并清掉提示状态', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let attempts = 0;
    const {deps, calls} = makeDeps({
        sessionStore: {
            whenIdle: async () => {
                attempts += 1;
                return attempts < 3 ? {ok: false, error: 'busy'} : {ok: true};
            },
            persistSession: async () => {},
        },
    });
    const lease = createSessionLease(deps);
    let released = 0;

    lease.releaseTurnLease('s1', () => { released += 1; });
    await tick();

    t.mock.timers.tick(3000);
    await tick();
    t.mock.timers.tick(3000);
    await tick();

    assert.equal(attempts, 3, '第三次落盘空闲');
    assert.deepEqual(calls.cleared,['s1'],'重试成功后撤下该会话提示');
    assert.deepEqual(calls.release, ['s1'], '终于释放');
    assert.equal(released, 1, '回调执行');
});

test('releaseTurnLease：上一轮释放未返回时，下一轮的持有仍会单独释放', async () => {
    let unblockFirst: () => void;
    const firstRelease = new Promise<void>((resolve) => { unblockFirst = resolve; });
    const {deps, calls} = makeDeps();
    let attempts = 0;
    let holdings = 2;
    deps.backend.AISessionLeaseRelease = async (id) => {
        calls.release.push(id);
        if (++attempts === 1) await firstRelease;
        holdings--;
    };
    const lease = createSessionLease(deps);
    const order = [];

    lease.releaseTurnLease('s1', () => { order.push('a'); });
    await tick();
    assert.deepEqual(calls.release, ['s1']);
    lease.releaseTurnLease('s1', () => { order.push('b'); });
    await tick();
    assert.deepEqual(calls.release, ['s1'], '同一会话的后端释放串行执行');
    assert.deepEqual(order, []);

    unblockFirst();
    await tick(24);
    assert.deepEqual(calls.release, ['s1', 's1']);
    assert.equal(holdings, 0, '两次 acquire 对应两次 release');
    assert.deepEqual(order, ['a', 'b'], '全部释放后回调按登记顺序执行');
    assert.deepEqual(calls.flush, ['s1']);
});

test('收尾回调逐个隔离：一个抛错不影响其他回调与通知投递', async () => {
    const {deps, calls} = makeDeps();
    const lease = createSessionLease(deps);
    let second = 0;

    lease.releaseTurnLease('s1', () => { throw new Error('回调炸了'); });
    lease.releaseTurnLease('s1', () => { second += 1; });
    await tick();

    assert.equal(second, 1, '后面的回调照常执行');
    assert.deepEqual(calls.flush, ['s1'], '通知投递不受回调异常影响');
});

test('flushAgentNotices 抛错不拦租约收尾：回调仍执行、状态仍清空', async () => {
    const {deps, calls} = makeDeps({
        flushAgentNotices: () => { throw new Error('投递失败'); },
    });
    const lease = createSessionLease(deps);
    let released = 0;

    lease.releaseTurnLease('s1', () => { released += 1; });
    await tick();

    assert.equal(released, 1, '投递是尽力而为，不拦收尾');
    // 状态已清：再调一次能重新起一轮（不是卡在上一个 state 的 running 里）
    await lease.releaseLeaseNow('s1');
    assert.deepEqual(calls.release, ['s1', 's1'], '第二轮能重新释放 = state 已清干净');
});

test('releaseLeaseNow：瞬时失败快速重试，恢复后 resolve(true)', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let calls2 = 0;
    const {deps} = makeDeps({
        backend: {
            AISessionLeaseRelease: async () => {
                calls2 += 1;
                if (calls2 < 3) throw new Error('transient');
            },
        },
    });
    const lease = createSessionLease(deps);

    let settled = null;
    lease.releaseLeaseNow('s1').then((value) => { settled = value; });
    await tick();
    assert.equal(settled, null, '前两次失败时还没 settle');

    t.mock.timers.tick(200);
    await tick();
    t.mock.timers.tick(200);
    await tick();

    assert.equal(settled, true, '重试成功后 resolve(true)');
    assert.equal(calls2, 3, '一共试了三次');
});

test('releaseLeaseNow：一直失败时转统一重试器，调用方等真正的释放才 resolve', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    let releaseCalls = 0;
    let idleCalls = 0;
    const {deps} = makeDeps({
        backend: {
            AISessionLeaseRelease: async () => {
                releaseCalls += 1;
                // 前 4 次（快速重试）全失败；转统一重试器后的那次才算数
                if (releaseCalls <= 4) throw new Error('still broken');
            },
        },
        sessionStore: {
            // 统一重试器第一次也等不到空闲：这样才看得出「没提前 resolve」
            whenIdle: async () => {
                idleCalls += 1;
                return idleCalls < 2 ? {ok: false, error: 'busy'} : {ok: true};
            },
            persistSession: async () => {},
        },
    });
    const lease = createSessionLease(deps);

    let settled = null;
    lease.releaseLeaseNow('s1').then((value) => { settled = value; });
    for (let i = 0; i < 3; i += 1) {
        t.mock.timers.tick(200);
        await tick();
    }
    assert.equal(settled, null, '快速重试期间不能提前 settle —— 调用方必须等真正释放');

    // 第 4 次快速重试失败 → 转统一重试器 → 它第一次等不到空闲 → 3 秒退避
    t.mock.timers.tick(200);
    await tick();
    assert.equal(settled, null, '转统一重试器后仍要为「没释放」继续等，不能 resolve(false)');
    assert.equal(idleCalls, 1, '统一重试器已经接手');

    t.mock.timers.tick(3000);
    await tick();
    assert.equal(settled, true, '真正释放后才 resolve(true)');
    assert.equal(releaseCalls, 5, '4 次快速重试 + 1 次统一重试');
});

test('releaseLeaseNow：空 sessionId 或没有后端绑定时立刻 resolve(true)', async () => {
    const {deps, calls} = makeDeps();
    const lease = createSessionLease(deps);

    assert.equal(await lease.releaseLeaseNow(''), true);
    assert.equal(await lease.releaseLeaseNow(null), true);
    assert.deepEqual(calls.release, [], '空 id 不打后端');

    const noBinding = createSessionLease(makeDeps({backend: {}}).deps);
    assert.equal(await noBinding.releaseLeaseNow('s1'), true, '缺绑定视为已释放');
});

test('两个会话的释放互不干扰（按 sessionId 分区）', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const idle = new Map([['s1', {ok: false, error: 'busy'}], ['s2', {ok: true}]]);
    const {deps, calls} = makeDeps({
        sessionStore: {
            whenIdle: async (id) => idle.get(id) || {ok: true},
            persistSession: async () => {},
        },
    });
    const lease = createSessionLease(deps);

    lease.releaseTurnLease('s1');
    lease.releaseTurnLease('s2');
    await tick();

    assert.deepEqual(calls.release, ['s2'], 's1 卡在重试不影响 s2 释放');
    assert.equal(calls.note.length, 1, '只有 s1 报保存失败');
    assert.equal(calls.note[0].id,'s1');
    assert.deepEqual(calls.cleared,[]);
    assert.match(calls.note[0].text, /会话保存失败/);
});
