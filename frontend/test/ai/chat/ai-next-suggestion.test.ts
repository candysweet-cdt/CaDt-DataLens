// ai-next-suggestion.test.ts：预测下一句的协调器（一测一实例，不碰 DOM）。
//
// 钉五件事：① 只在自然完成 + 来源可复用 + 会话不忙时发一次；② 同轮去重；
// ③ 建议按会话常驻：后台会话也发，切过去/清空输入就显示，本会话新一轮才作废，
//    切模型 / 换账号 / 换端点 / 设置保存都**不作废**；④ 迟到 / 别窗口的事件不能发布或复活预览；⑤ 清洗与 Tab 终检。
import {clearSuggestionStyle, learnSuggestionStyle, suggestionStyleHint, suggestionStyleSummary} from '../../../src/core/ai-settings/suggestion-style.ts';
import {AI_STYLE_SAMPLES_KEY} from '../../../src/core/storage-keys.ts';
import {AI_BEHAVIOR_SAMPLES_KEY} from '../../../src/core/storage-keys.ts';
import {behaviorProfileText, clearSuggestionBehavior, learnSuggestionBehavior, suggestionBehaviorHint} from '../../../src/core/ai-settings/suggestion-behavior.ts';
import {readPageField, writePageField} from '../../../src/core/ai-settings/page-fields.ts';
import {buildSuggestionContext, captureSuggestionTurns} from '../../../src/ai/chat/ai-suggestion-context.ts';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createAINextSuggestion, AI_SUGGEST_TIMEOUT_MS, AI_SUGGEST_MAX_TOKENS} from '../../../src/ai/chat/ai-next-suggestion.ts';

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
    const profileCalls: any[] = [];
    const contextTargets: any[] = [];
    const deps: any = {
        getConfig: () => config,
        sendChat: (id: string, cfg: any, messages: any[], tools: any[], retryMax: number) => {
            sent.push({id, cfg, messages, tools, retryMax});
            return Promise.resolve();
        },
        cancelChat: (id: string) => cancelled.push(id),
        helperModelTarget: () => over.helperState
            || (over.helper ? {state: 'ready', account: over.helper.account, entry: over.helper.entry}
                : (over.helperUnavailable ? {state: 'unavailable'} : {state: 'none'})),
        configForProfile: (account: any, entry: any) => {
            profileCalls.push({account, entry});
            return {
                provider: account && account.provider ? account.provider : 'openai',
                model: (entry && entry.model) || 'm1',
                baseURL: (account && account.baseURL) || 'https://api.openai.com/v1',
                temperature: 0.2,
                ...(over.helperCfgOverride ? over.helperCfgOverride(account, entry) : {}),
            };
        },
        sessionById: (id: string) => (id === session.id ? session : null),
        currentSession: () => state.current,
        isOpen: () => state.open,
        sourceModelRef: () => state.source,
        inputState: () => state.input,
        canSuggest: () => state.idle,
        contextWindowOf: (target: any) => {
            contextTargets.push(target);
            return over.windowFn ? over.windowFn(target) : state.window;
        },
        estimateTokens: () => 500,
        ui: {show: (text: string) => shown.push(text), clear: () => shown.push('')},
        warn: (text: string) => warns.push(text),
        now: () => state.nowMs,
        timer: {schedule: (fn: () => void, ms: number) => {
            state.seq += 1;
            state.timers.set(state.seq, {fn, at: state.nowMs + ms});
            return state.seq;
        },
        cancel: (id: number) => state.timers.delete(id)},
    };
    const suggestion = createAINextSuggestion(deps);
    function fireTimers(until = Number.MAX_SAFE_INTEGER) {
        for (const [id, timer] of [...state.timers]) {
            if (timer.at > until) continue;
            state.timers.delete(id);
            timer.fn();
        }
    }
    const snapshot = (patch: any = {}) => ({
        sessionId: 's1',
        roundId: 's1#1-1',
        messages: [{role: 'user', content: '帮我看看这个函数'}],
        tools: [{name: 'read_file'}],
        profileCfg: {model: 'm1', baseURL: 'https://api.openai.com/v1', temperature: 0.2},
        ...patch,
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
    return {suggestion, deps, config, state, sent, cancelled, shown, warns, profileCalls, contextTargets, snapshot, meta, fireTimers};
}

function sendOnce(h: Harness) {
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    return h.sent[0];
}

/** 发出预测 + 收到一条建议并发布。返回请求 id。 */
function publishOnce(h: Harness, text = '补上测试') {
    const req = sendOnce(h);
    h.suggestion.handleStreamEvent('ai-chunk', {id: req.id, delta: text});
    h.suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: true});
    return req.id;
}

test('评价绑定单次预测，主面板和侧聊可改评、撤回；关闭的菜单不能串到新会话',async()=>{
    const h=makeHarness();
    const events:any[]=[];
    h.deps.recordEffect=(raw:string)=>{events.push(JSON.parse(raw));};
    const side=h.suggestion.mountView('s1',h.deps);
    const id=publishOnce(h);
    assert.doesNotMatch(JSON.stringify(events),/补上测试/);
    const editor=h.suggestion.review()!;
    await editor.set('close');
    assert.equal(side.review()?.reason,'close');
    assert.equal(events.at(-1).review.id,id);
    assert.equal(h.suggestion.snapshot().showing,'补上测试');
    await side.review()!.set('intent');
    assert.equal(events.at(-1).review.surface,'side');
    assert.equal(h.suggestion.review()?.reason,'intent');
    await editor.set();
    assert.deepEqual(events.at(-1),{suggestionEvent:'unreview',review:{id}});
    h.suggestion.dismiss();
    await assert.rejects(editor.set('exact'),/已失效/);
    assert.equal(events.filter(r=>r.review).length,3);
    side.dispose();
});

test('刚评价即修改后发送，串行写入最终结果；不记录实际正文、会话标识或账号',async()=>{
    const h=makeHarness({helper:{account:{name:'private-account'},entry:{model:'aux'}}});
    const samples:any[]=[];
    h.deps.recordEffect=(raw:string)=>{const {review}=JSON.parse(raw);if (review) samples.push(review);};
    publishOnce(h);
    const saved=h.suggestion.review()!.set('exact');
    h.suggestion.adopt();
    const finish=h.suggestion.prepareSend('补上测试和内部日志');
    h.suggestion.invalidate('send');
    finish!();
    await saved;
    await new Promise(resolve=>setImmediate(resolve));
    const result=samples.at(-1);
    assert.equal(result.outcome,'edited');
    assert.equal(result.sharedChars,4);
    assert.equal(result.target,'helper');
    assert.equal(result.sourceModel,'m1');
    assert.equal(result.model,'aux');
    assert.doesNotMatch(JSON.stringify(samples),/内部日志|private-account|sessionId|baseURL|函数少了/);
});

test('评价失败不变更已保存的选项，撤回完成后不因采纳复活',async()=>{
    const h=makeHarness();
    let fail=false;
    const writes:string[]=[];
    h.deps.recordEffect=(raw:string)=>{const msg=JSON.parse(raw);if (msg.review) writes.push(msg.suggestionEvent);return fail?'写入失败':'';};
    publishOnce(h);
    await h.suggestion.review()!.set('repeat');
    fail=true;
    await assert.rejects(h.suggestion.review()!.set('close'),/写入失败/);
    assert.equal(h.suggestion.review()?.reason,'repeat');
    fail=false;
    const removed=h.suggestion.review()!.set();
    h.suggestion.adopt();
    await removed;
    await new Promise(resolve=>setImmediate(resolve));
    assert.deepEqual(writes,['review','review','unreview']);
});

test('预测共用一份记录，Tab 只采纳本输入框对应的会话，卸载清除覆盖层',()=>{
    const h=makeHarness(), session=h.state.current;
    h.state.current={...session,id:'other'};
    const seen:string[]=[];
    const side=h.suggestion.mountView('s1',{currentSession:()=>session,isOpen:()=>true,
        inputState:h.deps.inputState,ui:{show:text=>seen.push(text),clear:()=>seen.push('')}});
    publishOnce(h);
    assert.equal(h.sent.length,1);
    assert.equal(h.suggestion.adopt(),null);
    assert.equal(side.adopt(),'补上测试');
    h.suggestion.sync();
    side.dispose();
    assert.equal(seen.at(-1),'');
    assert.equal(side.adopt(),null);
});

test('输入建议：独立模型错误和超时才通知，取消、过滤、跳过及跟随来源不弹', () => {
    for (const mode of ['source', 'skip', 'cancel', 'filter', 'empty', 'error', 'timeout']) {
        const h = makeHarness({helper: mode === 'source' ? null : {account: {id: 'aux'}, entry: {model: 'm2'}}});
        const notices = [];
        h.deps.notifyFailure = (...args) => notices.push(args);
        if (mode === 'skip') h.state.idle = false;
        const req = sendOnce(h);
        if (mode === 'skip') assert.equal(req, undefined);
        else {
            if (mode === 'timeout') h.fireTimers();
            if (mode === 'cancel') h.suggestion.handleStreamEvent('ai-error', {id: req.id, message: '预测请求未完成'});
            if (mode === 'filter') h.suggestion.handleStreamEvent('ai-toolcall', {id: req.id});
            if (mode === 'empty') h.suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: true});
            // 已结束任务的迟到事件不得再次通知。
            h.suggestion.handleStreamEvent('ai-error', {id: req.id, message: 'HTTP 503'});
        }
        assert.equal(notices.length, ['error', 'timeout'].includes(mode) ? 1 : 0, mode);
        if (notices.length) {
            assert.match(notices[0][0], /输入建议/);
            assert.match(notices[0][1], mode === 'timeout' ? /超时/ : /HTTP 503/);
        }
    }
});

// ===== 发起条件 =====
test('自然完成 + 来源可复用：发一次预测，参数受约束', () => {
    const h = makeHarness();
    const req = sendOnce(h);
    assert.ok(req, '应发起预测');
    assert.equal(req.retryMax, 0);
    assert.equal(req.cfg.predictNext, true);
    assert.equal(req.cfg.maxTokens, AI_SUGGEST_MAX_TOKENS);
    assert.equal(req.tools.length, 0);
    const last = req.messages[req.messages.length - 1];
    assert.equal(last.role, 'user');
    assert.match(last.content, /用户自己的口吻/);
    assert.match(last.content, /追问/, '用户自己的问句必须被允许（不能只许祈使句）');
    assert.match(last.content, /不要输出思考过程/, '关思考不生效的模型会把思考当正文，指令侧要讲死');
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

test('会话忙 / 有子代理在跑（canSuggest=false）：不发', () => {
    const h = makeHarness({idle: false});
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 0);
    assert.ok(h.warns.some((line) => line.includes('会话忙或有子代理在跑')), h.warns.join('\n'));
});

test('计划模式会话：不建候选、不发起预测', () => {
    const h = makeHarness({session: {id: 's1', messages: [], planMode: true}});
    h.suggestion.remember(h.snapshot());
    assert.equal(h.suggestion.snapshot().hasCandidate, false);
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 0);
    assert.ok(h.warns.some((line) => line.includes('计划模式下不预测')), h.warns.join('\n'));
});

test('排队期间切进计划模式：不发预测并写诊断', () => {
    const h = makeHarness();
    h.suggestion.remember(h.snapshot());
    h.deps.sessionById('s1').planMode = true;
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 0);
    assert.ok(h.warns.some((line) => line.includes('计划模式下不预测')), h.warns.join('\n'));
});

test('进入计划模式（invalidate plan）：已有建议与在途请求作废', () => {
    const h = makeHarness();
    publishOnce(h);
    h.deps.sessionById('s1').planMode = true;
    h.suggestion.invalidate('plan', 's1');
    assert.equal(h.suggestion.snapshot().suggestions, 0);
    assert.equal(h.suggestion.snapshot().showing, '');
    assert.equal(h.suggestion.adopt(), null);

    const h2 = makeHarness();
    const req = sendOnce(h2);
    h2.deps.sessionById('s1').planMode = true;
    h2.suggestion.invalidate('plan', 's1');
    assert.equal(h2.cancelled.includes(req.id), true);
    assert.equal(h2.suggestion.snapshot().inflight, 0);
});

test('计划模式下在途结果丢弃；呈现态隐藏且不可采纳', () => {
    const h = makeHarness();
    const req = sendOnce(h);
    h.deps.sessionById('s1').planMode = true;
    h.suggestion.handleStreamEvent('ai-chunk', {id: req.id, delta: '补上测试'});
    h.suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: true});
    assert.equal(h.suggestion.snapshot().showing, '');
    assert.equal(h.suggestion.snapshot().suggestions, 0);

    const h2 = makeHarness();
    publishOnce(h2);
    h2.deps.sessionById('s1').planMode = true;
    h2.suggestion.sync();
    assert.equal(h2.suggestion.snapshot().showing, '');

    const h3 = makeHarness();
    publishOnce(h3);
    h3.deps.sessionById('s1').planMode = true;
    assert.equal(h3.suggestion.adopt(), null, '未 sync 也不能采纳');
});

test('同轮只发一次：重复完成事件不去重失败', () => {
    const h = makeHarness();
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 1);
});

test('在途期间切换来源（模型 / 账号 / 端点）：已发出的预测照常发布', () => {
    // 实测 bug：预测请求在途时切换模型，建议被丢弃（显示一下就没了）。建议文本与模型无关，
    // 在途期间换来源不丢结果。
    for (const source of [
        {account: {id: 'a1', baseURL: 'https://api.openai.com/v1'}, entry: {id: 'e2', model: 'm2'}},
        {account: {id: 'a2', baseURL: 'https://api.openai.com/v1'}, entry: {id: 'e1', model: 'm1'}},
        {account: {id: 'a1', baseURL: 'https://api.deepseek.com/v1'}, entry: {id: 'e1', model: 'm1'}},
    ]) {
        const h = makeHarness();
        const req = sendOnce(h);
        h.state.source = source;
        h.suggestion.handleStreamEvent('ai-chunk', {id: req.id, delta: '补上测试'});
        h.suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: true});
        assert.equal(h.suggestion.snapshot().showing, '补上测试', '应照常发布：' + JSON.stringify(source));
        assert.equal(h.suggestion.snapshot().suggestions, 1);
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

test('无辅助模型时复用来源快照的 profileCfg，而不是重新解析', () => {
    const h = makeHarness();
    const snap = h.snapshot();
    snap.profileCfg.temperature = 0.7;
    h.suggestion.remember(snap);
    h.suggestion.complete(h.meta());
    assert.equal(h.sent[0].cfg.temperature, 0.7);
});

// ===== 常驻与显示（用户口径：后台也发，直到本会话开新一轮）=====
test('后台会话（不在当前 / 面板关着）照样发，切过去就能看到', () => {
    const h = makeHarness({current: {id: 'other'}, open: false});
    publishOnce(h);
    assert.equal(h.sent.length, 1, '后台轮次也要发请求');
    assert.equal(h.suggestion.snapshot().suggestions, 1, '建议按会话存下来');
    assert.equal(h.suggestion.snapshot().showing, '', '不是当前会话 / 面板关着时不显示');

    h.state.current = {id: 's1'};
    h.state.open = true;
    h.suggestion.sync();
    assert.equal(h.suggestion.snapshot().showing, '补上测试');
});

test('输入框有字时隐藏、清空后又回来（记录不丢）', () => {
    const h = makeHarness();
    publishOnce(h);
    assert.equal(h.suggestion.snapshot().showing, '补上测试');

    h.state.input = {empty: false, attachments: 0, composing: false};
    h.suggestion.invalidate('input');
    assert.equal(h.suggestion.snapshot().showing, '', '打字时藏起来');
    assert.equal(h.suggestion.snapshot().suggestions, 1, '记录还在');

    h.state.input = {empty: true, attachments: 0, composing: false};
    h.suggestion.invalidate('input');
    assert.equal(h.suggestion.snapshot().showing, '补上测试', '清空输入区后重新显示');
});

test('切到别的会话看不到本会话的建议，切回来还在', () => {
    const h = makeHarness();
    publishOnce(h);
    h.state.current = {id: 'other'};
    h.suggestion.invalidate('switch-session');
    assert.equal(h.suggestion.snapshot().showing, '');
    h.state.current = {id: 's1'};
    h.suggestion.invalidate('switch-session');
    assert.equal(h.suggestion.snapshot().showing, '补上测试');
});

test('本会话开新一轮：建议作废；别的会话开新一轮：不动它', () => {
    const h = makeHarness();
    publishOnce(h);
    h.suggestion.invalidate('new-round', 'sub-1');
    assert.equal(h.suggestion.snapshot().showing, '补上测试', '别的会话不许清');
    assert.equal(h.suggestion.snapshot().suggestions, 1);

    h.suggestion.invalidate('new-round', 's1');
    assert.equal(h.suggestion.snapshot().showing, '');
    assert.equal(h.suggestion.snapshot().suggestions, 0);
    assert.ok(h.warns.some((line) => line.includes('预览已清除（new-round）')), h.warns.join('\n'));
});

test('设置保存：功能仍开启时建议保留（切模型也经 config-saved）；关掉功能才清空', () => {
    // 实测 bug：切换模型 → saveAIConfig → onSaved → invalidate('config-saved') 把全部建议清掉，
    // 输入框的预测覆盖层随之消失。
    const h = makeHarness();
    publishOnce(h);
    h.suggestion.invalidate('config-saved');
    assert.equal(h.suggestion.snapshot().suggestions, 1, '仍开启时不清空');
    assert.equal(h.suggestion.snapshot().showing, '补上测试', '预览照旧显示');
    assert.equal(h.suggestion.adopt(), '补上测试', '仍可 Tab 采纳');

    // 关掉「预测下一句」后再保存：旧建议一并清空，免得重新打开时冒出上一轮的旧句子。
    const h2 = makeHarness();
    publishOnce(h2);
    h2.config.suggestNext = false;
    h2.suggestion.invalidate('config-saved');
    assert.equal(h2.suggestion.snapshot().suggestions, 0);
    assert.equal(h2.suggestion.snapshot().showing, '');
    h2.config.suggestNext = true;
    h2.suggestion.sync();
    assert.equal(h2.suggestion.snapshot().showing, '', '重新打开不会复活旧建议');
});

test('切模型（来源变化）：显示期间建议保留，sync 不丢弃，仍可 Tab 采纳', () => {
    const h = makeHarness();
    publishOnce(h);
    h.state.source = {account: {id: 'a9', baseURL: 'https://x.example/v1'}, entry: {id: 'e9', model: 'm9'}};
    h.suggestion.sync();
    assert.equal(h.suggestion.snapshot().showing, '补上测试');
    assert.equal(h.suggestion.snapshot().suggestions, 1);
    assert.equal(h.warns.some((line) => line.includes('来源模型 / 端点已变化')), false, '不再以来源变化为由清除预览');

    // 完整走一遍切模型链路：switchModel → saveConfig → onSaved → invalidate('config-saved')
    h.suggestion.invalidate('config-saved');
    assert.equal(h.suggestion.snapshot().showing, '补上测试', '切模型后覆盖层仍在');
    assert.equal(h.suggestion.adopt(), '补上测试');
});

test('关闭设置：请求前不发，已有的也不显示、不可采纳', () => {
    const h = makeHarness();
    h.config.suggestNext = false;
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 0);

    const h2 = makeHarness();
    publishOnce(h2);
    h2.config.suggestNext = false;
    h2.suggestion.sync();
    assert.equal(h2.suggestion.snapshot().showing, '');
    assert.equal(h2.suggestion.adopt(), null);
});

// ===== 发布 / 清洗 / 采纳 =====
test('发布：清洗首行 / 引号 / 「建议」前缀；Tab 采纳后记录仍在、删掉文字又出现', () => {
    const h = makeHarness();
    publishOnce(h, '“建议：补上测试”\n第二行不要');
    assert.equal(h.suggestion.snapshot().showing, '补上测试');
    assert.equal(h.suggestion.adopt(), '补上测试');
    assert.equal(h.suggestion.snapshot().showing, '');
    assert.equal(h.suggestion.snapshot().suggestions, 1, '采纳不消费记录（删掉文字还要能再看到）');
    assert.equal(h.suggestion.adopt(), null, '覆盖层已藏起来，不能连按 Tab 重复写入');

    // 采纳后输入框有字 → 藏起来；用户把文字删光 → 建议重新出现，可再次采纳
    h.state.input = {empty: false, attachments: 0, composing: false};
    h.suggestion.invalidate('input');
    assert.equal(h.suggestion.snapshot().showing, '');
    h.state.input = {empty: true, attachments: 0, composing: false};
    h.suggestion.invalidate('input');
    assert.equal(h.suggestion.snapshot().showing, '补上测试');
    assert.equal(h.suggestion.adopt(), '补上测试');
});

test('清洗引号：句中引用术语的成对引号不动，只摘包裹引号（成对）与落单的半边', () => {
    // 实测（2026-12-19 截图）：模型给的是“徽标改成「视点」”，句尾的闭引号被当成包裹摘掉，
    // 输入框里只剩“徽标改成「视点”。句首一侧是同一个问题的镜像（“「执行中」挪到左边”）。
    for (const text of [
        '徽标改成「视点」',
        '「执行中」挪到左边',
        '把「执行中」改成「进行中」',
        '“正在思考…”也放进引用块',
        '把耗时单位改成 "ms"',
    ]) {
        const h = makeHarness();
        publishOnce(h, text);
        assert.equal(h.suggestion.snapshot().showing, text, '应原样保留：' + text);
    }
    const cases: Array<[string, string]> = [
        ['「按这个方案实现」', '按这个方案实现'],
        ['「按这个方案实现。」', '按这个方案实现'],
        ['“徽标改成「视点」”', '徽标改成「视点」'],
        ['建议：“补上测试”', '补上测试'],
        ['“建议：补上测试', '补上测试'],
        ['按这个方案实现”', '按这个方案实现'],
    ];
    for (const [raw, want] of cases) {
        const h = makeHarness();
        publishOnce(h, raw);
        assert.equal(h.suggestion.snapshot().showing, want, '清洗结果：' + raw);
    }
});

test('采纳后真正发出去（新轮）：记录才作废', () => {
    const h = makeHarness();
    publishOnce(h);
    assert.equal(h.suggestion.adopt(), '补上测试');
    h.suggestion.invalidate('new-round', 's1');
    assert.equal(h.suggestion.snapshot().suggestions, 0);
    h.state.input = {empty: true, attachments: 0, composing: false};
    h.suggestion.invalidate('input');
    assert.equal(h.suggestion.snapshot().showing, '', '新轮之后不再出现');
});

test('隐藏状态下 Tab 不采纳（有字时保留正常 Tab 导航）', () => {
    const h = makeHarness();
    publishOnce(h);
    h.state.input = {empty: false, attachments: 0, composing: false};
    h.suggestion.invalidate('input');
    assert.equal(h.suggestion.adopt(), null);
    assert.equal(h.suggestion.snapshot().suggestions, 1);
});

test('切到别的会话时 Tab 不采纳', () => {
    const h = makeHarness();
    publishOnce(h);
    h.state.current = {id: 's2'};
    assert.equal(h.suggestion.adopt(), null);
});

test('清洗拒绝：超长 / JSON / 标签 / 空', () => {
    for (const text of ['x'.repeat(120), '{"a":1}', '<b>提示</b>', '   ', '```js']) {
        const h = makeHarness();
        publishOnce(h, text);
        assert.equal(h.suggestion.snapshot().showing, '', '应丢弃：' + text);
        assert.equal(h.suggestion.snapshot().suggestions, 0);
        assert.equal(h.suggestion.adopt(), null);
    }
});

test('用户口吻：只丢「助手征询」与「原样复述」，用户的追问照常保留', () => {
    // 实测坏输出：助手结尾问「需要我按这个方案实现吗？」，模型把它抄成建议，
    // 输入框里出现一句问用户的疑问句（2026-12-08 截图）。
    for (const bad of [
        '需要我按这个方案实现吗？',
        '需要我按这个方案实现吗',
        '要不要我按这个方案改',
        '我可以直接改吗',
        '我来改这段代码', 'Would you like me to run tests?', '1. 补上测试',
    ]) {
        const h = makeHarness();
        publishOnce(h, bad);
        assert.equal(h.suggestion.snapshot().showing, '', '应丢弃：' + bad);
    }
    // 用户自己的追问必须留下（用户就是会接着问），祈使句当然也留
    for (const good of [
        '按这个方案实现',
        '按这个方案实现吧',
        '这个方案有什么风险？',
        '为什么不能直接改配置',
        '能加个快捷键吗', '输出一份对比表', '你说的缓存是指哪一层？', '我可以先只看差异吗？',
        '我来补测试，你先改实现', '「旧名称」改成「新名称」', 'Can you explain why this is slow?',
        '跑一遍测试',
    ]) {
        const h = makeHarness();
        publishOnce(h, good);
        assert.equal(h.suggestion.snapshot().showing, good, '应保留：' + good);
    }
});

test('原样复述回复的最后一句：丢弃（但只认整句相同）', () => {
    const h = makeHarness();
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta({assistant: {content: '方案写在这里。需要我按这个方案实现吗？'}}));
    const id = h.sent[0].id;
    h.suggestion.handleStreamEvent('ai-chunk', {id, delta: '需要我按这个方案实现吗？'});
    h.suggestion.handleStreamEvent('ai-done', {id, naturalEnd: true});
    assert.equal(h.suggestion.snapshot().showing, '');

    const h2 = makeHarness();
    h2.suggestion.remember(h2.snapshot());
    h2.suggestion.complete(h2.meta({assistant: {content: '需要我按这个方案实现吗？'}}));
    const id2 = h2.sent[0].id;
    h2.suggestion.handleStreamEvent('ai-chunk', {id: id2, delta: '按这个方案实现'});
    h2.suggestion.handleStreamEvent('ai-done', {id: id2, naturalEnd: true});
    assert.equal(h2.suggestion.snapshot().showing, '按这个方案实现', '对提问的回答是整句不同的子串，必须保留');
});

test('近似复述助手回复（聊天模式问候）：改字抄回来也丢弃，正常回答不误杀', () => {
    // 实测（2026-12-27 截图，聊天模式第一轮）：助手回「你好，橙天赪，有什么想聊的，
    // 或者需要我帮忙看的吗？」，预测出来的是「你好，橙天赪，有什么想聊的或需要帮忙看的？」
    // （删了「者」「我」「吗」）——整句相同的闸拦不住改字复述。
    const h = makeHarness();
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta({assistant: {content: '你好，橙天赪，有什么想聊的，或者需要我帮忙看的吗？'}}));
    const id = h.sent[0].id;
    h.suggestion.handleStreamEvent('ai-chunk', {id, delta: '你好，橙天赪，有什么想聊的或需要帮忙看的？'});
    h.suggestion.handleStreamEvent('ai-done', {id, naturalEnd: true});
    assert.equal(h.suggestion.snapshot().showing, '');
    assert.equal(h.suggestion.snapshot().suggestions, 0);
    assert.ok(h.warns.some((line) => line.includes('模型输出无法作为建议')), h.warns.join('\n'));

    // 对助手提问的简短回答（Dice 0.78 / 0.84）不能误杀
    for (const answer of ['按这个方案实现', '按这个方案实现吧']) {
        const h2 = makeHarness();
        h2.suggestion.remember(h2.snapshot());
        h2.suggestion.complete(h2.meta({assistant: {content: '需要我按这个方案实现吗？'}}));
        const id2 = h2.sent[0].id;
        h2.suggestion.handleStreamEvent('ai-chunk', {id: id2, delta: answer});
        h2.suggestion.handleStreamEvent('ai-done', {id: id2, naturalEnd: true});
        assert.equal(h2.suggestion.snapshot().showing, answer, '正常回答应保留：' + answer);
    }
});

test('预测请求被 length 截断：完整一句采用，半句丢弃并说清是「预测请求自己的终态」', () => {
    // 实测：sensenova-6.8-flash 默认走思考链，96 token 预算全被吃掉，finish_reason=length。
    // 这里说的是**预测请求**的终态，主轮此时已经自然结束。
    const full = makeHarness();
    const req = sendOnce(full);
    full.suggestion.handleStreamEvent('ai-chunk', {id: req.id, delta: '按这个方案实现。'});
    full.suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: false, finishReason: 'length'});
    assert.equal(full.suggestion.snapshot().showing, '按这个方案实现', '完整一句应当采用');

    const half = makeHarness();
    const req2 = sendOnce(half);
    half.suggestion.handleStreamEvent('ai-chunk', {id: req2.id, delta: '按这个方案'});
    half.suggestion.handleStreamEvent('ai-done', {id: req2.id, naturalEnd: false, finishReason: 'length'});
    assert.equal(half.suggestion.snapshot().showing, '', '半句不要');
    assert.ok(half.warns.some((line) => line.includes('预测请求被截断') && line.includes('不是主轮')), half.warns.join('\n'));

    // 其它非自然终态（拒绝 / 未结清工具）依旧整条丢弃
    const refused = makeHarness();
    const req3 = sendOnce(refused);
    refused.suggestion.handleStreamEvent('ai-chunk', {id: req3.id, delta: '按这个方案实现。'});
    refused.suggestion.handleStreamEvent('ai-done', {id: req3.id, naturalEnd: false, finishReason: 'content_filter'});
    assert.equal(refused.suggestion.snapshot().showing, '');
});

test('有引用 / 附件时隐藏：附件清掉又回来（与输入框非空同一套显示判定）', () => {
    const h = makeHarness();
    publishOnce(h);
    assert.equal(h.suggestion.snapshot().showing, '补上测试');

    h.state.input = {empty: true, attachments: 1, composing: false};
    h.suggestion.invalidate('attachment');
    assert.equal(h.suggestion.snapshot().showing, '', '有附件时不显示（引用也是一条附件）');
    assert.equal(h.suggestion.snapshot().suggestions, 1);

    h.state.input = {empty: true, attachments: 0, composing: false};
    h.suggestion.invalidate('attachment-remove');
    assert.equal(h.suggestion.snapshot().showing, '补上测试', '移除附件后回来');
});

test('旁白 / 元描述丢弃：只写那句话本身', () => {
    // 实测（2026-12-08）：模型不写那句话，而是解释它是什​么——
    // 「用户说「加吧」或「按这个方案实现」，这是在确认要添加联动功能」
    for (const bad of [
        '用户说「加吧」或「按这个方案实现」，这是在确认要添加联动功能',
        '用户会说「加吧」来确认',
        '这是在确认要添加联动功能',
        '这句话是在同意实现方案',
        '答案是「按这个方案实现」',
        // 实测（2026-12-09）：英文旁白同样丢弃——模型用第三人称描述那句话，
        // 「The user wants me to delete the nul file.」而不是给出用户口吻的那句话。
        'The user wants me to delete the nul file.',
        'The user wants me to delete the nul file',
        'This means the user agrees to the plan',
        'The answer is to implement the plan',
        // 实测（2026-12-09，sensenova-6.8-flash 无视 reasoning_effort=none）：整段思考混进
        // 正文，复述了预测指令本身 / 自报「我在预测」——用户不会这样写自己要说的话。
        '用户问的是「根据上面这条回复，直接写出用户接下来最可能输入的那一句话」。我需要预测用户会说什么',
        '我需要预测用户会说什么',
        'Predicting what the user will say next',
        'Based on the above reply, the user will likely ask to run the tests.',
    ]) {
        const h = makeHarness();
        publishOnce(h, bad);
        assert.equal(h.suggestion.snapshot().showing, '', '应丢弃旁白：' + bad);
    }
    // 正常的一句话照旧放行（含英文祈使句——真正的用户口吻；含「用户」「我需要」开头的
    // 需求描述——那也可能是用户真会发的内容，不能一刀切）
    for (const good of [
        '按这个方案实现', '加吧', '这个方案有什么风险？', 'Delete the nul file', 'Run the tests again',
        '用户列表加个搜索框', '用户要能看到历史记录', '我需要先看下这个文件',
    ]) {
        const h = makeHarness();
        publishOnce(h, good);
        assert.equal(h.suggestion.snapshot().showing, good, '应保留：' + good);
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
        assert.equal(h.suggestion.snapshot().inflight, 0);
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
    assert.equal(h.suggestion.snapshot().inflight, 0);
    h.suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: true});
    assert.equal(h.suggestion.snapshot().showing, '');
    assert.ok(h.warns.some((line) => line.includes('超时')), h.warns.join('\n'));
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
    h.suggestion.invalidate('new-round', 's1');
    assert.equal(h.cancelled.filter((id) => id === pendingId).length, 1);
    resolveSend();
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(h.cancelled.filter((id) => id === pendingId).length, 2, '决议后应补取消');
});

test('子代理会话（parentSessionId）：不建候选', () => {
    const h = makeHarness({session: {id: 's1', messages: [], parentSessionId: 'p1'}});
    h.suggestion.remember(h.snapshot());
    assert.equal(h.suggestion.snapshot().hasCandidate, false);
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 0);
});

test('预测自然或截断收尾后立即放行下一轮，迟到绑定回执不误取消', async () => {
    for (const truncated of [false, true]) {
        const h = makeHarness();
        const req = sendOnce(h);
        h.suggestion.handleStreamEvent('ai-chunk', {id: req.id, delta: '补上测试。'});
        h.suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: !truncated, finishReason: truncated ? 'length' : 'stop'});
        assert.equal(h.suggestion.snapshot().inflight, 0);
        assert.equal(h.state.timers.size, 0);
        await Promise.resolve();
        h.fireTimers();
        assert.deepEqual(h.cancelled, []);
        h.suggestion.remember(h.snapshot({roundId: 's1#2'}));
        h.suggestion.complete(h.meta({roundId: 's1#2'}));
        assert.equal(h.sent.length, 2);
    }
});

test('来源或开关在排队期间变化，不向旧账号发下一句请求', () => {
    for (const change of ['endpoint', 'disabled']) {
        const h = makeHarness();
        h.suggestion.remember(h.snapshot());
        if (change === 'endpoint') h.state.source.account.baseURL = 'https://other.invalid/v1';
        else h.config.suggestNext = false;
        h.suggestion.complete(h.meta());
        assert.equal(h.sent.length, 0);
    }
});

// ===== v2 能力投影与目标选择（批次 C）=====
test('快照隔离：remember 后改原 profileCfg 的 catalogControl / levels / 请求头 / 补丁对象不影响已记住候选', () => {
    const h = makeHarness();
    const snap = h.snapshot();
    snap.profileCfg = {
        provider: 'openai', model: 'm1', baseURL: 'https://api.openai.com/v1',
        catalogControl: {version: 2, revision: 7, protocol: 'openai', model: 'm1', effort: 'supported', levels: ['low', 'high'], off: 'thinking.disabled'},
        catalogOffRequested: true,
        extraHeaders: {Authorization: 'Bearer secret', 'X-Test': 'orig'},
        extraBody: {reasoning_effort: 'high', nested: {a: [1, 2]}},
        reasoningLevels: ['low', 'high'],
    };
    h.suggestion.remember(snap);
    // 记住之后改原对象（调用方 / 插件继续用原配置）：已记住候选不受影响
    snap.profileCfg.catalogControl.levels.push('max');
    snap.profileCfg.catalogControl.off = 'forbidden';
    snap.profileCfg.extraHeaders['X-Test'] = 'changed';
    snap.profileCfg.extraHeaders.Injected = '1';
    snap.profileCfg.extraBody.nested.a.push(3);
    snap.profileCfg.reasoningLevels.push('max');
    snap.profileCfg.catalogOffRequested = false;
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 1);
    const cfg = h.sent[0].cfg;
    assert.deepEqual(cfg.catalogControl.levels, ['low', 'high']);
    assert.equal(cfg.catalogControl.off, 'thinking.disabled');
    assert.equal(cfg.catalogOffRequested, true);
    assert.deepEqual(cfg.extraHeaders, {Authorization: 'Bearer secret', 'X-Test': 'orig'});
    assert.deepEqual(cfg.extraBody, {reasoning_effort: 'high', nested: {a: [1, 2]}});
    assert.deepEqual(cfg.reasoningLevels, ['low', 'high']);
    assert.equal(cfg.predictNext, true);
    assert.equal(cfg.maxTokens, AI_SUGGEST_MAX_TOKENS);
});

test('辅助目标三态：none 不重解析并复用来源快照；ready 只解析一次；unavailable 跳过且不转发', () => {
    const none = makeHarness();
    none.suggestion.remember(none.snapshot());
    none.suggestion.complete(none.meta());
    assert.equal(none.sent.length, 1);
    assert.equal(none.profileCalls.length, 0, '无辅助模型不得调用 configForProfile（不重复 prepare）');
    assert.equal(none.contextTargets[0].account.id, 'a1', '窗口检查用来源目标');

    const ready = makeHarness({
        helper: {account: {id: 'h1', provider: 'responses', baseURL: 'https://helper.test/v1'}, entry: {id: 'he1', model: 'helper-m'}},
    });
    ready.suggestion.remember(ready.snapshot());
    ready.suggestion.complete(ready.meta());
    assert.equal(ready.sent.length, 1);
    assert.equal(ready.profileCalls.length, 1, '辅助目标只解析一次');
    assert.equal(ready.profileCalls[0].account.id, 'h1');
    assert.equal(ready.sent[0].cfg.model, 'helper-m');
    assert.equal(ready.sent[0].cfg.provider, 'responses');
    assert.equal(ready.contextTargets[0].account.id, 'h1', '窗口检查用辅助目标');

    const bad = makeHarness({helperUnavailable: true});
    bad.suggestion.remember(bad.snapshot());
    bad.suggestion.complete(bad.meta());
    assert.equal(bad.sent.length, 0, '配置失效的辅助目标不得转发到其它账号');
    assert.equal(bad.profileCalls.length, 0);
    assert.ok(bad.warns.some((line) => line.includes('辅助任务模型配置失效')), bad.warns.join('\n'));
});

test('来源签名含协议与 catalogPlatform：排队期间换协议或平台不发预测', () => {
    for (const mutate of [
        (source: any) => { source.account.provider = 'responses'; },
        (source: any) => { source.account.catalogPlatform = 'dashscope'; },
    ]) {
        const h = makeHarness();
        h.suggestion.remember(h.snapshot());
        mutate(h.state.source);
        h.suggestion.complete(h.meta());
        assert.equal(h.sent.length, 0);
    }
});

test('能力投影与请求不一致（协议 / 模型漂移）拒绝发送（来源与辅助两路）', () => {
    const h = makeHarness();
    const snap = h.snapshot();
    snap.profileCfg.provider = 'openai';
    snap.profileCfg.catalogControl = {version: 2, revision: 3, protocol: 'responses', model: 'm1', effort: 'supported'};
    h.suggestion.remember(snap);
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 0);
    assert.ok(h.warns.some((line) => line.includes('目标配置与能力投影不一致')), h.warns.join('\n'));

    const mismatchModel = makeHarness();
    const snap2 = mismatchModel.snapshot();
    snap2.profileCfg.catalogControl = {version: 2, revision: 3, protocol: 'openai', model: 'other', effort: 'unknown'};
    mismatchModel.suggestion.remember(snap2);
    mismatchModel.suggestion.complete(mismatchModel.meta());
    assert.equal(mismatchModel.sent.length, 0);

    const helperBad = makeHarness({
        helper: {account: {id: 'h1', baseURL: 'https://x'}, entry: {id: 'he', model: 'm9'}},
        helperCfgOverride: () => ({catalogControl: {version: 2, revision: 1, protocol: 'anthropic', model: 'm9', effort: 'unknown'}}),
    });
    helperBad.suggestion.remember(helperBad.snapshot());
    helperBad.suggestion.complete(helperBad.meta());
    assert.equal(helperBad.sent.length, 0, '辅助目标投影不一致也拒绝');
});

test('窗口检查按实际目标：辅助目标超窗跳过且不发送', () => {
    const h = makeHarness({
        helper: {account: {id: 'h1', baseURL: 'https://h'}, entry: {id: 'he', model: 'helper-m'}},
        windowFn: (target: any) => target.account.id === 'h1' ? 100 : 100000,
    });
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 0);
    assert.equal(h.contextTargets[0].account.id, 'h1');
    assert.ok(h.warns.some((line) => line.includes('上下文窗口不足')), h.warns.join('\n'));
});

test('诊断日志只含目标类型 / 协议 / revision / 策略，不泄露密钥、正文或自定义头', () => {
    const h = makeHarness();
    const snap = h.snapshot();
    snap.messages = [{role: 'user', content: '用户机密正文'}];
    snap.profileCfg = {
        provider: 'responses', model: 'm1', baseURL: 'https://api.openai.com/v1',
        apiKey: 'sk-secret-key', extraHeaders: {Authorization: 'Bearer hdr-secret'},
        catalogControl: {version: 2, revision: 9, protocol: 'responses', model: 'm1', effort: 'supported', off: 'effort.none'},
    };
    h.suggestion.remember(snap);
    h.suggestion.complete(h.meta());
    assert.equal(h.sent.length, 1);
    const joined = h.warns.join('\n');
    assert.ok(joined.includes('目标：source'), joined);
    assert.ok(joined.includes('protocol=responses'), joined);
    assert.ok(joined.includes('revision=9'), joined);
    assert.ok(joined.includes('policy=v2/supported/effort.none'), joined);
    assert.ok(!joined.includes('sk-secret-key'));
    assert.ok(!joined.includes('hdr-secret'));
    assert.ok(!joined.includes('用户机密正文'));
});

test('迟到完成事件不消费新候选：换轮次后旧 meta 被忽略，新候选按新 profileCfg 发送', () => {
    const h = makeHarness();
    h.suggestion.remember(h.snapshot({
        roundId: 's1#1-1',
        profileCfg: {model: 'm1', provider: 'openai', baseURL: 'https://api.openai.com/v1', temperature: 0.1},
    }));
    h.suggestion.remember(h.snapshot({
        roundId: 's1#1-2',
        profileCfg: {model: 'm1', provider: 'openai', baseURL: 'https://api.openai.com/v1', temperature: 0.9},
    }));
    h.suggestion.complete(h.meta({roundId: 's1#1-1'}));
    assert.equal(h.sent.length, 0, '迟到完成事件不能消费新候选');
    h.suggestion.complete(h.meta({roundId: 's1#1-2'}));
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].cfg.temperature, 0.9, '使用新候选的 profileCfg');
});

test('长确认回答即使与提问高度相似也保留', () => {
    const h = makeHarness();
    const answer = '按这个方案实现并补上回归测试';
    h.suggestion.remember(h.snapshot());
    h.suggestion.complete(h.meta({assistant: {content: '需要我' + answer + '吗？'}}));
    const id = h.sent[0].id;
    h.suggestion.handleStreamEvent('ai-chunk', {id, delta: answer});
    h.suggestion.handleStreamEvent('ai-done', {id, naturalEnd: true});
    assert.equal(h.suggestion.adopt(), answer);
});

test('来源与辅助预测只发近期对话文本，按窗口缩短并保留回复结尾', () => {
    for (const helper of [null, {account: {id:'a2'}, entry: {model:'m2'}}]) {
        const h = makeHarness({helper, window: 1600});
        const size = (ms: any[]) => ms.reduce((n, m) => n + m.content.length, 0);
        h.deps.estimateTokens = size;
        h.suggestion.remember(h.snapshot({messages: [
            {role:'system', content:'SECRET'}, ...Array.from({length:6}, () => ({role:'user', content:'旧'.repeat(300)})),
            {role:'user', content:'看看差异', images:['SECRET']},
            {role:'assistant', content:'SECRET', toolCalls:[{}]}, {role:'tool', content:'SECRET'},
        ]}));
        h.suggestion.complete(h.meta({assistant:{content:'长'.repeat(8000)+'需要改吗？', reasoning:'SECRET'}}));
        const req = h.sent[0];
        assert.deepEqual(req.tools, []);
        assert.doesNotMatch(JSON.stringify(req.messages), /SECRET/);
        assert.ok(size(req.messages) <= 1600 - AI_SUGGEST_MAX_TOKENS);
        assert.equal(req.messages.at(-3).content, '看看差异');
        assert.match(req.messages.at(-2).content, /需要改吗？$/);
    }
});

test('预测按末轮扩到 4/8/16/32K，历史不触发扩容，超窗时才保留首尾', () => {
    const size = (lines: any[]) => lines.reduce((n, line) => n + line.content.length, 0);
    const turns = captureSuggestionTurns([{role: 'user', content: '按计划继续'}]);
    for (const n of [3000, 6000, 12000, 24500]) {
        const answer = '开头' + '中'.repeat(n) + '关键选项' + '末尾';
        const lines = buildSuggestionContext(turns, answer, '预测', 32768, size)!;
        assert.equal(lines.at(-2)?.content, answer);
    }
    const full = buildSuggestionContext(turns, '开头' + '中'.repeat(50000) + '末尾', '预测', 100000, size)!;
    assert.match(full.at(-2)!.content, /^开头.*….+末尾$/);
    assert.ok(size(full) <= 32768);
    const many = captureSuggestionTurns(Array.from({length: 12}, (_, i) => ({role:'user', content: String(i) + '文'.repeat(900)})));
    assert.ok(size(buildSuggestionContext(many, '短回复', '预测', 32000, size)!) <= 4096);
    assert.equal(buildSuggestionContext(turns, '回答', '预测', 4000, () => NaN), null);
});

test('历史只取普通问答，过滤工具、重复明细，保留约定和关键结论', () => {
    const turns = captureSuggestionTurns([
        {role: 'system', content: 'SECRET'},
        {role: 'user', content: '约定用 TSV'},
        {role: 'assistant', content: 'SECRET', toolCalls: [{}]},
        {role: 'tool', content: 'SECRET'},
        {role: 'assistant', content: '记录 123 · 明细\n'.repeat(30) + '第二步补齐定位', thinking: 'SECRET'},
        {role: 'user', content: '下一步？'},
        {role: 'assistant', content: 'SECRET', toolCalls: [{}]},
    ]);
    const lines = buildSuggestionContext(turns, '请确认', '预测', 4096, () => 100)!;
    assert.deepEqual(lines.map(x => x.content), ['约定用 TSV','第二步补齐定位','下一步？','请确认','预测']);
});

test('行为实验两项默认关闭，设置页可分别读写', () => {
    const raw: Record<string, unknown> = {};
    for (const key of ['suggestBehavior','suggestBehaviorUse'] as const) {
        assert.equal(readPageField({} as any, key, raw), false);
        assert.equal(readPageField({} as any, key, {[key]:'true'}), false);
        writePageField(raw, key, true);
        assert.equal(readPageField({} as any, key, raw), true);
    }
});

test('行为学习只统计成功发送的选择；注入需要独立开启、足够样本及匹配选项', async t => {
    const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    const store = new Map<string,string>();
    Object.defineProperty(globalThis, 'localStorage', {configurable:true,value:{
        getItem:(k:string)=>store.get(k) ?? null, setItem:(k:string,v:string)=>store.set(k,v), removeItem:(k:string)=>store.delete(k),
    }});
    t.after(() => old ? Object.defineProperty(globalThis,'localStorage',old) : Reflect.deleteProperty(globalThis,'localStorage'));
    const reply = '启动数据已整理。趋势图和表格，先做哪个？';
    const session = {id:'s1',messages:[{role:'assistant',content:reply}]};
    const h = makeHarness({session,config:{suggestBehavior:true}});
    const flush = async () => { await globalThis.navigator?.locks?.request(AI_BEHAVIOR_SAMPLES_KEY, () => true); };
    makeHarness({session}).suggestion.prepareSend('表格')?.();
    h.suggestion.prepareSend('表格');
    await flush();
    assert.equal(store.size,0);
    for (let i=0;i<4;i++) h.suggestion.prepareSend('表格，私密正文')?.();
    await flush();
    assert.equal(suggestionBehaviorHint('进展如何', reply),'');
    h.suggestion.prepareSend('表格')?.();
    await flush();
    assert.doesNotMatch(store.get(AI_BEHAVIOR_SAMPLES_KEY)!, /私密正文|表格|启动数据|s1/);
    assert.match(behaviorProfileText().join(''),/5 次/);
    assert.match(suggestionBehaviorHint('进展如何',reply),/整理成表格/);
    assert.equal(suggestionBehaviorHint('拿曲线做开场',reply),'');
    assert.equal(suggestionBehaviorHint('进展如何','数据已整理。按时间还是区域拆分？'),'');
    assert.equal(suggestionBehaviorHint('进展如何','数据已整理成表格和曲线。按时间还是区域拆分？'),'');
    assert.match(suggestionBehaviorHint('进展如何','数据已整理。A 趋势图，B 表格。你选哪个？'),/整理成表格/);
    await learnSuggestionBehavior(reply,'暂时不看表格',false);
    assert.match(behaviorProfileText().join(''),/5 次/);
    for (const [learn,use] of [[false,true],[true,false],[true,true]]) {
        const trial = makeHarness({config:{suggestBehavior:learn,suggestBehaviorUse:use}});
        trial.suggestion.remember(trial.snapshot({messages:[{role:'user',content:'进展如何'}]}));
        trial.suggestion.complete(trial.meta({assistant:{content:reply}}));
        assert.equal(trial.sent[0].messages.at(-1).content.includes('整理成表格'),learn && use);
    }
    await learnSuggestionBehavior(reply,'画趋势图',false);
    await learnSuggestionBehavior(reply,'画趋势图',false);
    assert.equal(suggestionBehaviorHint('进展如何',reply),'');
    assert.equal(await clearSuggestionBehavior(),true);
    assert.equal(store.size,0);
});

test('忽略只作用于可见建议，跨视图清除且本轮不再恢复', () => {
    const h = makeHarness();
    const events: string[] = [];
    h.deps.recordEffect = (raw: string) => { events.push(JSON.parse(raw).suggestionEvent); };
    const side = h.suggestion.mountView('s1', h.deps);
    publishOnce(h);
    h.state.input.composing = true;
    assert.equal(side.dismiss(), false);
    h.state.input.composing = false;
    assert.equal(side.dismiss(), true);
    h.suggestion.sync();
    assert.equal(h.suggestion.adopt(), null);
    assert.equal(side.dismiss(), false);
    assert.deepEqual(events, ['requested', 'shown', 'dismissed']);
    assert.equal(h.sent.length, 1);
});

test('按建议去重，成功发送才记录编辑和原样采纳，不上传正文', () => {
    for (const [text, result] of [['补上测试','direct'], ['再补上测试','edited'], ['看看日志','abandoned']]) {
        const h = makeHarness();
        const events: any[] = [];
        h.deps.recordEffect = (raw: string) => { events.push(JSON.parse(raw)); };
        publishOnce(h);
        h.suggestion.adopt();
        h.suggestion.sync();
        h.suggestion.adopt();
        const done = h.suggestion.prepareSend(text);
        h.suggestion.invalidate('send');
        assert.equal(events.length, 3);
        done!();
        assert.deepEqual(events.map(e => e.suggestionEvent), ['requested', 'shown', 'adopted', result]);
        assert.equal(events[3].savedChars, result === 'abandoned' ? 0 : 4);
        assert.doesNotMatch(JSON.stringify(events), /测试|日志/);
    }
});

test('后台延迟展示、过滤、超时与取消独立计数', () => {
    const h = makeHarness({open:false});
    const events: string[] = [];
    h.deps.recordEffect = (raw: string) => { events.push(JSON.parse(raw).suggestionEvent); };
    publishOnce(h);
    h.state.open = true;
    h.suggestion.sync();
    for (const action of ['filtered','failed','cancelled']) {
        h.suggestion.invalidate('new-round');
        const roundId = action;
        h.suggestion.remember(h.snapshot({roundId}));
        h.suggestion.complete(h.meta({roundId}));
        const id = h.sent.at(-1).id;
        if (action === 'filtered') h.suggestion.handleStreamEvent('ai-done',{id,naturalEnd:true});
        if (action === 'failed') h.fireTimers();
        if (action === 'cancelled') h.suggestion.invalidate('send');
    }
    assert.deepEqual(events, ['requested','hidden','shown','requested','filtered','requested','failed','requested','cancelled']);
});

test('跨会话学习仅在开启并发送成功后生效，过滤直接采纳和非自然语言，清除即时生效', async t => {
    const old = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    let data = '';
    Object.defineProperty(globalThis, 'localStorage', {configurable: true, value: {
        getItem: () => data || null,
        setItem: (_: string, text: string) => { data = text; },
        removeItem: () => { data = ''; },
    }});
    t.after(() => {
        if (old) Object.defineProperty(globalThis, 'localStorage', old);
        else Reflect.deleteProperty(globalThis, 'localStorage');
    });
    const flush = async () => { await globalThis.navigator?.locks?.request(AI_STYLE_SAMPLES_KEY, () => true); };
    const h = makeHarness({config: {suggestStyle: true}});
    makeHarness().suggestion.prepareSend('请分析')?.();
    h.suggestion.prepareSend('未成功发送');
    publishOnce(h);
    const adopted = h.suggestion.adopt()!;
    h.suggestion.prepareSend(adopted)?.();
    h.suggestion.invalidate('send');
    for (const text of ['const x = 123', '[INFO] demo', '多行\n粘贴', '长'.repeat(161)]) {
        h.suggestion.prepareSend(text)?.();
    }
    await flush();
    assert.equal(JSON.parse(data).rows.length, 0);
    assert.equal(JSON.parse(data).bias[0], 3);
    await clearSuggestionStyle();
    for (const text of ['帮我分析秘密', '帮我看看', '帮我检查']) h.suggestion.prepareSend(text)?.();
    await flush();
    assert.doesNotMatch(data, /帮我|秘密/);
    const hint = suggestionStyleHint('other');
    assert.match(hint, /常用短句、常用请求语气、通常省略句末标点/);
    assert.match(hint, /帮我/);
    assert.doesNotMatch(hint, /秘密/);
    for (const suggestStyle of [undefined, false, true]) {
        const prompt = sendOnce(makeHarness({config: {suggestStyle}})).messages.at(-1).content;
        assert.equal(prompt.includes('表达习惯参考'), !!suggestStyle);
    }
    for (let i = 0; i < 200; i++) learnSuggestionStyle('old', '请继续');
    for (let i = 0; i < 8; i++) learnSuggestionStyle('new', '咋做呢？');
    await flush();
    assert.equal(JSON.parse(data).rows.length, 200);
    assert.match(suggestionStyleHint('new'), /偏口语化、常用问句/);
    assert.match(suggestionStyleHint('other'), /常用请求语气/);
    assert.equal(await clearSuggestionStyle(), true);
    assert.equal(suggestionStyleHint('new'), '');
    assert.deepEqual(suggestionStyleSummary(), {count: 0, habits: [], scenes: [], words: [], feedback: []});

    // 同条消息重复出现只计一次。第三次才保存短语，重叠短语优先保留完整表达。
    learnSuggestionStyle('a', '先捋一捋先捋一捋');
    learnSuggestionStyle('b', '先捋一捋方案');
    await flush();
    assert.doesNotMatch(data, /先捋/);
    assert.deepEqual(suggestionStyleSummary().words, []);
    learnSuggestionStyle('c', '先捋一捋思路');
    await flush();
    assert.match(suggestionStyleHint('d'), /“先捋一捋”/);
    assert.deepEqual(suggestionStyleSummary().words, ['先捋一捋']);
    assert.equal(suggestionStyleSummary().count, 3);
    assert.ok(suggestionStyleSummary().habits.includes('常用短句'));
    assert.doesNotMatch(suggestionStyleHint('d'), /“先捋”/);
    for (let i = 0; i < 3; i++) learnSuggestionStyle('b', '密码是月亮星星');
    await flush();
    assert.doesNotMatch(data, /月亮/);
    await clearSuggestionStyle();

    for (let i = 0; i < 3; i++) learnSuggestionStyle('s', '咋办呢？', '运行报错');
    for (let i = 0; i < 7; i++) learnSuggestionStyle('other', '请继续');
    await flush();
    assert.match(suggestionStyleHint('new', '运行报错'), /常用问句/);
    assert.ok(suggestionStyleSummary().scenes.some(s => s.name === '问题排查' && s.count === 3));
    assert.doesNotMatch(suggestionStyleHint('new', '继续'), /常用问句/);
    await clearSuggestionStyle();

    for (const [action, expected] of [['dismiss', -2], ['manual', 1], ['edit', 2], ['major', -1], ['rewrite', -2]] as const) {
        const v = makeHarness({config: {suggestStyle: true}});
        publishOnce(v, '补上测试');
        if (action === 'dismiss') v.suggestion.dismiss();
        else {
            if (action !== 'manual') v.suggestion.adopt();
            if (action === 'rewrite') v.suggestion.invalidate('input');
            v.suggestion.prepareSend(action === 'major' ? '换个方向' : action === 'rewrite' ? '详细说明整个项目的设计方案并且列出所有需要考虑的事项' : '补上测试吧')?.();
        }
        await flush();
        assert.equal(JSON.parse(data).bias[0], expected, action);
        await clearSuggestionStyle();
    }

    data = JSON.stringify(Array.from({length: 3}, () => ({session: 'old', flags: 1, phrase: 0})));
    assert.match(suggestionStyleHint('s'), /按你的建议/);
    for (let i = 0; i < 60; i++) {
        const text = Array.from({length: 32}, (_, j) => String.fromCharCode(0x4e00 + Math.floor(i / 3) * 32 + j)).join('');
        learnSuggestionStyle('s', text);
    }
    await flush();
    assert.equal(JSON.parse(data).rows.length, 63);
    assert.ok(new TextEncoder().encode(data).length <= 65536);
    assert.ok(JSON.parse(data).grams.filter((g: any) => g.word).length <= 50);
    await clearSuggestionStyle();
});

test('自适应仅开启时连续忽略两次跳过两轮，之后恢复', () => {
    for (const suggestAdaptive of [undefined, true]) {
        const h = makeHarness({config: {suggestAdaptive}});
        for (let i = 0; i < 5; i++) {
            h.suggestion.invalidate('new-round');
            const roundId = 'r' + i;
            h.suggestion.remember(h.snapshot({roundId}));
            h.suggestion.complete(h.meta({roundId}));
            if (i < 2) {
                const id = h.sent[i].id;
                h.suggestion.handleStreamEvent('ai-chunk', {id, delta: '补上测试'});
                h.suggestion.handleStreamEvent('ai-done', {id, naturalEnd: true});
                assert.equal(h.suggestion.dismiss(), true);
            }
            assert.equal(h.sent.length, suggestAdaptive ? [1, 2, 2, 2, 3][i] : i + 1);
        }
    }
});
