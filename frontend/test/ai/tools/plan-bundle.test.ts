// plan-bundle：计划与交互四工具（T4 从 executeToolInner 的 case 抽出）。
// 重点钉 submit_plan 的三道闸：必须先计划模式、分节至少 3 节/300 字、占位话不放行。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createPlanToolHandlers} from '../../../src/ai/tools/bundles/plan-bundle.ts';

function make(opts: any = {}) {
    const o = opts || {};
    const log = {asked: [], subAsked: [], askedAsync: [], cancelled: [], persisted: 0, rendered: 0, setPlan: []};
    // 依赖倒置后 deps 是嵌套端口（session / ask / planMode / view / desktop）；
    // normalizePlanSections / planMarkdownFrom / planDigest / controlModeActionOf 等
    // 已改 import 的单例纯函数，不再能替换（测试改断真实行为）。
    const deps = {
        session: {
            byId: (id) => (o.inSessions ? {id} : null),
            persist: () => { log.persisted += 1; },
            scopeOf: () => o.scope || 'edit',
        },
        // work_tools 在完全权限档的确认卡：缺省不注入（该档直接进入）
        approval: o.approval === undefined ? undefined : {request: o.approval},
        ask: {
            sub: async () => { log.subAsked.push(1); return 'sub'; },
            user: async () => { log.asked.push(1); return 'main'; },
            // 非阻塞提问：登记即返回（userAsync），撤回走 cancelAsync
            userAsync: async (_input: any, ctx: any) => { log.askedAsync.push(ctx.session.id); return 'accepted'; },
            cancelAsync: async (input: any) => { log.cancelled.push(input.id || '*'); return 'cancelled'; },
        },
        planMode: {
            set: (enabled) => { log.setPlan.push(enabled); return o.setPlanOk !== false; },
        },
        view: {
            workToolsChanged: o.workToolsChanged,
            renderMessages: (target) => { if (o.open!==false && target===o.current) log.rendered += 1; },
        },
        desktop: {
            mod: {
                activeOn: () => o.active === true,
                enabledOn: () => o.enabled === true,
                enter: () => o.enterResult || {ok: true, tools: ['desktop_click']},
                exit: () => o.onExit?.(),
            },
            release: () => { o.onExit?.(); return {wasActive: o.wasActive !== false}; },
            inputGuard: async () => o.guard || {ok: true},
            refreshAvailability: async () => ({kind: 'READY'}),
            availability: {READY: 'READY', MISSING: 'MISSING'},
        },
    };
    return {handlers: createPlanToolHandlers(deps), log};
}
const big = 'x'.repeat(400);
const three = [{heading: 'a', body: big}, {heading: 'b', body: ''}, {heading: 'c', body: ''}];
const pctx = (extra?: any) => Object.assign({session: {planMode: true}, stream: {assistant: {}}}, extra || {});

test('ask_user：子会话（带 agentDepth 且不在 sessions 表）转交父代理', async () => {
    const {handlers, log} = make({inSessions: false});
    const ask = {questions: [{question: '选哪个？', options: [{label: 'A'}, {label: 'B'}]}]};
    assert.equal(await handlers.ask_user(ask, {agentDepth: 1, session: {id: 'sub'}}), 'sub');
    assert.equal(await handlers.ask_user(ask, {agentDepth: 0, session: {id: 's1'}}), 'main');
    assert.deepEqual(log.subAsked.length, 1);
});

test('ask_user：畸形参数直接拒绝，不转交（未声明键 / options 被展开成 placeholder）', async () => {
    const {handlers, log} = make({});
    const ctx = {agentDepth: 0, session: {id: 's1'}};
    // 真实样本（2026-12-08 meta/muse-ember-1.1:free）：options 被展开成 options_note 等
    // 未声明键，header 键名还带了空格。归一化层会静默丢弃它们，只剩一个输入框。
    await assert.rejects(() => handlers.ask_user({
        questions: [{
            id: 'cross_group_semantics',
            question: '落点语义选哪种？',
            'header dynamics': '跨分页落点',
            options_note: 'placeholder',
            options_placeholder: 'x',
        }],
    }, ctx), /header dynamics/);
    assert.equal(log.asked.length, 0, '畸形参数不该进 ask 流程');
});

test('ask_user：options 类型不对 / 选项是字符串 / 空问题 / 空列表都拒绝', async () => {
    const {handlers} = make({});
    const ctx = {agentDepth: 0, session: {id: 's1'}};
    await assert.rejects(() => handlers.ask_user({questions: [{question: 'q', options: 'A,B'}]}, ctx), /options 必须是数组/);
    await assert.rejects(() => handlers.ask_user({questions: [{question: 'q', options: ['A', 'B']}]}, ctx), /不能是字符串/);
    await assert.rejects(() => handlers.ask_user({questions: [{question: ''}]}, ctx), /question 必须是非空字符串/);
    await assert.rejects(() => handlers.ask_user({}, ctx), /缺少 questions/);
    await assert.rejects(() => handlers.ask_user({questions: []}, ctx), /1–8 题/);
    // 没有选项又关掉自定义输入 = 用户无从作答（归一化会整题丢弃）
    await assert.rejects(() => handlers.ask_user({
        questions: [{question: '选哪个？', allow_custom: false}],
    }, ctx), /必须提供 options/);
    // 单题扁平形态不在 schema 内，严格校验不再放行
    await assert.rejects(() => handlers.ask_user({
        question: '选哪个？', options: [{label: 'A'}, {label: 'B'}],
    }, ctx), /未声明的参数/);
});

test('ask_user：严格校验与 schema 逐层对齐（三层未知键 / 字段类型 / 枚举 / 数量）', async () => {
    const {handlers} = make({});
    const ctx = {agentDepth: 0, session: {id: 's1'}};
    const base = (question: any = {question: '选哪个？', options: [{label: 'A'}, {label: 'B'}]}) => ({questions: [question]});
    // 顶层
    await assert.rejects(() => handlers.ask_user({...base(), timeoutMs: 5000}, ctx), /未声明的参数 `timeoutMs`/);
    await assert.rejects(() => handlers.ask_user({...base(), timeout_action: 'wait'}, ctx), /未声明的参数 `timeout_action`/);
    await assert.rejects(() => handlers.ask_user({...base(), timeoutSec: '30'}, ctx), /timeoutSec 必须是数字/);
    await assert.rejects(() => handlers.ask_user({...base(), timeoutAction: 'later'}, ctx), /timeoutAction 必须是/);
    // 题项（schema 只声明 multiSelect / allow_custom，不再接受 snake_case 或 camelCase 别名）
    await assert.rejects(() => handlers.ask_user(base({question: 'q', multi_select: true, options: [{label: 'A'}, {label: 'B'}]}), ctx), /未声明的参数 `multi_select`/);
    await assert.rejects(() => handlers.ask_user(base({question: 'q', allowCustom: false, options: [{label: 'A'}, {label: 'B'}]}), ctx), /未声明的参数 `allowCustom`/);
    await assert.rejects(() => handlers.ask_user(base({question: 'q', header: 3}), ctx), /header 必须是字符串/);
    await assert.rejects(() => handlers.ask_user(base({question: 'q', multiSelect: 'yes'}), ctx), /multiSelect 必须是布尔值/);
    // 选项（未知键与字段类型）
    await assert.rejects(() => handlers.ask_user(base({
        question: 'q', options: [{label: 'A', label_note: 'x'}, {label: 'B'}],
    }), ctx), /未声明的参数 `label_note`/);
    await assert.rejects(() => handlers.ask_user(base({
        question: 'q', options: [{label: 'A', description: 1}, {label: 'B'}],
    }), ctx), /description 必须是字符串/);
    await assert.rejects(() => handlers.ask_user(base({
        question: 'q', options: [{label: 'A', recommended: 'yes'}, {label: 'B'}],
    }), ctx), /recommended 必须是布尔值/);
    // 数量：options 2–8（0 项 = 纯开放题，与省略等价；1 项仍是残缺选择）
    await assert.rejects(() => handlers.ask_user(base({question: 'q', options: [{label: 'A'}]}), ctx), /options 必须是 2–8 项/);
    await assert.rejects(() => handlers.ask_user(base({
        question: 'q', options: Array.from({length: 9}, (_, i) => ({label: 'O' + i})),
    }), ctx), /options 必须是 2–8 项/);
    await assert.rejects(() => handlers.ask_user(base({
        question: 'q', options: [], allow_custom: false,
    }), ctx), /allow_custom:false/);
});

test('ask_user：合法输入放行——带选项 / 纯开放问题 / 全部声明字段', async () => {
    const {handlers, log} = make({});
    const ctx = {agentDepth: 0, session: {id: 's1'}};
    assert.equal(await handlers.ask_user({
        questions: [{question: '选哪个？', options: [{label: 'A'}, {label: 'B', recommended: true}]}],
    }, ctx), 'main');
    assert.equal(await handlers.ask_user({questions: [{question: '你怎么看？'}]}, ctx), 'main', '纯开放问题仍可省略 options');
    assert.equal(await handlers.ask_user({questions: [{question: '你怎么看？', options: []}]}, ctx), 'main', 'options: [] 与省略等价（填空题）');
    assert.equal(await handlers.ask_user({
        timeoutSec: 30,
        timeoutAction: 'wait',
        questions: [{
            id: 'q1', question: '选哪个？', header: '标题', detail: '补充', multiSelect: true, allow_custom: false,
            options: [{label: 'A', description: '说明', recommended: false}, {label: 'B'}],
        }],
    }, ctx), 'main', 'schema 声明的字段与类型全部放行');
    assert.equal(log.asked.length, 4);
});

test('ask_user_async：登记提问立即返回，不等回答；撤回走另一个口', async () => {
    const {handlers, log} = make({inSessions: true});
    const ctx = {session: {id: 's1'}, toolMessage: {toolCallId: 'c1'}};
    const ask = {id: 'db', questions: [{question: '用哪个？', options: [{label: 'A', recommended: true}, {label: 'B'}]}]};
    assert.equal(await handlers.ask_user_async(ask, ctx), 'accepted');
    assert.deepEqual(log.askedAsync, ['s1']);
    // action 省略与 'ask' 都是提问；'cancel' 只带 id（或都不带）也合法
    assert.equal(await handlers.ask_user_async({action: 'ask', questions: [{question: '开放题'}]}, ctx), 'accepted');
    assert.equal(await handlers.ask_user_async({action: 'cancel'}, ctx), 'cancelled');
    assert.equal(await handlers.ask_user_async({action: 'cancel', id: 'db'}, ctx), 'cancelled');
    assert.deepEqual(log.cancelled, ['*', 'db']);
    // 与阻塞提问互不串线
    assert.equal(log.asked.length, 0);
    assert.equal(log.subAsked.length, 0);
});

test('ask_user_async：题层校验与 ask_user 同一口径，超时参数一律当未声明键拒绝', async () => {
    const {handlers, log} = make({inSessions: true});
    const ctx = {session: {id: 's1'}};
    await assert.rejects(() => handlers.ask_user_async({}, ctx), /ask_user_async 缺少 questions/);
    await assert.rejects(() => handlers.ask_user_async({questions: []}, ctx), /1–8 题/);
    await assert.rejects(() => handlers.ask_user_async({questions: [{question: ''}]}, ctx), /question 必须是非空字符串/);
    await assert.rejects(
        () => handlers.ask_user_async({questions: [{question: 'q', options: ['A', 'B']}]}, ctx), /不能是字符串/);
    await assert.rejects(
        () => handlers.ask_user_async({questions: [{question: 'q', options_note: 'x'}]}, ctx), /未声明的参数 `options_note`/);
    // 它不等答案：没有超时参数，带上就是未声明键
    await assert.rejects(
        () => handlers.ask_user_async({questions: [{question: 'q'}], timeoutSec: 30}, ctx), /未声明的参数 `timeoutSec`/);
    await assert.rejects(
        () => handlers.ask_user_async({action: 'later', questions: [{question: 'q'}]}, ctx), /action 必须是 ask \/ cancel/);
    await assert.rejects(() => handlers.ask_user_async({id: 7, questions: [{question: 'q'}]}, ctx), /id 必须是字符串/);
    // 错误提示给的是异步工具的结构（提 action / id，不提 timeoutSec）
    await assert.rejects(() => handlers.ask_user_async({questions: [{question: 'q', multi_select: true}]}, ctx),
        (error: any) => /未声明的参数 `multi_select`/.test(error.message) && !/timeoutSec/.test(error.message));
    assert.equal(log.askedAsync.length, 0, '畸形参数不转交');
});

test('ask_user_async：子代理上下文直接拒绝并引导用 ask_user；缺会话上下文报错', async () => {
    const sub = make({inSessions: false});
    const ask = {questions: [{question: 'q'}]};
    await assert.rejects(
        () => sub.handlers.ask_user_async(ask, {agentDepth: 1, session: {id: 'sub'}}), /仅主会话可用/);
    await assert.rejects(() => sub.handlers.ask_user_async(ask, {}), /缺少会话上下文/);
    assert.equal(sub.log.subAsked.length, 0, '不走转交父代理那条路');
    assert.equal(sub.log.askedAsync.length, 0);
    // 在 sessions 表里的主会话即使带 agentDepth 也照常登记
    const main = make({inSessions: true});
    assert.equal(await main.handlers.ask_user_async(ask, {agentDepth: 1, session: {id: 's1'}}), 'accepted');
    assert.deepEqual(main.log.askedAsync, ['s1']);
});

test('plan_mode：同态幂等；切换失败要报错', async () => {
    const {handlers, log} = make({});
    assert.match(await handlers.plan_mode({enabled: true}, {session: {planMode: true}}), /当前已处于计划模式/);
    assert.equal(log.setPlan.length, 0, '同态不该再切');
    assert.match(await handlers.plan_mode({enabled: true}, {session: {}}), /已进入计划模式/);
    const bad = make({setPlanOk: false});
    await assert.rejects(() => bad.handlers.plan_mode({enabled: true}, {session: {}}), /切换失败/);
});

test('submit_plan：未进计划模式 / 缺消息载体都直接拒绝', async () => {
    const {handlers} = make({});
    await assert.rejects(() => handlers.submit_plan({sections: three}, {session: {}}), /尚未进入计划模式/);
    await assert.rejects(() => handlers.submit_plan({sections: three}, {session: {planMode: true}}), /缺少本轮消息载体/);
});

test('submit_plan：分节不足三次内拒绝，第四次兜底放行（不卡死循环）', async () => {
    const {handlers, log} = make({});
    const ctx = pctx();
    for (let i = 0; i < 3; i++) {
        await assert.rejects(() => handlers.submit_plan({title: 't', sections: [{heading: 'a', body: 'short'}]}, ctx), /计划不完整/);
    }
    // 第四次绕过「分节不足」检查，但仍要过长度闸：两节（正文够长）才拼得出 4 行以上
    const out = await handlers.submit_plan({title: 't', sections: [{heading: 'a', body: big}, {heading: 'b', body: big}]}, ctx);
    assert.match(out, /计划已提交/);
    assert.equal(log.persisted, 1);
});

test('submit_plan：占位话不放行——兜底次数用尽后，长度闸仍然拦', async () => {
    const {handlers} = make({});
    const ctx = pctx();
    // 先用掉三次「分节不足」的拒绝额度
    for (let i = 0; i < 3; i++) {
        await assert.rejects(() => handlers.submit_plan({title: 't', sections: [{heading: 'a', body: 'x'}]}, ctx), /计划不完整/);
    }
    // 第四次绕过分节检查，但一节 + 极短正文拼不出可执行计划 → 长度闸拒绝（不放行占位话）
    await assert.rejects(() => handlers.submit_plan({title: 't', sections: [{heading: 'a', body: 'x'}]}, ctx), /计划过短/);
});

test('submit_plan：写入 session.activePlan（唯一真源）并在看的就是该会话时重绘', async () => {
    // 会话桩：submit_plan 会往 session 上挂 activePlan（唯一真源），形状随被测代码生长 → any
    const session: any = {planMode: true};
    const {handlers, log} = make({current: session});
    const ctx = {session, stream: {assistant: {}}};
    // 真实 normalizePlanSections 要求三节都有实内容（空 body 的小节不计），
    // 这里给足三节，避免与「分节不足」用例混用同一份夹具。
    const threeFull = [
        {heading: 'a', body: big},
        {heading: 'b', body: big},
        {heading: 'c', body: big},
    ];
    const out = await handlers.submit_plan({title: '重构  A', sections: threeFull, commands: ['npm test']}, ctx);
    assert.equal(session.activePlan.status, 'pending', '计划状态初始必须是 pending');
    assert.equal(session.activePlan.title, '重构 A', '标题空白要归一');
    assert.equal(Array.isArray(session.activePlan.declaredCommands), true);
    assert.match(out, /用户尚未批准/);
    assert.match(out, /命令申报预判/);
    assert.equal(log.rendered, 1, '正在看这个会话才重绘');
    await handlers.submit_plan({title: 't', sections: threeFull}, {session: {planMode: true}, stream: {assistant: {}}});
    assert.equal(log.rendered, 1, '别的会话不该触发重绘');
});

test('windows_control_mode：status 三态与 exit', async () => {
    const active = make({active: true}).handlers;
    assert.match(await active.windows_control_mode({action: 'status'}, {session: {}}), /当前处于桌面控制模式/);
    const enabled = make({enabled: true}).handlers;
    assert.match(await enabled.windows_control_mode({action: 'status'}, {session: {}}), /尚未进入控制模式/);
    const none = make({}).handlers;
    assert.match(await none.windows_control_mode({action: 'status'}, {session: {}}), /未启用桌面控制/);
    assert.match(await make({wasActive: true}).handlers.windows_control_mode({action: 'exit'}, {session: {}}), /已退出控制模式/);
    assert.match(await make({wasActive: false}).handlers.windows_control_mode({action: 'exit'}, {session: {}}), /当前不在控制模式/);
});

test('Go Worker 仅在授权进入后启动，启动失败清除控制状态', async () => {
    const calls: string[] = [];
    const guard = {ok: true, acquire: async (id: string) => {calls.push(id); throw new Error('busy');}};
    const ctx = {session: {id: 'fixture'}};
    const stopped = await make({guard}).handlers.windows_control_mode({action:'enter'}, {...ctx, stream:{stopped:true}});
    assert.match(stopped, /已取消/);
    await make({guard, enterResult:{ok:false, reason:'not-enabled'}}).handlers.windows_control_mode({action:'enter'}, ctx);
    assert.equal(calls.length, 0);
    const {handlers} = make({guard, active: true, onExit: () => calls.push('exit')});
    assert.match(await handlers.windows_control_mode({action:'enter'}, ctx), /启动失败/);
    assert.deepEqual(calls, ['fixture', 'exit']);
});

test('进入期间退出只释放迟到的旧轮次', async () => {
    const calls: string[] = [];
    const guard = {ok: true, acquire: async id => calls.push('enter:' + id), cancel: async id => calls.push('cancel:' + id)};
    const {handlers} = make({guard, active: false, enterResult: {ok: true, owner: 'go:old'}});
    assert.match(await handlers.windows_control_mode({action:'enter'}, {session:{id:'fixture'}}), /已取消/);
    assert.deepEqual(calls, ['enter:go:old', 'cancel:go:old']);
});

test('windows_control_mode enter：计划模式拦下、键盘钩子闸拦下、未启用引导走审批卡', async () => {
    await assert.rejects(() => make({}).handlers.windows_control_mode({action: 'enter'}, {session: {planMode: true}}),
        /计划模式只允许只读探索/);

    const guarded = make({guard: {ok: false, message: '请先加上 --no-control'}});
    assert.equal(await guarded.handlers.windows_control_mode({action: 'enter'}, {session: {}}), '请先加上 --no-control');

    const notEnabled = make({enterResult: {ok: false, reason: 'not-enabled'}});
    const out = await notEnabled.handlers.windows_control_mode({action: 'enter'}, {session: {}});
    assert.match(out, /request_desktop_control/, '要引导用户走危险审批卡');
    assert.match(out, /不要改用 run_command/, '必须明确禁止绕过授权流程');

    const ok = make({});
    assert.match(await ok.handlers.windows_control_mode({action: 'enter'}, {session: {}}), /已进入桌面控制模式/);
    await assert.rejects(() => make({}).handlers.windows_control_mode({action: 'nope'}, {session: {}}), /action 必须是 enter \/ exit \/ status/);
});

test('work_tools：进入 / 收回 / 查询只改会话自己的 workTools 标志并落盘', async () => {
    const updates:boolean[]=[];
    const {handlers, log} = make({workToolsChanged:()=>updates.push(session.workTools)});
    // 桩会话：workTools 是执行体挂上去的标志，不在字面量的推断类型里，故标 any
    const session: any = {id: 'c1', mode: 'chat'};
    assert.match(await handlers.work_tools({action: 'status'}, {session}), /只有聊天工具/);
    assert.match(await handlers.work_tools({action: 'enter', reason: '改一个文件'}, {session}), /已开启工作工具/);
    assert.equal(session.workTools, true);
    assert.equal(log.persisted, 1, '进入要落盘，重启后仍在工作面');
    assert.match(await handlers.work_tools({action: 'enter'}, {session}), /无需重复进入/);
    assert.equal(log.persisted, 1, '重复进入不再落盘');
    assert.match(await handlers.work_tools({action: 'status'}, {session}), /已开启工作工具/);
    assert.match(await handlers.work_tools({action: 'exit'}, {session}), /已收回工作工具/);
    assert.equal(session.workTools, false);
    assert.match(await handlers.work_tools({action: 'exit'}, {session}), /无需退出/);
    assert.deepEqual(updates,[true,false],'实际开关变化才通知面板和聊天标签刷新');
    await assert.rejects(() => handlers.work_tools({action: 'open'}, {session}), /action 必须是 enter \/ exit \/ status/);
    await assert.rejects(() => handlers.work_tools({action: 'enter'}, {}), /缺少会话上下文/);
});

test('work_tools：非完全权限档直接进入；完全权限档先弹确认卡，批准才开启', async () => {
    // edit 档：每个动作仍按档位审批，入口本身不弹卡
    const direct = make({approval: async () => ({approved: false})});
    const s1: any = {id: 'c1', mode: 'chat'};
    assert.match(await direct.handlers.work_tools({action: 'enter'}, {session: s1}), /已开启工作工具/);
    assert.equal(s1.workTools, true, '非完全权限档不该被审批卡拦住');

    // full 档：拒绝 → 不开启；批准 → 开启
    const asks: any[] = [];
    let decision: any = {approved: false};
    const full = make({scope: 'full', approval: async (session: any, toolMessage: any, spec: any) => {
        asks.push({session, toolMessage, spec});
        return decision;
    }});
    const s2: any = {id: 'c2', mode: 'chat', title: '整理附件'};
    const toolMessage = {toolCallId: 't1'};
    assert.match(await full.handlers.work_tools({action: 'enter', reason: '批量  重命名\n附件'}, {session: s2, toolMessage}),
        /用户拒绝了开启工作工具/);
    assert.ok(!s2.workTools, '用户拒绝时不得开启');
    assert.equal(asks.length, 1);
    assert.equal(asks[0].toolMessage, toolMessage, '审批卡挂在本条工具消息上');
    assert.equal(asks[0].spec.action, 'enable_work_tools');
    assert.equal(asks[0].spec.risk, 'high');
    assert.equal(asks[0].spec.target, '整理附件（仅本会话生效，随时可收回）');
    assert.equal(asks[0].spec.source, 'AI 申请理由：批量 重命名 附件', '理由压成一行、保留原意');
    decision = {approved: false, cancelled: true};
    assert.match(await full.handlers.work_tools({action: 'enter'}, {session: s2, toolMessage}), /用户已停止生成/);
    assert.ok(!s2.workTools);
    decision = {approved: true};
    assert.match(await full.handlers.work_tools({action: 'enter'}, {session: s2, toolMessage}), /已开启工作工具/);
    assert.equal(s2.workTools, true);
    assert.equal(asks.length, 3);
});

test('work_tools：按 id 取内存里的真身改标志（ctx.session 可能是本轮开始时的副本）', async () => {
    const live: any = {id: 'c3', mode: 'chat'};
    const handlers = createPlanToolHandlers({
        session: {byId: () => live, current: () => null, persist: () => {}, scopeOf: () => 'edit'},
    } as any);
    const snapshot: any = {id: 'c3', mode: 'chat'};
    await handlers.work_tools({action: 'enter'}, {session: snapshot});
    assert.equal(live.workTools, true, '标志要落在内存里的真身上，下一轮重算工具表才看得到');
    assert.equal(snapshot.workTools, undefined, '副本不应被改');
});
