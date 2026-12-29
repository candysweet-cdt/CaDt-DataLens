// Synthetic regressions only: no actual chat history or model endpoint.
import assert from 'node:assert/strict';
import test from 'node:test';
import {aiEstimateTokens} from '../../../src/ai/core/ai-constants.ts';
import {compactRetainBudget} from '../../../src/ai/chat/ai-compact.ts';
import {
    archiveText, finishCheckpoint, invalidSummary, prepareCheckpoint, raisedSummaryMaxTokens, releasesContext, summaryBlock, SUMMARY_TRUNCATED,
} from '../../../src/ai/chat/ai-compact-checkpoint.ts';
import {
    compactSummaryBudgetTokens, planCompactCutoff, planCompactTranscript, type CompactMessage, type CompactSource,
} from '../../../src/ai/chat/ai-compact-plan.ts';
import {estimateMessageTokens} from '../../../src/ai/chat/ai-token-estimate.ts';
import {isRealUserTurn} from '../../../src/ai/chat/ai-context-slim.ts';

type Weighted = CompactMessage & {weight: number};
const assistant = (content: string): CompactMessage => ({role: 'assistant', content});
const user = (content: string): CompactMessage => ({role: 'user', content});
const call = (id: string): CompactMessage => ({
    role: 'assistant', toolCalls: [{id, name: 'read_file', arguments: '{"path":"fixture.txt"}'}],
});
const result = (id: string, content: string): CompactMessage => ({
    role: 'tool', toolCallId: id, name: 'read_file', content,
});
const clean = [
    '## 目标与硬约束', '保留 fixture.txt。', '## 已决与否决', '选择等长对照。',
    '## 已完成事实与证据', '确认有两条旧记录。', '## 未完成与下一步', '无。',
    '## 工作流状态', '未提交。',
].join('\n');

function oldCut(list: CompactMessage[], budget: number, estimate: (m: CompactMessage) => number) {
    let used = 0, cut = 0;
    for (let i = list.length - 1; i >= 0; i--) {
        used += estimate(list[i]);
        if (used >= budget) {cut = i; break;}
    }
    while (cut > 0 && !isRealUserTurn(list[cut])) cut--;
    return cut;
}

function fixture(head: CompactMessage[] = [
    user('synthetic old constraint ' + 'source point verified '.repeat(160)),
    call('old'),
    result('old', 'fixture row one and row two '.repeat(70)),
]): CompactSource {
    return {id: 'compact-long-turn-fixture', messages: [
        ...head, user('Live goal'), assistant('tail keep marker '.repeat(110)),
    ]};
}

function prepared(source = fixture(), retain = 80) {
    const p = prepareCheckpoint(source, retain, 32_000, 4_000, 'Synthetic compact prompt', '').ready;
    assert.ok(p, 'a positive synthetic compaction plan is required');
    return p;
}

test('1277 live rows reproduce old cutoff 51 and a large reduction on the identical synthetic input', t => {
    const window = 1_048_576;
    const retain = compactRetainBudget(window, 393_216);
    const messages = [user('SYNTHETIC EARLY SCOPE')];
    for (let i = 1; i < 51; i++) messages.push(assistant('older synthetic note'));
    messages.push(user('KEEP_THIS_USER_CONSTRAINT_UNCHANGED'));
    for (let i = 0; i < 612; i++) {
        const id = 'fixture-' + i;
        messages.push(call(id), result(id, 'synthetic tool output, calibration point confirmed. '.repeat(103)));
    }
    messages.push(assistant('IMPORTANT_RETAINED_ONLY'));
    assert.equal(messages.length, 1277);
    const before = messages.reduce((n, m) => n + estimateMessageTokens(m), 0);
    const cutoffA = oldCut(messages, retain, estimateMessageTokens);
    const a = messages.slice(cutoffA).reduce((n, m) => n + estimateMessageTokens(m), 0);
    const source = {id: 'same-input', messages};
    const p = prepareCheckpoint(source, retain, window, 32_000, 'Synthetic compact prompt', '').ready;
    assert.ok(p);
    const summary = finishCheckpoint(p, clean, null);
    const b = p.plan.retainedTokens + aiEstimateTokens(summaryBlock(summary, window));
    assert.equal(cutoffA, 51);
    assert.ok(p.plan.cutoff >= 1000);
    assert.equal(p.plan.kind, 'tool-group');
    assert.ok(!p.messages[1].content.includes('IMPORTANT_RETAINED_ONLY'));
    assert.ok(p.messages[1].content.includes('KEEP_THIS_USER_CONSTRAINT_UNCHANGED'));
    assert.ok(a > before * 0.9 && b < window * 0.2);
    t.diagnostic('visible rows: 1277; old/new archives: ' + cutoffA + '/' + p.plan.cutoff +
        '; before/old after/new after estimated tokens: ' + before + '/' + a + '/' + b +
        '; new message-only carryover: ' + p.plan.retainedTokens + '; window: ' + window);
    assert.equal(summary.upTo, p.plan.cutoff);
    assert.equal(summary.before.archived, p.plan.cutoff);
    assert.equal(summary.before.messages, messages.length);
});

test('ordinary completed multi-turn sessions match the old budget cutoff', () => {
    const rows = Array.from({length: 8}, (_, i) => [
        {role: 'user', content: 'u' + i, weight: 8},
        {role: 'assistant', content: 'a' + i, weight: 8},
    ]).flat();
    const estimate = (m: CompactMessage) => (m as Weighted).weight;
    for (const budget of [14, 21, 28, 50, 121, 1000]) {
        assert.equal(planCompactCutoff(rows, budget, estimate).cutoff, oldCut(rows, budget, estimate));
    }
    // budget=120：总量 128 只略高于预算，旧口径回溯到 0 直接放弃；新口径走 fallback 切到第 8 条，
    // 真实释放一半上下文（这是「压缩后紧接着再点压缩」报不可拆的修复面）。
    const boundary = planCompactCutoff(rows, 120, estimate);
    assert.equal(boundary.reason, 'ready');
    assert.equal(boundary.kind, 'tool-group');
    assert.equal(boundary.cutoff, 8);
    assert.equal(boundary.retainedTokens, 64);
    assert.equal(boundary.archivedTokens, 64);
});

test('a reused provider ID never puts its earlier call and result on different sides', () => {
    const rows = [
        user('first user turn'), call('reused'), assistant('between first call and result'),
        result('reused', 'old result'), call('reused'), result('reused', 'new result'),
        assistant('tail'),
    ].map((row, i) => ({...row, weight: [30, 30, 35, 100, 75, 75, 50][i]}));
    const estimate = (m: CompactMessage) => (m as Weighted).weight;
    let positive = 0;
    for (let budget = 48; budget <= 320; budget++) {
        const {cutoff} = planCompactCutoff(rows, budget, estimate);
        if (!cutoff) continue;
        positive++;
        for (const [callIndex, resultIndex] of [[1, 3], [4, 5]]) {
            assert.equal(callIndex < cutoff, resultIndex < cutoff, 'budget ' + budget + ', cutoff ' + cutoff);
        }
    }
    assert.ok(positive > 0);
});

test('a single indivisible tool group does not yield a nominal success without release', () => {
    const rows = [user('scope'), call('single'), result('single', 'large')];
    const plan = planCompactCutoff(rows, 10, m => m.role === 'tool' ? 1_000 : 1);
    assert.equal(plan.cutoff, 0);
    assert.equal(plan.kind, 'none');
});

test('总量只略高于保留预算、预算线落在首轮内部时退到 fallback，而不是报不可拆', () => {
    // 与真实事故同形：总量 104 只比预算 100 多一点，预算线 bc=1 落在首轮内部，
    // 回溯不到真实用户轮（uc=0）。旧逻辑在这里直接判 indivisible，实际还能切到首轮之后。
    const rows = [
        {role: 'user', content: 'first scope', weight: 1},
        {role: 'assistant', content: 'first turn work', weight: 6},
        {role: 'assistant', content: 'first turn more', weight: 6},
        {role: 'user', content: 'next turn', weight: 1},
        {role: 'assistant', content: 'tail work', weight: 80},
        {role: 'assistant', content: 'tail end', weight: 10},
    ].map((row) => ({...row})) as Array<CompactMessage & {weight: number}>;
    const estimate = (m: CompactMessage) => (m as CompactMessage & {weight: number}).weight;
    const plan = planCompactCutoff(rows, 100, estimate);
    assert.equal(plan.reason, 'ready');
    assert.equal(plan.kind, 'tool-group');
    assert.equal(plan.cutoff, 5);
    assert.ok(plan.retainedTokens < plan.archivedTokens, '应真实释放上下文而不是空成功');
});

test('a stable append may complete, but a late result owned by the archived prefix must not', () => {
    const source = fixture();
    const p = prepared(source);
    assert.equal(p.plan.cutoff, 3);
    source.messages!.push(assistant('An unrelated, ordinary tail event'));
    assert.equal(p.valid(source), true);
    source.messages!.push(result('old', 'A late result refers to a call in the archived prefix'));
    assert.equal(p.valid(source), false);
});

test('prefixed content replacement, in-place mutation, and stale revision are all rejected', () => {
    for (const kind of ['replace', 'mutate', 'summary']) {
        const source = fixture();
        const p = prepared(source);
        assert.equal(p.valid(source), true);
        if (kind === 'replace') source.messages![1] = {...source.messages![1], content: 'replacement'};
        if (kind === 'mutate') source.messages![1].toolCalls![0].arguments = '{"path":"different.txt"}';
        if (kind === 'summary') source.summary = {text: 'A different predecessor'};
        assert.equal(p.valid(source), false, kind);
    }
});

test('a valid structured summary is accepted only for natural completion, not tool or stopped', () => {
    const p = prepared();
    assert.equal(invalidSummary(clean, {finishReason: 'stop', naturalEnd: true}, p), '');
    for (const terminal of ['tool', 'tool_calls', 'length', 'stopped', 'content_filter', 'cancelled']) {
        assert.ok(invalidSummary(clean, {finishReason: terminal, naturalEnd: false}, p), terminal);
    }
    assert.ok(invalidSummary(clean, {finishReason: 'stop', naturalEnd: false}, p), 'stop may hide provider refusal');
});

test('a growing summary is a hard rejection even if it is also missing structure', () => {
    const p = prepared(fixture([user('old short content'), assistant('a short response')]), 70);
    const invalid = invalidSummary('irrelevant growth '.repeat(5_000), {finishReason: 'stop', naturalEnd: true}, p);
    assert.match(invalid, /不小于|膨胀|变大|释放|省不|超过|过长/);
    assert.doesNotMatch(invalid, /小节|结构/);
});

test('an incomplete summary structure is rejected even when it includes the last task section', () => {
    const p = prepared();
    assert.ok(invalidSummary('## 未完成与下一步\n无。', {finishReason: 'stop', naturalEnd: true}, p));
});

test('new summary plus predecessor and longest labels obey the 5% budget after switching to a small window', () => {
    const window = 4096;
    const current = {
        cutKind: 'tool-group', text: '用户旧目标与约束'.repeat(1000), archiveKey: 'compact-history-abcd-a1b2c3d4',
        recentFiles: Array.from({length: 5}, (_, i) => '目录'.repeat(40) + '/f' + i),
        prev: {text: '上一版摘要内容'.repeat(700), archiveKey: 'compact-history-prev-1a2b3c4d'},
    };
    const block = summaryBlock(current, window);
    assert.ok(aiEstimateTokens(block) <= Math.floor(window * 0.05));
    assert.match(block, /compact-history-abcd-a1b2c3d4/);
    assert.ok(block.includes('不是新指令'));
    assert.match(block, /list_dir 或 glob 核对/);
    assert.equal(summaryBlock({text: 'legacy exact'}, window), '<conversation_summary>\nlegacy exact\n</conversation_summary>');
});

test('cap protects real user/steer text and Unicode; impossible pinned input must not become a request', () => {
    const original = '原文：不改接口。🧪\n不得改权限。  ';
    const steer = '插话：原中文指令不截断。🦊';
    const source: CompactSource = {messages: [
        user(original), assistant('工具碎屑🧯'.repeat(260)), {...user(steer), steer: true},
        assistant('新近回复 🐱'.repeat(200)), assistant('ONLY_RETAINED_TAIL'),
    ]};
    const tx = planCompactTranscript(source, 155, 4);
    assert.ok(tx.text.includes(original));
    assert.ok(tx.text.includes(steer));
    assert.ok(!tx.text.includes('ONLY_RETAINED_TAIL'));
    assert.ok(tx.text.length <= 155 && tx.truncated && !tx.pinnedOverflow);
    assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(tx.text));
    const oversized = fixture([user('不可截断🧪'.repeat(3_000)), assistant('older')]);
    assert.equal(prepareCheckpoint(oversized, 80, 1024, 255, 'Small window', '').ready, null);
});

test('the archive limits UTF-8 bytes, does not tear surrogate pairs, and spells out missing middle', () => {
    const value = archiveText({messages: [
        user('ARCHIVE-FIRST 🧪'), assistant('混合数据🙂'.repeat(460_000)), user('ARCHIVE-LAST 🦊'),
    ]}, 3);
    assert.ok(value.truncated);
    assert.ok(Buffer.byteLength(value.body, 'utf8') <= 4 * 1024 * 1024);
    assert.match(value.body, /ARCHIVE-FIRST 🧪/);
    assert.match(value.body, /ARCHIVE-LAST 🦊/);
    assert.match(value.body, /中段已省略/);
    assert.ok(!value.body.includes('\uFFFD'));
});


test('release verification uses the actual receiving model window, not the helper serving the summary', () => {
    const calls = Array.from({length: 5}, (_, i) => {
        const id = 'scope-' + i;
        return [
            {role: 'assistant', toolCalls: [{id, name: 'read_file', arguments: JSON.stringify({path: '' + i + '目'.repeat(70)})}]},
            result(id, 'ok'),
        ];
    }).flat();
    const source: CompactSource = {id: 'helper-is-smaller', messages: [
        user('Initial'), ...calls, user('Next'), assistant('retained '.repeat(130)),
    ]};
    const p = prepareCheckpoint(source, 100, 2048, 500, 'Synthetic helper', '').ready;
    assert.ok(p);
    const summary = finishCheckpoint(p, '- Follow the original instruction. ' + 'a '.repeat(10), null);
    const receiving = 65_536;
    assert.ok(aiEstimateTokens(summaryBlock(summary, 2048)) < p.plan.archivedTokens);
    assert.ok(aiEstimateTokens(summaryBlock(summary, receiving)) > p.plan.archivedTokens);
    assert.equal(releasesContext(p, summary, receiving), false);
});


test('空占位不改变切点且允许最后一组超过软预算', () => {
    const messages = [user('goal')];
    for (let i = 0; i < 4; i++) messages.push(call(String(i)), result(String(i), 'x'.repeat(29500)));
    const before = planCompactCutoff(messages, 4480, estimateMessageTokens);
    const pending = {...assistant(''), status:'streaming'};
    assert.equal(before.cutoff, 7);
    assert.deepEqual(planCompactCutoff([...messages, pending], 4480, estimateMessageTokens), before);
});

import {compactSnapshot} from '../../../src/ai/chat/ai-compact-plan.ts';
import {turnStartAt, lastUserIndex} from '../../../src/ai/session/ai-session-store.ts';

test('同回合连续归档三次，原问题定位和失败凭据跨代可用，不能误重发', () => {
    const session: any = {messages: [{...user('目标-17，禁止发布'), _mid:'goal', turnStartedAt:42}]};
    for (let k = 0; k < 3; k++) {
        for (let i = 0; i < 4; i++) {
            const id = String(i);
            session.messages.push(call(id), {...result(id, 'x'.repeat(25000)), status: !k && !i ? 'error' : 'done',
                name: !k && !i ? 'run_command' : 'read_file'});
        }
        const p = prepareCheckpoint(session, 4480, 32000, 4000, 'system','').ready!;
        assert.ok(p);
        assert.equal(p.plan.kind, 'tool-group');
        session.summary = finishCheckpoint(p, clean, {});
        session.messages.splice(0, p.plan.cutoff);
        assert.equal(turnStartAt(session, 0), 42);
        assert.equal(lastUserIndex(session), -1);
        assert.deepEqual(session.summary.turnOrigin, {mid:'goal', startedAt:42});
        assert.match(summaryBlock(session.summary,32000), /工具报错/);
        assert.equal(session.messages.at(-1).toolCallId, '3');
    }
});

test('等长媒体替换、待办变动会作废快照，独立尾部追加仍有效', () => {
    const s = {messages:[{role:'user',images:['aa'],videos:['xx']}], todos:[{done:false}]};
    const valid = compactSnapshot(s,1);
    s.messages.push({...s.messages[0]});
    assert.ok(valid(s));
    s.messages[0].images[0] = 'bb';
    assert.ok(!valid(s));
    s.messages[0].images[0] = 'aa';
    s.messages[0].videos[0] = 'yy';
    assert.ok(!valid(s));
    s.messages[0].videos[0] = 'xx';
    s.todos[0].done = true;
    assert.ok(!valid(s));
});

test('摘要输出预算对齐 deepseek-harness：默认 64K 上限，按窗口给输入估算留四分之一余量', () => {
    assert.equal(compactSummaryBudgetTokens(65536, 128_000, 6_000), 65_536, '余量充足时到默认封顶');
    assert.equal(compactSummaryBudgetTokens(65_536, 0, 999_999), 65_536, '窗口未知直接用硬上限');
    assert.equal(compactSummaryBudgetTokens(65_536, 20_000, 5_000), 11_250, '小窗口按 room 的四分之一留余量');
    assert.equal(compactSummaryBudgetTokens(65_536, 1_000, 1_200), 0, '输入占满窗口返回 0，由调用方收缩转录');
    assert.equal(compactSummaryBudgetTokens(4_096, 128_000, 6_000), 4_096, '配置/模型输出窗口只会往下压');
});

test('prepareCheckpoint 按新预算给足输出，且不超过模型输出窗口', () => {
    const source = fixture();
    const big = prepareCheckpoint(source, 80, 128_000, 0, 'Synthetic compact prompt', '').ready;
    assert.ok(big);
    assert.equal(big.maxTokens, 65_536, '大窗口不再是输入估算的零头');
    const small = prepareCheckpoint(source, 80, 128_000, 8_000, 'Synthetic compact prompt', '').ready;
    assert.ok(small);
    assert.equal(small.maxTokens, 8_000, '模型输出窗口 8K 时压到 8K');
});

test('摘要被 length 截断单独报文案，并给出放大后的重试上限（仍受上限约束）', () => {
    const source = fixture();
    const p = prepareCheckpoint(source, 80, 20_000, 0, 'Synthetic compact prompt', '').ready!;
    assert.ok(p.maxTokens > 0 && p.maxTokens < 65_536, '先构造一个被窗口余量压低的预算：' + p.maxTokens);
    assert.equal(invalidSummary(clean, {finishReason: 'length', naturalEnd: false}, p), SUMMARY_TRUNCATED);
    assert.notEqual(SUMMARY_TRUNCATED, '摘要被中断或含工具调用');
    assert.match(invalidSummary(clean, {finishReason: 'tool_calls', naturalEnd: false}, p), /工具调用|中断/);
    const raised = raisedSummaryMaxTokens(p, '\n请重新完整生成摘要：' + SUMMARY_TRUNCATED);
    assert.ok(raised > p.maxTokens, 'length 重试要放大预算：' + p.maxTokens + ' -> ' + raised);
    assert.ok(raised <= p.maxTokensCap, '放大不超过配置/模型输出上限');
    assert.ok(raised <= 65_536, '放大不超过默认封顶');
});
