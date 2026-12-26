// ai-team-chip-live.test.ts：子代理收尾后「智能体团队」胶囊仍在转圈的回归。
// 根因：finalizeSubAgent 先 refreshHeadChips 再 subAgents.delete，而 listAgentsForHud 把
// subAgents 里的条目一律报成 running → 胶囊被加上 ai-chip-live（图标旋转、角标显示运行数）；
// 之后没有别的 HUD 刷新，而弹层（120ms）/ 团队页（300ms）晚一步渲染时读到的已是终态，
// 于是出现「子代理已完成，胶囊还在转」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const subSrc = read('../../../src/ai/agent/ai-subagents.ts');
const hudSrc = read('../../../src/ai/agent/ai-head-hud.ts');

function sliceBetween(source, startMarker, endMarker) {
    const start = source.indexOf(startMarker);
    assert.notEqual(start, -1, '找不到起点：' + startMarker);
    const end = source.indexOf(endMarker, start + startMarker.length);
    assert.notEqual(end, -1, '找不到终点：' + endMarker);
    return source.slice(start, end);
}

test('listAgentsForHud：subAgents 条目状态读 sub.state，不写死 running', () => {
    const block = sliceBetween(hudSrc, 'function listAgentsForHud', 'for (const [key, meta] of agentRegistry)');
    assert.match(block, /state:\s*sub\.state\s*\|\|\s*'running'/, '状态须取 sub.state（收尾窗口里不能报运行中）');
    assert.doesNotMatch(block, /state:\s*'running'/, '不能写死 running');
});

test('finalizeSubAgent：先摘运行表并落终态记录，再刷 HUD', () => {
    const body = sliceBetween(subSrc, 'function finalizeSubAgent(', '// 停止时未消费的收件箱条数');
    const del = body.indexOf('subAgents.delete(sub.id)');
    const rec = body.indexOf('pushSubAgentRecord(sub, state, summary)');
    const refresh = body.indexOf('refreshHeadChips()');
    assert.ok(del >= 0 && rec >= 0 && refresh >= 0, '三处调用都要在 finalizeSubAgent 里');
    assert.ok(refresh > del, 'refreshHeadChips 必须在 subAgents.delete 之后');
    assert.ok(refresh > rec, 'refreshHeadChips 必须在终态记录入册之后');
});
