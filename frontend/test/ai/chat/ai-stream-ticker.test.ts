// ai-stream-ticker.test.ts：流式状态条的 ticker 与阶段文案（AP-17f 拆出的 chat/ai-stream-ticker.ts）。
// 这层的坑都在「优先级」和「别乱停」上：阶段判定顺序错了会让「等审批」显示成「思考中」；
// ticker 停早了状态条计时冻结，停晚了面板关了还在跑。用假定时器把这两件事钉住。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setCompactRun} from '../../../src/ai/session/ai-compact-run.ts';
import {createAIStreamTicker} from '../../../src/ai/chat/ai-stream-ticker.ts';

/** 造元素桩：支持 querySelector / dataset / textContent。 */
// 返回 any：桩只有 className/textContent/dataset/querySelector* 四个面，形状对不上完整
// HTMLElement（真实签名收 HTMLElement），逐处断言 DOM 形状买不到安全。
function nodeWith(childrenBySelector = {}): any {
    const el = {
        isConnected: true, className: '', textContent: '', dataset: {},
        querySelector: (sel) => childrenBySelector[sel] || null,
        querySelectorAll: (sel) => childrenBySelector['all:' + sel] || [],
    };
    return el;
}

// over 按 any：用例覆盖的键（approvals/askSessions/envs/sessions/current/streams/streaming/
// open/messages…）远超真实 deps 的必填面。
function setup(over: any = {}) {
    const timers = new Map();
    let nextId = 1;
    const realSetInterval = globalThis.setInterval;
    const realClearInterval = globalThis.clearInterval;
    // 定时器桩只实现 (fn, ms) → id 这一条路径，与 setInterval 的 TimerHandler / Timeout 重载不符，按 any 赋值
    globalThis.setInterval = ((fn, ms) => {
        const id = nextId++;
        timers.set(id, {fn, ms});
        return id;
    }) as any;
    globalThis.clearInterval = (id) => { timers.delete(id); };
    const phases = [];
    const deps = {
        pendingApprovals: () => over.approvals || new Map(),
        hasAsk: (sessionId) => (over.askSessions || []).includes(sessionId),
        pendingEnvCreations: () => over.envs || new Map(),
        sessionById: (id) => (over.sessions || {})[id] || null,
        currentSession: () => over.current || null,
        streamOf: (id) => (over.streams || {})[id] || null,
        anyStreaming: () => over.streaming === true,
        isOpen: () => over.open !== false,
        el: () => ({messages: over.messages || null}),
        personaText: (text) => '「' + text + '」',
        tickRetryNote: (bar) => phases.push('tickRetryNote'),
    };
    const mod = createAIStreamTicker(deps);
    return {
        mod, timers, phases,
        fireTick: () => { for (const [, t] of timers) t.fn(); },
        restore: () => { globalThis.setInterval = realSetInterval; globalThis.clearInterval = realClearInterval; },
    };
}

const live = (extra = {}) => ({toolCalls: null, assistant: null, ...extra});

test('streamPhaseOf：待办表优先于工具/回复，且有明确优先级', () => {
    const {mod, restore} = setup({
        approvals: new Map([['a', {session: {id: 's1'}}]]),
        askSessions: ['s1'],
        envs: new Map([['e', {session: {id: 's1'}}]]),
    });
    try {
        // 三张表都有 → 审批最优先
        assert.equal(mod.streamPhaseOf('s1', live({toolCalls: {size: 1}, assistant: {content: 'x'}})), 'approval');
    } finally { restore(); }
    const ask = setup({askSessions: ['s1'], envs: new Map([['e', {session: {id: 's1'}}]])});
    try {
        assert.equal(ask.mod.streamPhaseOf('s1', live()), 'ask');
    } finally { ask.restore(); }
    const env = setup({envs: new Map([['e', {session: {id: 's1'}}]])});
    try {
        assert.equal(env.mod.streamPhaseOf('s1', live()), 'env');
    } finally { env.restore(); }
    const none = setup();
    try {
        assert.equal(none.mod.streamPhaseOf('s1', live({toolCalls: {size: 2}})), 'tool', '在飞工具优先于回复');
        assert.equal(none.mod.streamPhaseOf('s1', live({assistant: {content: '说'}})), 'talk');
        assert.equal(none.mod.streamPhaseOf('s1', live({thinkStartedAt: 1})), 'think');
        assert.equal(none.mod.streamPhaseOf('s1', live()), 'wait');
    } finally { none.restore(); }
});

test('streamPhaseOf：别的会话的待办不算在我头上', () => {
    const {mod, restore} = setup({approvals: new Map([['a', {session: {id: 'other'}}]])});
    try {
        assert.equal(mod.streamPhaseOf('s1', live()), 'wait');
    } finally { restore(); }
});

test('排队与重试按轮次过滤，已结束的快速命令在空回复前显示结果', () => {
    const assistant = {role: 'assistant', content: ''};
    const s = {...live(), roundId: 'now', assistant};
    const tool = {role: 'tool', name: 'run_command', status: 'done',
        compactEvidence: {value: {kind: 'exit', code: 0, timedOut: false}}};
    const {mod, restore} = setup({streams: {s1: s}, sessions: {s1: {messages: [tool, assistant]}}});
    try {
        assert.equal(mod.streamPhaseOf('s1', {...s, retryNote: {roundId: 'old'}}), 'wait');
        assert.equal(mod.streamPhaseOf('s1', {...s, retryNote: {roundId: 'now'}}), 'retry');
        assert.equal(mod.streamPhaseOf('s1', {...s, queueNote: {roundId: 'now'}}), 'queue');
        const bar = nodeWith({'.ai-streaming-label': {textContent: ''}});
        mod.ensureProcessTicker(bar, 's1');
        assert.equal(bar.dataset.mood, 'happy');
        assistant.content = '回复';
        mod.refreshStreamingPhrase(bar, 's1');
        assert.equal(bar.dataset.phase, 'talk');
    } finally { mod.dispose(); restore(); }
});

test('streamPhaseOf：最后一条是工具消息也算 tool 阶段', () => {
    const {mod, restore} = setup({sessions: {s1: {id: 's1', messages: [{role: 'tool'}]}}});
    try {
        assert.equal(mod.streamPhaseOf('s1', live()), 'tool');
    } finally { restore(); }
});

test('refreshStreamingPhrase：没有 label / 没有流时什么都不做', () => {
    const idle = setup();
    try {
        const bar = nodeWith({'.ai-streaming-label': null});
        assert.doesNotThrow(() => idle.mod.refreshStreamingPhrase(bar, 's1'));
        assert.equal(Object.keys(bar.dataset).length, 0, '没有 label 不该写 dataset');

        const noStream = setup({current: null});
        try {
            const bar2 = nodeWith({'.ai-streaming-label': {textContent: ''}});
            noStream.mod.refreshStreamingPhrase(bar2, 's1');
            assert.equal(bar2.dataset.phase, undefined, '没有当前会话/流时提前返回');
        } finally { noStream.restore(); }
    } finally { idle.restore(); }
});

test('refreshStreamingPhrase：重绘沿用同一条流的文案，相同文案不重复赋值', () => {
    const {mod, restore} = setup({
        current: {id: 's1'},
        streams: {s1: live({thinkStartedAt: 1})},
    });
    try {
        const label = {textContent: ''};
        const bar = nodeWith({'.ai-streaming-label': label});
        mod.refreshStreamingPhrase(bar, 's1');
        assert.equal(bar.dataset.phase, 'think');
        assert.equal(bar.dataset.mood, 'think');
        assert.match(label.textContent, /^「.+」$/, '文案经 personaText 包装');

        // 同一时刻再刷一次：文案不变 → 不重写（避免无谓 DOM 写）
        let writes = 0;
        const stable = {get textContent() { return label.textContent; }, set textContent(v) { writes += 1; label.textContent = v; }};
        const bar2 = nodeWith({'.ai-streaming-label': stable});
        mod.refreshStreamingPhrase(bar2, 's1');
        assert.equal(writes, 0, '文案没变时不该再写 DOM（每 100ms 一次的白写会拖慢流式渲染）');
    } finally { restore(); }
});

test('压缩进度优先于轮播，只在目标会话刷新，结束后无流则停表', () => {
    const label = {textContent: ''};
    const bar = nodeWith({'.ai-streaming-label': label});
    const job = {id: 'job', sessionId: 's1', buffer: '', committing: false};
    const streams = {s2: live({thinkStartedAt: 1})};
    const env = setup({streams});
    const panel = nodeWith({'.ai-streaming-label': {textContent: ''}});
    const timer = {textContent: '0.3 秒'};
    const second = nodeWith({'.ai-process-timer': timer});
    second.dataset.processStart = String(Date.now() - 5000);
    setCompactRun(job);
    try {
        env.mod.ensureProcessTicker(panel, 's2');
        env.mod.ensureProcessTicker(bar, 's1');
        env.mod.ensureProcessTicker(second, 's1');
        env.fireTick();
        assert.equal(panel.dataset.phase, 'think');
        assert.notEqual(timer.textContent, '0.3 秒');
        streams.s2 = null;
        env.mod.stopProcessTicker();
        assert.equal(env.timers.size, 1);
        assert.equal(label.textContent, '正在压缩上下文');
        job.buffer = 'abc';
        env.fireTick();
        assert.equal(label.textContent, '正在压缩上下文 · 已生成 3 字符');
        job.committing = true;
        env.fireTick();
        assert.equal(label.textContent, '正在保存压缩结果');
        setCompactRun(null);
        env.fireTick();
        assert.equal(env.timers.size, 0);
    } finally { setCompactRun(null); env.restore(); }
});

test('ensureProcessTicker：没有流不启动；有流启动 100ms ticker', () => {
    const idle = setup({streaming: false});
    try {
        idle.mod.ensureProcessTicker(nodeWith(), 's1');
        assert.equal(idle.timers.size, 0, '没有在飞的流不该起定时器');
    } finally { idle.restore(); }

    const running = setup({streams: {s1: live()}});
    try {
        running.mod.ensureProcessTicker(nodeWith(), 's1');
        assert.equal(running.timers.size, 1);
        assert.equal([...running.timers.values()][0].ms, 100);
        running.mod.ensureProcessTicker(nodeWith(), 's1');
        assert.equal(running.timers.size, 1, '重复调用不该叠出第二个 ticker');
    } finally { running.restore(); }
});

test('ticker 回调：视图卸载 / 流结束时自动停', () => {
    const closed = setup({streams: {s1: live()}});
    try {
        const bar = nodeWith();
        closed.mod.ensureProcessTicker(bar, 's1');
        bar.isConnected = false;
        closed.fireTick();
        assert.equal(closed.timers.size, 0);
        closed.mod.ensureProcessTicker(nodeWith(), 's1');
        closed.mod.dispose();
        assert.equal(closed.timers.size, 0);
    } finally { closed.restore(); }

    const done = setup({streaming: false});
    try {
        done.mod.ensureProcessTicker(nodeWith(), 's1');
        assert.equal(done.timers.size, 0);
        done.mod.stopProcessTicker(); // 无 ticker 时调用不该炸
    } finally { done.restore(); }
});

test('ticker 回调：刷新每条状态条的计时文本与提示文案', () => {
    const timerEl = {textContent: ''};
    const bar = nodeWith({
        '.ai-process-timer': timerEl,
        '.ai-streaming-label': {textContent: ''},
    });
    bar.dataset.processStart = String(Date.now() - 5000);
    const {mod, timers, phases, restore} = setup({
        streaming: true,
        current: {id: 's1'},
        streams: {s1: live()},
        messages: nodeWith({'all:.ai-streaming-bar': [bar]}),
    });
    try {
        mod.ensureProcessTicker(bar, 's1');
        assert.equal(timers.size, 1);
        for (const [, t] of timers) t.fn();
        assert.match(timerEl.textContent, /秒|:\d\d/, '计时文本要按 aiFormatLiveDuration 的格式刷新');
        assert.ok(phases.includes('tickRetryNote'), '每条状态条都要刷限流/排队提示');
        assert.equal(bar.dataset.phase, 'wait');
    } finally { restore(); }
});
