// ai-next-suggestion.test.ts：预测下一句的协调器（一测一实例，不碰 DOM）。
//
// 钉四件事：① 只在自然完成 + 来源可复用 + 会话空闲时发一次；② 同轮去重；
// ③ 迟到 / 失效 / 别窗口的事件不能发布或复活预览；④ 清洗与 Tab 终检。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAINextSuggestion, AI_SUGGEST_TTL_MS, AI_SUGGEST_TIMEOUT_MS, AI_SUGGEST_PARK_TTL_MS} from '../../../src/ai/chat/ai-next-suggestion.ts';

type Harness = ReturnType<typeof makeHarness>;

function makeHarness(over: any = {}) {
    const config: any = {suggestNext: true, ...(over.config || {})};
    const session: any = over.session || {id: 's1', messages: []};
    const state: any = {
        current: over.current === undefined ? session : over.current,
        open: over.open === undefined ? true : over.open,
        input: over.input || {empty: true, attachments: 0, composing: false},
        idle: over.idle === undefined ? true : over.idle,
        source: over.source || {account: {id: 'a1', baseURL: 'https://api.openai.com/v1'}, entry: {id: 'e1', model: 'm1'}},
        window: over.window === undefined ? 100000 : over.window,
        nowMs: 1000,
        seq: 0,
        timers: new Map<number, {fn: () => void; at: number}>(),
    };
    const sent: any[] = [];
    const cancelled: string[] = [];
    const shown: string[] = [];
    const warns: string[] = [];
    const deps: any = {
        getConfig: () => config,
        sendChat: (id: string, cfg: any, messages: any[], tools: any[], retryMax: number) => {
            sent.push({id, cfg, messages, tools, retryMax});
            return Promise.resolve();
        },
        cancelChat: (id: string) => cancelled.push(id),
        helperModelTarget: () => over.helper || null,
        configForProfile: (account: any, entry: any) => ({
            model: (entry && entry.model) || 'm1',
            baseURL: (account && account.baseURL) || 'https://api.openai.com/v1',
            temperature: 0.2,
        }),
        sessionById: (id: string) => (id === session.id ? session : null),
        currentSession: () => state.current,
        isOpen: () => state.open,
        sourceModelRef: () => state.source,
        inputState: () => state.input,
        canSuggest: () => state.idle,
        contextWindowOf: () => state.window,
        estimateTokens: () => 500,
        ui: {show: (text: string) => shown.push(text), clear: () => shown.push('')},
        warn: (text: string) => warns.push(text),
        now: () => state.nowMs,
        schedule: (fn: () => void, ms: number) => {
            state.seq += 1;
            state.timers.set(state.seq, {fn, at: state.nowMs + ms});
            return state.seq;
        },
        cancelTimer: (id: number) => state.timers.delete(id),
    };
    const suggestion = createAINextSuggestion(deps);
    function fireTimers(until = Number.MAX_SAFE_INTEGER) {
        for (const [id, timer] of [...state.timers]) {
            if (timer.at > until) continue;
            state.timers.delete(id);
            timer.fn();
        }
    }
    const snapshot = () => ({
        sessionId: 's1',
        roundId: 's1#1-1',
        messages: [{role: 'user', content: '帮我看看这个函数'}],
        tools: [{name: 'read_file'}],
        profileCfg: {model: 'm1', baseURL: 'https://api.openai.com/v1', temperature: 0.2},
    });
    const meta = (patch: any = {}) => ({
        sessionId: 's1',
        roundId: 's1#1-1',
        stopped: false,
        status: 'done',
        finishReason: 'stop',
        naturalEnd: true,
        sourceReusable: true,
        assistant: {content: '函数少了一个返回值'},
        ...patch,
    });
    return {suggestion, deps, config, state, sent, cancelled, shown, warns, snapshot, meta, fireTimers};
}

function sendOnce(h: Harness) {
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    return h.sent[0];
}

test('自然完成 + 来源可复用：发一次预测，参数受约束', () => {
    const h = makeHarness();
    const req = sendOnce(h);
    assert.ok(req, '应发起预测');
    assert.equal(req.retryMax, 0);
    assert.equal(req.cfg.predictNext, true);
    assert.equal(req.cfg.maxTokens, 96);
    assert.equal(req.tools.length, 1);
    const last = req.messages[req.messages.length - 1];
    assert.equal(last.role, 'user');
    assert.match(last.content, /一句中文祈使句/);
    assert.equal(req.messages[req.messages.length - 2].role, 'assistant');
    assert.equal(req.messages[req.messages.length - 2].content, '函数少了一个返回值');
});

test('非自然终态 / 来源不可复用 / 停止 / 出错：一律不发', () => {
    for (const patch of [
        {naturalEnd: false},
        {sourceReusable: false},
        {stopped: true, status: 'stopped'},
        {status: 'error'},
        {finishReason: 'length'},
    ]) {
        const h = makeHarness();
        h.suggestion.remember(h.snapshot());
        h.suggestion.complete(h.meta(patch));
        assert.equal(h.sent.length, 0, '不该发预测：' + JSON.stringify(patch));
    }
});

test('跳过原因写进警告日志（诊断不再静默）', () => {
    const noNatural = makeHarness();
    noNatural.suggestion.remember(noNatural.snapshot());
    noNatural.suggestion.complete(noNatural.meta({naturalEnd: false}));
    assert.ok(noNatural.warns.some((line) => line.includes('来源不可复用')), noNatural.warns.join('\n'));

    const noSnapshot = makeHarness();
    noSnapshot.suggestion.complete(noSnapshot.meta());
    assert.ok(noSnapshot.warns.some((line) => line.includes('没有来源快照')), noSnapshot.warns.join('\n'));
});

test('同轮只发一次：重复完成事件不去重失败', () => {
    const h = makeHarness();
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 1);
});

test('输入非空 / 附件 / 组字 / 忙 / 面板关闭 / 来源变更：不发', () => {
    const cases: any[] = [
        {input: {empty: false, attachments: 0, composing: false}},
        {input: {empty: true, attachments: 1, composing: false}},
        {input: {empty: true, attachments: 0, composing: true}},
        {idle: false},
        {open: false},
        {current: {id: 'other'}},
    ];
    for (const over of cases) {
        const h = makeHarness(over);
        h.suggestion.remember(h.snapshot());
        h.suggestion.complete(h.meta());
        assert.equal(h.sent.length, 0, '不该发预测：' + JSON.stringify(over));
    }
});

test('轮末短暂忙：800ms 后重试，忙结束就发', () => {
    const h = makeHarness({idle: false});
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 0, '忙的时候先不发');
    h.state.idle = true;
    h.fireTimers();
    assert.equal(h.sent.length, 1, '忙结束后重试应发出预测');
});

test('重试期间失效（打字 / 切会话）：取消重试', () => {
    const h = makeHarness({idle: false});
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    h.suggestion.invalidate('input');
    h.state.idle = true;
    h.fireTimers();
    assert.equal(h.sent.length, 0);
});

test('重试上限：一直忙就放弃并记跳过原因', () => {
    const h = makeHarness({idle: false});
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    for (let i = 0; i < 6; i += 1) h.fireTimers();
    assert.equal(h.sent.length, 0);
    assert.ok(h.warns.some((line) => line.includes('会话仍在忙')), h.warns.join('\n'));
});

test('remember 之后切换来源（账号 / 条目 / 端点）：不发', () => {
    for (const source of [
        {account: {id: 'a2', baseURL: 'https://api.openai.com/v1'}, entry: {id: 'e1', model: 'm1'}},
        {account: {id: 'a1', baseURL: 'https://api.openai.com/v1'}, entry: {id: 'e2', model: 'm1'}},
        {account: {id: 'a1', baseURL: 'https://api.deepseek.com/v1'}, entry: {id: 'e1', model: 'm1'}},
    ]) {
        const h = makeHarness();
        h.suggestion.remember(h.snapshot());
        h.state.source = source;
        h.suggestion.complete(h.meta());
        assert.equal(h.sent.length, 0, '不该发预测：' + JSON.stringify(source));
    }
});

test('上下文窗口不够：不发', () => {
    const h = makeHarness({window: 300});
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 0);
});

test('辅助任务模型优先于来源模型', () => {
    const h = makeHarness({helper: {account: {id: 'a9', baseURL: 'https://api.deepseek.com/v1'}, entry: {id: 'e9', model: 'deepseek-chat'}}});
    sendOnce(h);
    assert.equal(h.sent[0].cfg.model, 'deepseek-chat');
    assert.equal(h.sent[0].cfg.baseURL, 'https://api.deepseek.com/v1');
});

test('发布：清洗首行 / 引号 / 「建议」前缀；Tab 采纳后清预览', () => {
    const h = makeHarness();
    const req = sendOnce(h);
    h.suggestion.handleStreamEvent('ai-chunk', {id: req.id, delta: '“建议：补上测试”\n第二行不要'});
    h.suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: true});
    assert.equal(h.suggestion.snapshot().showing, '补上测试');
    const adopted = h.suggestion.adopt();
    assert.equal(adopted, '补上测试');
    assert.equal(h.suggestion.snapshot().showing, '');
    assert.equal(h.suggestion.adopt(), null, '采纳一次后不能再次采纳');
});

test('清洗拒绝：超长 / JSON / 标签 / 空；不做任何请求外的副作用', () => {
    for (const text of ['x'.repeat(120), '{"a":1}', '<b>提示</b>', '   ', '```js']) {
        const h = makeHarness();
        const req = sendOnce(h);
        h.suggestion.handleStreamEvent('ai-chunk', {id: req.id, delta: text});
        h.suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: true});
        assert.equal(h.suggestion.snapshot().showing, '', '应丢弃：' + text);
        assert.equal(h.suggestion.adopt(), null);
    }
});

test('非自然 done / ai-error：清理，不发布', () => {
    for (const closing of [
        ['ai-done', {naturalEnd: false}],
        ['ai-error', {message: 'boom'}],
    ] as any[]) {
        const h = makeHarness();
        const req = sendOnce(h);
        h.suggestion.handleStreamEvent('ai-chunk', {id: req.id, delta: '补上测试'});
        h.suggestion.handleStreamEvent(closing[0], {id: req.id, ...closing[1]});
        assert.equal(h.suggestion.snapshot().showing, '');
        assert.equal(h.suggestion.snapshot().inflight, false);
    }
});

test('工具调用：立即取消在途并丢弃', () => {
    const h = makeHarness();
    const req = sendOnce(h);
    h.suggestion.handleStreamEvent('ai-chunk', {id: req.id, delta: '先读文件'});
    h.suggestion.handleStreamEvent('ai-toolcall', {id: req.id, name: 'read_file'});
    assert.equal(h.cancelled.includes(req.id), true);
    h.suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: true});
    assert.equal(h.suggestion.snapshot().showing, '');
});

test('输入变化：作废在途、取消请求，迟到 done 不复活', () => {
    const h = makeHarness();
    const req = sendOnce(h);
    h.suggestion.handleStreamEvent('ai-chunk', {id: req.id, delta: '补上测试'});
    h.suggestion.invalidate('input');
    assert.equal(h.cancelled.includes(req.id), true);
    h.suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: true});
    assert.equal(h.suggestion.snapshot().showing, '');
});

test('别窗口的预测事件：认领并静默丢弃；普通事件不认领', () => {
    const h = makeHarness();
    assert.equal(h.suggestion.handleStreamEvent('ai-chunk', {id: 'ai-predict-other', delta: 'x'}), true);
    assert.equal(h.suggestion.handleStreamEvent('ai-done', {id: 'ai-predict-other', naturalEnd: true}), true);
    assert.equal(h.suggestion.snapshot().showing, '');
    assert.equal(h.suggestion.handleStreamEvent('ai-chunk', {id: 's1#1-1', delta: 'x'}), false);
    assert.equal(h.suggestion.handleStreamEvent('ai-done', {id: 'ai-predict-', naturalEnd: true}), true);
});

test('20 秒总期限：取消请求并清理', () => {
    const h = makeHarness();
    const req = sendOnce(h);
    h.fireTimers(h.state.nowMs + AI_SUGGEST_TIMEOUT_MS);
    assert.equal(h.cancelled.includes(req.id), true);
    assert.equal(h.suggestion.snapshot().inflight, false);
    h.suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: true});
    assert.equal(h.suggestion.snapshot().showing, '');
});

test('180 秒有效期：到期立即隐藏', () => {
    const h = makeHarness();
    const req = sendOnce(h);
    h.suggestion.handleStreamEvent('ai-chunk', {id: req.id, delta: '补上测试'});
    h.suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: true});
    assert.equal(h.suggestion.snapshot().showing, '补上测试');
    h.fireTimers(h.state.nowMs + AI_SUGGEST_TTL_MS);
    assert.equal(h.suggestion.snapshot().showing, '');
});

test('Tab 终检：状态复核失败时清预览并返回 null', () => {
    const h = makeHarness();
    const req = sendOnce(h);
    h.suggestion.handleStreamEvent('ai-chunk', {id: req.id, delta: '补上测试'});
    h.suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: true});
    h.state.input = {empty: false, attachments: 0, composing: false};
    assert.equal(h.suggestion.adopt(), null);
    assert.equal(h.suggestion.snapshot().showing, '');
});

test('切会话后到达的 done：不发布到新会话', () => {
    const h = makeHarness();
    const req = sendOnce(h);
    h.state.current = {id: 's2'};
    h.suggestion.handleStreamEvent('ai-chunk', {id: req.id, delta: '补上测试'});
    h.suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: true});
    assert.equal(h.suggestion.snapshot().showing, '');
    assert.equal(h.suggestion.adopt(), null);
});

test('旧轮迟到的 complete 不清掉新轮候选', () => {
    const h = makeHarness();
    h.suggestion.remember(h.snapshot());
    h.suggestion.invalidate('new-round');
    h.suggestion.remember({...h.snapshot(), roundId: 's1#1-2'});
    h.suggestion.complete(h.meta({roundId: 's1#1-1'}));
    assert.equal(h.suggestion.snapshot().hasCandidate, true, '旧 meta 不该消费新候选');
    h.suggestion.complete(h.meta({roundId: 's1#1-2'}));
    assert.equal(h.sent.length, 1);
});

test('取消后才 resolve 的 sendChat：补一次取消', async () => {
    const h = makeHarness();
    let pendingId = '';
    let resolveSend: any = null;
    h.deps.sendChat = (id: string) => {
        pendingId = id;
        return new Promise((resolve) => { resolveSend = resolve; });
    };
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    assert.ok(pendingId);
    h.suggestion.invalidate('input');
    assert.equal(h.cancelled.filter((id) => id === pendingId).length, 1);
    resolveSend();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(h.cancelled.filter((id) => id === pendingId).length, 2, '决议后应补取消');
});

test('发布前来源签名变化：不发布', () => {
    const h = makeHarness();
    const req = sendOnce(h);
    h.state.source = {account: {id: 'a9', baseURL: 'https://api.openai.com/v1'}, entry: {id: 'e9', model: 'm9'}};
    h.suggestion.handleStreamEvent('ai-chunk', {id: req.id, delta: '补上测试'});
    h.suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: true});
    assert.equal(h.suggestion.snapshot().showing, '');
});

test('无辅助模型时复用来源快照的 profileCfg，而不是重新解析', () => {
    const h = makeHarness();
    const snap = h.snapshot();
    snap.profileCfg.temperature = 0.7;
    h.suggestion.remember(snap);
    h.suggestion.complete(h.meta());
    assert.equal(h.sent[0].cfg.temperature, 0.7);
});

test('关闭设置：请求前不发，发布后不可采纳', () => {
    const h = makeHarness();
    h.config.suggestNext = false;
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 0);

    const h2 = makeHarness();
    const req = sendOnce(h2);
    h2.suggestion.handleStreamEvent('ai-chunk', {id: req.id, delta: '补上测试'});
    h2.suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: true});
    h2.config.suggestNext = false;
    assert.equal(h2.suggestion.adopt(), null);
});

// ===== 挂起与补发（轮末不在该会话 / 面板关着 / 正在压缩）=====
test('轮末用户不在该会话：挂起，切回后补发一次', () => {
    const h = makeHarness({current: {id: 's2'}});
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 0, '不在该会话时不该发');
    assert.equal(h.suggestion.snapshot().parked, 1, '应转存为挂起');

    h.state.current = {id: 's1'};
    h.suggestion.resume();
    assert.equal(h.sent.length, 1, '切回后应补发');
    assert.equal(h.suggestion.snapshot().parked, 0, '补发后挂起表应清空');

    h.suggestion.resume();
    assert.equal(h.sent.length, 1, '同一轮只补发一次');
});

test('面板关着结束：重新打开后补发', () => {
    const h = makeHarness({open: false});
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 0);

    h.state.open = true;
    h.suggestion.resume();
    assert.equal(h.sent.length, 1);
});

test('挂起超过 10 分钟：丢弃并记原因', () => {
    const h = makeHarness({current: {id: 's2'}});
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    h.state.current = {id: 's1'};
    h.state.nowMs += AI_SUGGEST_PARK_TTL_MS + 1;
    h.suggestion.resume();
    assert.equal(h.sent.length, 0);
    assert.equal(h.suggestion.snapshot().parked, 0);
    assert.ok(h.warns.some((line) => line.includes('已过期')), h.warns.join('\n'));
});

test('该会话的新一轮清掉挂起：用户已经开始下一轮，旧建议作废', () => {
    const h = makeHarness({current: {id: 's2'}});
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    h.suggestion.invalidate('new-round', 's1');
    h.state.current = {id: 's1'};
    h.suggestion.resume();
    assert.equal(h.sent.length, 0);
});

test('别的会话的新一轮不清掉本会话的候选（主对话与子代理交错）', () => {
    const h = makeHarness();
    h.suggestion.remember(h.snapshot());
    h.suggestion.invalidate('new-round', 'sub-1');
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 1);
});

test('压缩中结束：挂起，压缩结束后补发', () => {
    const h = makeHarness({idle: false});
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    for (let i = 0; i < 6; i += 1) h.fireTimers();
    assert.equal(h.sent.length, 0, '压缩期间不发');
    assert.equal(h.suggestion.snapshot().parked, 1, '重试用完后应挂起');

    h.state.idle = true;
    h.suggestion.resume();
    assert.equal(h.sent.length, 1);
});

test('输入框非空 / 来源变化：不挂起（这次真的不该给）', () => {
    const busyBox = makeHarness({input: {empty: false, attachments: 0, composing: false}});
    busyBox.suggestion.remember(busyBox.snapshot());
    busyBox.suggestion.complete(busyBox.meta());
    assert.equal(busyBox.suggestion.snapshot().parked, 0);

    const changed = makeHarness();
    changed.suggestion.remember(changed.snapshot());
    changed.state.source = {account: {id: 'a9', baseURL: 'https://x.example/v1'}, entry: {id: 'e9', model: 'm9'}};
    changed.suggestion.complete(changed.meta());
    assert.equal(changed.suggestion.snapshot().parked, 0);
});

test('子代理会话（parentSessionId）：不建候选、也不挂起', () => {
    const h = makeHarness({session: {id: 's1', messages: [], parentSessionId: 'p1'}});
    h.suggestion.remember(h.snapshot());
    assert.equal(h.suggestion.snapshot().hasCandidate, false);
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 0);
    assert.equal(h.suggestion.snapshot().parked, 0);
});
