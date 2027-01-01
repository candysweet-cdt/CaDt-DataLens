// ai-session-wake.test.ts —— 三路后台唤醒的共享语义（B24，从 ai-panel.ts 迁出）。
//
// 三路原本各写一遍同样的四步，差别只在文案。这里锁的是「共享的那四步」是否对：
// ① 目标会话已删除 → 静默丢弃（不投递、不提示、不抛）；
// ② 目标已归档 → 自动恢复 + 落盘 + 刷列表，再投递；
// ③ 单工作区窗口里目标属于别的根 → 拦截，走各自的 notifyFailure key，不投递；
// ④ 多工作区窗口不判跨区（否则所有绑定工作区的会话都送不到）。
// 另加：回执失败与异常都要「提示 + 失败通知」，三路的文案 / key 保持原样。
// 去重**不在这一层**：正计时「AI 自己停的」由 countupStopSuppressor 在 handleTimerEvent 里消费，
// 作业表的重复完成由表自己收敛——本模块只负责「该投的时候怎么投」。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

import {createAISessionWake} from '../../../src/ai/session/ai-session-wake.ts';
import {stripTypes} from '../../_helpers/source-normalize.ts';

const panel = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'));

// 桩：makeEnv 的入参是各用例自选的覆盖项（sessions / receipt / windowWs 等），
// 整体标 any 以免把最小桩逼成完整端口形状（receipt 允许带 reason 等附加字段）
function makeEnv({sessions = [], multiWorkspace = false, windowWs = 'D:/ws', receipt = {ok: true, woke: true}, throwOnDeliver = false}: any = {}) {
    const log = {notices: [], flashes: [], failures: [], persisted: 0, rendered: 0};
    const wake = createAISessionWake({
        sessionList: () => sessions,
        persistSessions: () => { log.persisted += 1; },
        renderSessionList: () => { log.rendered += 1; },
        deliverAgentNotice: (session, notice) => {
            if (throwOnDeliver) throw new Error('mailbox down');
            log.notices.push({session, notice});
            return receipt;
        },
        flash: (text, error) => { log.flashes.push({text, error: !!error}); },
        notifyFailure: (title, detail, options) => { log.failures.push({title, detail, key: options.key, kind: options.kind}); },
        isMultiWorkspace: () => multiWorkspace,
        windowWorkspace: () => windowWs,
        workspaceKey: (path) => String(path || '').replace(/\/+$/, '').toLowerCase(),
        marksText: (info) => (info && info.marks || []).map((m) => m.at + ' ' + m.label).join(' / '),
    });
    return {wake, log, sessions};
}

// 桩：会话形状由各用例用 over 增补（如 archivedAt），故 over 标 any
const sess = (id: any, over: any = {}) => ({id, title: '会话 ' + id, messages: [], ...over});

// ── ① 找不到会话：静默丢弃 ─────────────────────────────────────────────────

test('三路：目标会话已删除/不在本窗口 → 静默丢弃（不投递、不提示、不抛）', async () => {
    const env = makeEnv({sessions: [sess('B')]});
    await env.wake.countupStop('gone', {label: '计时', startMs: Date.now() - 1000});
    await env.wake.timerFired({sessionId: 'gone', label: 't'});
    env.wake.genDone({sessionId: 'gone', entryName: 'e', status: 'done', files: []});
    assert.equal(env.log.notices.length, 0, '不得投递给任何会话');
    assert.equal(env.log.flashes.length, 0, '静默 = 连提示都没有');
    assert.equal(env.log.failures.length, 0);
});

// ── ② 归档自动恢复 ─────────────────────────────────────────────────────────

test('三路：目标已归档 → 自动取消归档 + 落盘 + 刷列表，然后照常投递', async () => {
    const archived = sess('A', {archivedAt: 123456});
    const env = makeEnv({sessions: [archived]});
    await env.wake.timerFired({sessionId: 'A', label: 't', startMs: 0, endMs: 60_000});
    assert.equal(archived.archivedAt, 0, '归档标记必须清掉，否则唤醒后仍是归档态');
    assert.equal(env.log.persisted, 1);
    assert.equal(env.log.rendered, 1);
    assert.equal(env.log.notices.length, 1);
    assert.equal(env.log.notices[0].notice.kind, 'timer');
});

test('侧聊不会唤醒归档的主会话，主会话唤醒仅恢复随组归档的侧聊', async () => {
    const p = sess('p',{archivedAt:1});
    const s = sess('s',{sideOf:'p',sideChatMode:'work',archivedAt:1,sideArchivedWithParent:true});
    const old = sess('old',{sideOf:'p',sideChatMode:'work',archivedAt:1});
    const env = makeEnv({sessions:[p,s,old]});
    await env.wake.timerFired({sessionId:'s',label:'提醒'});
    assert.equal(env.log.notices.length,0);
    assert.ok(s.archivedAt && p.archivedAt);
    await env.wake.timerFired({sessionId:'p',label:'提醒'});
    assert.ok(!s.archivedAt && !p.archivedAt && old.archivedAt);
    assert.equal(env.log.persisted,1);
});

// ── ③ 跨工作区拦截（单工作区窗口） ──────────────────────────────────────────

test('计时器：目标属于其他工作区 → 拦截，key=timer-cross-ws，不投递', async () => {
    const env = makeEnv({sessions: [sess('A', {workspace: 'D:/other'})], windowWs: 'D:/ws'});
    await env.wake.timerFired({sessionId: 'A', label: '早会', startMs: 0, endMs: 60_000});
    assert.equal(env.log.notices.length, 0, '跨区不投：会落到错误窗口的上下文里');
    assert.equal(env.log.failures.length, 1);
    assert.equal(env.log.failures[0].key, 'timer-cross-ws');
    assert.match(env.log.failures[0].detail, /早会/);
    assert.match(env.log.failures[0].detail, /其他工作区/);
});

test('生成完成：跨区拦截用 gen-cross-ws（与计时器各走各的 key）', () => {
    const env = makeEnv({sessions: [sess('A', {workspace: 'D:/other'})], windowWs: 'D:/ws'});
    env.wake.genDone({sessionId: 'A', entryName: '海报', status: 'done', files: []});
    assert.equal(env.log.notices.length, 0);
    assert.equal(env.log.failures[0].key, 'gen-cross-ws');
});

test('正计时停止：不判跨工作区（用户当场停的，必须投到自己会话）', async () => {
    const env = makeEnv({sessions: [sess('A', {workspace: 'D:/other'})], windowWs: 'D:/ws'});
    await env.wake.countupStop('A', {label: '读代码', startMs: Date.now() - 90_000});
    assert.equal(env.log.notices.length, 1, '正计时三路里唯一没有跨区闸的：停止信息属于本会话');
    assert.equal(env.log.failures.length, 0);
});

// ── ④ 多工作区窗口不判跨区 ─────────────────────────────────────────────────

test('多工作区窗口：不判跨工作区（否则所有绑定工作区的会话都送不到）', async () => {
    const env = makeEnv({sessions: [sess('A', {workspace: 'D:/other'})], multiWorkspace: true, windowWs: ''});
    await env.wake.timerFired({sessionId: 'A', label: 't', startMs: 0, endMs: 60_000});
    assert.equal(env.log.notices.length, 1);
    assert.equal(env.log.failures.length, 0);

    env.wake.genDone({sessionId: 'A', entryName: 'e', status: 'done', files: []});
    assert.equal(env.log.notices.length, 2);
});

// ── 文案与回执 ─────────────────────────────────────────────────────────────

test('正计时：手动/自动的标记与时长进入文案，回执失败走 timer-notify', async () => {
    const env = makeEnv({sessions: [sess('A')]});
    await env.wake.countupStop('A', {label: '跑测试', startMs: Date.now() - 120_000, auto: true, marks: [{at: '10:00', label: '编译完成'}]});
    const notice = env.log.notices[0].notice;
    assert.equal(notice.label, '正计时 · 跑测试');
    assert.match(notice.content, /（到点自动停止）/);
    assert.match(notice.content, /已计时长 2 分钟/);
    assert.match(notice.content, /期间标记时间线：10:00 编译完成/);
    assert.equal(env.log.flashes[0].text, '正计时「跑测试」已停止（到点自动停止），已计 2 分钟（已通知会话）');

    const bad = makeEnv({sessions: [sess('A')], receipt: {ok: false, reason: 'busy'}});
    await bad.wake.countupStop('A', {label: 'x', startMs: Date.now()});
    assert.equal(bad.log.failures[0].key, 'timer-notify');
    assert.equal(bad.log.failures[0].kind, 'error');
    assert.match(bad.log.flashes.at(-1).text, /未能通知会话：busy/);
});

test('计时器：投递失败走 timer-inject，异常走 timer-wake（两种失败不混用）', async () => {
    const bad = makeEnv({sessions: [sess('A')], receipt: {ok: false, reason: 'mailbox full'}});
    await bad.wake.timerFired({sessionId: 'A', label: 't', startMs: 0, endMs: 30_000});
    assert.equal(bad.log.failures[0].key, 'timer-inject');

    const thrown = makeEnv({sessions: [sess('A')], throwOnDeliver: true});
    await thrown.wake.timerFired({sessionId: 'A', label: 't', startMs: 0, endMs: 30_000});
    assert.equal(thrown.log.failures[0].key, 'timer-wake');
    assert.match(thrown.log.failures[0].detail, /mailbox down/);
});

test('生成完成：成功列产物路径，失败带原因；返回类型是同步 void', () => {
    const env = makeEnv({sessions: [sess('A')]});
    const result = env.wake.genDone({
        sessionId: 'A', entryName: '海报', kind: 'video', status: 'done',
        files: [{path: 'D:/out/a.png', mime: 'image/png', bytes: 1234}],
    });
    assert.equal(result, undefined, '生成完成必须同步返回（调用方不 await）');
    assert.equal(env.log.notices[0].notice.label, '生成任务 · 海报');
    assert.match(env.log.notices[0].notice.content, /\[生成完成 · 视频\]/);
    assert.match(env.log.notices[0].notice.content, /D:\/out\/a\.png（image\/png，1234 字节）/);

    const failed = makeEnv({sessions: [sess('A')]});
    failed.wake.genDone({sessionId: 'A', entryName: '海报', status: 'error', error: '额度不足'});
    assert.match(failed.log.notices[0].notice.content, /\[生成失败 · 图片\]/);
    assert.match(failed.log.notices[0].notice.content, /额度不足/);
});

test('重复完成：本层不吞事件（去重归作业表），两次都投', () => {
    const env = makeEnv({sessions: [sess('A')]});
    const job = {sessionId: 'A', entryName: 'e', status: 'done', files: []};
    env.wake.genDone(job);
    env.wake.genDone(job);
    assert.equal(env.log.notices.length, 2, '副作用层不做去重：它不知道「这是不是同一件任务」');
});

// ── 宿主接线 ───────────────────────────────────────────────────────────────

test('宿主：三路只转发，且正计时去重仍在 handleTimerEvent（不在本模块）', () => {
    assert.match(panel, /function wakeSessionByCountupStop\(sessionId, info\) \{\n        return wake\.countupStop\(sessionId, info\);/);
    assert.match(panel, /function wakeSessionByTimer\(payload\) \{\n        return wake\.timerFired\(payload\);/);
    assert.match(panel, /function wakeSessionByGenDone\(job\) \{\n        return wake\.genDone\(job\);/);
    // 三处包装必须是函数声明：settings-factory 的 cross.wakeSessionByTimer 在更早的端口字面量里按名取值
    assert.match(panel, /const wake = createAISessionWake\(\{/);
    // 正计时「AI 自己停的」由抑制表在事件入口消费——迁移不许把它一起搬走
    assert.match(panel, /countupStopSuppressor\.consume\(info\.id\)/,
        '正计时主动停止的去重丢了：工具结果已带时长，再投一次会重复告知');
});
