// 完成工具只在当前运行宿主激活的目标下可见，并且只接受单独调用。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIToolDefs} from '../../../src/ai/tools/ai-tool-defs.ts';
import {createGoalToolHandlers} from '../../../src/ai/tools/bundles/goal-bundle.ts';
import {continuousGoalPrompt} from '../../../src/ai/core/ai-continuous-goal.ts';

test('下发与模型提示只认当前激活版本，重启残留与普通会话不可见', () => {
    const api = createAIToolDefs({appControlOn: () => true});
    const goal = {id: 'g1', title: '修测试', criteria: ['通过'], status: 'active'};
    const visible = (session: any) => api.toolsForScope('read', false, session).some((x: any) => x.name === 'submit_goal_completion');
    assert.equal(visible({id: 's'}), false);
    assert.equal(visible({id: 's', continuousGoal: {...goal, status: 'paused'}, _continuousGoalRun: 'g1'}), false);
    assert.equal(visible({id: 's', continuousGoal: goal}), false, '仅磁盘记录没有运行权');
    assert.equal(visible({id: 's', continuousGoal: goal, _continuousGoalRun: 'older'}), false);
    const session = {id: 's', continuousGoal: goal, _continuousGoalRun: 'g1'};
    const def = api.toolsForScope('read', false, session).find((x: any) => x.name === 'submit_goal_completion');
    assert.match(def?.description || '', /Current goalId: g1/);
    assert.equal(api.toolsForScope('read', false, {id: 'chat', mode: 'chat', continuousGoal: goal, _continuousGoalRun: 'g1'})
        .some((x: any) => x.name === 'submit_goal_completion'), true);
    assert.equal(continuousGoalPrompt(session.continuousGoal).includes('g1'), true);
    assert.equal(api.toolsForScope('read', true, session).some((x: any) => x.name === 'submit_goal_completion'), true,
        '计划模式仍可提交已完成验证（审批未决由宿主门禁拦）');
});

test('完成工具拒绝混批，只传规范化四类字段，不把未知输入直接交给宿主', async () => {
    let got: any = null;
    const h = createGoalToolHandlers({complete: (input, ctx) => { got = {input, ctx}; return 'ok'; }});
    assert.throws(() => h.submit_goal_completion({goalId: 'g'}, {}), /单独/);
    const ctx = {stream: {continuousGoalOnlyTool: true}};
    assert.equal(h.submit_goal_completion({goalId: 'g', summary: 's', verification: [{criterion: 'c', evidence: 'e', injected: true}], other: 1} as any, ctx), 'ok');
    assert.deepEqual(got, {input: {goalId: 'g', summary: 's', verification: [{criterion: 'c', evidence: 'e'}]}, ctx});
    assert.deepEqual((h.submit_goal_completion({goalId: 'g', verification: {}} as any, ctx) as any).input?.verification ?? [], [], '畸形数组忽略');
});

import {normalizeSession} from '../../../src/ai/session/ai-session-normalize.ts';
import {buildSessionMeta} from '../../../src/ai/session/ai-session-store.ts';

test('目标与完成证据随会话元数据往返；运行权标记不落盘', async () => {
    const goal = {id: 'g1', title: '修测试', criteria: ['通过'], status: 'active'};
    const meta: any = buildSessionMeta({id: 's1', title: 't', messages: [], continuousGoal: goal, _continuousGoalRun: 'g1'});
    assert.deepEqual(meta.continuousGoal, goal);
    assert.equal('_continuousGoalRun' in meta, false);
    const loaded: any = normalizeSession({...meta, messages: []});
    assert.deepEqual(loaded.continuousGoal, goal);
    assert.equal(loaded._continuousGoalRun, undefined);
    assert.equal(normalizeSession({id: 's2', continuousGoal: {...goal, criteria: []}}).continuousGoal, null);
});

test('目录、说明与消息图标接线存在', async () => {
    const {AI_TOOL_CATALOG, AI_TOOL_DEFS} = await import('../../../src/ai/tools/ai-tool-defs.ts');
    const def = AI_TOOL_DEFS.submit_goal_completion as any;
    assert.equal(AI_TOOL_CATALOG.submit_goal_completion.group, 'task');
    assert.deepEqual(def.parameters.required, ['goalId', 'summary', 'verification']);
    const {APP_MESSAGE_ICONS, detectAppMessage} = await import('../../../src/ai/security/ai-app-message.ts');
    assert.equal(APP_MESSAGE_ICONS['continuous-goal'], 'compass');
    assert.equal(detectAppMessage('持续目标尚未提交完成。请从已保存的进度继续；')?.kind, 'continuous-goal');
});
