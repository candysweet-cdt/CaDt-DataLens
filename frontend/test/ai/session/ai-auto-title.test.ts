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
import {createFailureNotifier} from '../../../src/shell/failure-notifier.ts';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

import {
    AI_TITLE_MAX_ATTEMPTS, AI_TITLE_MAX_TOKENS, AI_TITLE_REFRESH_MSG_CHARS,
    AI_TITLE_REFRESH_RECENT, AI_TITLE_REFRESH_TOTAL_CHARS, createAIAutoTitle,
    titleLanguageMismatch,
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
    const calls = {sent: [], persisted: 0, rendered: 0, logged: 0, warned: [], flashed: [] as any[], infos: [] as string[]};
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
        flash: (text, isError) => calls.flashed.push({text, isError}),
        info: (text) => calls.infos.push(text),
        ...over,
    };
    return {deps, calls, sessions};
}

function put(sessions, session) {
    sessions.set(session.id, session);
    return session;
}

test('独立标题模型：429 走右下角通知，按发起时的目标归属，跨会话节流且不泄漏原文', () => {
    const notices = [];
    const {notifyFailure} = createFailureNotifier({addMessage: (msg, opts) => notices.push({msg, opts}), now: () => 100});
    const helper = {account: {id: 'acc', name: '测试账号'}, entry: {id: 'm1', model: '模型A'}};
    let target = helper;
    const {deps, calls, sessions} = makeDeps({helperModelRef: () => target, notifyFailure});
    const mod = createAIAutoTitle(deps);
    for (const id of ['s1', 's2', 's3']) {
        target = id === 's3' ? null : helper;
        assert.ok(mod.maybeAutoTitle(put(sessions, makeSession({id}))));
        target = null;
        mod.handleStreamEvent('ai-error', {id: calls.sent.at(-1).id, message: 'AI 接口返回 HTTP 429: token plan entitlement exhausted 敏感原文'});
    }
    assert.equal(calls.warned.length, 3);
    assert.deepEqual(notices, [{msg: {kind: 'error', sessionId: 's1', title: '辅助模型 · 生成标题失败',
        body: '测试账号 · 模型A · 额度不足（HTTP 429）'}, opts: {toast: true}}]);
});

test('标题：跟随会话报错、正常完成、空回复和语言不符都不弹；独立模型同步抛错和拒绝才弹', async () => {
    for (const mode of ['source', 'ok', 'empty', 'mismatch', 'throw', 'reject']) {
        const notices = [];
        const {deps, calls, sessions} = makeDeps({notifyFailure: (...args) => notices.push(args),
            helperModelRef: () => mode === 'source' ? null : {account: {id: 'acc'}, entry: {id: 'm1'}}});
        if (mode === 'throw') deps.sendChat = () => { throw new Error('连接失败'); };
        if (mode === 'reject') deps.sendChat = () => Promise.reject(new Error('HTTP 401'));
        const mod = createAIAutoTitle(deps);
        mod.maybeAutoTitle(put(sessions, makeSession()));
        const id = calls.sent[0]?.id;
        if (id) {
            const delta = mode === 'ok' ? '变量重命名' : mode === 'mismatch' ? 'Rename variable' : '';
            mod.handleStreamEvent('ai-chunk', {id, delta});
            mod.handleStreamEvent(mode === 'source' ? 'ai-error' : 'ai-done', {id});
        }
        await Promise.resolve();
        assert.equal(notices.length, ['throw', 'reject'].includes(mode) ? 1 : 0, mode);
    }
});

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

// ---------- 语言校验（2026-12-16 实测：中文消息被给成英文标题） ----------

test('titleLanguageMismatch：中文消息要求中文标题，英文消息不受限', () => {
    assert.equal(titleLanguageMismatch('我电脑上现在运行这39个终端，除了这个全杀了', 'Kill All Other 39 Terminals'), true);
    assert.equal(titleLanguageMismatch('你好', 'Greeting'), true);
    assert.equal(titleLanguageMismatch('帮我改一下 getUserName 变量名', 'Rename getUserName'), true);
    assert.equal(titleLanguageMismatch('我电脑上现在运行这39个终端，除了这个全杀了', '结束其他 39 个终端'), false);
    assert.equal(titleLanguageMismatch('Fix login bug', 'Fix login bug'), false);
    assert.equal(titleLanguageMismatch('', 'Greeting'), false, '没有素材不做语言判定');
});

test('语言校验：中文消息被给成英文标题 → 不落库、留痕，下轮返回中文标题才落', () => {
    const {deps, calls, sessions} = makeDeps();
    const mod = createAIAutoTitle(deps);
    const text = '我电脑上现在运行这39个终端，除了这个全杀了';
    const fallback = text.slice(0, 24);
    const session = put(sessions, makeSession({
        title: fallback,
        messages: [{role: 'user', content: text}],
    }));
    assert.equal(mod.maybeAutoTitle(session), true);
    mod.handleStreamEvent('ai-chunk', {id: calls.sent[0].id, delta: 'Kill All Other 39 Terminals'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id});
    assert.equal(session.title, fallback, '英文标题不落库，保留兜底中文标题');
    assert.equal(calls.persisted, 0);
    assert.match(calls.warned[0], /标题语言与消息不一致/);
    // 第二次重试返回中文标题 → 正常落库（失败不占满 2 次上限之前仍可重试）
    assert.equal(mod.maybeAutoTitle(session), true);
    mod.handleStreamEvent('ai-chunk', {id: calls.sent[1].id, delta: '结束其他 39 个终端'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[1].id});
    assert.equal(session.title, '结束其他 39 个终端');
    assert.equal(calls.persisted, 1);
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

// ---------- 随对话更新（autoTitleRefresh，实验性） ----------

// 构造「已经聊了 n 条」的会话：标题来源默认 provider（= 已经不是首条兜底），
// 首次生成不节流那条分支才不会干扰「5 轮节流」的断言。
function chattySession(over: any = {}, count = 0) {
    const messages: any[] = [];
    for (let i = 1; i <= count; i += 1) messages.push({role: 'user', content: '第' + i + '条有信息量的消息'});
    return makeSession({title: '模型给的旧标题', titleSource: 'provider', messages, ...over});
}

const REFRESH_ON = {autoTitle: true, autoTitleRefresh: true};

// 逐条追加消息并各调一次 maybeAutoTitle（ticks 只在调用时按「新消息下标」+1，
// 一次性塞 5 条再调一次只算 1 条），返回最后一次是否真的发起了请求。
function chatRounds(mod: any, session: any, texts: string[]) {
    let fired = false;
    for (const text of texts) {
        session.messages.push({role: 'user', content: text});
        fired = mod.maybeAutoTitle(session);
    }
    return fired;
}

test('随对话更新：默认关 —— 没开开关时仍走首条模式（不因 titleSource 变化而改道）', () => {
    const {deps, calls, sessions} = makeDeps();
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, makeSession({title: '模型给的旧标题', titleSource: 'provider'}));
    assert.equal(mod.maybeAutoTitle(session), false, '首条模式要求标题仍是兜底，已生成过就跳过');
    assert.equal(calls.sent.length, 0);
});

test('随对话更新：首次生成不节流（标题还悬在兜底上时第一条消息就发）', () => {
    const {deps, calls, sessions} = makeDeps({getConfig: () => REFRESH_ON});
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, makeSession({titleSource: ''}));
    assert.equal(mod.maybeAutoTitle(session), true, '还没出过模型标题 → 立即生成一次');
    assert.equal(calls.sent.length, 1);
    // 锚定只在「上一条标题也是模型生成的」时带上；这里没有 currentTitle
    assert.match(calls.sent[0].messages[1].content, /^Generate the session title from this JSON array/);
});

test('随对话更新：节流 —— 每 5 条合格消息才评估一次', () => {
    const {deps, calls, sessions} = makeDeps({getConfig: () => REFRESH_ON});
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, chattySession({}, 0));
    for (let i = 1; i <= 4; i += 1) {
        session.messages.push({role: 'user', content: '第' + i + '条有信息量的消息'});
        assert.equal(mod.maybeAutoTitle(session), false, '不满 5 条不发');
    }
    assert.equal(calls.sent.length, 0);
    session.messages.push({role: 'user', content: '第5条有信息量的消息'});
    assert.equal(mod.maybeAutoTitle(session), true, '第 5 条合格消息触发');
    assert.equal(calls.sent.length, 1);
    // 收口后计数清零：再来 4 条不发，第 5 条再发
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id});  // 空 buffer → 失败，但不影响节流计数
    for (let i = 6; i <= 9; i += 1) {
        session.messages.push({role: 'user', content: '第' + i + '条有信息量的消息'});
        assert.equal(mod.maybeAutoTitle(session), false);
    }
    session.messages.push({role: 'user', content: '第10条有信息量的消息'});
    assert.equal(mod.maybeAutoTitle(session), true, '下一轮第 5 条再触发');
});

test('随对话更新：短追问不计入轮次，也不因它本身触发', () => {
    const {deps, calls, sessions} = makeDeps({getConfig: () => REFRESH_ON});
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, chattySession({}, 0));
    for (const text of ['继续', '谢谢', 'ok', '好的！', '👍']) {
        session.messages.push({role: 'user', content: text});
        assert.equal(mod.maybeAutoTitle(session), false, '短追问自身不触发：' + text);
    }
    // 四条有信息量的消息仍只累积到 4，不满足 5
    for (let i = 1; i <= 4; i += 1) {
        session.messages.push({role: 'user', content: '第' + i + '条有信息量的消息'});
        assert.equal(mod.maybeAutoTitle(session), false);
    }
    assert.equal(calls.sent.length, 0, '短追问没有把计数推到 5');
    session.messages.push({role: 'user', content: '第5条有信息量的消息'});
    assert.equal(mod.maybeAutoTitle(session), true, '只有第 5 条合格消息才触发');
});

test('随对话更新：输入 = 首条 + 最近 N 条，单条与总量都截断', () => {
    const {deps, calls, sessions} = makeDeps({getConfig: () => REFRESH_ON});
    const mod = createAIAutoTitle(deps);
    const first = 'F'.repeat(1000);   // 超单条上限 → 截到 AI_TITLE_REFRESH_MSG_CHARS
    const messages: any[] = [{role: 'user', content: first}];
    for (let i = 1; i <= 12; i += 1) messages.push({role: 'user', content: '第' + i + '条：' + 'x'.repeat(100)});
    // titleSource 空 = 首次生成，不受节流门槛挡住
    const session = put(sessions, makeSession({titleSource: '', messages}));
    assert.equal(mod.maybeAutoTitle(session), true);
    const content = calls.sent[0].messages[1].content;
    const inputs = JSON.parse(content.slice(content.indexOf('[')));
    // 首条（截断）+ 最近 6 条 = 7 条
    assert.equal(inputs.length, AI_TITLE_REFRESH_RECENT + 1);
    assert.equal(inputs[0].length, AI_TITLE_REFRESH_MSG_CHARS, '首条按单条上限截断');
    assert.match(inputs[inputs.length - 1], /^第12条/, '尾部保留最新话题');
    assert.ok(inputs.reduce((n, t) => n + t.length, 0) <= AI_TITLE_REFRESH_TOTAL_CHARS, '总量不超上限');
});

test('随对话更新：用户手动改名钉住 —— titleSource=user 的会话一律不动', () => {
    const {deps, calls, sessions} = makeDeps({getConfig: () => REFRESH_ON});
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, chattySession({title: '我自己起的名字', titleSource: 'user'}, 10));
    assert.equal(mod.maybeAutoTitle(session), false);
    assert.equal(calls.sent.length, 0, '用户起的名字不许被自动覆盖');
});

test('随对话更新：锚定 —— 模型标题作为 currentTitle 传下去（要求原样保留）', () => {
    const {deps, calls, sessions} = makeDeps({getConfig: () => REFRESH_ON});
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, chattySession({title: '重构解析器'}, 0));
    assert.equal(chatRounds(mod, session, ['一', '二', '三', '四', '五']), true);
    const content = calls.sent[0].messages[1].content;
    assert.match(content, /^Update the session title from this JSON object:/);
    const payload = JSON.parse(content.slice(content.indexOf('{')));
    assert.equal(payload.currentTitle, '重构解析器');
    assert.ok(Array.isArray(payload.messages) && payload.messages.length > 0);
});

test('随对话更新：模型原样返回旧标题 = 成功（不告警、不重写、不打扰用户）', () => {
    const {deps, calls, sessions} = makeDeps({getConfig: () => REFRESH_ON});
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, chattySession({title: '重构解析器'}, 0));
    assert.equal(chatRounds(mod, session, ['一', '二', '三', '四', '五']), true);
    mod.handleStreamEvent('ai-chunk', {id: calls.sent[0].id, delta: '重构解析器'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id});
    assert.equal(session.title, '重构解析器');
    assert.deepEqual(calls.warned, [], '原样返回是锚定提示词的正常结果，不算失败');
    assert.equal(calls.persisted, 0, '标题没变就不写盘');
    assert.equal(calls.flashed.length + calls.infos.length, 0, '自动刷新原样返回不发出任何反馈');
});

test('随对话更新：刷新返回英文标题（中文消息）→ 不覆盖旧标题并留痕', () => {
    const {deps, calls, sessions} = makeDeps({getConfig: () => REFRESH_ON});
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, chattySession({title: '重构解析器'}, 0));
    assert.equal(chatRounds(mod, session, ['一', '二', '三', '四', '五']), true);
    mod.handleStreamEvent('ai-chunk', {id: calls.sent[0].id, delta: 'Refactor Parser'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id});
    assert.equal(session.title, '重构解析器', '语言不一致不覆盖');
    assert.equal(calls.persisted, 0);
    assert.match(calls.warned[0], /标题语言与消息不一致/);
});

test('随对话更新：连续失败封顶 —— 失败 3 次后不再白跑请求', () => {
    const {deps, calls, sessions} = makeDeps({getConfig: () => REFRESH_ON});
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, chattySession({}, 0));
    for (let round = 0; round < 3; round += 1) {
        const texts: string[] = [];
        for (let i = 1; i <= 5; i += 1) texts.push('第' + (round * 5 + i) + '条消息');
        assert.equal(chatRounds(mod, session, texts), true, '第 ' + (round + 1) + ' 次尝试');
        mod.handleStreamEvent('ai-error', {id: calls.sent[round].id, message: 'boom'});
    }
    assert.equal(calls.warned.length, 3);
    const more: string[] = [];
    for (let i = 1; i <= 5; i += 1) more.push('第' + (15 + i) + '条消息');
    assert.equal(chatRounds(mod, session, more), false, '连续失败 3 次后停止刷新');
    assert.equal(calls.sent.length, 3);
});

test('随对话更新：压缩后消息下标回退，不会把该会话卡死', () => {
    const {deps, calls, sessions} = makeDeps({getConfig: () => REFRESH_ON});
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, chattySession({}, 0));
    assert.equal(chatRounds(mod, session, ['一', '二', '三', '四', '五']), true);
    mod.handleStreamEvent('ai-error', {id: calls.sent[0].id, message: 'boom'});
    // 压缩 / 重新载入：消息数组被重建，所有下标都变小
    session.messages = [{role: 'user', content: '压缩后的摘要'}];
    assert.equal(chatRounds(mod, session, ['新一', '新二', '新三', '新四', '新五']), true, '下标回退后仍按新消息累积');
});

test('重新生成标题（显式）：关着自动开关也能用，不吃节流与名字钉住', () => {
    // getConfig 只给 autoTitle（没有 autoTitleRefresh）：显式动作不依赖那个开关
    const {deps, calls, sessions} = makeDeps();
    const mod = createAIAutoTitle(deps);
    // 用户手动改过名（钉住）+ 只有一条消息（不够 5 条节流门槛）
    const session = put(sessions, makeSession({title: '我自己起的名字', titleSource: 'user'}));
    assert.equal(mod.refreshTitle(session), true, '显式动作越过钉住与节流');
    assert.equal(calls.sent.length, 1);
    mod.handleStreamEvent('ai-chunk', {id: calls.sent[0].id, delta: '解钉后的新标题'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id});
    assert.equal(session.title, '解钉后的新标题');
    assert.equal(session.titleSource, 'provider', '显式重新生成 = 解钉（后续可继续自动更新）');
});

test('重新生成标题（显式）：在途 / 没有后端 / 没有用户消息都返回 false', () => {
    const {deps, calls, sessions} = makeDeps();
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, makeSession());
    assert.equal(mod.refreshTitle(session), true);
    assert.equal(mod.refreshTitle(session), false, '同一会话已有标题请求在途');

    const noBackend = makeDeps({sendChat: undefined});
    assert.equal(createAIAutoTitle(noBackend.deps).refreshTitle(put(noBackend.sessions, makeSession())), false);

    const empty = makeDeps();
    const emptySession = put(empty.sessions, makeSession({messages: []}));
    assert.equal(createAIAutoTitle(empty.deps).refreshTitle(emptySession), false, '没有用户消息无从生成');
    void calls;
});

// ---------- 显式重新生成（菜单「重新生成标题」）----------

test('重新生成标题（显式）：不复用 currentTitle 锚定，改为 previousTitle + 重生成提示词', () => {
    const {deps, calls, sessions} = makeDeps();
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, makeSession({title: '比亚迪为何不能自动关闭', titleSource: 'provider'}));
    assert.equal(mod.refreshTitle(session), true);
    const messages = calls.sent[0].messages;
    assert.match(messages[0].content, /REGENERATION REQUEST/);
    assert.match(messages[0].content, /MUST NOT be identical to previousTitle/);
    assert.doesNotMatch(messages[0].content, /return it exactly unchanged/, '不能带「原样返回旧标题」的锚定规则');
    assert.match(messages[1].content, /Regenerate the session title from this JSON object/);
    const payload = JSON.parse(messages[1].content.slice(messages[1].content.indexOf('{')));
    assert.equal(payload.previousTitle, '比亚迪为何不能自动关闭');
    assert.equal('currentTitle' in payload, false, '显式重生成不带 currentTitle 锚点');
    assert.ok(Array.isArray(payload.messages) && payload.messages.length > 0);
});

test('重新生成标题（显式）：模型给出不同标题正常落库', () => {
    const {deps, calls, sessions} = makeDeps();
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, makeSession({title: '比亚迪为何不能自动关闭', titleSource: 'provider'}));
    assert.equal(mod.refreshTitle(session), true);
    mod.handleStreamEvent('ai-chunk', {id: calls.sent[0].id, delta: '比亚迪自动关闭异常'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id});
    assert.equal(session.title, '比亚迪自动关闭异常');
    assert.equal(session.titleSource, 'provider');
    assert.equal(calls.persisted, 1);
    assert.equal(calls.flashed.length + calls.infos.length, 0, '真正改到标题时不需要额外提示');
});

test('重新生成标题（显式）：返回与现标题相同 → 不静默，flash + info，不写盘', () => {
    const {deps, calls, sessions} = makeDeps();
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, makeSession({title: '重构解析器', titleSource: 'provider'}));
    assert.equal(mod.refreshTitle(session), true);
    mod.handleStreamEvent('ai-chunk', {id: calls.sent[0].id, delta: '重构解析器'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id});
    assert.equal(session.title, '重构解析器');
    assert.equal(calls.persisted, 0);
    assert.equal(calls.flashed.length, 1, '必须有用户可见反馈');
    assert.match(calls.flashed[0].text, /标题未变化/);
    assert.match(calls.flashed[0].text, /重构解析器/);
    assert.equal(calls.infos.length, 1);
    assert.match(calls.infos[0], /\[AI 标题\].*未变化/);
    assert.deepEqual(calls.warned, [], '未变化不是失败，不刷 warn');
});

test('重新生成标题（显式）：生成期间标题被改 → 不覆盖并给出反馈', () => {
    const {deps, calls, sessions} = makeDeps();
    const mod = createAIAutoTitle(deps);
    const session = put(sessions, makeSession({title: '旧标题', titleSource: 'provider'}));
    assert.equal(mod.refreshTitle(session), true);
    session.title = '用户刚改的名字';
    mod.handleStreamEvent('ai-chunk', {id: calls.sent[0].id, delta: '模型新标题'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id});
    assert.equal(session.title, '用户刚改的名字', '改名优先，不覆盖');
    assert.equal(calls.persisted, 0);
    assert.equal(calls.flashed.length, 1);
    assert.match(calls.flashed[0].text, /标题未变化/);
    assert.equal(calls.infos.length, 1);
});

// ---------- 后端契约 ----------

test('AIStop 仍按「会话id#」前缀取消：本模块 id 命名依据', () => {
    const chatGo = readFileSync(join(SRC, '..', 'internal', 'aichat', 'chat.go'), 'utf8');
    assert.match(chatGo, /strings\.HasPrefix\(id, sessionId\+"#"\)/,
        '若 AIStop 不再按前缀取消，本模块 id 命名的依据消失，可重新评估');
});

test('并发标题：A 收尾不消费 B 的在途补跑，B 收尾后才处理自己的排队', () => {
    const h = makeDeps();
    let lookups = 0;
    h.deps.sessionById = (id: string) => {
        assert.ok(++lookups < 12, '发现对仍在途会话的同步空转');
        return h.sessions.get(id);
    };
    const mod = createAIAutoTitle(h.deps);
    const a = put(h.sessions, makeSession());
    const b = put(h.sessions, makeSession({id: 's2'}));
    mod.maybeAutoTitle(a); mod.maybeAutoTitle(b); mod.maybeAutoTitle(b);
    mod.handleStreamEvent('ai-error', {id: h.calls.sent[0].id});
    assert.equal(mod.snapshot().queued, 1);
    assert.equal(h.calls.sent.length, 2);
    mod.handleStreamEvent('ai-error', {id: h.calls.sent[1].id});
    assert.equal(h.calls.sent.length, 3);
    assert.equal(mod.snapshot().queued, 0);
});

test('辅助标题配置抛错也释放在途槽，不改变共享的模型配置', () => {
    const shared = {maxTokens: 4000, temperature: 0.7, thinking: true};
    let broken = true;
    const h = makeDeps({configForProfile: () => {
        if (broken) throw new Error('mock invalid config');
        return shared;
    }});
    const mod = createAIAutoTitle(h.deps);
    const s = put(h.sessions, makeSession());
    assert.equal(mod.maybeAutoTitle(s), false);
    assert.equal(mod.snapshot().inflight, 0);
    broken = false;
    assert.equal(mod.maybeAutoTitle(s), true);
    assert.deepEqual(shared, {maxTokens: 4000, temperature: 0.7, thinking: true});
});

// ---------- v2 能力投影下的强制关思考（批次 C 补漏） ----------

test('v2 可关投影：标题请求走 catalogOffRequested，不带非法 reasoning_effort，不改原配置', () => {
    const base = {
        provider: 'responses',
        model: 'deepseek-v4.1-flash',
        catalogControl: {
            version: 2, revision: 7, protocol: 'responses', model: 'deepseek-v4.1-flash',
            effort: 'supported', levels: ['low', 'high', 'max'], off: 'effort.none',
        },
        catalogOffRequested: false,
        thinking: true,
        reasoningEffort: 'max',
    };
    const {deps, calls, sessions} = makeDeps({configForProfile: () => base});
    const mod = createAIAutoTitle(deps);
    assert.equal(mod.maybeAutoTitle(put(sessions, makeSession())), true);
    const cfg = calls.sent[0].cfg;
    assert.equal(cfg.thinking, false);
    assert.equal(cfg.reasoningEffort, '', '不再对档位不含 none 的模型发 reasoning_effort=none');
    assert.equal(cfg.catalogOffRequested, true, '显式关闭由意图位 + 投影编码表达');
    assert.deepEqual(cfg.catalogControl, base.catalogControl, '能力投影保留给 Go 验证与编码');
    assert.equal(cfg.maxTokens, AI_TITLE_MAX_TOKENS);
    assert.equal(base.thinking, true, '不原地改来源配置');
    assert.equal(base.reasoningEffort, 'max');
    assert.equal(base.catalogOffRequested, false);
});

test('v2 不可关投影：有已知档位取最低档；无档位 / 未知则不发思考字段', () => {
    const lowestBase = {
        provider: 'openai',
        model: 'glm-5.3',
        catalogControl: {
            version: 2, revision: 2, protocol: 'openai', model: 'glm-5.3',
            effort: 'supported', levels: ['low', 'high', 'max'], off: 'forbidden',
        },
        thinking: false,
        reasoningEffort: '',
    };
    const lowest = makeDeps({configForProfile: () => lowestBase});
    assert.equal(createAIAutoTitle(lowest.deps).maybeAutoTitle(put(lowest.sessions, makeSession())), true);
    const lowCfg = lowest.calls.sent[0].cfg;
    assert.equal(lowCfg.thinking, true);
    assert.equal(lowCfg.reasoningEffort, 'low', '不可关时取最低已知档，而不是发关闭值');
    assert.equal(lowCfg.catalogOffRequested, false);

    const unknownBase = {
        provider: 'openai',
        model: 'private-model',
        catalogControl: {version: 2, revision: 2, protocol: 'openai', model: 'private-model', effort: 'unknown'},
        catalogOffRequested: true,
        thinking: true,
        reasoningEffort: 'none',
    };
    const unknown = makeDeps({configForProfile: () => unknownBase});
    assert.equal(createAIAutoTitle(unknown.deps).maybeAutoTitle(put(unknown.sessions, makeSession())), true);
    const unknownCfg = unknown.calls.sent[0].cfg;
    assert.equal(unknownCfg.thinking, false);
    assert.equal(unknownCfg.reasoningEffort, '');
    assert.equal(unknownCfg.catalogOffRequested, false, 'unknown 不发思考字段也不带关闭意图');
});

test('v1 回归：无 catalogControl 时标题仍走 thinking=false + reasoningEffort=none', () => {
    const base = {provider: 'openai', model: 'legacy-model', thinking: true, reasoningEffort: 'high'};
    const {deps, calls, sessions} = makeDeps({configForProfile: () => base});
    assert.equal(createAIAutoTitle(deps).maybeAutoTitle(put(sessions, makeSession())), true);
    const cfg = calls.sent[0].cfg;
    assert.equal(cfg.thinking, false);
    assert.equal(cfg.reasoningEffort, 'none');
    assert.equal(cfg.catalogOffRequested, undefined, 'v1 不引入新字段');
    assert.equal(base.thinking, true, '不原地改来源配置');
});

test('侧聊按首次有效正文只命名一次，继承内容、图片、子代理和迟到结果不触发覆盖',()=>{
    const {deps,calls,sessions}=makeDeps({getConfig:()=>({autoTitle:true,autoTitleRefresh:true})});
    const mod=createAIAutoTitle(deps);
    const s=put(sessions,makeSession({sideOf:'owner',title:'侧边聊天',messages:[
        {role:'user',sideInherited:true,content:'不要将这段发给标题模型'},
        {role:'user',content:'[图片1][引用1：主会话原文]'}]}));
    assert.equal(mod.maybeAutoTitle(s),false);
    s.messages.push({role:'user',content:'[图片2] 检查导出日期'});
    assert.ok(mod.maybeAutoTitle(s));
    assert.equal(s.title,'检查导出日期');
    assert.doesNotMatch(JSON.stringify(calls.sent),/不要将这段|图片2/);
    const id=calls.sent[0].id;
    mod.handleStreamEvent('ai-chunk',{id,delta:'导出日期问题'});
    mod.handleStreamEvent('ai-done',{id});
    assert.equal(s.title,'导出日期问题');
    s.messages.push({role:'user',content:'另一个问题'});
    assert.equal(createAIAutoTitle(deps).maybeAutoTitle(s),false);
    assert.equal(mod.maybeAutoTitle(makeSession({parentSessionId:'owner'})),false);
    const promoted=put(sessions,makeSession({id:'s2',sideOf:'owner',title:'侧边聊天'}));
    assert.ok(mod.maybeAutoTitle(promoted));
    promoted.sideOf='';
    mod.handleStreamEvent('ai-chunk',{id:calls.sent[1].id,delta:'过期结果'});
    mod.handleStreamEvent('ai-done',{id:calls.sent[1].id});
    assert.equal(promoted.title,FALLBACK_TITLE);
});
