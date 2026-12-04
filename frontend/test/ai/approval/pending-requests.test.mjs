// pending-requests.test.mjs —— 环境变量填写待办表的所有权语义测试。
//
// 2026-12-03 从 ai-panel.ts 的宿主闭包搬出（state-ownership B18）：审批表早已交进
// pending-registry，这些却留在宿主里，形成「一张交了、其余没交」的半截状态。
//
// 2026-12-04（B21）：**提问表已搬进 state/ai-user-questions-service.ts**（提问还有计时器、
// 暂停剩余、超时决策与草稿，不只是登记面），本文件只覆盖剩下的环境变量表。提问的在途
// 语义见 test/ai/ai-ask-pause.test.mjs 的服务断言。
//
// 这里钉的是**表的所有权语义**——宿主改成这几条调用后行为必须一致：
//   · `take*` 是「取回并移除」：结算即出表，重复 take 拿不到第二次（原来 get + delete 两行，
//     改成 get 后忘记 delete 会让表只涨不降，取消循环对同一会话生效两次）；
//   · `clear*` 是幂等保险：取消循环已经逐个 take，全清仍然要能把漏网的清掉；
//   · `forEachSessionOf` 必须覆盖在途会话——漏了，LRU 淘汰就会把「正在等用户」的会话
//     正文抽空，卡片引用的工具消息变白屏。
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

test('takeEnvCreation：取回即移除，与审批表 decide 的「结算即出表」同语义', () => {
    const r = createAIPendingRequests();
    r.registerEnvCreation('e1', makeEntry('s2', 't2'));
    assert.equal(r.envCreationSize(), 1);
    const entry = r.takeEnvCreation('e1');
    assert.ok(entry);
    assert.equal(entry.session.id, 's2');
    assert.equal(r.envCreationSize(), 0);
    assert.equal(r.takeEnvCreation('e1'), undefined, '再次 take 必须拿不到（结算只发生一次）');
});

test('takeEnvCreation：键不存在时返回 undefined，不抛', () => {
    const r = createAIPendingRequests();
    assert.equal(r.takeEnvCreation('nope'), undefined);
    assert.equal(r.envCreationSize(), 0);
});

test('clearEnvCreations 是幂等保险：循环漏掉的也能清', () => {
    const r = createAIPendingRequests();
    r.registerEnvCreation('a', makeEntry('s1', 't1'));
    r.registerEnvCreation('b', makeEntry('s1', 't2'));
    r.takeEnvCreation('a'); // 模拟取消循环逐个移除，故意漏掉 b
    assert.equal(r.envCreationSize(), 1);
    r.clearEnvCreations();
    assert.equal(r.envCreationSize(), 0, '全清必须把漏掉的一并清掉');
    r.clearEnvCreations(); // 空表再清一次不抛：取消函数末尾无条件调用它
    assert.equal(r.envCreationSize(), 0);
});

test('forEachSessionOf：交出在途会话，空表不回调，缺 session 时给假值而不是崩', () => {
    const r = createAIPendingRequests();
    const seen = [];
    r.forEachSessionOf((id) => seen.push(id));
    assert.deepEqual(seen, [], '空表不该产生回调');

    r.registerEnvCreation('e1', makeEntry('s-env', 't1'));
    r.forEachSessionOf((id) => seen.push(id));
    assert.deepEqual(seen, ['s-env']);

    // 宿主侧的回调写的是 `(id) => { if (id) add(id); }`，所以这里给假值是合法输入。
    // 断言用 falsy 而不是具体值，免得把 JS 的短路细节钉成契约。
    r.registerEnvCreation('e2', {session: null, toolMessage: makeTool('t2'), resolve: () => {}});
    seen.length = 0;
    r.forEachSessionOf((id) => seen.push(id));
    assert.equal(seen.length, 2, '缺 session 的条目仍然回调一次，由宿主过滤');
    assert.ok(!seen[1], '回调值必须是假值（null / undefined），宿主靠 if (id) 过滤');
});

test('只读视图与写口是同一张表（端口拿到的 .values() 能看见新登记）', () => {
    const r = createAIPendingRequests();
    const envTable = r.envCreationTable();
    r.registerEnvCreation('e1', makeEntry('s2', 't2'));
    assert.equal([...envTable.values()].length, 1, '端口拿到的视图必须是活引用，不是快照');
});

test('遍历接口：envCreationEntries 给出 [键, 条目]，envCreationValues 只给条目', () => {
    const r = createAIPendingRequests();
    const e1 = makeEntry('s1', 't1');
    const e2 = makeEntry('s2', 't2');
    r.registerEnvCreation('k1', e1);
    r.registerEnvCreation('k2', e2);

    const pairs = [...r.envCreationEntries()];
    assert.equal(pairs.length, 2);
    assert.deepEqual(pairs.map(([k]) => k).sort(), ['k1', 'k2']);

    const values = [...r.envCreationValues()];
    assert.equal(values.length, 2);
    assert.ok(values.includes(e1) && values.includes(e2));
});
