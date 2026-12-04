// turn-assembly-wiring.test.mjs —— 回合装配的「取值时机」守卫（B26，2026-12-04）。
//
// 三个回合模块都在 ai-panel.ts 里按固定顺序构造：
//   turnStart（起轮） → roundRunner（一轮） → toolRound（工具批次）
// 这个顺序不是排版偏好：turnStart 的 deps 里要 `startRound`，而 `startRound` 来自 roundRunner
// ——所以**那一处必须是惰性箭头**，改成直接引用会在构造期命中 TDZ（表现为面板创建即崩）。
// 反过来 toolRound 在 roundRunner 之后构造，同类目标是已存在的实例，直连即可（多包一层箭头
// 只是噪音）。本文件把这两条方向相反的要求钉住，防止下次「统一风格」时把哪一边改错。
//
// B26 的勘察结论（工作单要求「列出现有宿主往返，只有目标实例、签名和取值时机一致的才直连」）：
//   · 三个模块的 deps 无死键（每个键都有消费点）；
//   · 可直连的：toolRound 的 executeTool / settleInterruptedTool / startRound / finishStream /
//     persistSessions / newAssistantMessage（都在构造点之前就存在）；
//   · 必须惰性的：turnStart.startRound、`foldAgentNotices`（通知域靠后的 const）、
//     turnDomain 的 inner / round.finishStream（turnDomain 早于 turnStart 构造）；
//   · 删掉的两层包装：startSessionTurnInner、handleToolRound（纯转发，无第二调用点）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypes} from '../../_helpers/source-normalize.mjs';

const panel = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'));

const indexOf = (needle) => {
    const at = panel.indexOf(needle);
    assert.notEqual(at, -1, '找不到装配点：' + needle);
    return at;
};

test('构造顺序：turnStart → roundRunner → toolRound（顺序变了，下面的惰性判断就失效了）', () => {
    const turnStart = indexOf('const turnStart = createAITurnStart({');
    const roundRunner = indexOf('const roundRunner = createAIRoundRunner({');
    const toolRound = indexOf('const toolRound = createAIToolRound({');
    assert.ok(turnStart < roundRunner, 'turnStart 必须早于 roundRunner');
    assert.ok(roundRunner < toolRound, 'roundRunner 必须早于 toolRound');
});

test('turnStart 的 startRound 必须惰性：目标在更晚处才构造', () => {
    const start = indexOf('const turnStart = createAITurnStart({');
    const block = panel.slice(start, panel.indexOf('});', start));
    assert.match(block, /startRound: \(\.\.\.args\) => startRound\(\.\.\.args\)/,
        'turnStart 直接引用 startRound 会在构造期命中 TDZ（roundRunner 还没建）');
});

test('toolRound 的六个目标直连（实例已存在，签名一致，不再包箭头）', () => {
    const start = indexOf('const toolRound = createAIToolRound({');
    const block = panel.slice(start, panel.indexOf('});', start));
    for (const key of ['executeTool', 'settleInterruptedTool', 'startRound', 'finishStream', 'persistSessions', 'newAssistantMessage']) {
        assert.match(block, new RegExp('^\\s+' + key + ',$', 'm'),
            key + ' 应直接引用（B26 起不再多包一层箭头）');
    }
    // foldAgentNotices 是更靠后的 const：必须保持惰性
    assert.match(block, /foldAgentNotices: \(\.\.\.args\) => foldAgentNotices\(\.\.\.args\)/,
        'foldAgentNotices 在 toolRound 之后才构造，直接引用会 TDZ');
});

test('纯转发的两层包装已删：startSessionTurnInner / handleToolRound', () => {
    assert.doesNotMatch(panel, /const startSessionTurnInner = /,
        'startSessionTurnInner 包装层已删：面板直接引用 turnStart.startSessionTurnInner');
    assert.match(panel, /inner: \(\.\.\.a\) => turnStart\.startSessionTurnInner\(\.\.\.a\)/,
        '起轮内核应由 turnStart 直接提供');
    assert.doesNotMatch(panel, /const handleToolRound = /,
        'handleToolRound 包装层已删：调用点直接用 toolRound.handleToolRound');
    assert.match(panel, /handleToolRound: \(stream, calls, argErrors\) => toolRound\.handleToolRound\(stream, calls, argErrors\)/);
});

test('执行体次序仍留根：executeToolInner 与 handleEvent 不出现在 turn 工厂里', () => {
    const factory = readFileSync(new URL('../../../src/ai/compose/turn-factory.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(factory, /function executeToolInner/, 'executeToolInner 的插桩次序是 AGENTS.md 硬规则，不许搬进工厂');
    assert.doesNotMatch(factory, /function handleEvent\b/, 'handleEvent 的认领次序留在面板');
    // 工具批次模块只负责分批 / 并发 / 落卡片：执行体由宿主经 executeTool 注入
    const toolRound = readFileSync(new URL('../../../src/ai/turn/ai-tool-round.ts', import.meta.url), 'utf8');
    assert.match(toolRound, /deps\.executeTool\(/, '执行体必须是注入的，不能在批次模块里自己实现');
});
