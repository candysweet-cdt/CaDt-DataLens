// ai-session-rewind.test.ts —— 会话回退（丢弃某条之后的全部消息）。**安全路径**。
//
// 从 ai-panel.ts 搬出（rewindToMessage，89 行）。这是全仓少数「会真的删掉磁盘
// 历史」的操作，所以这里断言的是顺序与放弃条件，不是文案：
// ① 忙（生成 / 压缩 / 正在准备压缩）一律不执行；
// ② 磁盘模式必须先拿到写权租约；拿不到就放弃，绝不裸改；
// ③ 磁盘日志被别的窗口改过 → 先重读，再按 _mid 重新定位；找不到就放弃（不按旧下标裁）；
// ④ 截断 → 落盘 → 重绘 → finally 释放租约（释放必须在终态写盘之后）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAISessionRewind} from '../../../src/ai/session/ai-session-rewind.ts';

const MID = 'm2';

function makeSession(over = {}) {
    return Object.assign({
        id: 's1',
        _logCreated: true,
        _logStat: {exists: true, size: 100, mtime: 'a'},
        messages: [
            {role: 'user', content: 'q1'},
            {role: 'assistant', content: 'a1', _mid: MID},
            {role: 'assistant', content: 'a2', _mid: 'm3'},
        ],
    }, over);
}

// over 是各用例按需给的部分桩字段（busy / lease / backend / reloadMessages ...），
// 没有统一的形状可标注，这里用 any 承接；用例内的断言仍按原样读字段。
function makeEnv(over: any = {}) {
    const calls = [];
    const session = over.session || makeSession();
    let confirmCb = null;
    let confirmText = '';
    const deps = {
        currentSession: () => session,
        busy: {
            isBusy: () => !!over.busy,
            compactOf: () => (over.compacting ? 'compact-run' : ''),
            compactPreparing: () => (over.compactPreparing ? 's1' : ''),
        },
        flash: (text, isError) => calls.push('flash:' + text + (isError ? '!' : '')),
        askConfirm: (text, cb, cancelLabel, confirmLabel) => {
            confirmText = text;
            confirmCb = cb;
            calls.push('ask:' + cancelLabel + '/' + confirmLabel);
        },
        backend: Object.assign({
            AISessionLeaseAcquire: async () => (over.lease === undefined ? {acquired: true, stat: {exists: true, size: 100, mtime: 'a'}} : over.lease),
        }, over.backend),
        lease: {
            acquire: (id, purpose, owner, wait) => {
                calls.push('acquire:' + id + ':' + purpose + ':' + wait);
                return deps.backend.AISessionLeaseAcquire(id, purpose, owner, wait);
            },
            release: (id) => calls.push('release:' + id),
            releaseNow: (id) => { calls.push('releaseNow:' + id); return Promise.resolve(); },
            ownerLabel: () => 'win-1',
            usesDisk: () => over.usesDisk !== false,
        },
        sameLogStat: (a, b) => JSON.stringify(a) === JSON.stringify(b),
        reloadSession: async (s) => {
            calls.push('reload');
            if (over.reloadFails) return false;
            if (over.reloadMessages) s.messages = over.reloadMessages;
            return true;
        },
        host: {
            persistSessions: () => calls.push('persist'),
            queueLogSave: () => calls.push('queueLogSave'),
            dropRenderWindows: (id) => calls.push('dropWindows:' + id),
            clearQueue: (id) => calls.push('clearQueue:' + id),
            setPendingEdit: (v) => calls.push('pendingEdit:' + (v ? 'x' : 'null')),
        },
        ui: {
            stickBottom: () => calls.push('stickBottom'),
            renderMessages: (force) => calls.push('renderMessages:' + !!force),
            updateContextCount: () => calls.push('ctxCount'),
            updateComposerState: () => calls.push('composerState'),
            updateComposerTakeover: (force) => calls.push('takeover:' + !!force),
            notifySideChatHosts: (id) => calls.push('notifySide:' + id),
            renderSessionList: () => calls.push('renderList'),
        },
    };
    return {
        calls, session, deps,
        api: createAISessionRewind(deps),
        confirm: () => confirmCb(),
        confirmText: () => confirmText,
    };
}

// ---------- 前置条件 ----------

test('生成 / 压缩中：拒绝执行并给出对应文案', () => {
    const gen = makeEnv({busy: true});
    gen.api.rewind(gen.session, 1);
    assert.ok(gen.calls.some((c) => c === 'flash:请先停止当前会话的生成!'));
    assert.ok(!gen.calls.some((c) => c.startsWith('ask:')), '忙的时候连确认框都不弹');

    const compacting = makeEnv({busy: true, compacting: true});
    compacting.api.rewind(compacting.session, 1);
    assert.ok(compacting.calls.some((c) => c === 'flash:该会话正在压缩上下文，请先停止!'));

    const preparing = makeEnv({busy: true, compactPreparing: true});
    preparing.api.rewind(preparing.session, 1);
    assert.ok(preparing.calls.some((c) => c === 'flash:该会话正在压缩上下文，请先停止!'), '正在准备压缩也算忙');
});

test('下标非法 / 不是 assistant / 没有后续消息：都不弹确认框', () => {
    // 显式标注元组类型：否则数组字面量推成 (string|number)[][]，idx 会变成 string|number
    for (const [idx, label] of [[-1, '负下标'], [3, '越界'], [0, '不是 assistant']] as Array<[number, string]>) {
        const env = makeEnv();
        env.api.rewind(env.session, idx);
        assert.deepEqual(env.calls, [], label + ' 时不该有任何副作用');
    }
    const last = makeEnv({session: makeSession({messages: [{role: 'user', content: 'q'}, {role: 'assistant', content: 'a', _mid: MID}]})});
    last.api.rewind(last.session, 1);
    assert.deepEqual(last.calls, [], '最后一条后面没有消息，无从回退');
});

test('确认文案报出将被删除的条数', () => {
    const env = makeEnv();
    env.api.rewind(env.session, 1);
    assert.equal(env.confirmText(), '回退到此轮？之后的 1 条消息将被删除（已归档内容不受影响）。');
    assert.ok(env.calls.includes('ask:回退/回退到该轮'));
});

// ---------- 写权与重读 ----------

test('磁盘模式：先拿写权，拿不到就放弃（不裸改）', () => {
    const busyLease = makeEnv({lease: {acquired: false, busy: true}});
    busyLease.api.rewind(busyLease.session, 1);
    return busyLease.confirm().then(() => {
        assert.ok(busyLease.calls.includes('flash:该会话正在另一窗口运行，暂不能回退!'));
        assert.ok(!busyLease.calls.includes('persist'), '没拿到写权绝不落盘');
        assert.ok(!busyLease.calls.some((c) => c.startsWith('release:')));
    });
});

test('磁盘模式：租约异常也按「无法获取写权」处理', () => {
    const env = makeEnv({backend: {AISessionLeaseAcquire: async () => { throw new Error('boom'); }}});
    env.api.rewind(env.session, 1);
    return env.confirm().then(() => {
        assert.ok(env.calls.includes('flash:无法获取会话写权，回退未执行!'));
    });
});

test('会话已被删除：释放租约并放弃', () => {
    const session = makeSession({_logCreated: true});
    const env = makeEnv({session, lease: {acquired: true, stat: {exists: false}}});
    env.api.rewind(session, 1);
    return env.confirm().then(() => {
        assert.ok(env.calls.includes('flash:该会话已被删除，回退未执行!'));
        assert.ok(env.calls.includes('releaseNow:s1'));
        assert.ok(!env.calls.includes('persist'));
    });
});

test('日志被别的窗口改过：先重读，再按 _mid 重新定位下标', () => {
    // 磁盘上现在多了一条消息，目标 _mid 从 index 1 挪到 index 2
    const reloaded = [
        {role: 'user', content: 'q1'},
        {role: 'assistant', content: 'extra', _mid: 'mx'},
        {role: 'assistant', content: 'a1', _mid: MID},
        {role: 'assistant', content: 'a2', _mid: 'm3'},
    ];
    const env = makeEnv({
        lease: {acquired: true, stat: {exists: true, size: 200, mtime: 'b'}}, // 与 _logStat 不同 → 触发重读
        reloadMessages: reloaded,
    });
    env.api.rewind(env.session, 1);
    return env.confirm().then(() => {
        assert.ok(env.calls.includes('reload'));
        assert.equal(env.session.messages.length, 3, '按 _mid 定位后截断到第 3 条（含）');
        assert.equal(env.session.messages[2]._mid, MID);
        assert.ok(env.calls.includes('release:s1'));
    });
});

test('重读后找不到目标 _mid：判定被其他窗口改写并放弃（不按旧下标裁）', () => {
    const env = makeEnv({
        lease: {acquired: true, stat: {exists: true, size: 200, mtime: 'b'}},
        reloadMessages: [{role: 'user', content: 'q1'}, {role: 'assistant', content: 'other', _mid: 'zz'}],
    });
    env.api.rewind(env.session, 1);
    return env.confirm().then(() => {
        assert.ok(env.calls.includes('flash:会话已被其他窗口改写，回退未执行!'));
        assert.ok(env.calls.includes('releaseNow:s1'));
        assert.ok(!env.calls.includes('persist'), '定位失败绝不落盘');
    });
});

test('重读失败：释放租约并放弃', () => {
    const env = makeEnv({lease: {acquired: true, stat: {exists: true, size: 200, mtime: 'b'}}, reloadFails: true});
    env.api.rewind(env.session, 1);
    return env.confirm().then(() => {
        assert.ok(env.calls.includes('flash:会话重读失败，回退未执行!'));
        assert.ok(env.calls.includes('releaseNow:s1'));
    });
});

// ---------- 执行 ----------

test('执行顺序：截断 → 清队列 → 落盘 → 重绘 → 释放租约', () => {
    const env = makeEnv();
    env.api.rewind(env.session, 1);
    return env.confirm().then(() => {
        assert.equal(env.session.messages.length, 2, '截断到 index 1（含）');
        const at = (name) => env.calls.findIndex((c) => c === name || c.startsWith(name));
        assert.ok(at('acquire:') < at('persist'), '先拿写权再落盘');
        assert.ok(at('persist') < at('release:'), '终态写盘完成后才释放租约');
        assert.ok(at('dropWindows') >= 0 && at('clearQueue') >= 0);
        assert.ok(at('stickBottom') >= 0, '当前会话回退后要贴底重画');
        assert.ok(at('renderMessages:true') >= 0, '强制重画');
        assert.ok(at('renderList') >= 0);
        assert.ok(env.calls.some((c) => c === 'flash:已回退到该轮，删除 1 条消息'));
    });
});

test('非当前会话被回退：只通知支线宿主重绘，不动面板', () => {
    const other = makeSession({id: 's2'});
    const env = makeEnv({session: other});
    env.deps.currentSession = () => ({id: 's1'});
    env.api.rewind(other, 1);
    return env.confirm().then(() => {
        assert.ok(!env.calls.includes('stickBottom'), '不是当前会话，不碰面板滚位');
        assert.ok(!env.calls.some((c) => c.startsWith('renderMessages')));
        assert.ok(env.calls.includes('notifySide:s2'), '支线标签页里的会话仍要重绘');
        assert.ok(env.calls.includes('renderList'));
    });
});

test('非磁盘模式（legacy）：不碰租约也能回退', () => {
    const env = makeEnv({usesDisk: false});
    env.api.rewind(env.session, 1);
    return env.confirm().then(() => {
        assert.ok(!env.calls.some((c) => c.startsWith('acquire:')));
        assert.ok(!env.calls.some((c) => c.startsWith('release:')));
        assert.ok(env.calls.includes('persist'));
        assert.equal(env.session.messages.length, 2);
    });
});

test('没有会话时不执行', () => {
    const env = makeEnv();
    env.deps.currentSession = () => null;
    env.api.rewind(null, 1);
    assert.deepEqual(env.calls, []);
});
