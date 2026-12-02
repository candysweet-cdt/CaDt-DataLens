// ai-compact-flow.test.mjs：压缩生命周期的行为测试（S7 迁出后新家）。
//
// 锁的是三条不变量，都是搬迁前写在注释里、靠人读代码守着的：
//   ① 门禁顺序：流 → 已有压缩 → 配置 → 重读中 → 归档 → 消息数 → 版本，先命的先返回 false；
//   ② 准备闸是「全局单例 + 按会话归属」：同一时刻只许一个准备中的压缩，别的会话也要等；
//   ③ 收尾只有一个出口 settleCompact：成功 / 空摘要 / 请求失败都要释放租约、恢复队列。
// 这些原先只能靠 4.5 万行面板里的源码切片间接断言，迁出后可以直接喂 deps 看行为。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAICompactFlow, compactPreparationSessionId, compactStartingOf} from '../../../src/ai/session/ai-compact-flow.ts';
import {compactRun, setCompactRun} from '../../../src/ai/session/ai-compact-run.ts';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function makeSession(id = 's1', count = 8) {
    return {
        id, title: '会话 ' + id,
        messages: Array.from({length: count}, (_, i) => ({role: i % 2 ? 'assistant' : 'user', content: 'm' + i})),
    };
}

function makeFlow(session, overrides = {}) {
    const calls = {
        notes: [], flashes: [], desktops: [], sent: [], archives: [], flushed: [],
        flushedNotices: [], released: [], leaseReleased: [], persisted: 0,
    };
    const sessions = new Map([[session.id, session]]);
    const deps = {
        getConfig: () => ({retryMax: 2}),
        backend: {
            AISendChat: (id, cfg, messages, extra, retry) => {
                calls.sent.push({id, cfg, messages, extra, retry});
                return Promise.resolve({});
            },
            AIStop: (id) => calls.stopped = id,
        },
        sessionStore: {
            whenIdle: () => Promise.resolve({ok: true}),
            persistSession: () => Promise.resolve(),
            archiveSession: (s, cutoff, summary) => calls.archives.push({sessionId: s.id, cutoff, summary}),
            sameLogStat: () => true,
            reloadSession: () => Promise.resolve(true),
        },
        compactSystemPrompt: 'SYS-PROMPT',
        showNote: (text, isError) => calls.notes.push({text, isError: !!isError}),
        flash: (text, isError) => calls.flashes.push({text, isError: !!isError}),
        notifyDesktop: (opts) => calls.desktops.push(opts),
        currentSession: () => session,
        streamOf: () => null,
        sessionById: (id) => sessions.get(id) || null,
        profileOf: () => ({name: 'profile-x'}),
        entryOf: () => ({model: 'model-x'}),
        contextWindowOf: () => 128000,
        configForProfile: () => ({profile: 'cfg'}),
        estimateCurrentTokens: () => ({tokens: 64000}),
        estimateMessageTokens: () => 10,
        lastUserIndex: () => 0,
        regenerateLast: () => calls.regenerated = true,
        aiTextOf: (v) => String(v || ''),
        sessionUseDisk: () => false,
        isOpen: () => true,
        renderMessages: () => {},
        setStreamingUI: () => {},
        updateSendState: () => {},
        updateContextCount: () => {},
        updateComposerTakeover: () => {},
        persistSessions: () => { calls.persisted += 1; },
        queueLogSave: () => {},
        notifySideChatHosts: () => {},
        releaseLeaseNow: () => { calls.leaseReleased.push('now'); return Promise.resolve(true); },
        releaseTurnLease: (id, onReleased) => { calls.released.push(id); if (onReleased) onReleased(); },
        whenSessionLeaseFree: (id, fn) => { fn(); },
        leaseOwnerLabel: () => 'test-owner',
        flushMessageQueue: (id) => calls.flushed.push(id),
        flushAgentNotices: (id) => calls.flushedNotices.push(id),
        flushAllAgentNotices: (opts) => calls.flushedNotices.push('all:' + (opts && opts.excludeId)),
        pushArchivedMessages: (s, moved) => calls.archivedMoved = moved.length,
        outputReserveOf: () => 0,
        ...overrides,
    };
    return {flow: createAICompactFlow(deps), deps, calls, session, sessions};
}

/** 每个用例前清空模块级单例（准备闸与独占槽都在模块作用域）。 */
function resetModuleState() {
    setCompactRun(null);
    assert.equal(compactPreparationSessionId(), '', '上个用例漏了收尾：准备闸还挂着 ' + compactPreparationSessionId());
}

test('门禁：没有会话 / 没有配置 → false + 提示', () => {
    resetModuleState();
    const {flow, calls} = makeFlow(makeSession(), {
        currentSession: () => null,
        profileOf: () => null,
    });
    assert.equal(flow.startCompact(), false);
    assert.match(calls.notes[0].text, /请先配置 AI 并创建会话/);
    assert.equal(compactPreparationSessionId(), '', '门禁拦下时不能占住准备闸');
});

test('门禁：目标会话在生成 → 拒绝；换成别的会话在生成 → 放行', async () => {
    resetModuleState();
    const s1 = makeSession('s1');
    const blocked = makeFlow(s1, {streamOf: (id) => (id === 's1' ? {id: 'stream-1'} : null)});
    assert.equal(blocked.flow.startCompact({session: s1}), false);
    assert.match(blocked.calls.notes[0].text, /请先停止当前生成/);

    const other = makeFlow(s1, {streamOf: (id) => (id === 's2' ? {id: 'stream-2'} : null)});
    assert.equal(other.flow.startCompact({session: s1}), true, '别的会话在生成不拦本会话压缩');
    await tick();
    other.flow.finishCompact({});
});

test('门禁：消息太少（≤6 条）→ 拒绝，且不占闸不发请求', async () => {
    resetModuleState();
    const {flow, calls} = makeFlow(makeSession('s1', 6));
    assert.equal(flow.startCompact(), false);
    assert.match(calls.notes[0].text, /消息太少/);
    await tick();
    assert.equal(calls.sent.length, 0);
    assert.equal(compactPreparationSessionId(), '');
});

test('门禁：后端不支持压缩 → 拒绝', () => {
    resetModuleState();
    const {flow, calls} = makeFlow(makeSession(), {backend: {}});
    assert.equal(flow.startCompact(), false);
    assert.match(calls.notes[0].text, /当前版本不支持压缩/);
});

test('准备闸：同一时刻只许一个压缩准备（跨会话也拦），取消后按会话放开', async () => {
    resetModuleState();
    const s1 = makeSession('s1');
    const s2 = makeSession('s2');
    const {flow, calls, sessions} = makeFlow(s1);
    sessions.set('s2', s2);

    assert.equal(flow.startCompact({session: s1}), true);
    assert.equal(compactPreparationSessionId(), 's1');
    assert.equal(compactStartingOf('s1'), true);
    assert.equal(compactStartingOf('s2'), false);

    // 准备阶段（异步拿写盘锁之前）第二个压缩必须被挡：全局单例，不是按会话
    assert.equal(flow.startCompact({session: s2}), false);
    assert.match(calls.notes.at(-1).text, /正在准备压缩/);

    // 取消：闸按会话释放，队列与信箱恢复（abort 收尾是 promise，等一拍）
    assert.equal(flow.cancelCompactPreparation('s1'), true);
    assert.equal(compactPreparationSessionId(), '');
    await tick();
    assert.deepEqual(calls.flushed, ['s1'], '取消准备必须冲队列');
    assert.equal(flow.cancelCompactPreparation('s1'), false, '重复取消返回 false');

    await tick();
    assert.equal(calls.sent.length, 0, '取消后迟到的 begin 不能再发请求');
});

test('成功路径：请求参数、独占槽登记、准备闸交接', async () => {
    resetModuleState();
    const {flow, calls} = makeFlow(makeSession('s1'));
    assert.equal(flow.startCompact({byAI: true, instruction: '保住补丁库'}), true);
    await tick();

    assert.equal(calls.sent.length, 1);
    const sent = calls.sent[0];
    assert.equal(sent.retry, 2, 'retryMax 从 config 现读');
    assert.deepEqual(sent.extra, []);
    assert.equal(sent.messages[0].content, 'SYS-PROMPT');
    assert.match(sent.messages[1].content, /保住补丁库/, '焦点指令必须进转录请求');

    const run = compactRun();
    assert.ok(run, '请求发出后独占槽必须挂上');
    assert.equal(run.kind, 'compact');
    assert.equal(run.sessionId, 's1');
    assert.equal(run.trigger.kind, 'ai', 'byAI 要留痕成 ai，与 auto/manual 区分');
    assert.equal(run.trigger.profileName, 'profile-x');
    assert.equal(compactPreparationSessionId(), '', '租约已转交独占槽，准备闸必须让开');

    flow.finishCompact({});
});

test('收尾：空摘要 → 报错 + 释放租约 + 清槽', async () => {
    resetModuleState();
    const {flow, calls} = makeFlow(makeSession('s1'));
    flow.startCompact();
    await tick();

    compactRun().buffer = '   ';
    flow.finishCompact({});
    assert.match(calls.notes.at(-1).text, /模型没有返回摘要/);
    assert.deepEqual(calls.released, ['s1'], '空摘要也必须走 settleCompact 释放租约');
    assert.equal(compactRun(), null);
    assert.equal(compactStartingOf('s1'), false);
});

test('收尾：正常摘要 → 归档 + 裁剪 + 落盘 + 释放租约', async () => {
    resetModuleState();
    const session = makeSession('s1', 12);
    // 走磁盘路径才归档；backend 没有 AISessionLeaseAcquire 时 startLease 直接 begin
    // 每条消息按 5k token 估，12 条才够把 20480 的保留预算顶破（否则 cutoff = 0，什么都不裁）
    const {flow, calls} = makeFlow(session, {sessionUseDisk: () => true, estimateMessageTokens: () => 5000});
    flow.startCompact();
    await tick();

    compactRun().buffer = '这是摘要';
    flow.finishCompact({});

    assert.equal(calls.archives.length, 1, '磁盘归档只走一次');
    assert.ok(calls.archives[0].cutoff > 0, '预算被顶破时必须真的裁掉一段');
    assert.ok(session.messages.length < 12, '归档后的消息必须被裁剪');
    assert.equal(calls.archivedMoved, calls.archives[0].cutoff);
    assert.equal(calls.persisted, 1);
    assert.deepEqual(calls.released, ['s1']);
    assert.equal(compactRun(), null);
    assert.match(calls.notes.at(-1).text, /已压缩上下文/);
});

test('收尾：请求失败（reject）→ 自动压缩走 flash、手动走面板提示，都要释放租约', async () => {
    resetModuleState();
    const failing = {
        backend: {
            AISendChat: () => Promise.reject(new Error('boom')),
            AIStop: () => {},
        },
    };

    const auto = makeFlow(makeSession('s1'), failing);
    auto.flow.startCompact({auto: true});
    await tick();
    await tick();
    assert.match(auto.calls.flashes.at(-1).text, /自动压缩失败：boom/);
    assert.deepEqual(auto.calls.released, ['s1']);

    resetModuleState();
    const manual = makeFlow(makeSession('s1'), failing);
    manual.flow.startCompact();
    await tick();
    await tick();
    assert.match(manual.calls.notes.at(-1).text, /压缩失败：boom/);
    assert.deepEqual(manual.calls.released, ['s1']);
    assert.equal(compactRun(), null, '两次失败都不能把槽留在原地');
});

test('cancelOneShot：无任务时退化为取消准备闸；有任务时停流并结算', async () => {
    resetModuleState();
    const {flow, calls} = makeFlow(makeSession('s1'));
    flow.startCompact();
    flow.cancelOneShot();
    assert.equal(compactPreparationSessionId(), '', '没有独占槽时可取消准备阶段');
    await tick();
    assert.equal(calls.sent.length, 0);

    resetModuleState();
    const second = makeFlow(makeSession('s1'));
    second.flow.startCompact();
    await tick();
    const runId = compactRun().id;
    second.flow.cancelOneShot();
    assert.equal(second.calls.stopped, runId, '停流必须按独占槽的 id 取消');
    assert.equal(compactRun(), null);
    assert.deepEqual(second.calls.released, ['s1']);
    assert.match(second.calls.notes.at(-1).text, /已取消压缩/);
});
