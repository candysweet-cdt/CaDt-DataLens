// ai-ask-steer.test.ts —— 非阻塞提问（ask_user_async）回答投递的纯规划与投递口。
//
// 钉住三件事：
//   ① 四条投递车道与 composer 插话同口径（进行中插话 / 空闲即发 / 收尾待发 / 压缩排队）；
//   ② 回答与「不回答」的正文形态，以及交给会话信箱的应用消息载荷（kind / 标题 / urgent 插队首）；
//   ③ 投递走应用消息（会话信箱）而不是消息队列：忙则排队、闲则唤醒，被拒收回 null 不出提示。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    ASK_ANSWER_KIND, buildAskAnswerNotice, createAsyncAnswerDelivery,
    formatAsyncAnswerText, formatAsyncDeclineText, planAsyncAnswerLane,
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

test('应用消息载荷：kind=ask-answer、urgent 插队首，标题区分回答与不回答', () => {
    assert.equal(ASK_ANSWER_KIND, 'ask-answer');
    assert.deepEqual(buildAskAnswerNotice('答：A'), {
        kind: 'ask-answer',
        label: '提问回答',
        content: '答：A',
        urgent: true,
    });
    assert.equal(buildAskAnswerNotice('用户选择不回答', true).label, '提问回答 · 不回答');
});

function harness(streams: Map<string, any>, compacting = false, receipt: any = {ok: true}) {
    const log = {notices: [] as any[]};
    const deliver = createAsyncAnswerDelivery({
        deliverNotice: (session: any, notice: any) => {
            log.notices.push({session, notice});
            return receipt;
        },
        streamOf: (sessionId: any) => streams.get(sessionId),
        compactOf: () => compacting,
    });
    return {deliver, log, session: {id: 's1'}};
}

test('回合进行中：作为应用消息排队（urgent 插队首），不直接起新轮', () => {
    const {deliver, log, session} = harness(new Map([['s1', {roundId: 'r-7', stopped: false, finished: false}]]));
    assert.equal(deliver(session, '答：A'), 'steer');
    assert.equal(log.notices.length, 1);
    assert.equal(log.notices[0].session, session);
    assert.deepEqual(log.notices[0].notice, {
        kind: 'ask-answer',
        label: '提问回答',
        content: '答：A',
        urgent: true,
    });
});

test('空闲：同样交给会话信箱唤醒一轮（不再走消息队列）', () => {
    const {deliver, log, session} = harness(new Map());
    assert.equal(deliver(session, '答：A'), 'queue-now');
    assert.equal(log.notices[0].notice.content, '答：A');
    assert.equal(log.notices[0].notice.urgent, true);
});

test('停止收尾中：按收尾车道交付，等收尾后的通知冲刷起一轮', () => {
    const {deliver, log, session} = harness(new Map([['s1', {roundId: 'r-8', stopped: true, finished: false}]]));
    assert.equal(deliver(session, '答：A'), 'queue-on-finish');
    assert.equal(log.notices.length, 1);
});

test('压缩中：只入信箱排队，等压缩结束后的现有触发点冲刷', () => {
    const live = new Map([['s1', {stopped: false, finished: false}]]);
    const {deliver, log, session} = harness(live, true);
    assert.equal(deliver(session, '答：A'), 'queue-later');
    assert.equal(log.notices[0].notice.urgent, true, '排队也占插队位：压缩结束后优先注入');
});

test('liveOnly（「不回答」用）：回合不在进行中就什么都不发', () => {
    const idle = harness(new Map([['s1', {stopped: true, finished: false}]]));
    assert.equal(idle.deliver(idle.session, '不回答', {liveOnly: true, declined: true}), null);
    assert.equal(idle.log.notices.length, 0, '回合已结束 / 收尾中都不为「不回答」单独起一轮');
    const live = harness(new Map([['s1', {stopped: false, finished: false}]]));
    assert.equal(live.deliver(live.session, '不回答', {liveOnly: true, declined: true}), 'steer');
    assert.equal(live.log.notices.length, 1);
    assert.equal(live.log.notices[0].notice.label, '提问回答 · 不回答');
});

test('信箱拒收 / 空正文 / 没有会话 id：不投递、不谎报已发送', () => {
    const rejected = harness(new Map(), false, {ok: false, reason: 'archived'});
    assert.equal(rejected.deliver(rejected.session, '答：A'), null, '被拒收返回 null（不出状态条提示）');
    const {deliver, log, session} = harness(new Map([['s1', {stopped: false}]]));
    assert.equal(deliver(session, '   '), null);
    assert.equal(deliver({id: ''}, '答：A'), null);
    assert.equal(deliver(null, '答：A'), null);
    assert.equal(log.notices.length, 0);
});
