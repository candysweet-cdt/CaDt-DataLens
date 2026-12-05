// ai-session-insight.test.ts —— 会话统计（get_session_stats）装配与读范围。
//
// 钉子（对应 docs/unfinished-plans/ai-session-stats-compact-tool.md §6）：
// ① read 档只能读本会话，别的档可读任意会话且不弹审批；
// ② 跨会话必须「保存/还原调用者锚点」，且不能把锚点传给估算（否则面板上下文环掉口径）；
// ③ 跨会话输出三处标注（其他会话/工作区、纯字符估算、别当自己的）；
// ④ _stub 先注水，注水失败降级 meta 级而不是报 0；
// ⑤ 不输出密钥，baseURL 只留 host。

import test from 'node:test';
import assert from 'node:assert/strict';

import {createAISessionInsight, baseURLHost, countChars, formatShortTime} from '../../src/ai/session/ai-session-insight.ts';

function makeMessage(role, content, extra = {}) {
    return {role, content, ts: 1764400000000, ...extra};
}

// 会话桩只造自省域真正读到的字段（消息 / 用量 / 账号 / 模型条目），
// 对不上 SessionLike 的完整落盘形状（严格口径由 src 门的 normalizeSession 保证），
// 故返回 any：桩对象喂给 deps 时不做形状收窄。
function makeSession(id, over = {}): any {
    return {
        id,
        title: '会话 ' + id,
        workspace: 'D:/repo',
        scope: 'auto',
        planMode: false,
        messages: [
            makeMessage('user', '你好'),
            makeMessage('assistant', '在的', {reasoning: 'think'}),
            makeMessage('tool', 'ok', {toolCalls: []}),
        ],
        archived: [],
        group: '',
        ctxLimit: 0,
        agentRuns: [],
        _profile: {name: '主账号', provider: 'openai', baseURL: 'https://api.example.com/v1?key=SECRET'},
        _entry: {model: 'deepseek-chat', contextWindow: 128000, outputWindow: 4096, thinking: true, thinkingBudget: 8000},
        _usage: {
            rounds: 12, steps: 38, prompt: 812000, completion: 96400, total: 908400, cached: 512000,
            turnMs: 372000, modelMs: 290000, toolMs: 82000, ttftAvg: 1200, speed: 42, speedKind: 'gen',
        },
        ...over,
    };
}

function makeDeps(over = {}) {
    const anchor = {value: {index: 3, usage: {totalTokens: 50000}}};
    const calls = {estimateAnchor: 'unset'};
    const sessions = new Map();
    // 桩 deps 只给本域真正调用的端口（flash / isSessionIdle / persistSessions /
    // startCompact / streamOf / requestActionApproval / getUsageSnapshot 等按需在用例里补），
    // 完整 AISessionInsightDeps 的形状由 src 门把关，这里收 any 不做逐键收窄。
    const deps: any = {
        sessionById: (id) => sessions.get(id) || null,
        currentScopeOf: (session) => session.scope || 'read',
        ensureSessionLoaded: async (session) => {
            if (session._stub) {
                session._stub = false;
                session.messages = [makeMessage('user', '补上来的正文')];
            }
            return true;
        },
        buildApiMessages: (session) => [
            {role: 'system', content: 'x'.repeat(400)},
            ...(session.messages || []).map((m) => ({role: m.role, content: m.content})),
        ],
        promptTextOf: () => 'system prompt',
        toolsTokenEstimate: () => 100,
        estimateApiMessagesContext: (messages, anchorArg) => {
            calls.estimateAnchor = anchorArg === null ? 'null' : 'anchor';
            return {tokens: 200, measured: 0, estimated: 200};
        },
        estimateCurrentTokens: () => ({tokens: 52300, windowSize: 128000, percent: 0.41}),
        sessionUsageTotals: (session) => session._usage,
        contextWindowOf: (session) => Math.min(128000, Number(session.ctxLimit) || 128000),
        compactThresholdOf: () => 0.8,
        profileOf: (session) => session._profile,
        entryOf: (session) => session._entry,
        sessionScopeRoot: (session) => session.workspace,
        getBuildAnchor: () => anchor.value,
        setBuildAnchor: (value) => { anchor.value = value; },
        // 两份设置是不同对象：ai-config（阈值）与 settings（界面 / 瘦身开关），别混
        getConfig: () => ({autoCompactThreshold: 0.8}),
        getFormatSettings: () => ({aiContextSlim: true}),
        aiFormatCompactTokens: (n) => String(n),
        aiFormatCompactDuration: (ms) => Math.round(ms / 1000) + 's',
        ...over,
    };
    return {deps, sessions, anchor, calls};
}

test('baseURL 只留 host：userinfo 与 query 里的密钥不外泄', () => {
    assert.equal(baseURLHost('https://user:pass@api.example.com/v1?key=SECRET'), 'api.example.com');
    assert.equal(baseURLHost('https://api.example.com/v1?key=SECRET'), 'api.example.com');
    assert.equal(baseURLHost('http://127.0.0.1:8080'), '127.0.0.1:8080');
    assert.equal(baseURLHost(''), '');
});

test('countChars 按字段累加，不序列化图片 data', () => {
    const session = {
        messages: [
            {role: 'user', content: 'abc', images: [{data: 'x'.repeat(99999)}], videos: []},
            {role: 'assistant', content: 'de', reasoning: 'r', toolCalls: [{arguments: '{"a":1}'}]},
        ],
        summary: {text: 'sum'},
    };
    const chars = countChars(session);
    assert.equal(chars.body, 5);
    assert.equal(chars.reasoning, 1);
    assert.equal(chars.toolArgs, 7);
    assert.equal(chars.summary, 3);
    assert.equal(chars.images, 1);
    assert.equal(chars.messages, 2);
});

test('formatShortTime：空值不给假时间', () => {
    assert.equal(formatShortTime(0), '');
    assert.ok(/^\d{1,2}-\d{2} \d{2}:\d{2}$/.test(formatShortTime(1764400000000)));
});

test('本会话统计：分组齐全、不泄漏密钥', async () => {
    const {deps, sessions} = makeDeps();
    const self = makeSession('s1');
    sessions.set('s1', self);
    const text = await createAISessionInsight(deps).sessionStatsText(self, {});

    for (const keyword of ['会话统计（本会话', '身份：', '模型：', '上下文：约', '消息：', '压缩：', '用量', '体积：', '子代理：', '提示：']) {
        assert.ok(text.includes(keyword), '缺少分组：' + keyword + '\n' + text);
    }
    assert.ok(!text.includes('SECRET'), '不得出现 baseURL 的 query 密钥');
    assert.ok(!text.includes('apiKey'), '不得出现 apiKey 字样');
    assert.ok(text.includes('api.example.com'));
    assert.ok(text.includes('口径=实测锚点+增量估算'));
    // 读的是模型条目的 outputWindow（旧字段 maxTokens 已被 normalizeModelEntry 归一掉，
    // 曾长期读不到 → 这一行整段不打印）
    assert.ok(text.includes('单次输出上限'), '模型行应打印单次输出上限\n' + text);
    assert.ok(text.includes('实时瘦身=开'), '瘦身开关读 settings.aiContextSlim\n' + text);
});

test('实时瘦身读的是 settings 的 aiContextSlim（关闭时显示「关」）', async () => {
    const {deps, sessions} = makeDeps({getFormatSettings: () => ({aiContextSlim: false})});
    const self = makeSession('s1');
    sessions.set('s1', self);
    const text = await createAISessionInsight(deps).sessionStatsText(self, {});
    assert.ok(text.includes('实时瘦身=关'), text);
});

test('read 档：读别人被拒；读自己正常', async () => {
    const {deps, sessions} = makeDeps();
    const self = makeSession('s1', {scope: 'read'});
    const other = makeSession('s2');
    sessions.set('s1', self);
    sessions.set('s2', other);
    const insight = createAISessionInsight(deps);

    const denied = await insight.sessionStatsText(self, {sessionId: 's2'});
    assert.ok(denied.includes('read 档只能读本会话'), denied);
    assert.ok(!denied.includes('会话 会话 s2'), '拒绝文案不得包含对方内容');

    const own = await insight.sessionStatsText(self, {sessionId: 's1'});
    assert.ok(own.includes('会话统计（本会话'), own);
});

test('edit/auto 档：可读别的会话，且输出三处标注', async () => {
    const {deps, sessions} = makeDeps();
    const self = makeSession('s1', {scope: 'auto'});
    const other = makeSession('s2', {workspace: 'D:/other', title: '那个长任务'});
    sessions.set('s1', self);
    sessions.set('s2', other);
    const text = await createAISessionInsight(deps).sessionStatsText(self, {sessionId: 's2'});

    assert.ok(text.startsWith('会话统计（其他会话，非本会话'), text);
    assert.ok(text.includes('工作区 D:/other'), text);
    assert.ok(text.includes('纯字符估算'), text);
    assert.ok(text.includes('不能据此推断你自己的剩余上下文'), text);
});

test('跨会话：锚点保存并在 finally 还原，估算不接收调用者锚点', async () => {
    const {deps, sessions, anchor, calls} = makeDeps();
    const self = makeSession('s1', {scope: 'full'});
    const other = makeSession('s2');
    sessions.set('s1', self);
    sessions.set('s2', other);
    const before = anchor.value;

    await createAISessionInsight(deps).sessionStatsText(self, {sessionId: 's2'});
    assert.equal(calls.estimateAnchor, 'null', '跨会话必须显式传 null 锚点');
    assert.equal(anchor.value, before, '调用后必须还原调用者锚点');

    // 异常路径也必须还原
    const boom = makeDeps({
        buildApiMessages: () => { throw new Error('boom'); },
    });
    boom.sessions.set('s2', other);
    const boomBefore = boom.anchor.value;
    await assert.rejects(async () => {
        await createAISessionInsight(boom.deps).sessionStatsText(boom.deps.sessions.get('s1') || self, {sessionId: 's2'});
    });
    assert.equal(boom.anchor.value, boomBefore, '异常路径同样要还原锚点');
});

test('未知会话 id：报错并给出取 id 的指引', async () => {
    const {deps, sessions} = makeDeps();
    const self = makeSession('s1');
    sessions.set('s1', self);
    const text = await createAISessionInsight(deps).sessionStatsText(self, {sessionId: 'nope'});
    assert.ok(text.includes('找不到会话 nope'), text);
    assert.ok(text.includes('session_list'), text);
});

test('_stub 会话：先注水再统计；注水失败降级 meta 并标注', async () => {
    const {deps, sessions} = makeDeps();
    const self = makeSession('s1');
    sessions.set('s1', self);

    const stub = makeSession('s2', {_stub: true, messages: [], _msgCount: 42, _archivedCount: 118});
    sessions.set('s2', stub);
    const hydrated = await createAISessionInsight(deps).sessionStatsText(self, {sessionId: 's2'});
    assert.ok(hydrated.includes('当前 1 条'), hydrated);

    const stuck = makeSession('s3', {_stub: true, messages: [], _msgCount: 42, _archivedCount: 118});
    sessions.set('s3', stuck);
    const failedDeps = makeDeps({ensureSessionLoaded: async () => false});
    failedDeps.sessions.set('s1', self);
    failedDeps.sessions.set('s3', stuck);
    const degraded = await createAISessionInsight(failedDeps.deps).sessionStatsText(self, {sessionId: 's3'});
    assert.ok(degraded.includes('当前 42 条'), degraded);
    assert.ok(degraded.includes('归档 118 条'), degraded);
    assert.ok(degraded.includes('正文未读取成功'), degraded);
});

test('用量为空时给可读空态，不编造数字', async () => {
    const {deps, sessions} = makeDeps();
    const empty = makeSession('s1', {
        _usage: {rounds: 0, steps: 0, prompt: 0, completion: 0, total: 0, cached: 0, turnMs: 0, modelMs: 0, toolMs: 0, ttftAvg: 0, speed: 0},
    });
    sessions.set('s1', empty);
    const text = await createAISessionInsight(deps).sessionStatsText(empty, {});
    assert.ok(text.includes('还没有可统计的用量'), text);
});

// —— get_usage_stats：本机账本（不读会话，只读派生统计库） ——

function makeUsageDeps(snapshot) {
    const calls = {ranges: []};
    const {deps} = makeDeps();
    deps.getUsageSnapshot = (range) => {
        calls.ranges.push(range);
        return Promise.resolve(snapshot);
    };
    return {deps, calls};
}

function makeSnapshot(over = {}) {
    return {
        generatedAt: 1764400000000,
        range: '7d',
        summary: {
            totalTokens: 12400000, totalRequests: 1842, totalSessions: 37, activeDays: 21,
            currentStreakDays: 3, longestStreakDays: 9, peakDayTokens: 1800000, peakDay: '11-18',
            longestSessionMs: 860000, firstDay: '2026-10-03', lastDay: '2026-11-29',
        },
        models: [
            {model: 'deepseek-chat', tokens: 3200000, requests: 412, share: 0.62},
            {model: 'gpt-5', tokens: 1400000, requests: 96, share: 0.27},
            {model: 'claude-sonnet', tokens: 600000, requests: 38, share: 0.11},
            {model: 'o3', tokens: 1000, requests: 1, share: 0},
        ],
        ...over,
    };
}

test('usage：全历史汇总 + 区间模型分布，口径写清', async () => {
    const {deps} = makeUsageDeps(makeSnapshot());
    const text = await createAISessionInsight(deps).usageStatsText({});
    assert.ok(text.startsWith('用量统计（本机 · 近 7 日；汇总为全历史）'), text);
    // 数字走 aiFormatCompactTokens（已改 import 的真实现，不再经 deps 注入桩）
    assert.ok(text.includes('合计 12M tokens'), text);
    assert.ok(text.includes('1842 次请求'), text);
    assert.ok(text.includes('37 个会话'));
    assert.ok(text.includes('活跃 21 天'));
    assert.ok(text.includes('当前连续 3 天（最长 9 天）'));
    assert.ok(text.includes('单日 1.8M（11-18）'), text);
    assert.ok(text.includes('单轮最长 14分20秒'), text);
    assert.ok(text.includes('首末：2026-10-03 → 2026-11-29'));
    assert.ok(text.includes('近 7 日按模型：deepseek-chat 3.2M（62%，412 次）'), text);
    assert.ok(text.includes('口径：本机派生统计库'), text);
    assert.ok(text.includes('不含金额'));
});

test('usage：range=30d 改标签，top 截断并钳制', async () => {
    const {deps, calls} = makeUsageDeps(makeSnapshot());
    const insight = createAISessionInsight(deps);
    const wide = await insight.usageStatsText({range: '30d', top: 2});
    assert.deepEqual(calls.ranges, ['30d']);
    assert.ok(wide.includes('近 30 日；汇总为全历史'));
    const modelLine = wide.split('\n').find((row) => row.includes('按模型'));
    assert.equal((modelLine.match(/（/g) || []).length, 2, 'top=2 只列两个模型');

    const clamped = await insight.usageStatsText({top: 99});
    const clampedLine = clamped.split('\n').find((row) => row.includes('按模型'));
    assert.equal((clampedLine.match(/（/g) || []).length, 4, 'top 上限 10，但只有 4 个模型');
});

test('usage：空库给空态而不是 0，error 原样转述', async () => {
    const empty = await createAISessionInsight(makeUsageDeps(makeSnapshot({
        summary: {totalTokens: 0, totalRequests: 0}, models: [],
    })).deps).usageStatsText({});
    assert.ok(empty.includes('还没有数据'), empty);
    assert.ok(empty.includes('删库不等于没花过 token'), empty);

    const failed = await createAISessionInsight(makeUsageDeps({error: 'database is locked'}).deps)
        .usageStatsText({});
    assert.ok(failed.includes('用量统计读取失败：database is locked'), failed);

    const noBinding = await createAISessionInsight(makeDeps().deps).usageStatsText({});
    assert.ok(noBinding.includes('读取失败'), '没有统计接口时也不抛错');
});

test('留痕：读别的会话记一行（只记 id 与行数），读自己不留', async () => {
    const {deps: base, sessions} = makeDeps();
    const logs = [];
    const deps = {...base, logActivity: (action, target, detail) => logs.push({action, target, detail})};
    const self = makeSession('s1', {scope: 'full'});
    const other = makeSession('s2');
    sessions.set('s1', self);
    sessions.set('s2', other);
    const insight = createAISessionInsight(deps);

    await insight.sessionStatsText(self, {});
    assert.deepEqual(logs, [], '读自己不留痕');

    await insight.sessionStatsText(self, {sessionId: 's2'});
    assert.equal(logs.length, 1);
    assert.equal(logs[0].action, 'ai.session-stats');
    assert.equal(logs[0].target, 's2');
    assert.equal(logs[0].detail.crossSession, true);
    assert.ok(logs[0].detail.lines >= 8, '记行数用于审计体量');
    assert.ok(!JSON.stringify(logs[0].detail).includes('正文'), '不得记内容');
});

test('留痕失败不影响主流程', async () => {
    const {deps: base, sessions} = makeDeps();
    const deps = {...base, logActivity: () => { throw new Error('log boom'); }};
    const self = makeSession('s1', {scope: 'full'});
    const other = makeSession('s2');
    sessions.set('s1', self);
    sessions.set('s2', other);
    const text = await createAISessionInsight(deps).sessionStatsText(self, {sessionId: 's2'});
    assert.ok(text.includes('会话统计（其他会话'), '留痕抛错不应影响统计输出');
});
