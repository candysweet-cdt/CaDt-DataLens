// plan-bundle：计划与交互四工具（T4 从 executeToolInner 的 case 抽出）。
// 重点钉 submit_plan 的三道闸：必须先计划模式、分节至少 3 节/300 字、占位话不放行。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createPlanToolHandlers} from '../../../src/ai/tools/bundles/plan-bundle.ts';

function make(opts) {
    const o = opts || {};
    const log = {asked: [], subAsked: [], persisted: 0, rendered: 0, setPlan: []};
    const deps = {
        sessionById: (id) => (o.inSessions ? {id} : null),
        runSubAskQuestion: async () => { log.subAsked.push(1); return 'sub'; },
        runAskQuestion: async () => { log.asked.push(1); return 'main'; },
        setPlanMode: (enabled) => { log.setPlan.push(enabled); return o.setPlanOk !== false; },
        normalizePlanSections: (s) => (Array.isArray(s) ? s : []),
        planSectionsChars: (sections) => sections.reduce((n, s) => n + String(s.body || '').length, 0),
        planMarkdownFrom: ({title, sections}) => '# ' + title + '\n' + sections.map((s) => '## ' + s.heading + '\n' + s.body).join('\n'),
        aiChatInputLimit: 100000,
        planDigest: (text) => ({lines: text.split('\n').length, chars: text.length}),
        normalizePlanDeclaredCommands: (c) => c.map((x) => ({mode: 'exact', command: x})),
        normalizeActivePlan: (p) => p,
        currentScopeOf: () => 'edit',
        persistSessions: () => { log.persisted += 1; },
        isOpen: () => o.open !== false,
        currentSession: () => o.current || null,
        renderMessages: () => { log.rendered += 1; },
        controlModeActionOf: (input) => String(input.action || ''),
        desktopMod: {
            activeOn: () => o.active === true,
            enabledOn: () => o.enabled === true,
            enter: () => o.enterResult || {ok: true, tools: ['desktop_click']},
        },
        releaseDesktopControl: () => ({wasActive: o.wasActive !== false}),
        desktopInputGuard: async () => o.guard || {ok: true},
        refreshDesktopAvailability: async () => ({kind: 'READY'}),
        desktopAvailability: {READY: 'READY', MISSING: 'MISSING'},
        desktopAvailabilityMessage: (a) => 'AVAIL:' + a.kind,
    };
    return {handlers: createPlanToolHandlers(deps), log};
}
const big = 'x'.repeat(400);
const three = [{heading: 'a', body: big}, {heading: 'b', body: ''}, {heading: 'c', body: ''}];
const pctx = (extra) => Object.assign({session: {planMode: true}, stream: {assistant: {}}}, extra || {});

test('ask_user：子会话（带 agentDepth 且不在 sessions 表）转交父代理', async () => {
    const {handlers, log} = make({inSessions: false});
    assert.equal(await handlers.ask_user({}, {agentDepth: 1, session: {id: 'sub'}}), 'sub');
    assert.equal(await handlers.ask_user({}, {agentDepth: 0, session: {id: 's1'}}), 'main');
    assert.deepEqual(log.subAsked.length, 1);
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
    const session = {planMode: true};
    const {handlers, log} = make({current: session});
    const ctx = {session, stream: {assistant: {}}};
    const out = await handlers.submit_plan({title: '重构  A', sections: three, commands: ['npm test']}, ctx);
    assert.equal(session.activePlan.status, 'pending', '计划状态初始必须是 pending');
    assert.equal(session.activePlan.title, '重构 A', '标题空白要归一');
    assert.equal(Array.isArray(session.activePlan.declaredCommands), true);
    assert.match(out, /用户尚未批准/);
    assert.match(out, /命令申报预判/);
    assert.equal(log.rendered, 1, '正在看这个会话才重绘');
    await handlers.submit_plan({title: 't', sections: three}, {session: {planMode: true}, stream: {assistant: {}}});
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
