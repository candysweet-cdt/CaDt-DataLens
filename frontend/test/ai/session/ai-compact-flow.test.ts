// ai-compact-flow.test.ts：压缩生命周期的行为测试（S7 迁出后新家）。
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
        messages: Array.from({length: count}, (_, i) => ({role: i % 2 ? 'assistant' : 'user', content: i%2 ? '工作记录'.repeat(5500) : 'm'+i})),
    };
}

function makeFlow(session, overrides: any = {}) {
    const calls: any = {
        notes: [], flashes: [], desktops: [], sent: [], archives: [], flushed: [],
        flushedNotices: [], released: [], leaseReleased: [], persisted: 0, ui: [],
    };
    const sessions = new Map([[session.id, session]]);
    const deps = {
        // R6：模型解析走模块内纯函数，配置里必须有可解析的账号与条目
        getConfig: () => ({
            retryMax: 2, activeProfileId: 'pa', activeModelId: 'ma', maxTokens: 0,
            profiles: [{id: 'pa', name: 'profile-x', models: [{id: 'ma', model: 'm1', contextWindow: 128000}]}],
        }),
        backend: {
            AISendChat: (id, cfg, messages, extra, retry) => {
                calls.sent.push({id, cfg, messages, extra, retry});
                return Promise.resolve({});
            },
            AIStop: (id) => calls.stopped = id,
        },
        // R6：同域读口收成端口（租约 / 磁盘存取 / 通知 / 队列 / 落盘 / 会话登记 / 流表 / 请求配置）。
        lease: {
            releaseNow: () => { calls.leaseReleased.push('now'); return Promise.resolve(true); },
            releaseTurn: (id, onReleased) => { calls.released.push(id); if (onReleased) onReleased(); },
            releaseFree: (id, fn) => { fn(); },
            ownerLabel: () => 'test-owner',
        },
        store: {
            ready: () => false,
            whenIdle: () => Promise.resolve({ok: true}),
            persist: () => Promise.resolve(),
            sameLogStat: () => true,
            reload: () => Promise.resolve(true),
            commit: async (x, cutoff, summary, valid, publish) => {
                assert.equal(valid(), true);
                calls.archives.push({sessionId: x.id, cutoff, summary});
                publish();
            },
        },
        notices: {
            note: (text, isError) => calls.notes.push({text, isError: !!isError}),
            flash: (text, isError) => calls.flashes.push({text, isError: !!isError}),
            desktop: (opts) => calls.desktops.push(opts),
        },
        queue: {
            flush: (id) => calls.flushed.push(id),
            notices: (id) => calls.flushedNotices.push(id),
            allNotices: (opts) => calls.flushedNotices.push('all:' + (opts && opts.excludeId)),
        },
        persist: {
            sessions: () => { calls.persisted += 1; },
            logSave: () => {},
            archived: (x, moved) => calls.archivedMoved = moved.length,
        },
        sessions: {current: () => session, byId: (id) => sessions.get(id) || null},
        streams: {get: () => null},
        requestCfg: {forProfile: () => ({profile: 'cfg'}), currentTokens: () => ({tokens: 64000})},
        ui: {notify: (event) => calls.ui.push(event)},
        isOpen: () => true,
        regenerateLast: () => { calls.regenerated = true; },
        notifySideChatHosts: () => {},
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
    const noSession = makeFlow(makeSession());
    noSession.deps.sessions.current = () => null;
    const noProfile = makeFlow(makeSession());
    noProfile.deps.getConfig = () => ({retryMax: 2});
    assert.equal(noSession.flow.startCompact(), false, '没有当前会话直接拒绝');
    assert.equal(noProfile.flow.startCompact(), false, '解析不出账号（no_profile）也拒绝');
    assert.ok(noSession.calls.notes.length + noProfile.calls.notes.length > 0, '两种情况都要给提示');
    assert.equal(compactPreparationSessionId(), '', '门禁拦下时不能占住准备闸');
});

test('门禁：目标会话在生成 → 拒绝；换成别的会话在生成 → 放行', async () => {
    resetModuleState();
    const s1 = makeSession('s1');
    const blocked = makeFlow(s1);
    blocked.deps.streams.get = (id) => (id === 's1' ? {id: 'stream-1'} : null);
    assert.equal(blocked.flow.startCompact({session: s1}), false);
    assert.match(blocked.calls.notes[0].text, /请先停止当前生成/);

    const other = makeFlow(s1);
    other.deps.streams.get = (id) => (id === 's2' ? {id: 'stream-2'} : null);
    assert.equal(other.flow.startCompact({session: s1}), true, '别的会话在生成不拦本会话压缩');
    await tick();
    other.flow.finishCompact({});
});

test('门禁：消息太少（仅一条）→ 拒绝，且不占闸不发请求', async () => {
    resetModuleState();
    const {flow, calls} = makeFlow(makeSession('s1', 1));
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
    assert.match(sent.messages[0].content, /会话上下文压缩器/, '系统提示词来自 AI_COMPACT_SYSTEM_PROMPT 常量');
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
    // 走磁盘路径才归档；backend 没有 AISessionLeaseAcquire 时 startLease 直接 begin。
    // 估算已是模块内纯函数（R6），不能再注入：直接把消息造大——每条 2 万字符 ≈ 5k token，
    // 12 条才够把 20480 的保留预算顶破（否则 cutoff = 0，什么都不裁）。
    const session = makeSession('s1', 12);
    for (const m of session.messages) m.content = 'x'.repeat(20000);
    const {flow, calls, deps} = makeFlow(session);
    deps.store.ready = () => true;
    flow.startCompact();
    await tick();

    compactRun().buffer = '目标与硬约束\n无。\n已决与否决\n无。\n已完成事实与证据\n已记录。\n未完成与下一步\n等复核。\n工作流状态\n待办。';
    await flow.finishCompact({});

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

test('辅助任务模型：摘要请求走设置里的模型；未设 / 失效时回退会话模型', async () => {
    resetModuleState();
    const {flow, calls, deps} = makeFlow(makeSession('s1'));
    deps.requestCfg = {
        forProfile: (profile: any, entry: any) => ({who: profile.id + ':' + entry.id}),
        currentTokens: () => ({tokens: 1000}),
        helperTarget: () => ({account: {id: 'aux'}, entry: {id: 'm9', contextWindow: 32000}}),
    };
    assert.equal(flow.startCompact(), true);
    await tick();
    assert.equal(calls.sent[0].cfg.who, 'aux:m9', '摘要请求用辅助任务模型');
    assert.equal(compactRun().trigger.model, 'm1', '触发快照仍记会话模型（窗口 / 阈值按它算）');
    flow.finishCompact({});

    resetModuleState();
    const fallback = makeFlow(makeSession('s1'));
    fallback.deps.requestCfg = {
        forProfile: (profile: any, entry: any) => ({who: profile.id + ':' + entry.id}),
        currentTokens: () => ({tokens: 1000}),
        helperTarget: () => null,
    };
    assert.equal(fallback.flow.startCompact(), true);
    await tick();
    assert.equal(fallback.calls.sent[0].cfg.who, 'pa:ma', '未设置 / 失效时回退会话模型');
    fallback.flow.finishCompact({});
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

test('借用回合时只结算摘要，不能释放租约、清队列或重发用户轮', async () => {
    resetModuleState();
    const {flow, calls, deps, session} = makeFlow(makeSession());
    const stream = {};
    deps.streams.get = () => stream;
    const results = [];
    const boundary = {stream, valid: () => true, accept: () => true, verify: () => true, done: ok => results.push(ok)};
    assert.equal(flow.startCompact({session, boundary}), true);
    compactRun().buffer = '目标与硬约束\n无。\n已决与否决\n无。\n已完成事实与证据\n已记录。\n未完成与下一步\n等复核。\n工作流状态\n待办。';
    await flow.finishCompact({});
    assert.deepEqual(results, [true]);
    assert.deepEqual(calls.released, []);
    assert.deepEqual(calls.flushed, []);
    assert.equal(calls.regenerated, undefined);
});

test('2K 辅助模型压缩长中文：按实际请求估算留出输出，不动会话原文', async () => {
    resetModuleState();
    const session = makeSession('small', 12);
    session.messages[0].content = '应纳入归档的事实';
    session.messages.at(-1)!.content += '最后的事实';
    const before = JSON.stringify(session.messages);
    const h = makeFlow(session);
    const shared = {maxTokens: 12000};
    h.deps.requestCfg = {forProfile: () => shared, currentTokens: () => ({tokens: 30000}),
        helperTarget: () => ({account: {id: 'small'}, entry: {id: 'text', contextWindow: 2048}})};
    h.flow.startCompact();
    await tick();
    const sent = h.calls.sent[0];
    h.flow.finishCompact({});
    const {estimateApiMessagesTokens} = await import('../../../src/ai/chat/ai-token-estimate.ts');
    assert.ok(estimateApiMessagesTokens(sent.messages) + sent.cfg.maxTokens <= 2048);
    assert.match(sent.messages[1].content, /应纳入归档的事实/);
    assert.doesNotMatch(sent.messages[1].content, /最后的事实/);
    assert.equal(JSON.stringify(session.messages), before);
    assert.equal(shared.maxTokens, 12000);
});

test('旧摘要自身已装不进辅助窗口：说明原因，不发送、不归档、不留槽', async () => {
    resetModuleState();
    const session = {...makeSession('prior'), summary: {text: '旧摘要'.repeat(3800)}};
    const h = makeFlow(session);
    h.deps.requestCfg = {forProfile: () => ({maxTokens: 1600}), currentTokens: () => ({tokens: 30000}),
        helperTarget: () => ({account: {id: 'small'}, entry: {id: 'text', contextWindow: 2048}})};
    h.flow.startCompact();
    await tick();
    const outstanding = compactRun();
    if (outstanding) h.flow.finishCompact({});
    assert.equal(h.calls.sent.length, 0);
    assert.equal(h.calls.archives.length, 0);
    assert.equal(outstanding, null);
    assert.ok(h.calls.notes.some((n) => n.text.includes('旧摘要')));
});

test('不开请求的无效果压缩不占次数；不得写归档或改 summary',async()=>{
    resetModuleState();const s=makeSession();s.messages.forEach(m=>m.content='短');
    const {flow,calls}=makeFlow(s);let spent=0;const snap=JSON.stringify(s);
    flow.startCompact({auto:true,onAccepted:()=>spent++,onDispatched:()=>spent++});await tick();
    assert.equal(spent,0);assert.equal(calls.sent.length,0);assert.equal(compactRun(),null);assert.equal(JSON.stringify(s),snap);
});
test('重试是同一租约、新的物理流；迟到的首个 done 不改记录，二次坏摘要不落假归档',async()=>{
    resetModuleState();const s=makeSession();const {flow,calls}=makeFlow(s);const old=JSON.stringify(s);
    flow.startCompact();await tick();const job=compactRun()!;const first=job.id;job.buffer='不完整但非空';flow.finishCompact({id:first,finishReason:'tool',naturalEnd:false});
    assert.notEqual(job.id,first);assert.equal(calls.sent.length,2);assert.equal(calls.released.length,0);
    job.buffer='未完成与下一步\n无。';flow.finishCompact({id:first,finishReason:'stop',naturalEnd:true});
    assert.equal(compactRun(),job);assert.equal(calls.archives.length,0);
    flow.finishCompact({id:job.id,finishReason:'length'});assert.equal(compactRun(),null);
    assert.equal(JSON.stringify(s),old);assert.equal(calls.released.length,1);
});
test('发送摘要前后修改已规划前缀必须取消，不按旧 offset 删除新内容',async()=>{
    resetModuleState();const s=makeSession();const {flow,calls}=makeFlow(s);flow.startCompact();await tick();
    const job=compactRun()!;s.messages[0].content='编辑时的新内容';job.buffer='有效的候选';flow.finishCompact({id:job.id,naturalEnd:true,finishReason:'stop'});
    assert.equal(s.messages[0].content,'编辑时的新内容');assert.equal(calls.archives.length,0);assert.equal(calls.sent.length,1);assert.equal(compactRun(),null);
});

test('整包预演拒绝计划回注带来的负收益，不产生辅助调用', async () => {
    resetModuleState();
    const w = makeFlow(makeSession());
    let previews = 0;
    w.deps.requestCfg.measure = s => { previews++; return s.summary ? 80000 : 64000; };
    w.flow.startCompact();
    await tick();
    assert.ok(previews >= 2);
    assert.equal(w.calls.sent.length,0);
    assert.equal(w.session.messages.length,8);
    assert.equal(compactRun(),null);
});

test('自动、AI 和轮内共用额度，显式手动仍可执行', async () => {
    resetModuleState();
    const w = makeFlow(makeSession());
    for (const options of [{auto:true},{byAI:true},{auto:true},{}]) {
        w.flow.startCompact(options);
        await tick();
        if (compactRun()) w.flow.cancelOneShot();
    }
    assert.equal(w.calls.sent.length,3);
});
