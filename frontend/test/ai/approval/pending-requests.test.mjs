// pending-requests.test.mjs —— 「等用户输入」两张表（提问 / 环境变量填写）的行为测试。
//
// 2026-12-03 从 ai-panel.js 的宿主闭包搬出（state-ownership B18）：审批表早已交进
// pending-registry，这两张却留在宿主里，形成「一张交了、两张没交」的半截状态。
//
// 这里钉的是**表的所有权语义**——宿主改成这几条调用后行为必须一致：
//   · `take*` 是「取回并移除」：结算即出表，重复 take 拿不到第二次（原来 get + delete 两行，
//     改成 get 后忘记 delete 会让表只涨不降，取消循环对同一会话生效两次）；
//   · `clear*` 是幂等保险：取消循环已经逐个 take，全清仍然要能把漏网的清掉；
//   · `forEachSessionOf` 必须同时覆盖两张表——漏一张，LRU 淘汰就会把「正在等用户」的会话
//     正文抽空，审批卡 / 提问卡引用的工具消息变白屏。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIPendingRequests} from '../../../src/ai/approval/pending-requests.ts';

function makeSession(id) {
    return {id, title: '会话 ' + id};
}

function makeTool(id) {
    return {toolCallId: id, status: 'pending', content: ''};
}

function makeEntry(sessionId, toolId, extra = {}) {
    return Object.assign({
        session: makeSession(sessionId),
        toolMessage: makeTool(toolId),
        resolve: () => {},
    }, extra);
}

test('takeAsk：取回即移除，第二次拿不到', () => {
    const r = createAIPendingRequests();
    r.registerAsk('k1', makeEntry('s1', 't1'));
    assert.equal(r.askSize(), 1);
    const first = r.takeAsk('k1');
    assert.ok(first, '首次 take 必须拿到');
    assert.equal(first.session.id, 's1');
    assert.equal(r.askSize(), 0, 'take 之后表里必须没有它');
    assert.equal(r.takeAsk('k1'), undefined, '再次 take 必须拿不到（结算只发生一次）');
});

test('takeAsk：键不存在时返回 undefined，不抛', () => {
    const r = createAIPendingRequests();
    assert.equal(r.takeAsk('nope'), undefined);
    assert.equal(r.askSize(), 0);
});

test('hasAsk 与 takeAsk 一致：take 之后 has 为假', () => {
    const r = createAIPendingRequests();
    r.registerAsk('k1', makeEntry('s1', 't1'));
    assert.equal(r.hasAsk('k1'), true);
    r.takeAsk('k1');
    assert.equal(r.hasAsk('k1'), false);
});

test('takeEnvCreation：取回即移除，与审批表 decide 的「结算即出表」同语义', () => {
    const r = createAIPendingRequests();
    r.registerEnvCreation('e1', makeEntry('s2', 't2'));
    assert.equal(r.envCreationSize(), 1);
    const entry = r.takeEnvCreation('e1');
    assert.ok(entry);
    assert.equal(entry.session.id, 's2');
    assert.equal(r.envCreationSize(), 0);
    assert.equal(r.takeEnvCreation('e1'), undefined);
});

test('两张表互不干扰：同名键各存各的', () => {
    const r = createAIPendingRequests();
    const ask = makeEntry('s1', 't1', {kind: 'ask'});
    const env = makeEntry('s9', 't9', {kind: 'env'});
    r.registerAsk('same', ask);
    r.registerEnvCreation('same', env);
    assert.equal(r.askSize(), 1);
    assert.equal(r.envCreationSize(), 1);
    assert.equal(r.takeAsk('same'), ask);
    assert.equal(r.envCreationSize(), 1, '取走提问不影响环境变量表');
    assert.equal(r.takeEnvCreation('same'), env);
});

test('clearAsks / clearEnvCreations 是幂等保险：循环漏掉的也能清', () => {
    const r = createAIPendingRequests();
    r.registerAsk('a', makeEntry('s1', 't1'));
    r.registerAsk('b', makeEntry('s1', 't2'));
    r.takeAsk('a'); // 模拟取消循环逐个移除，故意漏掉 b
    assert.equal(r.askSize(), 1);
    r.clearAsks();
    assert.equal(r.askSize(), 0, '全清必须把漏掉的一并清掉');

    r.registerEnvCreation('e', makeEntry('s2', 't3'));
    r.clearEnvCreations();
    assert.equal(r.envCreationSize(), 0);

    // 空表再清一次不抛：取消函数末尾无条件调用它
    r.clearAsks();
    r.clearEnvCreations();
    assert.equal(r.askSize() + r.envCreationSize(), 0);
});

test('forEachSessionOf 同时覆盖两张表（漏一张会让 LRU 抽空正在等用户的会话）', () => {
    const r = createAIPendingRequests();
    r.registerAsk('a1', makeEntry('s-ask', 't1'));
    r.registerEnvCreation('e1', makeEntry('s-env', 't2'));
    const seen = [];
    r.forEachSessionOf((id) => { seen.push(id); });
    assert.deepEqual(seen.sort(), ['s-ask', 's-env'],
        '两张表的会话都要出现在保护名单里');
});

test('forEachSessionOf：空表不回调，条目缺 session 时给 undefined 而不是崩', () => {
    const r = createAIPendingRequests();
    const seen = [];
    r.forEachSessionOf((id) => seen.push(id));
    assert.deepEqual(seen, [], '空表不该产生回调');

    // 宿主侧的回调写的是 `(id) => { if (id) add(id); }`，所以这里给假值是合法输入。
    // 注意短路结果：`entry.session = null` 时表达式返回 null（不是 undefined）——
    // 断言用 falsy 而不是具体值，免得把 JS 的短路细节钉成契约。
    r.registerAsk('a1', {session: null, toolMessage: makeTool('t1'), resolve: () => {}});
    r.forEachSessionOf((id) => seen.push(id));
    assert.equal(seen.length, 1, '缺 session 的条目仍然回调一次，由宿主过滤');
    assert.ok(!seen[0], '回调值必须是假值（null / undefined），宿主靠 if (id) 过滤');
});

test('只读视图与写口是同一张表（端口拿到的 .values() 能看见新登记）', () => {
    const r = createAIPendingRequests();
    const askTable = r.askTable();
    const envTable = r.envCreationTable();
    r.registerAsk('a1', makeEntry('s1', 't1'));
    r.registerEnvCreation('e1', makeEntry('s2', 't2'));
    assert.equal([...askTable.values()].length, 1, '端口拿到的视图必须是活引用，不是快照');
    assert.equal([...envTable.values()].length, 1);
});

test('遍历接口：askEntries 给出 [键, 条目]，askValues 只给条目', () => {
    const r = createAIPendingRequests();
    const e1 = makeEntry('s1', 't1');
    const e2 = makeEntry('s2', 't2');
    r.registerAsk('k1', e1);
    r.registerAsk('k2', e2);

    const pairs = [...r.askEntries()];
    assert.equal(pairs.length, 2);
    assert.deepEqual(pairs.map(([k]) => k).sort(), ['k1', 'k2']);
    assert.equal(pairs[0][1].session.id, 's1');

    const values = [...r.askValues()];
    assert.equal(values.length, 2);
    assert.ok(values.includes(e1) && values.includes(e2));
});
