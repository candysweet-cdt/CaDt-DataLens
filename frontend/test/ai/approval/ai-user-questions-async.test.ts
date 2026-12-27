// ai-user-questions-async.test.ts —— 非阻塞提问（ask_user_async）的状态服务与适配器。
//
// 与阻塞提问（ai-user-questions.test.ts）的分界：异步提问不进在途表、不定时、不随停止回合结算，
// 状态真源是 toolMessage.ask。这里钉住：
//   ① 服务：独立的异步表（登记 / 让位 / 回答 / 拒答 / 收起 / 重开 / 撤回），不污染 hasPending / records；
//   ② 适配器：登记即返回、回答写消息并投递、拒答只在回合进行中通知、收起与重开、撤回落到现行消息。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIUserQuestions} from '../../../src/ai/approval/ai-user-questions.ts';
import {AIUserQuestionsService} from '../../../src/state/ai-user-questions-service.ts';

const questions = [{id: 'q1', question: '用哪个？', options: [{label: 'A'}, {label: 'B'}]}];

function openReq(id: string, sessionId = 's1', extra: any = {}) {
    return {id, sessionId, askId: '', questions, ask: {async: true, state: 'pending'}, ...extra};
}

// ── 服务 ──────────────────────────────────────────

test('服务：异步提问走独立的表——hasPending / records 看不到它，停止回合也不结算', () => {
    const service = new AIUserQuestionsService();
    const record = service.openAsync(openReq('s1:c1'));
    assert.equal(record.open, true, '登记即占住接管区');
    assert.equal(record.draft.length, 1);
    assert.equal(service.hasPending('s1'), false, 'hasPending 是队列冲刷的守卫，异步提问不能挡它');
    assert.deepEqual(service.records(), [], '接管区按 records 找阻塞提问，异步提问不混进去');
    assert.deepEqual(service.asyncRecords().map((item) => item.id), ['s1:c1']);
    assert.equal(service.getAsync('s1:c1'), record);
    // 停止回合会结算阻塞提问；异步提问的终态在消息里，不受影响
    service.cancelSession('用户已停止生成', 's1');
    assert.equal(service.asyncRecords().length, 1);
    // 草稿是活引用：卡片输入直接写它
    service.draftOf(record)[0].selected.push('A');
    assert.deepEqual(service.draftOf(record)[0].selected, ['A']);
});

test('服务：新问题到来时同会话旧的让位（每张卡只自动弹一次）；同 id 重复登记报错', () => {
    const service = new AIUserQuestionsService();
    service.openAsync(openReq('s1:c1'));
    service.openAsync(openReq('s1:c2'));
    service.openAsync(openReq('s2:c3', 's2'));
    assert.deepEqual(
        service.asyncRecords().map((item) => [item.id, item.open]),
        [['s1:c1', false], ['s1:c2', true], ['s2:c3', true]],
        '别的主会话的卡不受影响',
    );
    assert.throws(() => service.openAsync(openReq('s1:c1')), /重复登记/);
    assert.throws(() => service.openAsync({} as any), /缺少 id/);
});

test('服务：回答——归一化后出表；一题没答返回 null 且记录仍在', () => {
    const service = new AIUserQuestionsService();
    const record = service.openAsync(openReq('s1:c1'));
    assert.equal(service.answerAsync(record, [{id: 'q1', selected: [], custom: '  '}]), null);
    assert.equal(service.asyncRecords().length, 1);
    // 只认题目已有的选项标签
    assert.deepEqual(
        service.answerAsync(record, [{id: 'q1', selected: ['A', '不存在的选项'], custom: ''}]),
        [{id: 'q1', selected: ['A'], custom: ''}],
    );
    assert.equal(service.asyncRecords().length, 0);
    assert.equal(service.answerAsync(record, [{id: 'q1', selected: ['A']}]), null, '出表后不能再答');
    assert.equal(record.draft.length, 0, '草稿随之释放');
});

test('服务：收起 / 重开 / 撤回 / 拒答 / 直接出表', () => {
    const service = new AIUserQuestionsService();
    const first = service.openAsync(openReq('s1:c1', 's1', {askId: 'db'}));
    service.openAsync(openReq('s1:c2', 's1', {askId: 'cache'}));
    // 收起：只让出接管区，问题仍在
    service.closeAsync(service.getAsync('s1:c2'));
    assert.equal(service.getAsync('s1:c2').open, false);
    assert.equal(service.asyncRecords().length, 2);
    service.closeAsync(undefined);
    // 重开：它回到接管区，同会话其它卡让位
    assert.equal(service.reopenAsync('s1:c1'), first);
    assert.equal(first.open, true);
    assert.equal(service.getAsync('s1:c2').open, false);
    // 撤回：按会话 + 批次 id 定位；id 缺省 = 该会话全部
    assert.deepEqual(service.cancelAsync('s2', 'db'), [], '别的会话撤不到');
    assert.deepEqual(service.cancelAsync('s1', 'cache').map((item) => item.id), ['s1:c2']);
    assert.deepEqual(service.cancelAsync('s1').map((item) => item.id), ['s1:c1']);
    assert.equal(service.asyncRecords().length, 0);
    assert.equal(service.reopenAsync('s1:c1'), undefined, '出表后无从重开');
    // 拒答：交还题目并出表
    const third = service.openAsync(openReq('s1:c3'));
    assert.deepEqual(service.declineAsync(third), questions);
    assert.equal(service.declineAsync(third), null);
    // 直接出表（宿主对象换过、要重建记录时用）
    const fourth = service.openAsync(openReq('s1:c4'));
    assert.equal(service.forgetAsync('s1:nope'), false);
    assert.equal(service.forgetAsync(fourth), true);
    assert.equal(service.forgetAsync('s1:c4'), false);
});

test('服务：销毁时连异步表一起清空，之后不再登记', () => {
    const service = new AIUserQuestionsService();
    service.openAsync(openReq('s1:c1'));
    service.dispose();
    assert.equal(service.asyncRecords().length, 0);
    assert.throws(() => service.openAsync(openReq('s1:c2')), /已销毁/);
});

// ── 适配器 ──────────────────────────────────────────

function harness() {
    const service = new AIUserQuestionsService();
    const log = {
        persist: 0, refreshTool: 0, refreshOpen: 0, list: 0, notify: 0,
        takeover: [] as any[], side: [] as any[], flashed: [] as string[], delivered: [] as any[],
    };
    const facade = createAIUserQuestions({
        service,
        getAskSettings: () => ({timeoutSec: 300, timeoutAction: 'recommended'}),
        persistSessions: () => { log.persist += 1; },
        refreshTool: () => { log.refreshTool += 1; },
        refreshOpen: () => { log.refreshOpen += 1; },
        updateComposerTakeover: (force?: any) => { log.takeover.push(force); },
        renderSessionList: () => { log.list += 1; },
        notifyAsked: () => { log.notify += 1; },
        stopStream: () => {},
        updateCountdown: () => {},
        deliverAsyncAnswer: (session: any, text: string, opts?: any) => {
            log.delivered.push({session, text, opts});
            return 'steer';
        },
        refreshSide: (sessionId: any) => { log.side.push(sessionId); },
        flash: (text: string) => { log.flashed.push(text); },
    } as any);
    const session = {id: 's1', title: '会话', messages: [] as any[]};
    // toolMessage 是适配器的可变载体（ask / status / content 都由它补写），桩只给最小形状，故断为 any。
    const ctx = (callId: string) => {
        const toolMessage: any = {role: 'tool', name: 'ask_user_async', toolCallId: callId, status: 'running', content: ''};
        session.messages.push(toolMessage);
        return {session, toolMessage};
    };
    return {service, facade, log, session, ctx};
}

const twoQuestions = {id: 'db', questions: [
    {id: 'db', question: '用哪个数据库？', options: [{label: 'SQLite', recommended: true}, {label: 'PostgreSQL'}]},
    {id: 'migrate', question: '要不要迁移旧数据？'},
]};

test('askAsync：登记即返回「已送达」，消息落为待答，且不占在途表', async () => {
    const {facade, service, log, ctx} = harness();
    const {session, toolMessage} = ctx('c1');
    const text = await facade.askAsync(twoQuestions, {session, toolMessage});
    assert.match(text, /已把 2 个问题发给用户，本轮不等待/);
    assert.match(text, /ask_user_async\(\{action:"cancel", id:"db"\}\)/, '给了批次 id 就提示按 id 撤回');
    assert.equal(toolMessage.status, 'done', '工具调用到此结束，不再是「等待用户回答…」');
    assert.equal(toolMessage.content, text);
    assert.equal(toolMessage.ask.async, true);
    assert.equal(toolMessage.ask.state, 'pending');
    assert.equal(toolMessage.ask.deadline, 0, '不限时');
    assert.equal(toolMessage.ask.key, 'c1', '重开后靠它找回记录');
    assert.equal(toolMessage.ask.askId, 'db');
    assert.deepEqual(toolMessage.ask.answers,
        [{id: 'db', selected: [], custom: ''}, {id: 'migrate', selected: [], custom: ''}]);
    // 在独立的异步表里，且占着接管区
    const [record] = service.asyncRecords();
    assert.equal(record.id, 's1:c1');
    assert.equal(record.open, true);
    assert.equal(service.hasPending('s1'), false, '不能挡住队列冲刷、不能占着阻塞提问的在途位');
    // 到达即弹出 + 通知
    assert.deepEqual(log.takeover, [true]);
    assert.equal(log.notify, 1);
    assert.equal(log.refreshOpen, 1);
    assert.equal(log.persist, 1);
    // 同会话再来一问：旧的让位
    await facade.askAsync({questions: [{question: '第二问'}]}, ctx('c2'));
    assert.deepEqual(service.asyncRecords().map((item) => item.open), [false, true]);
    // 没给批次 id：撤回提示不带 id
    const bare = await facade.askAsync({questions: [{question: '开放题'}]}, ctx('c3'));
    assert.match(bare, /ask_user_async\(\{action:"cancel"\}\) 撤回/);
});

test('askAsync：缺会话上下文 / 空问题直接报错，不登记', async () => {
    const {facade, service} = harness();
    await assert.rejects(() => facade.askAsync(twoQuestions, null), /缺少会话上下文/);
    await assert.rejects(
        () => facade.askAsync({questions: []}, {session: {id: 's1'}, toolMessage: {toolCallId: 'c1'}}),
        /至少需要一个有效问题/);
    assert.equal(service.asyncRecords().length, 0);
});

test('回答：写回消息（已回答）并把正文交给投递口，记录出表', async () => {
    const {facade, service, log, ctx} = harness();
    const {session, toolMessage} = ctx('c1');
    await facade.askAsync(twoQuestions, {session, toolMessage});
    const entry = facade.viewOf(service.asyncRecords()[0]);
    // 一题没答：不投递、记录仍在（宿主据此提示「请至少回答一个问题」）
    assert.equal(facade.submit(entry, [{id: 'db', selected: [], custom: ''}]), false);
    assert.equal(log.delivered.length, 0);
    // 答一题、另一题只填了自述：照常提交
    assert.equal(facade.submit(entry, [
        {id: 'db', selected: ['SQLite'], custom: ''},
        {id: 'migrate', selected: [], custom: '先不迁移'},
    ]), true);
    assert.equal(toolMessage.ask.state, 'answered');
    assert.equal(toolMessage.ask.source, 'user');
    assert.deepEqual(toolMessage.ask.answers[0], {id: 'db', selected: ['SQLite'], custom: ''});
    assert.equal(toolMessage.ask.answers[1].custom, '先不迁移');
    assert.equal(toolMessage.ask.answer, 'SQLite', '摘要取第一条有内容的答案');
    assert.equal(service.asyncRecords().length, 0);
    assert.equal(log.delivered.length, 1);
    assert.equal(log.delivered[0].session, session);
    assert.equal(log.delivered[0].text,
        '（回答你之前发出的提问）\n\n问：用哪个数据库？\n答：SQLite\n\n问：要不要迁移旧数据？\n答：先不迁移');
    assert.ok(log.flashed.length === 1, '投递后给一句状态提示');
    // 出表后重复提交不再投递
    assert.equal(facade.submit(entry, [{id: 'db', selected: ['PostgreSQL']}]), false);
    assert.equal(log.delivered.length, 1);
});

test('「不回答」：落为已拒答，并只在回合进行中才通知模型（liveOnly）', async () => {
    const {facade, service, log, ctx} = harness();
    const {session, toolMessage} = ctx('c1');
    await facade.askAsync(twoQuestions, {session, toolMessage});
    facade.skip(facade.viewOf(service.asyncRecords()[0]));
    assert.equal(toolMessage.ask.state, 'skipped');
    assert.equal(toolMessage.ask.source, 'skip');
    assert.equal(service.asyncRecords().length, 0);
    assert.equal(log.delivered.length, 1);
    assert.deepEqual(log.delivered[0].opts, {liveOnly: true, declined: true});
    assert.match(log.delivered[0].text, /用户对你之前发出的提问选择不回答：\n1\. 用哪个数据库？/);
    assert.equal(log.flashed.length, 0, '「不回答」没有投递状态可提示');
});

test('关掉问题（待处理弹层）：落为已关闭（source=user）、出表并刷新，回合进行中同样告知模型不回答', async () => {
    const {facade, service, log, ctx} = harness();
    const a = ctx('c1');
    await facade.askAsync(twoQuestions, {session: a.session, toolMessage: a.toolMessage});
    facade.closeAsync(facade.viewOf(service.asyncRecords()[0]));
    const before = log.takeover.length;
    facade.dismissAsync(a.toolMessage, a.session);
    assert.equal(a.toolMessage.ask.state, 'cancelled');
    assert.equal(a.toolMessage.ask.source, 'user');
    assert.ok(a.toolMessage.ask.answeredAt > 0);
    assert.equal(service.asyncRecords().length, 0, '记录人出表，不再待处理');
    assert.equal(log.delivered.length, 1);
    assert.deepEqual(log.delivered[0].opts, {liveOnly: true, declined: true});
    assert.match(log.delivered[0].text, /用户对你之前发出的提问选择不回答/);
    assert.ok(log.takeover.length > before, '接管区刷新一次（卡被关掉后不占位）');
    // 已结算 / 非异步 / 无会话：无动作
    facade.dismissAsync(a.toolMessage, a.session);
    assert.equal(log.delivered.length, 1);
    facade.dismissAsync({role: 'tool', ask: {async: true, state: 'pending', questions: []}}, null);
    assert.equal(log.delivered.length, 1);
});

test('「×」收起与对话区「回答」重开；重载后对象换了就按现行消息重建记录', async () => {
    const {facade, service, log, ctx} = harness();
    const {session, toolMessage} = ctx('c1');
    await facade.askAsync(twoQuestions, {session, toolMessage});
    const before = log.takeover.length;
    facade.closeAsync(facade.viewOf(service.asyncRecords()[0]));
    assert.equal(service.asyncRecords()[0].open, false, '只让出接管区，问题仍待答');
    assert.equal(toolMessage.ask.state, 'pending');
    assert.equal(log.takeover.length, before + 1);
    // 同一批宿主对象：直接重开
    const sideBefore = log.side.length;
    facade.openAsyncAsk(toolMessage, session);
    assert.equal(service.asyncRecords()[0].open, true);
    assert.deepEqual(log.side.slice(sideBefore), ['s1'], '支线标签页的宿主要跟着重画');
    // 重载：会话与消息都换成新对象（同一份持久化数据）→ 旧记录作废，按现行消息重建
    const reloaded: any = JSON.parse(JSON.stringify(toolMessage));
    const session2 = {id: 's1', title: '会话', messages: [reloaded]};
    facade.openAsyncAsk(reloaded, session2);
    assert.equal(service.asyncRecords().length, 1, '不重复登记');
    assert.equal(service.asyncRecords()[0].subject.toolMessage, reloaded);
    assert.equal(service.asyncRecords()[0].open, true);
    assert.equal(facade.submit(facade.viewOf(service.asyncRecords()[0]),
        [{id: 'db', selected: ['PostgreSQL']}]), true);
    assert.equal(reloaded.ask.state, 'answered', '回答落在现行消息上');
    assert.equal(toolMessage.ask.state, 'pending', '旧对象不被误写');
});

test('对话区「回答」：窗口重开后没有记录就新建；已结算的消息点了无动作', async () => {
    const {facade, service, log, session} = harness();
    // 没记录（窗口重开）：从持久化载荷重建；消息键缺失时现造一个并写回载荷
    const ask: any = {async: true, state: 'pending', key: 'c9', askId: 'late', questions,
        answers: [{id: 'q1', selected: [], custom: ''}]};
    const message: any = {role: 'tool', toolCallId: '', ask};
    session.messages.push(message);
    facade.openAsyncAsk(message, session);
    const [record] = service.asyncRecords();
    assert.equal(record.askId, 'late');
    assert.equal(record.questions[0].id, 'q1');
    assert.equal(record.subject.session, session);
    assert.equal(ask.key, 'c9', '已有的键保持不变');
    const keyless: any = {role: 'tool', toolCallId: '', ask: {...ask, key: ''}};
    const before = service.asyncRecords().length;
    facade.openAsyncAsk(keyless, session);
    assert.equal(service.asyncRecords().length, before + 1);
    assert.ok(keyless.ask.key, '没有消息键时现造一个，下次重开还能找回');
    // 已结算 / 非异步的提问：不登记、不动接管区
    const settled: any = {role: 'tool', toolCallId: 'c8', ask: {...ask, key: 'c8', state: 'answered'}};
    const takeovers = log.takeover.length;
    facade.openAsyncAsk(settled, session);
    facade.openAsyncAsk({role: 'tool', ask: {state: 'pending', questions}}, session);
    facade.openAsyncAsk({role: 'tool', ask: {...ask, key: 'c7'}}, null);
    assert.equal(service.asyncRecords().length, before + 1);
    assert.equal(log.takeover.length, takeovers);
});

test('撤回：按会话（可选批次 id）落到现行消息上，记录里的旧对象不挡路', async () => {
    const {facade, service, log, ctx} = harness();
    const a = ctx('c1');
    await facade.askAsync(twoQuestions, {session: a.session, toolMessage: a.toolMessage});
    const b = ctx('c2');
    await facade.askAsync({id: 'cache', questions: [{question: '缓存用多久？'}]}, b);
    // 两次到达各刷新过一次支线宿主；下面只数撤回带来的增量
    const sideBefore = log.side.length;
    assert.match(
        await facade.cancelAsync({action: 'cancel', id: 'nope'}, {session: a.session}), /没有待回答的提问 nope/);
    assert.match(await facade.cancelAsync({action: 'cancel', id: 'cache'}, {session: a.session}), /已撤回 1 个待回答的提问（cache）/);
    assert.equal(b.toolMessage.ask.state, 'cancelled');
    assert.equal(b.toolMessage.ask.source, 'model');
    assert.equal(a.toolMessage.ask.state, 'pending', '别的批次不受影响');
    // 不带 id = 该会话全部
    assert.match(await facade.cancelAsync({action: 'cancel'}, {session: a.session}), /已撤回 1 个/);
    assert.equal(a.toolMessage.ask.state, 'cancelled');
    assert.match(await facade.cancelAsync({action: 'cancel'}, {session: a.session}), /当前没有待回答的提问/);
    assert.equal(service.asyncRecords().length, 0);
    assert.equal(log.side.length, sideBefore + 2, '每撤回一条都通知支线宿主');
    // 记录里的 toolMessage 是重载前的旧对象：撤回要落到会话里现行的那条消息上
    const stale = ctx('c3');
    await facade.askAsync({questions: [{question: 'q'}]}, stale);
    const live: any = JSON.parse(JSON.stringify(stale.toolMessage));
    a.session.messages[a.session.messages.indexOf(stale.toolMessage)] = live;
    await facade.cancelAsync({action: 'cancel'}, {session: a.session});
    assert.equal(live.ask.state, 'cancelled');
    assert.equal(stale.toolMessage.ask.state, 'pending');
    await assert.rejects(() => facade.cancelAsync({action: 'cancel'}, {}), /缺少会话上下文/);
});

test('阻塞提问的提交 / 跳过仍走原服务（分流只认载荷上的 async 标记）', async () => {
    const {facade, service, log} = harness();
    const session = {id: 's1'};
    const toolMessage: any = {toolCallId: 'k1', status: 'pending', content: ''};
    const promise = facade.ask(
        {questions: [{id: 'q1', question: '选哪个？', options: [{label: 'A'}, {label: 'B'}]}]},
        {session, toolMessage, stream: null},
    );
    assert.equal(facade.submit(facade.viewOf(service.records()[0]), [{id: 'q1', selected: ['A']}]), true);
    assert.match(String(await promise), /^用户回答：/);
    assert.equal(toolMessage.ask.async, undefined, '阻塞提问不带 async 标记');
    assert.equal(log.delivered.length, 0, '阻塞提问的答案走工具结果，不投递');
    assert.equal(service.asyncRecords().length, 0);
});

test('进入会话：最新一批待答的非阻塞提问弹回接管区——点过 × 的重开，重启后按现行消息重建', async () => {
    const {facade, service, log, ctx, session} = harness();
    // 没有待答提问：不弹，也不重跑接管区
    const takeovers = log.takeover.length;
    assert.equal(facade.openLatestAsyncAsk(null), false);
    assert.equal(facade.openLatestAsyncAsk({id: 's9'}), false, '没有正文（懒加载占位）');
    assert.equal(facade.openLatestAsyncAsk({id: 's9', messages: [
        {role: 'tool', ask: {async: true, state: 'answered'}},
        {role: 'tool', ask: {async: true, state: 'cancelled'}},
        {role: 'tool', ask: {async: true, state: 'skipped'}},
        // 阻塞提问由在途表管，不归它
        {role: 'tool', ask: {state: 'pending'}},
    ]}), false);
    assert.equal(service.asyncRecords().length, 0);
    assert.equal(log.takeover.length, takeovers);

    // 两批待答，第二批后来居上；用户把第二批点 × 收起
    const first = ctx('c1');
    const second = ctx('c2');
    await facade.askAsync({id: 'a', questions: [{question: '第一批'}]}, first);
    await facade.askAsync({id: 'b', questions: twoQuestions.questions}, second);
    facade.closeAsync(facade.viewOf(service.getAsync('s1:c2')));
    assert.deepEqual(service.asyncRecords().map((r) => [r.id, r.open]), [['s1:c1', false], ['s1:c2', false]]);
    const sideBefore = log.side.length;
    const before = log.takeover.length;
    assert.equal(facade.openLatestAsyncAsk(session), true);
    assert.deepEqual(service.asyncRecords().map((r) => [r.id, r.open]),
        [['s1:c1', false], ['s1:c2', true]], '只弹最新一批，让过位的旧批次不跟着回来');
    assert.equal(log.takeover.length, before + 1, '接管区重跑一次');
    assert.deepEqual(log.side.slice(sideBefore), ['s1'], '支线标签页的宿主跟着重画');
    // 卡本来就在：再进一次仍是它，不重复登记
    assert.equal(facade.openLatestAsyncAsk(session), true);
    assert.equal(service.asyncRecords().length, 2);
    // 最新一批被「不回答」后，仍待答的更早一批顶上
    facade.skip(facade.viewOf(service.getAsync('s1:c2')));
    assert.equal(facade.openLatestAsyncAsk(session), true);
    assert.equal(service.getAsync('s1:c1').open, true);
    // 都结算了就没什么可弹的
    facade.skip(facade.viewOf(service.getAsync('s1:c1')));
    const settled = log.takeover.length;
    assert.equal(facade.openLatestAsyncAsk(session), false);
    assert.equal(log.takeover.length, settled);

    // 重启：内存记录全丢，按现行消息重建（落在现行消息对象上，回答才写得到）。
    // 消息按时间顺序排列：第一批在前、第二批在后。
    const fresh = harness();
    const live = {id: 's1', title: '会话', messages: [
        JSON.parse(JSON.stringify(first.toolMessage)),
        JSON.parse(JSON.stringify(second.toolMessage)),
    ]};
    live.messages.forEach((message: any) => { message.ask.state = 'pending'; delete message.ask.source; });
    assert.equal(fresh.facade.openLatestAsyncAsk(live), true);
    const [record] = fresh.service.asyncRecords();
    assert.equal(record.id, 's1:c2', '只重建最新一批（末尾那条待答的）');
    assert.equal(record.open, true);
    assert.equal(record.subject.toolMessage, live.messages[1]);
    assert.equal(fresh.facade.submit(fresh.facade.viewOf(record), [{id: 'db', selected: ['SQLite']}]), true);
    assert.equal(live.messages[1].ask.state, 'answered');
    assert.equal(live.messages[0].ask.state, 'pending', '更早那批仍待答，下次进会话时顶上');
});
