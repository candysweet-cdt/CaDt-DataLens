// ai-auto-title.test.ts —— 自动会话标题的行为测试（从 ai-panel.ts 搬出时补）。
//
// 原来只有源码断言（钉「有没有这几个函数 / 常量是不是那个预算值」）。搬成模块后终于能测行为，
// 三条不变量照旧，但改成「跑一遍看结果」：
// T1 请求 id 不带会话 id 前缀（AIStop 前缀取消会误杀）；
// T2 三条失败出口都留痕；
// T3 尝试次数封顶、失败不减计数（可补但不无限重试）。
// 另加两条搬动时才看清的语义：排队不丢会话、改名优先于自动生成。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

import {
    AI_TITLE_MAX_ATTEMPTS, AI_TITLE_MAX_TOKENS, createAIAutoTitle,
} from '../../../src/ai/session/ai-auto-title.ts';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

const USER_TEXT = 'hello world 这是首条消息，请帮我改个变量名';
// 会话初始标题就是首条用户消息的兜底截断（前 24 字）——自动标题的触发条件正是「标题仍是兜底」
const FALLBACK_TITLE = USER_TEXT.replace(/\s+/g, ' ').trim().slice(0, 24);

function makeSession(over = {}) {
    return {
        id: 's1',
        title: FALLBACK_TITLE,
        messages: [{role: 'user', content: USER_TEXT}],
        ...over,
    };
}

function makeDeps(over: any = {}) {
    const calls = {sent: [], persisted: 0, rendered: 0, logged: 0, warned: []};
    const sessions = new Map();
    // 桩只实现本模块用到的端口方法（ui 只用 renderSessionList），不必是完整 AIUiPort
    const deps: any = {
        // D 类共享端口：本模块只用 renderSessionList（宿主构造一个实例复用给所有模块）
        ui: {renderSessionList: () => { calls.rendered += 1; }},
        getConfig: () => ({autoTitle: true}),
        sendChat: (id, cfg, messages) => { calls.sent.push({id, cfg, messages}); return Promise.resolve(); },
        sessionById: (id) => sessions.get(id) || null,
        sessionModelRef: () => ({profile: {id: 'acc'}, entry: {id: 'm1'}}),
        configForProfile: () => ({model: 'x'}),
        persistSessions: () => { calls.persisted += 1; },
        queueLogSave: () => { calls.logged += 1; },
        warn: (text) => calls.warned.push(text),
        ...over,
    };
    return {deps, calls, sessions};
}

function put(sessions, session) {
    sessions.set(session.id, session);
    return session;
}

// ---------- T1：请求形态 ----------

test('发起：id 用 ai-title 前缀（不含会话 id），提示词与素材按约定装进消息', () => {
    const {deps, calls, sessions} = makeDeps();
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, makeSession());
    assert.equal(mod.maybeAutoTitle(session), true);
    assert.equal(calls.sent.length, 1);
    const sent = calls.sent[0];
    assert.match(sent.id, /^ai-title-\d+$/);
    assert.equal(sent.id.includes(session.id), false, 'id 不许带会话 id：AIStop 前缀取消会误杀');
    assert.match(sent.messages[0].content, /title-generation task, not a conversation/);
    assert.match(sent.messages[1].content, /Generate the session title from this JSON array of human messages:/);
    assert.equal(sent.cfg.maxTokens, AI_TITLE_MAX_TOKENS);
    assert.equal(AI_TITLE_MAX_TOKENS, 256, '预算是防失控上限，不是标题长度目标');
    assert.equal(sent.cfg.thinking, false);
    // 空串 = 不下发 = 服务端默认（默认开思考的模型就开着）；标题必须显式压到最低档
    assert.equal(sent.cfg.reasoningEffort, 'none');
    assert.deepEqual(mod.snapshot(), {inflight: 1, queued: 0, attempted: 1});
});

test('跳过：关开关 / 归档 / 无后端 / 不是兜底标题 / 没有用户消息 都不发起', () => {
    const off = makeDeps({getConfig: () => ({autoTitle: false})});
    assert.equal(createAIAutoTitle(off.deps).maybeAutoTitle(put(off.sessions, makeSession())), false);

    const noBackend = makeDeps({sendChat: undefined});
    assert.equal(createAIAutoTitle(noBackend.deps).maybeAutoTitle(put(noBackend.sessions, makeSession())), false);

    const archived = makeDeps();
    const s = put(archived.sessions, makeSession({archivedAt: 1}));
    assert.equal(createAIAutoTitle(archived.deps).maybeAutoTitle(s), false);

    // 标题已被用户/AI 改过 → 不再自动生成
    const renamed = makeDeps();
    const r = put(renamed.sessions, makeSession({title: '用户自己改的标题'}));
    assert.equal(createAIAutoTitle(renamed.deps).maybeAutoTitle(r), false);

    const empty = makeDeps();
    const e = put(empty.sessions, makeSession({messages: []}));
    assert.equal(createAIAutoTitle(empty.deps).maybeAutoTitle(e), false);

    const noProfile = makeDeps({sessionModelRef: () => ({profile: null, entry: null})});
    assert.equal(createAIAutoTitle(noProfile.deps).maybeAutoTitle(put(noProfile.sessions, makeSession())), false);
    assert.equal(off.calls.sent.length + noBackend.calls.sent.length + empty.calls.sent.length, 0);
});

test('素材只取用户正文：<system-reminder> 环境块不参与命名', () => {
    const {deps, calls, sessions} = makeDeps();
    const content = '<system-reminder>\n<workspace_context>工作区 D:/ws</workspace_context>\n</system-reminder>\n把变量名改一下';
    const session = put(sessions, makeSession({
        title: '把变量名改一下',
        messages: [{role: 'user', content}],
    }));    createAIAutoTitle(deps).maybeAutoTitle(session);
    const payload = calls.sent[0].messages[1].content;
    assert.equal(payload.includes('system-reminder'), false, '环境块不能进标题素材');
    assert.match(payload, /把变量名改一下/);
});

// ---------- T3：尝试计数 ----------

test('尝试次数封顶：达到上限后不再发起，且失败**不减**计数', async () => {
    const {deps, calls, sessions} = makeDeps();
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, makeSession());
    assert.equal(mod.maybeAutoTitle(session), true);
    // 第一次失败（服务端报错）
    mod.handleStreamEvent('ai-error', {id: calls.sent[0].id, message: 'boom'});
    assert.equal(calls.warned.length, 1, '失败必须留痕');
    assert.match(calls.warned[0], /\[AI 标题\].*服务端返回错误：boom/);
    // 第二次还能补
    assert.equal(mod.maybeAutoTitle(session), true);
    mod.handleStreamEvent('ai-done', {id: calls.sent[1].id});   // 空 buffer → 未返回有效标题
    assert.equal(calls.warned.length, 2);
    assert.match(calls.warned[1], /未返回有效标题/);
    // 第三次触到上限
    assert.equal(AI_TITLE_MAX_ATTEMPTS, 2);
    assert.equal(mod.maybeAutoTitle(session), false, '超过上限不再白跑请求');
    assert.equal(calls.sent.length, 2);
});

test('成功落标题：写 session.title 并触发落盘 / 重画 / 日志', () => {
    const {deps, calls, sessions} = makeDeps();
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, makeSession());
    mod.maybeAutoTitle(session);
    mod.handleStreamEvent('ai-chunk', {id: calls.sent[0].id, delta: '重命名变量'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id});
    assert.equal(session.title, '重命名变量');
    assert.equal(calls.persisted, 1);
    assert.equal(calls.rendered, 1);
    assert.equal(calls.logged, 1);
    assert.deepEqual(mod.snapshot(), {inflight: 0, queued: 0, attempted: 1});
});

test('改名优先：生成期间被改名 → 不覆盖也不报失败', () => {
    const {deps, calls, sessions} = makeDeps();
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, makeSession());
    mod.maybeAutoTitle(session);
    session.title = 'AI 自己改的名字';
    mod.handleStreamEvent('ai-chunk', {id: calls.sent[0].id, delta: '模型想给的名字'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id});
    assert.equal(session.title, 'AI 自己改的名字', '不覆盖');
    assert.deepEqual(calls.warned, [], '不算失败，不刷日志');
    assert.equal(calls.persisted, 0);
});

test('思考链先剥掉再取首行（部分网关把思维链写进正文）', () => {
    const {deps, calls, sessions} = makeDeps();
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, makeSession());
    mod.maybeAutoTitle(session);
    mod.handleStreamEvent('ai-chunk', {id: calls.sent[0].id, delta: '<think>先想想叫什么</think>收紧审批'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id});
    assert.equal(session.title, '收紧审批');
});

// ---------- 排队 ----------

test('排队不丢：同会话在途时再触发只是排队，前一个结束后自动补', () => {
    const {deps, calls, sessions} = makeDeps();
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, makeSession());
    assert.equal(mod.maybeAutoTitle(session), true);
    // 同会话第二次触发（连发消息）：排队，不发第二个请求
    assert.equal(mod.maybeAutoTitle(session), false);
    assert.equal(mod.snapshot().queued, 1);
    assert.equal(calls.sent.length, 1);
    // 第一个失败结束 → drain 把排队的会话放出来重新尝试
    mod.handleStreamEvent('ai-error', {id: calls.sent[0].id, message: 'x'});
    assert.equal(calls.sent.length, 2, '排队会话在结束后补发');
    assert.equal(mod.snapshot().queued, 0);
});

test('两个会话并行：各自的请求互不干扰，事件按 id 认领', () => {
    const {deps, calls, sessions} = makeDeps();
    const mod = createAIAutoTitle(deps);
    const a = put(sessions, makeSession({id: 'sa'}));
    // 第二个会话的兜底标题按它自己的首条消息算（触发条件要求 title === fallback）
    const b = put(sessions, makeSession({id: 'sb', title: FALLBACK_TITLE}));
    assert.equal(mod.maybeAutoTitle(a), true);
    assert.equal(mod.maybeAutoTitle(b), true);
    assert.equal(mod.snapshot().inflight, 2, '标题任务跨会话并行');
    mod.handleStreamEvent('ai-chunk', {id: calls.sent[0].id, delta: 'A 的标题'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id});
    assert.equal(a.title, 'A 的标题');
    assert.equal(b.title, FALLBACK_TITLE, 'B 不受 A 的事件影响');
});

// ---------- 事件归属 ----------

test('handleStreamEvent：不是本模块的请求返回 false（宿主继续往下派）', () => {
    const {deps, calls, sessions} = makeDeps();
    const mod = createAIAutoTitle(deps);
    assert.equal(mod.handleStreamEvent('ai-chunk', {id: 'other'}), false);
    assert.equal(mod.handleStreamEvent('ai-chunk', null), false);
    mod.maybeAutoTitle(put(sessions, makeSession()));
    assert.equal(mod.handleStreamEvent('ai-chunk', {id: 'other', delta: 'x'}), false);
    assert.equal(mod.snapshot().inflight, 1, '别人的事件不动状态');
    void calls;
});

test('同步抛（后端桩缺失）：按请求异常处理，不冒到起轮流程', () => {
    const {deps, calls, sessions} = makeDeps({
        sendChat: () => { throw new Error('boom-sync'); },
    });
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, makeSession());
    assert.equal(mod.maybeAutoTitle(session), false);
    assert.equal(calls.warned.length, 1);
    assert.match(calls.warned[0], /请求异常：boom-sync/);
    assert.equal(mod.snapshot().inflight, 0);
});

// ---------- 辅助任务模型 ----------

test('辅助任务模型：设置有效时用它，缺失 / 失效时回退会话模型', () => {
    const configForProfile = (account: any, entry: any) => ({model: account.id + ':' + entry.id});
    // 有效：标题请求走辅助任务模型（账号 + 条目一起换）
    let helper: any = {account: {id: 'aux'}, entry: {id: 'm9'}};
    const on = makeDeps({configForProfile, helperModelRef: () => helper});
    const mod = createAIAutoTitle(on.deps);
    assert.equal(mod.maybeAutoTitle(put(on.sessions, makeSession())), true);
    assert.equal(on.calls.sent[0].cfg.model, 'aux:m9');

    // 未设置 / 引用失效（resolveModelRefTarget 返回 null）：回退会话自己的模型
    helper = null;
    const off = makeDeps({configForProfile, helperModelRef: () => helper});
    assert.equal(createAIAutoTitle(off.deps).maybeAutoTitle(put(off.sessions, makeSession())), true);
    assert.equal(off.calls.sent[0].cfg.model, 'acc:m1', '失效时回退默认会话模型');

    // 老上下文没有 helperModelRef：同样走会话模型（向后兼容）
    const legacy = makeDeps({configForProfile});
    assert.equal(createAIAutoTitle(legacy.deps).maybeAutoTitle(put(legacy.sessions, makeSession())), true);
    assert.equal(legacy.calls.sent[0].cfg.model, 'acc:m1');
});

// ---------- 后端契约 ----------

test('AIStop 仍按「会话id#」前缀取消：本模块 id 命名依据', () => {
    const chatGo = readFileSync(join(SRC, '..', 'internal', 'aichat', 'chat.go'), 'utf8');
    assert.match(chatGo, /strings\.HasPrefix\(id, sessionId\+"#"\)/,
        '若 AIStop 不再按前缀取消，本模块 id 命名的依据消失，可重新评估');
});
