// ai-plan-approval.test.mjs —— 计划审批的纯判定（R1 从 chat/ai-takeover.ts 抽出）。
//
// 两个函数各自守一条不变式：
//   pendingPlanOf：只有「计划模式 + activePlan 是 pending + 正文非空」才算待批准；
//   planApprovalKey：同一条计划的 key 必须稳定，计划一换就必须变（收起态靠它复位）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {pendingPlanOf, planApprovalKey} from '../../../src/ai/chat/ai-plan-approval.ts';

function session(over = {}) {
    return {id: 's1', planMode: true, activePlan: {status: 'pending', markdown: '# 计划', ts: 1000}, ...over};
}

test('pendingPlanOf：非计划模式 / 无会话 一律 null', () => {
    assert.equal(pendingPlanOf(null), null);
    assert.equal(pendingPlanOf(undefined), null);
    assert.equal(pendingPlanOf(session({planMode: false})), null);
});

test('pendingPlanOf：只认 activePlan 的 pending 状态，不扫消息', () => {
    assert.equal(pendingPlanOf(session({activePlan: null})), null);
    assert.equal(pendingPlanOf(session({activePlan: {status: 'approved', markdown: '# 计划'}})), null);
    assert.equal(pendingPlanOf(session({activePlan: {status: 'pending', markdown: '   '}})), null, '空正文不算待批准');
    const plan = pendingPlanOf(session());
    assert.equal(plan.markdown, '# 计划');
});

test('planApprovalKey：id + ts + 正文长度，同一条计划稳定', () => {
    const s = session();
    const plan = s.activePlan;
    assert.equal(planApprovalKey(s, plan), 's1:1000:4');
    assert.equal(planApprovalKey(s, {...plan}), planApprovalKey(s, plan), '同一内容必须得到同一个 key');
});

test('planApprovalKey：换计划（ts 或正文长度变化）必须变 key', () => {
    const s = session();
    const base = planApprovalKey(s, s.activePlan);
    assert.notEqual(planApprovalKey(s, {...s.activePlan, ts: 2000}), base);
    assert.notEqual(planApprovalKey(s, {...s.activePlan, markdown: '# 计划（修订）'}), base);
    // 缺 ts 时按 0，不能产出 undefined
    assert.equal(planApprovalKey(s, {markdown: 'abc'}), 's1:0:3');
});
