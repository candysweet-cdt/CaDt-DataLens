// ai-message-normalize：会话消息 / 审批 / 提问载荷的读回归一化（N1 自 ai-panel 迁出）。
//
// 这批以前只有源码切片断言（"函数里出现了 normalizeApproval"），等于没测行为。
// 迁成纯函数后可以真的喂输入、看输出——这里钉的是**崩溃残留如何收敛**，
// 因为那一段改错的后果不是报错，是模型拿着"还在等审批"的占位当结果继续干活。
import test from 'node:test';
import assert from 'node:assert/strict';
import {appendModelSwitchNote} from '../../../src/ai/panel/pure-misc.ts';
import {
    normalizeMessage,
    normalizeApproval,
    normalizeApprovalEvidence,
    normalizeAsk,
    parseAskQuestions,
} from '../../../src/ai/chat/ai-message-normalize.ts';
import {
    APPROVAL_LOST_TEXT,
    ASK_LOST_TEXT,
    ENV_ASK_LOST_TEXT,
    TOOL_INTERRUPTED_TEXT,
} from '../../../src/ai/core/ai-constants.ts';
import {isAnchorUsage} from '../../../src/ai/chat/ai-compact.ts';

// ---------- 基础收敛 ----------

test('非对象 / 未知角色一律丢弃（坏数据不该变成气泡）', () => {
    for (const bad of [null, undefined, 'x', 42, {}, {role: 'system'}, {role: ''}]) {
        assert.equal(normalizeMessage(bad), null, JSON.stringify(bad) + ' 应被丢弃');
    }
});

test('user：内容取文本、ts 缺失时兜底、silent 标记原样保留', () => {
    const m = normalizeMessage({role: 'user', content: '你好', silent: true});
    assert.equal(m.role, 'user');
    assert.equal(m.content, '你好');
    assert.equal(m.silent, true);
    assert.ok(m.ts > 0, '没有 ts 时要补当前时间，否则排序会乱');
});

test('旧会话没有 silent 字段时，按内容前缀认回机械注入块', () => {
    const old = normalizeMessage({role: 'user', content: '<task_todos_check>待办</task_todos_check>'});
    assert.equal(old.silent, true, '历史数据也要隐藏，不能因为没字段就显示出来');
    // 新形态：被 system-reminder 包裹
    const wrapped = normalizeMessage({role: 'user', content: '<system-reminder>\n<task_todos_check>x</task_todos_check>'});
    assert.equal(wrapped.silent, true);
    // 普通消息不能被误判
    assert.equal(normalizeMessage({role: 'user', content: '普通问题'}).silent, false);
});

test('跨会话来源标记：重启读回仍保留，缺来源 id 的非法值不保留', () => {
    const m = normalizeMessage({
        role: 'user', content: '继续',
        crossSession: {fromSessionId: 'src-1', fromSessionTitle: '源会话'},
    });
    assert.deepEqual(m.crossSession, {fromSessionId: 'src-1', fromSessionTitle: '源会话'},
        '来源标签靠这个字段渲染，读回归一化丢了它重启后标签就消失');

    const noId = normalizeMessage({
        role: 'user', content: '继续',
        crossSession: {fromSessionTitle: '无 id'},
    });
    assert.equal('crossSession' in noId, false, '没有来源 id 的标记不保留，与起轮侧口径一致');

    const plain = normalizeMessage({role: 'user', content: '普通问题'});
    assert.equal('crossSession' in plain, false, '普通用户消息不带来源标记');
});

test('切换模型的留痕行：kind 与四字段都要保住', () => {
    const m = normalizeMessage({
        role: 'user', content: '已切换模型',
        kind: 'model-switch',
        modelNote: {from: 'a', to: 'b', account: 'x', effort: 'high'},
    });
    assert.equal(m.kind, 'model-switch');
    assert.deepEqual(m.modelNote, {from: 'a', to: 'b', account: 'x', effort: 'high'});
});

test('重载后保留思考强度文案和图标标记', () => {
    const session = {messages: [] as any[]};
    appendModelSwitchNote(session, {from: '中', to: '低', effortOnly: true});
    const message = normalizeMessage(session.messages[0]);
    assert.equal(message.content, '思考强度已从 中 调整为 低');
    assert.equal(message.modelNote?.effortOnly, true);
});

test('没有 app 元数据的旧消息：按固定前缀认回应用消息，不显示成用户胶囊', () => {
    const m = normalizeMessage({role: 'user', content: '［Git 快捷操作 · 提交］请提交'});
    assert.equal(m.app.kind, 'git');
    assert.match(m.app.label, /Git 快捷操作 · 提交/);
    // 认不出来就保持没有 app（普通用户消息）
    assert.equal(normalizeMessage({role: 'user', content: '随便问问'}).app, undefined);
    const quote = {role: 'user', content: '［子代理权限警告］这句话是什么意思？'};
    assert.equal(normalizeMessage(quote).app, undefined);
    assert.equal(normalizeMessage({...quote, notice: true}).app.kind, 'scope-warning');
});

test('媒体：非法条目过滤掉，超上限按常量截断', () => {
    const img = (i) => ({mime: 'image/png', data: 'AAA', name: 'p' + i});
    const m = normalizeMessage({role: 'user', content: 'x', images: [img(1), {mime: 'image/tiff'}, null, img(2)]});
    assert.equal(m.images.length, 2, '不支持的 mime 与 null 必须被丢掉，不能占位');
    const many = normalizeMessage({role: 'user', content: 'x', images: Array.from({length: 20}, (_, i) => img(i))});
    assert.equal(many.images.length, 10, '超过 AI_IMAGE_LIMIT 要截断');
});

// ---------- 崩溃残留：这一段是文件存在的理由 ----------

test('审批卡停在 pending：收敛为 cancelled，占位正文整句换掉', () => {
    const m = normalizeMessage({
        role: 'tool', content: '等待用户审批…', name: 'write_file', status: 'running',
        approval: {state: 'pending', kind: 'file', path: 'a.txt'},
    });
    assert.equal(m.approval.state, 'cancelled', '没人能再点，不能永远挂着');
    assert.equal(m.status, 'done');
    assert.equal(m._recovered, true, '要留痕，UI 靠它标注「已恢复」');
    assert.equal(m.content, APPROVAL_LOST_TEXT,
        '占位正文必须整句替换：留着「等待用户审批…」发给模型，模型会当成已有结果');
});

test('提问卡停在 pending：收敛为 expired 并记回答时间', () => {
    const m = normalizeMessage({
        role: 'tool', content: '等待用户回答…', name: 'ask_user', status: 'running',
        ask: {questions: [{id: 'q1', question: '选哪个？', options: [{label: 'A'}]}], state: 'pending'},
    });
    assert.equal(m.ask.state, 'expired');
    assert.ok(m.ask.answeredAt > 0);
    assert.equal(m.content, ASK_LOST_TEXT);
    assert.equal(m._recovered, true);
});

test('提问数据不完整（解析后为空）：也要换掉占位，不能当已答完', () => {
    const m = normalizeMessage({
        role: 'tool', content: '等待用户回答…', name: 'ask_user', status: 'pending',
        ask: {questions: [{question: '   '}], state: 'pending'},
    });
    assert.equal(m.ask, null, '解析不出来就是 null');
    assert.match(m.content, /数据不完整/);
});

test('非阻塞提问（ask_user_async）停在 pending：不过期——工具早已返回，重开后仍可回答', () => {
    const m = normalizeMessage({
        role: 'tool', content: '已把 1 个问题发给用户，本轮不等待', name: 'ask_user_async', status: 'done',
        ask: {
            questions: [{id: 'q1', question: '选哪个？', options: [{label: 'A'}, {label: 'B'}]}],
            answers: [{id: 'q1', selected: [], custom: ''}], state: 'pending',
            async: true, key: 'call-9', askId: 'db',
        },
    });
    assert.equal(m.ask.state, 'pending');
    assert.equal(m.ask.async, true, '标记要留着：接管区与对话区卡片都靠它认出异步提问');
    assert.equal(m.ask.key, 'call-9', '重开后靠它找回窗口服务里的记录');
    assert.equal(m.ask.askId, 'db', '模型撤回时按它定位');
    assert.equal(m.content, '已把 1 个问题发给用户，本轮不等待', '正文是工具真实返回的「已送达」，不换');
    assert.notEqual(m._recovered, true);
    // 阻塞提问没有 async 标记：上面那条「过期」规则照常生效
    const blocking = normalizeMessage({
        role: 'tool', content: '等待用户回答…', name: 'ask_user', status: 'running',
        ask: {questions: [{id: 'q1', question: '选哪个？'}], state: 'pending'},
    });
    assert.equal(blocking.ask.async, false);
    assert.equal(blocking.ask.state, 'expired');
    // 已结算的异步提问：终态原样保留（选中的标签要是题目里的选项，否则会被归一化滤掉）
    const settled = normalizeMessage({
        role: 'tool', content: '已送达', name: 'ask_user_async', status: 'done',
        ask: {questions: [{id: 'q1', question: '选哪个？', options: [{label: 'A'}]}],
            answers: [{id: 'q1', selected: ['A']}], state: 'answered', async: true, key: 'c1'},
    });
    assert.equal(settled.ask.state, 'answered');
    assert.deepEqual(settled.ask.answers, [{id: 'q1', selected: ['A'], custom: ''}]);
});

test('变量填写卡停在 pending：收敛为 cancelled 并换掉占位', () => {
    const m = normalizeMessage({
        role: 'tool', content: '等待用户填写变量值…', name: 'env_create', status: 'running',
        envAsk: {state: 'pending', name: 'TOKEN'},
    });
    assert.equal(m.envAsk.state, 'cancelled');
    assert.equal(m.content, ENV_ASK_LOST_TEXT);
    assert.equal(m._recovered, true);
});

test('工具停在 running / pending：按「结果未知」收尾并给模型明确提示', () => {
    for (const status of ['running', 'pending']) {
        const m = normalizeMessage({role: 'tool', content: '', name: 'run_command', status});
        assert.equal(m.status, 'error', status + ' 必须收敛，否则界面永远转圈');
        assert.equal(m.interrupted, true);
        assert.equal(m._recovered, true);
        assert.equal(m.content, TOOL_INTERRUPTED_TEXT, '要让模型知道可能已产生副作用');
    }
    // 已有正文的不覆盖：那是真实输出，比统一提示更有信息量
    const withText = normalizeMessage({role: 'tool', content: '部分输出', name: 'x', status: 'running'});
    assert.equal(withText.content, '部分输出');
});

test('助手消息停在 streaming：判「上次被杀」，收敛为 stopped', () => {
    const m = normalizeMessage({role: 'assistant', content: '半句话', status: 'streaming'});
    assert.equal(m.status, 'stopped');
    assert.equal(m._recovered, true);
});

test('助手读回保留请求指标；旧记录不按状态码猜协议，非法枚举和字节数归零', () => {
    const base = {role: 'assistant', content: 'ok', statusCode: 200, modelMs: 2500, firstTokenMs: 320};
    const msg = normalizeMessage({...base, transport: 'ws-full', connectionReuse: 'new', sentBytes: 3792});
    assert.equal(msg.statusCode, 200);
    assert.equal(msg.modelMs, 2500);
    assert.equal(msg.firstTokenMs, 320);
    assert.equal(msg.transport, 'ws-full');
    assert.equal(msg.connectionReuse, 'new');
    assert.equal(msg.sentBytes, 3792);
    for (const extra of [{}, {transport: 'ws', connectionReuse: true, sentBytes: -1}, {sentBytes: 0.5}]) {
        const old = normalizeMessage({...base, ...extra});
        assert.equal(old.transport, '');
        assert.equal(old.connectionReuse, '');
        assert.equal(old.sentBytes, 0);
    }
});

test('助手消息完全空且已完成：直接丢弃，不留空气泡', () => {
    assert.equal(normalizeMessage({role: 'assistant', content: '', status: 'done'}), null);
    // 有思考过程就不算空
    assert.ok(normalizeMessage({role: 'assistant', content: '', reasoning: '想了', status: 'done'}));
});

test('后台作业停在 running：收敛为 stopped 且退出码记 -1', () => {
    const m = normalizeMessage({
        role: 'tool', content: '已启动', name: 'background_command', status: 'done',
        bg: {jobId: 'bg-1', state: 'running', code: null},
    });
    assert.equal(m.bg.state, 'stopped', '进程不跨重启存活');
    assert.equal(m.bg.code, -1, '没有真实退出码，用 -1 表示未知');
    assert.equal(m._recovered, true);
});

test('生成任务停在 running：收敛为 failed 并说明原因', () => {
    const m = normalizeMessage({
        role: 'tool', content: '生成中', name: 'generate_image', status: 'done',
        gen: {status: 'running', kind: 'image'},
    });
    assert.equal(m.gen.status, 'failed');
    assert.match(m.gen.error, /重启/);
    assert.equal(m._recovered, true);
});

// ---------- 审批载荷 ----------

test('审批 kind 原样保住：worktree / action 各自留住载荷', () => {
    const wt = normalizeApproval({state: 'approved', kind: 'worktree', action: 'discard', name: 'wt', carry: true});
    assert.equal(wt.kind, 'worktree');
    assert.equal(wt.action, 'discard');
    assert.equal(wt.carry, true);

    const act = normalizeApproval({
        state: 'denied', kind: 'action', action: 'set_setting_row', title: '改设置',
        target: 'theme', oldValue: 'a', newValue: 'b', risk: 'high', warnings: ['w1', ''], origin: 'settings',
        locate: {pane: 'p', row: 'r'}, sessionId: 's9',
    });
    assert.equal(act.kind, 'action');
    assert.equal(act.tool, 'app_control');
    assert.equal(act.actionName, 'set_setting_row');
    assert.deepEqual(act.warnings, ['w1'], '空警告要过滤');
    assert.deepEqual(act.locate, {pane: 'p', row: 'r'});
    assert.equal(act.ownerSessionId, 's9');

    const orch = normalizeApproval({state: 'pending', kind: 'orchestration', title: 'T', summary: 'S'});
    assert.equal(orch, null, '已退役的待批卡不会重新挂起');
});

test('审批工具名：网图/网页抓取按原样留住，否则卡文案与「记住」粒度会退化', () => {
    assert.equal(normalizeApproval({state: 'approved', kind: 'command', tool: 'web_fetch'}).tool, 'web_fetch');
    assert.equal(normalizeApproval({state: 'approved', kind: 'command', tool: 'background_command'}).tool, 'background_command');
    // read_image 的网图审批必须同时带 web 标记才认（本地读图不是网络审批）
    assert.equal(normalizeApproval({state: 'approved', kind: 'command', tool: 'read_image', web: true}).tool, 'read_image');
    assert.equal(normalizeApproval({state: 'approved', kind: 'command', tool: 'read_image'}).tool, 'run_command');
    // 文件类只区分 edit_file / write_file
    assert.equal(normalizeApproval({state: 'approved', kind: 'file', tool: 'edit_file'}).tool, 'edit_file');
    assert.equal(normalizeApproval({state: 'approved', kind: 'file'}).tool, 'write_file');
});

test('未知 state 收敛为 cancelled（而不是留在 pending）', () => {
    const a = normalizeApproval({state: 'whatever', kind: 'file'});
    assert.equal(a.state, 'cancelled');
    assert.equal(normalizeApproval(null), null);
});

test('审批 actor：只在 approved 时有意义，autoRule 与 remember 各自能推出 auto', () => {
    assert.equal(normalizeApproval({state: 'approved', kind: 'command', autoRule: 'auto'}).actor, 'auto');
    assert.equal(normalizeApproval({state: 'approved', kind: 'command', autoRule: 'exact'}).actor, 'user');
    assert.equal(normalizeApproval({state: 'approved', kind: 'command', remember: 'pre'}).actor, 'auto');
    assert.equal(normalizeApproval({state: 'denied', kind: 'command', autoRule: 'auto'}).actor, '',
        '没批准就谈不上谁批的');
});

// ---------- 提问载荷 ----------

test('parseAskQuestions：最多 8 题、重复 id 自动改名、没选项又禁自定义就丢', () => {
    const many = parseAskQuestions({questions: Array.from({length: 12}, (_, i) => ({
        id: 'same', question: 'Q' + i, options: [{label: 'A'}],
    }))});
    assert.equal(many.length, 8, '超过上限要截断');
    assert.equal(new Set(many.map((q) => q.id)).size, 8, '重复 id 必须改名，否则答案对不上题');

    const empty = parseAskQuestions({questions: [{question: '无选项', allow_custom: false}]});
    assert.equal(empty.length, 0, '既没选项又不许自定义 = 用户没法答');

    const legacy = parseAskQuestions({question: '单问题旧形态', options: [{label: 'A'}]});
    assert.equal(legacy.length, 1, '旧版单问题字段要能还原');
    assert.equal(legacy[0].id, 'q1');
});

test('normalizeAsk：旧版 answer 按选项标签还原，不在选项里就当自定义文本', () => {
    const base = {questions: [{id: 'q1', question: '选', options: [{label: 'A'}, {label: 'B'}]}], state: 'answered'};
    const asLabel = normalizeAsk(Object.assign({}, base, {answer: 'B'}));
    assert.deepEqual(asLabel.answers[0].selected, ['B']);
    assert.equal(asLabel.answers[0].custom, '');

    const asCustom = normalizeAsk(Object.assign({}, base, {answer: '我自己写的'}));
    assert.deepEqual(asCustom.answers[0].selected, []);
    assert.equal(asCustom.answers[0].custom, '我自己写的');
});

test('normalizeAsk：单选只留第一个，多选去重；选项外的标签一律丢弃', () => {
    const single = normalizeAsk({
        state: 'answered',
        questions: [{id: 'q1', question: '选', options: [{label: 'A'}, {label: 'B'}]}],
        answers: [{id: 'q1', selected: ['A', 'B']}],
    });
    assert.deepEqual(single.answers[0].selected, ['A'], '单选不能留两个');

    const multi = normalizeAsk({
        state: 'answered',
        questions: [{id: 'q1', question: '选', options: [{label: 'A'}, {label: 'B'}], multiSelect: true}],
        answers: [{id: 'q1', selected: ['A', 'A', 'B', '不存在的选项']}],
    });
    assert.deepEqual(multi.answers[0].selected, ['A', 'B'], '去重且过滤非法标签');
});

test('normalizeAsk：未知 state 收敛为 cancelled，缺题则整体 null', () => {
    assert.equal(normalizeAsk({questions: [], state: 'pending'}), null);
    assert.equal(normalizeAsk(null), null);
    const a = normalizeAsk({
        questions: [{id: 'q1', question: 'q', options: [{label: 'A'}]}],
        state: 'weird',
    });
    assert.equal(a.state, 'cancelled');
});

test('未评分：只保留人工原因和单次标记；序列化不伪造零分或学习票', () => {
    const input = {manualRequired: true, classifyNote: '证据不完整', askSource: 'local-classifier',
        classifyInfo: {score: 0, verdicts: {linear: 'allow', plugin: 'ask'}}};
    const stored = JSON.parse(JSON.stringify({state: 'pending', kind: 'command', ...normalizeApprovalEvidence(input)}));
    const row = normalizeApproval(stored);
    assert.equal(row.classifyScore, null);
    assert.equal(row.classifyInfo, null);
    assert.equal(row.manualRequired, true);
    assert.equal(row.singleUse, true);
    assert.equal(row.classifyNote, input.classifyNote);
});

test('未评分：旧记录合法零分保留，空缺及异常值不映射为 0', () => {
    for (const value of [undefined, null, false, '', ' ', [], NaN]) {
        const row = normalizeApproval({kind: 'command', classifyScore: value, classifyInfo: {score: value}});
        assert.equal(row.classifyScore, null);
        assert.equal(row.classifyInfo.score, null);
    }
    for (const value of [0, '0', 0.25]) {
        const row = normalizeApproval({kind: 'command', classifyScore: value, classifyInfo: {score: value}});
        assert.equal(row.classifyScore, Number(value));
        assert.equal(row.classifyInfo.score, Number(value));
    }
});

test('usage.preCompact 活过读回归一化：压缩后的旧 usage 不能被当成锚点', () => {
    const compacted = normalizeMessage({
        role: 'assistant', content: 'done',
        usage: {promptTokens: 464074, completionTokens: 585, totalTokens: 464659, cachedTokens: 461312, preCompact: true},
    });
    assert.ok(compacted && compacted.usage);
    assert.equal(compacted.usage.preCompact, true, '标记丢失会让 restore 后的占用环停回压缩前');
    assert.equal(isAnchorUsage(compacted), false);
    assert.equal(compacted.usage.promptTokens, 464074, '数值字段照常保留（统计行依赖）');

    const fresh = normalizeMessage({
        role: 'assistant', content: 'done',
        usage: {promptTokens: 100, completionTokens: 10, totalTokens: 110},
    });
    assert.ok(fresh && fresh.usage);
    assert.equal(isAnchorUsage(fresh), true, '正常响应仍是可信锚点');
    assert.equal('preCompact' in fresh.usage, false, '未打标时不伪造字段');
});
