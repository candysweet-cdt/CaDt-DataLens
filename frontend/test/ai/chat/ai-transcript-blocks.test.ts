// ai-transcript-blocks.test.ts —— 轮次块与压缩摘要卡的行为测试。
//
// 架构评估提交 6：`renderTurn` + `renderArchivedSummaryCard` 共约 333 行，
// 原零测试（只有「文件里有没有这段」式的源码断言）。搬成模块后可以在最小假 DOM 上真跑：
//   ① 折叠头一轮只出一个（落在第一个可渲染段上），续段只出无头 body；
//   ② 轮次结束后丢弃「流式中手动点过」的记忆；
//   ③ 折叠开合的滚动锚定：量得到布局才补偿，量不到就跳过；
//   ④ 插话切段（整条渲染在折叠区外），已答提问卡不切段；
//   ⑤ 压缩卡：无归档/无摘要时不出现；展开态由模块自持；展开时递归渲染归档原文。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAITranscriptBlocks, processItemKind, resolveStepBlockScrollMask} from '../../../src/ai/chat/ai-transcript-blocks.ts';

// ---------- 最小假 DOM ----------
// 假元素只实现本模块用到的那一小撮 API（append / classList / dataset / listeners…），
// 对不上真实 HTMLElement 的完整形状，故返回 any：桩对象进 DOM 端口时不做形状收窄。
function fakeEl(tag = 'div'): any {
    const listeners = {};
    const el = {
        tagName: tag,
        className: '',
        innerHTML: '',
        textContent: '',
        dataset: {},
        style: {},
        children: [],
        listeners,
        scrollTop: 0,
        scrollHeight: 1000,
        clientHeight: 400,
        classList: {
            _s: new Set(),
            add(c) { this._s.add(c); },
            remove(c) { this._s.delete(c); },
            toggle(c, on) { if (on === undefined) on = !this._s.has(c); on ? this._s.add(c) : this._s.delete(c); return on; },
            contains(c) { return this._s.has(c); },
        },
        append(...nodes) { this.children.push(...nodes); },
        appendChild(node) { this.children.push(node); return node; },
        setAttribute(k, v) { this[k] = v; },
        getAttribute(k) { return this[k]; },
        addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
        getBoundingClientRect() { return {top: 0}; },
        querySelector() { return null; },
        querySelectorAll() { return this.children.filter((c) => c.className && c.className.includes('ai-process')); },
    };
    return el;
}

function installFakeDocument() {
    const previous = globalThis.document;
    // 假 document 只提供 createElement（模块唯一的 DOM 入口）；真实 Document 的其余成员
    // 本测试用不到，故 as any 赋值而不是伪造整份 Document。
    globalThis.document = {createElement: (tag) => fakeEl(tag)} as any;
    return () => { globalThis.document = previous; };
}

// ---------- 环境 ----------
// over 里的 host / live / settings / sidecarState 是各用例按需注入的开关，
// 形状随用例而变（有时给 Element，有时给 null），所以 over 标 any。
function makeEnv(over: any = {}) {
    const calls = [];
    const deps = {
        ui: {
            renderMessages: (keepScroll) => calls.push('renderMessages:' + !!keepScroll),
            renderMarkdown: (text) => { calls.push('md:' + text.slice(0, 10)); return '<p>' + text + '</p>'; },
        },
        blocks: {
            message: (message, index, session, parent, options) => {
                const base = options && Number(options.aiIndexBase);
                calls.push('msg:' + index + ':' + (message.role || message.kind || ''));
                calls.push('idx:' + (Number.isFinite(base) ? base + index : index));
            },
            thinking: () => { calls.push('thinking'); return fakeEl(); },
            changesSummary: () => { calls.push('changesSummary'); return fakeEl(); },
        },
        msgHost: () => over.host || null,
        streamOf: () => over.live || null,
        currentSession: () => null,
        settings: {aiShowThinking: true, aiAlwaysCollapse: false, ...(over.settings || {})},
        thinkFoldState: new Map(),
        noteProgrammaticScroll: (host, top) => calls.push('noteScroll:' + top),
        sidecarStateOf: () => over.sidecarState,
        fillArchivedSidecar: () => calls.push('fillSidecar'),
        openCompactSummary: () => calls.push('openSummary'),
        ...over,
    };
    return {deps, calls};
}

const userMsg = (over = {}) => ({role: 'user', content: '问', ts: 100, ...over});
const assistantMsg = (over = {}) => ({role: 'assistant', content: '答', ts: 200, ...over});
const toolMsg = (over = {}) => ({role: 'tool', name: 'x', ts: 150, ...over});

const group = (items, user) => ({items, user, startIndex: 0});

function withDom(fn) {
    return async (...args) => {
        const undo = installFakeDocument();
        try { await fn(...args); } finally { undo(); }
    };
}

// ---------- ① 折叠头只出一个 ----------

test('单聊只精简成功的文字轮，工具、失败与普通会话保持可见', withDom(async () => {
    function render(mode, extra = {}, tools = false) {
        const host = fakeEl();
        const env = makeEnv({host, settings: {aiToolChainStyle: 'quote'}});
        const items = [
            ...(tools ? [{message: toolMsg(), index: 1}] : []),
            {message: assistantMsg({status:'done', turnMs:5000, ...extra}), index:2},
        ];
        createAITranscriptBlocks(env.deps).renderTurn(group(items, userMsg()), {id:'s', mode, messages:[]}, true, host);
        assert.ok(env.calls.includes('msg:2:assistant'));
        return host.children.find(c => c.className === 'ai-process');
    }
    assert.equal(render('chat'), undefined);
    assert.ok(render('work'));
    assert.ok(render('chat', {status:'error'}));
    assert.ok(render('chat', {}, true));
    const fold = render('chat', {reasoning:'思考'});
    assert.ok(fold.classList.contains('collapsed'));
    assert.equal(fold.children[0].children[1].textContent, '思考过程');
}));

test('折叠头一轮只出一个：多段时续段是无头 body 容器', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host});
    const mod = createAITranscriptBlocks(env.deps);
    // 两条 items 段被一条插话隔开：段 0（工具）、steer、段 1（又一个工具，尾项是 done tool
    // → 终项回退到前面的 assistant）
    const g = group([
        {message: assistantMsg({status: 'done', content: '答'}), index: 1},
        {message: toolMsg({status: 'done'}), index: 2},
        {message: userMsg({steer: true}), index: 3},
        {message: toolMsg({status: 'done'}), index: 4},
    ], userMsg());
    mod.renderTurn(g, {id: 's1', messages: []}, true, host);

    const folds = host.children.filter((c) => c.className && c.className.includes('ai-process'));
    assert.equal(folds.length, 2, '两段各一个折叠容器');
    const heads = folds.filter((f) => f.children.some((c) => c.className === 'ai-process-head'));
    assert.equal(heads.length, 1, '折叠头只出一次');
    assert.equal(folds[1].className.includes('cont'), true, '续段带 cont 类');
    // 插话整条渲染在折叠区外
    assert.ok(env.calls.includes('msg:3:user'), '插话直接渲染');
}));

test('折叠 key 只到轮：段号不进 key', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host});
    const mod = createAITranscriptBlocks(env.deps);
    const g = group([
        {message: assistantMsg({status: 'done', content: '答'}), index: 1},
        {message: toolMsg({status: 'done'}), index: 2},
        {message: userMsg({steer: true}), index: 3},
        {message: toolMsg({status: 'done'}), index: 4},
    ], userMsg());
    mod.renderTurn(g, {id: 's1', messages: []}, true, host);
    const folds = host.children.filter((c) => c.className && c.className.includes('ai-process'));
    assert.equal(folds.length, 2);
    assert.equal(folds[0].dataset.processKey, folds[1].dataset.processKey, '两段共用同一 key（一轮一个开关）');
}));

// ---------- ② 手动折叠记忆 ----------

test('轮次结束后保留「处理中手动折叠」的记忆，不弹回默认展开', withDom(async () => {
    const session = {id: 's1', messages: []};
    const g = group([{message: toolMsg({status: 'done'}), index: 1}], userMsg());

    // 第一次：流式时点一下折叠头 → 记忆为「收起」
    const liveHost = fakeEl();
    const liveEnv = makeEnv({host: liveHost, live: {startedAt: Date.now(), assistant: null}});
    const liveMod = createAITranscriptBlocks(liveEnv.deps);
    liveMod.renderTurn(g, session, true, liveHost);
    const fold = liveHost.children.find((c) => c.className && c.className.includes('ai-process'));
    const head = fold.children.find((c) => c.className === 'ai-process-head');
    head.listeners.click[0]();
    const collapsedAfterClick = fold.classList.contains('collapsed');
    assert.equal(collapsedAfterClick, true, '流式中点一下即收起');

    // 第二次：同一轮已结束。没有最终回答正文时默认会展开，但用户中途折过了，
    // 就保持收起（作者 2026-12-19：中途折了就一直是折的，收尾不跳回展开）。
    const doneHost = fakeEl();
    liveEnv.deps.streamOf = () => null;
    liveEnv.deps.msgHost = () => doneHost;
    liveMod.renderTurn(g, session, true, doneHost);
    const fold2 = doneHost.children.find((c) => c.className && c.className.includes('ai-process'));
    assert.equal(fold2.classList.contains('collapsed'), true,
        '结束后保留中途的手动折叠记忆（无正文也不会弹回展开）');
}));

test('直接回答：无过程时显示静态状态图标', withDom(async () => {
    const {iconSvg} = await import('../../../src/core/icons.ts');
    for (const [status, icon] of [['done', 'check'], ['stopped', 'square'], ['error', 'circle-x']] as const) {
        const host = fakeEl();
        const env = makeEnv({host, settings: {aiToolChainStyle: 'quote'}});
        const message = assistantMsg({status, content: '回答', reasoning: '', turnMs: 29000});
        createAITranscriptBlocks(env.deps).renderTurn(group([{message, index: 1}], userMsg()), {id: 'direct', messages: []}, true, host);
        const fold = host.children.find(c => c.className?.includes('ai-process'));
        const head = fold.children.find(c => c.className === 'ai-process-head');
        assert.equal(head.disabled, true);
        assert.equal(head.children[0].innerHTML, iconSvg(icon));
        assert.notEqual(head.children[0].style.visibility, 'hidden');
    }
}));

test('工具步骤结束且整轮已收尾时，保留折叠区外的操作栏承载节点', withDom(async () => {
    for (const status of ['stopped', 'done', 'error']) {
        const host = fakeEl();
        const env = makeEnv({host, settings: {aiAlwaysCollapse: true}});
        const user = userMsg();
        const message = assistantMsg({status, content: '', reasoning: '', finishedAt: 1700000000000,
            toolCalls: [{id: 'c1'}]});
        const tool = toolMsg({status: 'error', interrupted: true});
        const session = {id: 'stopped-tool', messages: [user, message, tool]};
        const calls: any[] = [];
        env.deps.blocks.message = (m, index, s, parent, options) => calls.push({m, index, parent, options});
        createAITranscriptBlocks(env.deps).renderTurn(group([{message, index: 1}, {message: tool, index: 2}], user), session, true, host);
        const final = calls.filter(c => c.index === 1 && c.parent === host);
        assert.equal(final.length, 1, status + ' 的轮尾节点在过程折叠区外');
        assert.equal(final[0].options.hideThinking, true);
    }
}));

test('中途折叠：处理中尚无步骤时折叠头也可点，点击即收起并预建空 body', withDom(async () => {
    const host = fakeEl();
    const streaming = assistantMsg({status: 'streaming', content: '', reasoning: ''});
    const env = makeEnv({host, settings: {aiToolChainStyle: 'quote'}, live: {startedAt: Date.now() - 1000, assistant: streaming}});
    const mod = createAITranscriptBlocks(env.deps);
    mod.renderTurn(group([{message: streaming, index: 1}], userMsg()), {id: 'q-live', messages: []}, true, host);
    const fold = host.children.find((c) => c.className && c.className.includes('ai-process'));
    const head = fold.children.find((c) => c.className === 'ai-process-head');
    assert.equal(head.disabled, false, '处理中（即使还没步骤）折叠头不能禁点');
    head.listeners.click[0]();
    assert.equal(fold.classList.contains('collapsed'), true, '中途点击即收起');
    assert.ok(fold.children.some((c) => c.className === 'ai-process-body'), '收起时预建空 body，后续工具卡有处可挂');
}));

test('aiAlwaysCollapse：始终折叠时默认收起且预建 body（流式增量才找得到节点）', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host, settings: {aiAlwaysCollapse: true}, live: {startedAt: Date.now()}});
    const mod = createAITranscriptBlocks(env.deps);
    const g = group([{message: toolMsg({status: 'done'}), index: 1}], userMsg());
    mod.renderTurn(g, {id: 's1', messages: []}, true, host);
    const fold = host.children.find((c) => c.className && c.className.includes('ai-process'));
    assert.equal(fold.classList.contains('collapsed'), true);
    assert.ok(fold.children.some((c) => c.className === 'ai-process-body'), '即使收起也预建 body');
}));

// ---------- ③ 滚动锚定 ----------

test('折叠开合：量得到布局才补偿滚动，量不到就跳过', withDom(async () => {
    const host = fakeEl();
    host.clientHeight = 400;
    const env = makeEnv({host});
    const mod = createAITranscriptBlocks(env.deps);
    const g = group([{message: toolMsg({status: 'done'}), index: 1}], userMsg());
    mod.renderTurn(g, {id: 's1', messages: []}, true, host);
    const fold = host.children.find((c) => c.className && c.className.includes('ai-process'));
    const head = fold.children.find((c) => c.className === 'ai-process-head');
    head.listeners.click[0]();
    assert.ok(env.calls.some((c) => typeof c === 'string' && c.startsWith('noteScroll:')),
        '程序位移后要同步滚动基准（否则被当成用户上滚）');

    // 后台宿主：clientHeight = 0 → 不补偿、也不通知
    const hidden = fakeEl();
    hidden.clientHeight = 0;
    const env2 = makeEnv({host: hidden});
    const mod2 = createAITranscriptBlocks(env2.deps);
    mod2.renderTurn(g, {id: 's2', messages: []}, true, hidden);
    const fold2 = hidden.children.find((c) => c.className && c.className.includes('ai-process'));
    fold2.children.find((c) => c.className === 'ai-process-head').listeners.click[0]();
    assert.equal(env2.calls.some((c) => typeof c === 'string' && c.startsWith('noteScroll:')), false,
        '量不到布局就不许动滚动');
}));

// ---------- ④ 最终回答与思考链 ----------

test('最终回答有正文才单独渲染；纯工具调用的 done 不算终项', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host});
    const mod = createAITranscriptBlocks(env.deps);
    // 组尾是已完成的 tool，前面有 assistant 正文 → 终项是该 assistant（正文单独渲染）
    mod.renderTurn(group([
        {message: assistantMsg({status: 'done', content: '答案'}), index: 1},
        {message: toolMsg({status: 'done'}), index: 2},
    ], userMsg()), {id: 's1', messages: []}, true, host);
    assert.ok(env.calls.includes('msg:1:assistant'), '最终回答被渲染');
    // 过程 body 是懒建的（完成后默认收起）：展开后才渲染工具卡
    const fold = host.children.find((c) => c.className && c.className.includes('ai-process'));
    fold.children.find((c) => c.className === 'ai-process-head').listeners.click[0]();
    assert.ok(env.calls.includes('msg:2:tool'), '展开后过程里的工具卡才渲染');

    // 组尾 tool 仍在 running → 本轮未完成，不抽最终回答
    const running = fakeEl();
    const env2 = makeEnv({host: running, live: {startedAt: Date.now()}});
    const mod2 = createAITranscriptBlocks(env2.deps);
    mod2.renderTurn(group([
        {message: assistantMsg({status: 'done', content: '旧答案'}), index: 1},
        {message: toolMsg({status: 'running'}), index: 2},
    ], userMsg()), {id: 's2', messages: []}, true, running);
    const msgs = env2.calls.filter((c) => typeof c === 'string' && c.startsWith('msg:'));
    assert.equal(msgs.includes('msg:1:assistant'), true, '未完成时 assistant 留在过程时间线里');
}));

// ---------- ⑥ 留痕分隔线在折叠区外（实测回归：切换模型后提示消失） ----------

test('模型切换留痕整条渲染在折叠区外，不被「已停止」折叠条藏起来', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host});
    const mod = createAITranscriptBlocks(env.deps);
    // 实测事故形态：轮内唯一过程项就是切换留痕，终项是 stopped assistant——
    // 修复前留痕落进收起的折叠体，用户看到「切换模型的提示消失了」。
    const g = group([
        {message: assistantMsg({status: 'stopped', content: ''}), index: 1},
        {message: userMsg({systemNote: true, kind: 'model-switch', content: '模型已从 X 更改为 Y'}), index: 2},
    ], userMsg());
    mod.renderTurn(g, {id: 's1', messages: []}, false, host);
    assert.ok(env.calls.includes('msg:2:user'), '留痕整条直接渲染，不进折叠体');
    assert.ok(env.calls.includes('msg:1:assistant'), '最终回答仍单独渲染');
    assert.ok(env.calls.indexOf('msg:2:user') > env.calls.indexOf('msg:1:assistant'),
        '留痕排在最终回答之后：切换发生在这一轮结束之后，不能插到用户消息与旧模型回答中间');
    const folds = host.children.filter((c) => c.className && c.className.includes('ai-process'));
    assert.equal(folds.length, 0, '留痕被抽走后不再出只装留痕的折叠条');
}));

test('轮内先留痕再回答时，顺序保持留痕在前、回答在后', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host});
    const mod = createAITranscriptBlocks(env.deps);
    const g = group([
        {message: userMsg({systemNote: true, kind: 'slim-note', content: '上下文应急瘦身已介入'}), index: 1},
        {message: assistantMsg({status: 'done', content: '答'}), index: 2},
    ], userMsg());
    mod.renderTurn(g, {id: 's1', messages: []}, false, host);
    assert.ok(env.calls.indexOf('msg:1:user') < env.calls.indexOf('msg:2:assistant'),
        '轮中留痕仍在最终回答之前，不被轮末延后逻辑误伤');
}));

test('轮末留痕排在改动汇总卡之后', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host});
    const mod = createAITranscriptBlocks(env.deps);
    const g = group([
        {message: assistantMsg({status: 'done', content: '答'}), index: 1},
        {message: assistantMsg({kind: 'changes-summary'}), index: 2},
        {message: userMsg({systemNote: true, kind: 'model-switch', content: '模型已从 X 更改为 Y'}), index: 3},
    ], userMsg());
    mod.renderTurn(g, {id: 's1', messages: []}, false, host);
    const summaryAt = env.calls.indexOf('changesSummary');
    const noteAt = env.calls.indexOf('msg:3:user');
    assert.ok(summaryAt >= 0 && noteAt > summaryAt, '留痕落盘在汇总卡之后，渲染顺序也应一致');
}));

test('留痕夹在工具中间时按序切段，工具折叠条照常渲染', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host});
    const mod = createAITranscriptBlocks(env.deps);
    const g = group([
        {message: toolMsg({status: 'done'}), index: 1},
        {message: userMsg({systemNote: true, kind: 'slim-note', content: '上下文应急瘦身已介入'}), index: 2},
        {message: toolMsg({status: 'done'}), index: 3},
    ], userMsg());
    mod.renderTurn(g, {id: 's1', messages: []}, true, host);
    assert.ok(env.calls.includes('msg:2:user'), '留痕整条渲染在折叠区外');
    const folds = host.children.filter((c) => c.className && c.className.includes('ai-process'));
    assert.equal(folds.length, 2, '留痕前后的工具各一段折叠');
    const heads = folds.filter((f) => f.children.some((c) => c.className === 'ai-process-head'));
    assert.equal(heads.length, 1, '折叠头仍只出一次');
}));

// ---------- ⑤ 压缩边界（对齐 DSH：原文是正文，标记只一行） ----------

test('压缩边界：无归档、无侧车、无摘要时什么都不画', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host});
    const mod = createAITranscriptBlocks(env.deps);
    mod.renderArchivedSummaryCard({id: 's1', messages: []});
    assert.deepEqual(host.children, []);
}));

test('压缩边界：原文在前、标记行在后，只有界标不展示条数 / tokens（无摘要时不可点）', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host});
    const mod = createAITranscriptBlocks(env.deps);
    mod.renderArchivedSummaryCard({
        id: 's1',
        messages: [{role: 'user'}, {role: 'assistant'}],
        archived: [{role: 'user', ts: 1}, {role: 'user', ts: 2}, {role: 'assistant', ts: 3}],
    });
    const marker = host.children[host.children.length - 1];
    assert.equal(marker.className, 'ai-compact-row', '末尾是一条压缩标记行，不是卡片');
    const label = marker.children[0];
    assert.equal(label.className, 'ai-compact-label');
    assert.equal(label.tagName, 'span', '没有摘要时文字与图标区域不是按钮（不可点）');
    const title = label.children.find((c) => c.className === 'ai-compact-title');
    assert.equal(title.textContent, '上下文已压缩');
    assert.equal(label.children.some((c) => c.className === 'ai-compact-summary'), false,
        '具体统计（归档条数 / tokens）不展示给用户');
    assert.ok(env.calls.some((c) => typeof c === 'string' && c.startsWith('msg:')), '归档原文按普通消息渲染');
}));

test('压缩边界：归档仅使用自己的只读定位区间', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host});
    const mod = createAITranscriptBlocks(env.deps);
    mod.renderArchivedSummaryCard({
        id: 's1',
        messages: [{role: 'user'}, {role: 'assistant'}],
        archived: [{role: 'user', ts: 1}, {role: 'assistant', ts: 2}],
    });
    // live 2 条 → 归档从 2 开始，滑轨用同一套索引即可定位压缩前原文
    assert.ok(env.calls.includes('idx:268435456'), '归档局部 0 → 全流 2');
    assert.ok(env.calls.includes('idx:268435457'), '归档局部 1 → 全流 3');
}));

test('压缩边界：有摘要时标记可点，打开摘要', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host});
    const mod = createAITranscriptBlocks(env.deps);
    mod.renderArchivedSummaryCard({
        id: 's1',
        messages: [{role: 'user'}],
        archived: [{role: 'user', ts: 1}],
        summary: {
            text: '## 摘要',
            createdAt: Date.now(),
            trigger: {kind: 'manual', windowSize: 1_000_000, estimate: 764_000, threshold: 0.8, model: 'deepseek-v4.1-flash'},
        },
    });
    const marker = host.children[host.children.length - 1];
    const label = marker.children[0];
    assert.equal(label.tagName, 'button', '有摘要时文字与图标区域是按钮，可点开摘要');
    assert.equal(marker.dataset.tip, undefined, '触发方式 / 窗口 / 估算等统计不再进 tooltip（只进会话日志）');
    label.listeners.click[0]();
    assert.ok(env.calls.includes('openSummary'), '点文字与图标区域打开摘要（只读标签页），不内联铺摘要正文');
}));

test('压缩边界：侧车原文自动整段读回，并排在内存归档之前', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host, sidecarState: {messages: [{role: 'user', content: '侧车旧问', ts: 1}], total: 2}});
    const mod = createAITranscriptBlocks(env.deps);
    const session = {
        id: 's1',
        messages: [{role: 'user'}],
        archived: [{role: 'user', content: '内存旧问', ts: 2}],
        _archiveSidecarTotal: 2,
    };
    mod.renderArchivedSummaryCard(session);
    const marker = host.children[host.children.length - 1];
    assert.equal(marker.children[0].children.some((c) => c.className === 'ai-compact-summary'), false,
        '侧车归档也不展示条数等具体统计');
    assert.ok(env.calls.includes('fillSidecar'), '侧车没读满时自动整段读回');
    // 显示顺序：侧车 → 内存归档 → 标记。live 1 条 → 内存归档基址 1、侧车基址 2
    assert.ok(env.calls.includes('idx:268435456'), '内存归档接在 live 之后');
    assert.ok(env.calls.includes('idx:536870912'), '侧车归档排在内存归档之后（显示上更早）');
}));

test('压缩边界：已读满的侧车不再反复触发读回', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host, sidecarState: {messages: [{role: 'user'}, {role: 'assistant'}], total: 2}});
    const mod = createAITranscriptBlocks(env.deps);
    const session = {id: 's1', messages: [{role: 'user'}], archived: [], _archiveSidecarTotal: 2};
    mod.renderArchivedSummaryCard(session);
    assert.equal(env.calls.includes('fillSidecar'), false, '已读满时不该再打后端');
}));

test('压缩边界：存储降级归档单独标注，不冒充上下文压缩', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host});
    const mod = createAITranscriptBlocks(env.deps);
    mod.renderArchivedSummaryCard({
        id: 's1',
        messages: [{role: 'user'}],
        archived: [{role: 'user'}],
        storageArchive: {moved: 42},
    });
    const marker = host.children[host.children.length - 1];
    const summary = marker.children[0].children.find((c) => c.className === 'ai-compact-summary');
    assert.match(summary.textContent, /本地存储告急 · 降级归档 42 条（与上下文压缩无关）/);
}));

// ---------- ⑥ 步骤链分组（.ai-chain） ----------

test('连续工具步骤（含思考）收进独立引用块，中间回复留在链外切块', withDom(async () => {
    const host = fakeEl();
    // blocks.message 换成会真正落节点的桩：分组要看「谁被放进了哪个父节点」。
    const env = makeEnv({host, live: {startedAt: Date.now()}, blocks: {
        message: (message, index, _session, parent) => {
            const node = fakeEl();
            node.className = 'ai-msg ' + (message.role || '');
            parent.appendChild(node);
        },
        thinking: () => fakeEl(),
        changesSummary: () => fakeEl(),
    }});
    const mod = createAITranscriptBlocks(env.deps);
    const g = group([
        {message: toolMsg({status: 'done'}), index: 1},
        {message: assistantMsg({status: 'done', content: '中间'}), index: 2},
        {message: toolMsg({status: 'done'}), index: 3},
        {message: toolMsg({status: 'error'}), index: 4},
        {message: assistantMsg({status: 'done', content: '答'}), index: 5},
    ], userMsg());
    mod.renderTurn(g, {id: 's1', messages: []}, true, host);

    const fold = host.children.find((c) => c.className && c.className.includes('ai-process'));
    const body = fold.children.find((c) => c.className === 'ai-process-body');
    assert.ok(body, '流式中默认展开，body 应已建');
    // 结构：独立引用块（工具）｜中间回复（链外）｜独立引用块（工具）
    assert.equal(body.children.length, 3, '中间回复必须把引用块切成两个独立块');
    assert.equal(body.children[0].className, 'ai-step-block');
    const chain1 = body.children[0].children[1].children[0];
    assert.equal(chain1.className, 'ai-chain');
    assert.equal(chain1.children.length, 1, '首块只有一个工具');
    assert.equal(body.children[1].className, 'ai-msg assistant', '中间回复不进引用块');
    assert.equal(body.children[2].className, 'ai-step-block');
    const count = body.children[2].children[0].children[1].children[1];
    assert.equal(count.className, 'ai-step-failure');
    assert.equal(count.textContent, '1 次失败');
    const chain2 = body.children[2].children[1].children[0];
    assert.equal(chain2.children.length, 2, '连续两个工具共用后一个块');
}));

test('过程项分类：无正文的助手项（思考 / 空回合）与工具算步骤，有正文的中间回复与提问卡算叙述', () => {
    // 纯函数单测：分组决定竖线裹住哪些块，任何一条判错都会让链条断开或多裹一块。
    assert.equal(processItemKind({role: 'tool'}), 'step');
    assert.equal(processItemKind({role: 'tool', ask: {questions: []}}), 'prose', '提问卡是交互卡，不是步骤行');
    assert.equal(processItemKind({role: 'assistant', reasoning: '想一下'}), 'step', '思考是过程里的一步');
    // 不思考的模型每个工具轮多一条空 assistant：必须算步骤，否则链条被切成一节一节
    assert.equal(processItemKind({role: 'assistant', content: ''}), 'step');
    // 思考轮里只有 "\n\n" 这类纯空白正文也算步骤：否则「已深度思考」被挤出引用块、竖线被切碎
    assert.equal(processItemKind({role: 'assistant', content: '\n\n', reasoning: '想一想'}), 'step', '纯空白正文不是中间回复');
    assert.equal(processItemKind({role: 'assistant', content: ' \n\t ', reasoning: '想一想'}), 'step', '空白字符同理');
    // 中间回复（带正文）是叙述：留在链外，引用块之间独立（对齐 ZCode）
    assert.equal(processItemKind({role: 'assistant', content: '中间回复', reasoning: '想'}), 'prose');
    assert.equal(processItemKind({role: 'user'}), 'prose');
    assert.equal(processItemKind({role:'user',app:{kind:'parent-agent'}}),'prose','上级指令独立成段');
    assert.equal(processItemKind({role:'user',app:{kind:'bgjob',agentReport:true}}),'prose','下级回报独立成段');
    // 应用消息（后台命令结束 / 会话投递 / 定时任务等自动注入指令）也是过程里的一步：
    // 引用块样式下收入竖线，不再把引用块切断（2026-12-19）；带截图 / 视频的一起收入。
    assert.equal(processItemKind({role: 'user', app: {kind: 'bgjob', label: '后台命令 · bg-7'},
        notice: true, content: '［后台命令 · bg-7］已结束'}), 'step', '应用消息应进步骤链');
    assert.equal(processItemKind({role: 'user', app: {kind: 'browser'}, images: [{src: 'a.png'}], content: '截图'}),
        'step', '带截图的应用消息也要收入步骤链');
    assert.equal(processItemKind({role: 'user', app: {kind: 'app'}, videos: [{src: 'a.mp4'}], content: '录屏'}),
        'step', '带视频的应用消息也要收入步骤链');
    // 用户自己发起的快捷操作是用户轮次，不能收（与滑轨 isShortcutMessage 同源判定）
    assert.equal(processItemKind({role: 'user', app: {kind: 'git', label: 'Git 快捷操作 · 提交代码'}, content: '…'}),
        'prose', 'Git 快捷操作不能进步骤链');
    assert.equal(processItemKind({role: 'user', app: {kind: 'outline', label: '快捷操作 · 维护文件大纲'}, content: '…'}),
        'prose', '旧版快捷操作不能进步骤链');
    assert.equal(processItemKind({role: 'user', app: {label: '快捷操作 · 生成更新日志'}, content: '…'}),
        'prose', 'label 兜底的快捷操作也不能进步骤链');
    // 隐藏的机械注入（.msg-silent）不能切断竖线：留在链内当隐藏节点（2026-12-17 断裂修复）
    assert.equal(processItemKind({role: 'user', silent: true, content: '待办检查'}), 'step');
    assert.equal(processItemKind({role: 'user', systemNote: true, content: '轮次提醒'}), 'step');
    assert.equal(processItemKind({role: 'assistant', systemNote: true, content: '提示'}), 'step');
    assert.equal(processItemKind({role: 'user', systemNote: true, kind: 'model-switch'}), 'prose');
    assert.equal(processItemKind({role: 'user', systemNote: true, kind: 'slim-note'}), 'prose');
});

test('思考块与工具共用一条链，有正文的中间回复把引用块切成独立两段', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host, live: {startedAt: Date.now()}, blocks: {
        message: (message, index, _session, parent) => {
            const node = fakeEl();
            node.className = 'ai-msg ' + (message.role || '');
            parent.appendChild(node);
        },
        thinking: () => fakeEl(),
        changesSummary: () => fakeEl(),
    }});
    const mod = createAITranscriptBlocks(env.deps);
    const g = group([
        {message: toolMsg({status: 'done'}), index: 1},
        // 只带思考的助手项（工具轮的中间思考）：和工具同处一条链
        {message: assistantMsg({status: 'done', content: '', reasoning: '想一想'}), index: 2},
        {message: toolMsg({status: 'done'}), index: 3},
        // 有正文的中间回复：叙述，切开引用块（对齐 ZCode）
        {message: assistantMsg({status: 'done', content: '中间'}), index: 4},
        {message: toolMsg({status: 'done'}), index: 5},
        {message: assistantMsg({status: 'done', content: '答'}), index: 6},
    ], userMsg());
    mod.renderTurn(g, {id: 's1', messages: []}, true, host);

    const fold = host.children.find((c) => c.className && c.className.includes('ai-process'));
    const body = fold.children.find((c) => c.className === 'ai-process-body');
    assert.equal(body.children.length, 3, '独立引用块 / 中间回复 / 独立引用块');
    const chain1 = body.children[0].children[1].children[0];
    assert.equal(body.children[0].className, 'ai-step-block');
    assert.equal(chain1.className, 'ai-chain');
    assert.equal(chain1.children.length, 3, '工具 / 思考 / 工具共用一条链');
    assert.equal(body.children[1].className, 'ai-msg assistant', '中间回复留在链外');
    assert.equal(body.children[2].className, 'ai-step-block');
    assert.equal(body.children[2].children[1].children[0].children.length, 1);
}));

test('最终回答的思考块也挂进步骤链（不留竖线旁的孤卡）', withDom(async () => {
    const host = fakeEl();
    const placed = [];
    const env = makeEnv({host, live: {startedAt: Date.now()}, blocks: {
        message: (message, index, _session, parent) => {
            const node = fakeEl();
            node.className = 'ai-msg ' + (message.role || '');
            parent.appendChild(node);
        },
        thinking: () => {
            const node = fakeEl();
            node.className = 'ai-think';
            placed.push(node);
            return node;
        },
        changesSummary: () => fakeEl(),
    }});
    const mod = createAITranscriptBlocks(env.deps);
    const g = group([
        {message: toolMsg({status: 'done'}), index: 1},
        {message: assistantMsg({status: 'done', content: '', reasoning: '边做边想'}), index: 2},
    ], userMsg());
    mod.renderTurn(g, {id: 's1', messages: []}, true, host);

    const fold = host.children.find((c) => c.className && c.className.includes('ai-process'));
    const body = fold.children.find((c) => c.className === 'ai-process-body');
    assert.equal(placed.length, 1, '最终回答的思考块应已渲染');
    const block = body.children[0];
    const chain = block.children[1].children[0];
    assert.equal(block.className, 'ai-step-block');
    assert.equal(chain.className, 'ai-chain');
    assert.ok(chain.children.includes(placed[0]), '思考块要落在步骤链里');
}));

test('纯空白正文的思考轮留在步骤链里，不被提拔成最终回答（引用块竖线不断）', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host, live: {startedAt: Date.now()}, blocks: {
        message: (message, index, _session, parent) => {
            const node = fakeEl();
            node.className = 'ai-msg ' + (message.role || '');
            parent.appendChild(node);
        },
        thinking: () => {
            const node = fakeEl();
            node.className = 'ai-think';
            return node;
        },
        changesSummary: () => fakeEl(),
    }});
    const mod = createAITranscriptBlocks(env.deps);
    // 真实形态：会思考的模型每个工具轮都塞一条 content="\n\n" 的助手消息（只有思考没有正文）
    const g = group([
        {message: toolMsg({status: 'done'}), index: 1},
        {message: assistantMsg({status: 'done', content: '\n\n', reasoning: '想一'}), index: 2},
        {message: toolMsg({status: 'done'}), index: 3},
        {message: assistantMsg({status: 'done', content: '\n\n', reasoning: '想二'}), index: 4},
    ], userMsg());
    mod.renderTurn(g, {id: 's1', messages: []}, true, host);

    const fold = host.children.find((c) => c.className && c.className.includes('ai-process'));
    const body = fold.children.find((c) => c.className === 'ai-process-body');
    assert.equal(body.children.length, 1, '整轮只有一个引用块，思考与工具不被纯空白正文切段');
    assert.equal(body.children[0].className, 'ai-step-block');
    const chain = body.children[0].children[1].children[0];
    assert.equal(chain.className, 'ai-chain');
    assert.equal(chain.children.length, 4, '工具 / 思考 / 工具 + 最终回答思考全部挂进同一链');
}));

test('引用块样式：过程块流式中默认展开（不再整块默认收起）', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host, settings: {aiToolChainStyle: 'quote'}, live: {startedAt: Date.now()}});
    const mod = createAITranscriptBlocks(env.deps);
    mod.renderTurn(group([{message: toolMsg({status: 'done'}), index: 1}], userMsg()),
        {id: 'q1', messages: []}, true, host);
    const fold = host.children.find((c) => c.className && c.className.includes('ai-process'));
    assert.equal(fold.classList.contains('collapsed'), false, '引用块样式流式中默认展开');
    assert.ok(fold.children.some((c) => c.className === 'ai-process-body'), '展开时 body 已建');
}));

test('提问卡不进步骤链（卡片自带交互，不能被竖线裹住）', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host, live: {startedAt: Date.now()}, blocks: {
        message: (message, index, _session, parent) => {
            const node = fakeEl();
            node.className = 'ai-msg ' + (message.role || '');
            parent.appendChild(node);
        },
        thinking: () => fakeEl(),
        changesSummary: () => fakeEl(),
    }});
    const mod = createAITranscriptBlocks(env.deps);
    const g = group([
        {message: toolMsg({status: 'done'}), index: 1},
        {message: toolMsg({status: 'done', ask: {question: '?'}}), index: 2},
        {message: toolMsg({status: 'done'}), index: 3},
        {message: assistantMsg({status: 'done', content: '答'}), index: 4},
    ], userMsg());
    mod.renderTurn(g, {id: 's1', messages: []}, true, host);

    const fold = host.children.find((c) => c.className && c.className.includes('ai-process'));
    const body = fold.children.find((c) => c.className === 'ai-process-body');
    const chains = body.children
        .filter((c) => c.className === 'ai-step-block')
        .map((c) => c.children[1].children[0]);
    assert.equal(chains.length, 2, '提问卡把工具链切成两段独立引用块');
    assert.equal(chains[0].children.length, 1);
    assert.equal(chains[1].children.length, 1);
    assert.ok(body.children.some((c) => c.className === 'ai-msg tool'), '提问卡直接挂在 body 上');
}));

test('引用块独立折叠：每组自带摘要头与开合状态，默认收起，点摘要头只切本组', withDom(async () => {
    const items = [
        {message: toolMsg({name: 'read_file', status: 'done'}), index: 1},
        {message: toolMsg({name: 'search_text', status: 'done'}), index: 2},
        {message: assistantMsg({status: 'done', content: '中间'}), index: 3},
        {message: toolMsg({name: 'run_command', status: 'done'}), index: 4},
        {message: assistantMsg({status: 'done'}), index: 5},
    ];
    const firstHost = fakeEl();
    const {deps: sharedDeps} = makeEnv({host: firstHost, live: {startedAt: Date.now()}, settings: {aiToolChainStyle: 'quote'}});
    const mod = createAITranscriptBlocks(sharedDeps);
    const render = () => {
        const host = fakeEl();
        sharedDeps.msgHost = () => host;
        mod.renderTurn(group(items, userMsg()), {id: 'quote', messages: []}, true, host);
        const fold = host.children.find((n) => n.className.includes('ai-process'));
        let outerHead = fold.children.find((n) => n.className === 'ai-process-head');
        let body = fold.children.find((n) => n.className === 'ai-process-body');
        if (!body) {
            // 完成后外层折叠体默认收起、body 懒建：点开外层层头再检查块内状态
            outerHead.listeners.click[0]();
            outerHead = fold.children.find((n) => n.className === 'ai-process-head');
            body = fold.children.find((n) => n.className === 'ai-process-body');
        }
        return {outerHead, blocks: body.children.filter((n) => n.className === 'ai-step-block')};
    };
    const {outerHead, blocks} = render();
    // 外层「已完成，用时…」头不印 `| 后统计摘要`（DOM 也不建）
    assert.equal(outerHead.children.some((n) => n.className === 'ai-quote-summary'), false,
        '外层折叠头不得出现 | 后的统计摘要');
    assert.equal(blocks.length, 2, '中间回复把过程切成两个独立引用块');
    const head1 = blocks[0].children[0];
    const head2 = blocks[1].children[0];
    assert.equal(head1.className, 'ai-step-block-head');
    assert.equal(head1.children[1].textContent, '已查阅 2 项', '组头按本组工具统计');
    assert.equal(head2.children[1].textContent, '已执行 1 命令');
    // 流式中：已完成的前组默认收起，正在追加元素的尾组默认展开（作者 2026-12-19）
    assert.equal(blocks[0].classList.contains('collapsed'), true);
    assert.equal(head1.getAttribute('aria-expanded'), 'false');
    assert.equal(blocks[1].classList.contains('collapsed'), false, '活跃尾组默认展开');
    assert.equal(head2.getAttribute('aria-expanded'), 'true');
    // 点第一组只展开第一组（手动状态记下，尾组不受影响）
    head1.listeners.click[0]();
    assert.equal(blocks[0].classList.contains('collapsed'), false);
    assert.equal(head1.getAttribute('aria-expanded'), 'true');
    assert.equal(blocks[1].classList.contains('collapsed'), false, '另一组状态不受影响');
    // 重渲染：手动展开状态保留（同组 key 稳定）
    const again = render();
    assert.equal(again.blocks[0].classList.contains('collapsed'), false, '手动展开状态跨重绘保留');
    assert.equal(again.blocks[1].classList.contains('collapsed'), false, '尾组仍默认展开');
    // 全部完成（流结束）后：未手动碰过的尾组自动收起，手动展开的前组保留
    sharedDeps.streamOf = () => null;
    const done = render();
    assert.equal(done.blocks[1].classList.contains('collapsed'), true, '完成后尾组默认收起');
    assert.equal(done.blocks[1].children[0].getAttribute('aria-expanded'), 'false');
    assert.equal(done.blocks[0].classList.contains('collapsed'), false, '手动展开的前组不被完成态改掉');
}));

test('引用块内部滚动：新增步骤贴底跟随，用户上翻停跟，回到底部恢复', withDom(async () => {
    const host = fakeEl();
    const env = makeEnv({host, live: {startedAt: Date.now()}, settings: {aiToolChainStyle: 'quote'}, blocks: {
        message: (message, index, _session, parent) => {
            const node = fakeEl();
            node.className = 'ai-msg ' + (message.role || '');
            parent.appendChild(node);
        },
        thinking: () => fakeEl(),
        changesSummary: () => fakeEl(),
    }});
    const mod = createAITranscriptBlocks(env.deps);
    const g = group([
        {message: toolMsg({name: 'read_file', status: 'done'}), index: 1},
        {message: toolMsg({name: 'search_text', status: 'done'}), index: 2},
    ], userMsg());
    mod.renderTurn(g, {id: 's1', messages: []}, true, host);
    const fold = host.children.find((c) => c.className && c.className.includes('ai-process'));
    const body = fold.children.find((c) => c.className === 'ai-process-body');
    const blockBody = body.children[0].children[1];
    // 假元素 scrollHeight 1000 / clientHeight 400：初始展开后自动贴底
    assert.equal(blockBody.scrollTop, 600, '初始展开应贴底');
    // 新步骤追加（高度增长）仍贴底
    blockBody.scrollHeight = 1200;
    blockBody.listeners['ai-step-block-grow'][0]();
    assert.equal(blockBody.scrollTop, 800, '新增内容后贴底跟随');
    // 用户上翻：离开底部后停止跟随，新内容到达不抢滚动
    blockBody.scrollTop = 100;
    blockBody.listeners.scroll[0]();
    blockBody.scrollHeight = 1500;
    blockBody.listeners['ai-step-block-grow'][0]();
    assert.equal(blockBody.scrollTop, 100, '上翻后不强制拉回底部');
    assert.equal(blockBody.dataset.scrollMask, 'both', '上翻后遮罩重算为 both');
    // 用户滚回底部后恢复跟随
    blockBody.scrollTop = 1100;
    blockBody.listeners.scroll[0]();
    blockBody.scrollHeight = 1800;
    blockBody.listeners['ai-step-block-grow'][0]();
    assert.equal(blockBody.scrollTop, 1400, '回到底部后重新贴底');
}));

test('引用块内部滚动：流式新元素触发整轮重建后保留位置与跟随态', withDom(async () => {
    const env = makeEnv({live: {startedAt: Date.now()}, settings: {aiToolChainStyle: 'quote'}, blocks: {
        message: (message, index, _session, parent) => {
            const node = fakeEl();
            node.className = 'ai-msg ' + (message.role || '');
            parent.appendChild(node);
        },
        thinking: () => fakeEl(),
        changesSummary: () => fakeEl(),
    }});
    const mod = createAITranscriptBlocks(env.deps);
    // 每次整轮重建都换一个全新宿主（对应增量渲染 rebuild / 全量重建换掉整棵 DOM）
    const render = () => {
        const host = fakeEl();
        const g = group([
            {message: toolMsg({name: 'run_command', status: 'done'}), index: 1},
            {message: toolMsg({name: 'run_command', status: 'done'}), index: 2},
        ], userMsg());
        mod.renderTurn(g, {id: 's1', messages: []}, true, host);
        const fold = host.children.find((c) => c.className && c.className.includes('ai-process'));
        const body = fold.children.find((c) => c.className === 'ai-process-body');
        return body.children[0].children[1];
    };
    const first = render();
    assert.equal(first.scrollTop, 600, '首次展开贴底');
    // 用户上翻读历史（离开底部）
    first.scrollTop = 120;
    first.listeners.scroll[0]();
    // 新元素 / 新一轮助手消息到达 → 整轮重建：位置与停跟态必须还原
    const rebuilt = render();
    assert.equal(rebuilt.scrollTop, 120, '重建后保留上翻位置，不回到顶部/底部');
    rebuilt.scrollHeight = 1600;
    rebuilt.listeners['ai-step-block-grow'][0]();
    assert.equal(rebuilt.scrollTop, 120, '重建后仍停跟，新元素不抢滚动');
    // 用户滚回底部恢复跟随 → 再次重建仍贴底
    rebuilt.scrollTop = 1200;
    rebuilt.listeners.scroll[0]();
    const again = render();
    assert.equal(again.scrollTop, 600, '跟随态重建后按新高度贴底');
}));

test('引用块滚动遮罩：未溢出 none；可上滚 top、可下滚 bottom、中间 both', () => {
    assert.equal(resolveStepBlockScrollMask(300, 200, 0), 'none', '内容未溢出');
    assert.equal(resolveStepBlockScrollMask(300, 900, 0), 'bottom', '顶部起始只能向下滚');
    assert.equal(resolveStepBlockScrollMask(300, 900, 300), 'both', '滚动到中间两侧都可滚');
    assert.equal(resolveStepBlockScrollMask(300, 900, 600), 'top', '滚到底部只能向上滚');
    assert.equal(resolveStepBlockScrollMask(0, 0, 0), 'none', '折叠隐藏时不显示遮罩');
});

test('中间回复的思考拆进所属引用块，正文在链外且不重复渲染思考', withDom(async () => {
    const host = fakeEl();
    const calls = [];
    const placed = [];
    const env = makeEnv({host, live: {startedAt: Date.now()}, settings: {aiToolChainStyle: 'quote'}, blocks: {
        message: (message, index, _session, parent, options) => {
            calls.push({content: message.content, hideThinking: !!(options && options.hideThinking)});
            const node = fakeEl();
            node.className = 'ai-msg ' + (message.role || '');
            parent.appendChild(node);
        },
        thinking: (message) => {
            const node = fakeEl();
            node.className = 'ai-think';
            placed.push(node);
            return node;
        },
        changesSummary: () => fakeEl(),
    }});
    const mod = createAITranscriptBlocks(env.deps);
    const g = group([
        {message: toolMsg({name: 'read_file', status: 'done'}), index: 1},
        {message: assistantMsg({status: 'done', content: '中间回复', reasoning: '想了想'}), index: 2},
        {message: toolMsg({name: 'run_command', status: 'done'}), index: 3},
        {message: assistantMsg({status: 'done'}), index: 4},
    ], userMsg());
    mod.renderTurn(g, {id: 's1', messages: []}, true, host);

    const fold = host.children.find((c) => c.className && c.className.includes('ai-process'));
    const body = fold.children.find((c) => c.className === 'ai-process-body');
    // 第一组：工具 + 中间回复的思考；中间回复正文在链外；第二组：工具
    assert.equal(body.children.length, 3);
    const chain1 = body.children[0].children[1].children[0];
    assert.equal(body.children[0].className, 'ai-step-block');
    assert.equal(chain1.children.length, 2, '工具 + 拆出来的思考同在第一组');
    assert.equal(placed.length, 1, '中间回复的思考只渲染一次（进引用块）');
    assert.equal(chain1.children[1], placed[0]);
    assert.equal(body.children[1].className, 'ai-msg assistant');
    const prose = calls.find((c) => c.content === '中间回复');
    assert.equal(prose && prose.hideThinking, true, '正文渲染必须跳过思考，避免重复');
    assert.equal(body.children[2].className, 'ai-step-block');
}));

test('跨回合标记：turnOrigin 不再拼提示文案，也不再追加「查看原问题」按钮', withDom(async()=>{
    const host = fakeEl();
    const env = makeEnv({host});
    const mod = createAITranscriptBlocks(env.deps);
    const session = {id:'s1',messages:[{role:'assistant'}],archived:[{role:'user',ts:8,_mid:'other'}],
        summary:{text:'summary',turnOrigin:{mid:'origin',startedAt:8}}};
    mod.renderArchivedSummaryCard(session);
    const marker = host.children.at(-1);
    assert.equal(marker.className, 'ai-compact-row', '界标仍是末尾一项，不再跟一个定位按钮');
    const label = marker.children[0];
    assert.equal(label.tagName, 'button', '有摘要时文字与图标区域可点开摘要');
    assert.equal(label.children.some(el => (el.textContent || '').includes('接续已归档的回合')), false,
        'turnOrigin 不再在界标上拼接提示文案');
    assert.equal(host.children.some(c => c.className === 'ai-load-earlier-btn'), false,
        '「查看原问题」入口已移除');
}));
