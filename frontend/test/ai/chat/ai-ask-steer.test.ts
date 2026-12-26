// ai-ask-steer.test.ts —— 非阻塞提问（ask_user_async）回答投递的纯规划与投递口。
//
// 钉住三件事：
//   ① 四条投递车道与 composer 插话同口径（进行中插话 / 空闲即发 / 收尾待发 / 压缩排队）；
//   ② 回答与「不回答」的正文形态（落盘与气泡就是它，模型在请求里读到的也是它）；
//   ③ 投递仍走队列那一条发送路径，空闲冲刷带 ignoreDraft（不被输入区草稿保护拦住）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    createAsyncAnswerDelivery, formatAsyncAnswerText, formatAsyncDeclineText, planAsyncAnswerLane,
} from '../../../src/ai/chat/ai-ask-steer.ts';
import type {AsyncAnswerTurnState} from '../../../src/ai/chat/ai-ask-steer.ts';

test('投递车道：进行中插话、空闲即发、收尾待发；压缩中一律排队', () => {
    assert.equal(planAsyncAnswerLane('live', false), 'steer');
    assert.equal(planAsyncAnswerLane('none', false), 'queue-now');
    assert.equal(planAsyncAnswerLane('stopping', false), 'queue-on-finish');
    // 压缩期间连插话也不发：请求发不出去，排到压缩结束后由现有触发点冲刷
    const turns: AsyncAnswerTurnState[] = ['none', 'live', 'stopping'];
    for (const turn of turns) assert.equal(planAsyncAnswerLane(turn, true), 'queue-later', turn);
});

test('回答正文：逐题「问 / 答」，选择与自填并列，未答的题如实写明', () => {
    const text = formatAsyncAnswerText(
        [{question: '用哪个数据库？'}, {question: '还要跑哪些检查？'}],
        [{id: 'db', selected: ['SQLite'], custom: ''}, {id: 'checks', selected: [], custom: ''}],
    );
    assert.equal(text, [
        '（回答你之前发出的提问）',
        '',
        '问：用哪个数据库？',
        '答：SQLite',
        '',
        '问：还要跑哪些检查？',
        '答：（未回答）',
    ].join('\n'));
    assert.equal(
        formatAsyncAnswerText([{question: 'q'}], [{id: 'q', selected: ['单元测试', '构建验证'], custom: '再加 lint'}]),
        '（回答你之前发出的提问）\n\n问：q\n答：单元测试；构建验证；再加 lint',
    );
});

test('「不回答」正文：列出问题，并要求模型自行决定、不要重问', () => {
    const text = formatAsyncDeclineText([{question: '用哪个？'}, {question: '要不要迁移？'}]);
    assert.match(text, /^用户对你之前发出的提问选择不回答：\n1\. 用哪个？\n2\. 要不要迁移？\n/);
    assert.match(text, /请自行决定并继续，不要重复追问同一问题/);
});

function harness(streams: Map<string, any>, compacting = false) {
    const log = {enqueued: [] as any[], rendered: 0, flushed: [] as any[], interject: [] as any[]};
    const deliver = createAsyncAnswerDelivery({
        queue: {
            enqueueItem: (payload: any) => { log.enqueued.push(payload); return payload; },
            renderMessageQueue: () => { log.rendered += 1; },
            flushMessageQueue: (sessionId: any, opts?: any) => { log.flushed.push([sessionId, opts]); },
            addInterject: (sessionId: any) => { log.interject.push(sessionId); },
        },
        streamOf: (sessionId: any) => streams.get(sessionId),
        compactOf: () => compacting,
    });
    return {deliver, log, session: {id: 's1'}};
}

test('回合进行中：作为插话入队（带本轮 roundId），不冲刷', () => {
    const {deliver, log, session} = harness(new Map([['s1', {roundId: 'r-7', stopped: false, finished: false}]]));
    assert.equal(deliver(session, '答：A'), 'steer');
    assert.equal(log.enqueued.length, 1);
    assert.equal(log.enqueued[0].sessionId, 's1');
    assert.equal(log.enqueued[0].text, '答：A');
    assert.equal(log.enqueued[0].delivery, 'steer');
    assert.equal(log.enqueued[0].roundId, 'r-7');
    assert.deepEqual(log.enqueued[0].attachments, []);
    // enqueueItem 只入队不渲染：要补一次，队列里的「插话」行才出现
    assert.equal(log.rendered, 1);
    assert.equal(log.flushed.length, 0);
    assert.equal(log.interject.length, 0);
});

test('空闲：排成普通消息并立即冲刷，带 ignoreDraft（输入框有草稿也照发）', () => {
    const {deliver, log, session} = harness(new Map());
    assert.equal(deliver(session, '答：A'), 'queue-now');
    assert.equal(log.enqueued[0].delivery, 'queue');
    assert.equal(log.enqueued[0].roundId, '', '没有在跑的轮次');
    assert.deepEqual(log.flushed, [['s1', {ignoreDraft: true}]]);
    assert.equal(log.interject.length, 0);
});

test('停止收尾中：排队并登记收尾待发，不自己冲刷', () => {
    const {deliver, log, session} = harness(new Map([['s1', {roundId: 'r-8', stopped: true, finished: false}]]));
    assert.equal(deliver(session, '答：A'), 'queue-on-finish');
    assert.equal(log.enqueued[0].delivery, 'queue');
    assert.deepEqual(log.interject, ['s1']);
    assert.equal(log.flushed.length, 0);
});

test('压缩中：只排队，等压缩结束后的现有触发点冲刷', () => {
    const live = new Map([['s1', {stopped: false, finished: false}]]);
    const {deliver, log, session} = harness(live, true);
    assert.equal(deliver(session, '答：A'), 'queue-later');
    assert.equal(log.enqueued.length, 1);
    assert.equal(log.enqueued[0].delivery, 'queue');
    assert.equal(log.flushed.length, 0);
    assert.equal(log.interject.length, 0);
});

test('liveOnly（「不回答」用）：回合不在进行中就什么都不发', () => {
    const idle = harness(new Map([['s1', {stopped: true, finished: false}]]));
    assert.equal(idle.deliver(idle.session, '不回答', {liveOnly: true}), null);
    assert.equal(idle.log.enqueued.length, 0, '回合已结束 / 收尾中都不为「不回答」单独起一轮');
    const live = harness(new Map([['s1', {stopped: false, finished: false}]]));
    assert.equal(live.deliver(live.session, '不回答', {liveOnly: true}), 'steer');
    assert.equal(live.log.enqueued.length, 1);
});

test('空正文 / 没有会话 id：不投递', () => {
    const {deliver, log, session} = harness(new Map([['s1', {stopped: false}]]));
    assert.equal(deliver(session, '   '), null);
    assert.equal(deliver({id: ''}, '答：A'), null);
    assert.equal(deliver(null, '答：A'), null);
    assert.equal(log.enqueued.length, 0);
});
