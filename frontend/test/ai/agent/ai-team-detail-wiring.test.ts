// ai-team-detail-wiring.test.ts：「智能体团队 → 查看详情」入口的透传链接线守卫。
//
// 这条链有四环，任何一环断掉都不报错、只是入口静默不渲染（HUD 用 typeof 守卫决定要不要画按钮）：
//   ① main.ts  → createAIPanel 的 opts.openAgentTeamTab（宿主出口，内容区标签页）
//   ② ai-panel → createAgentDomain 的 spawn.openAgentTeamTab（悬浮窗没有内容区 → null）
//   ③ agent-factory → createAISubagents 的 deps.openAgentTeamTab（spawn 端口转发）
//   ④ ai-subagents → createAIHeadHud 的 ctx.openAgentTeamTab（本模块不自己读，只转交）
//
// 实际事故：④ 原本是 `createAIHeadHud(ctx, {...})` 整个 ctx 透传；组合工厂改造时改成手写字面量，
// 而「模块从未读过的键」的判定只 grep 了本模块的 `ctx.<键>`——没覆盖「经本模块转交给兄弟工厂」的键，
// 于是 openAgentTeamTab 被当成残留删掉，「查看详情」随之消失，所有守卫全绿。
//
// 为什么是源码对账而不是行为测试：createAISubagents 闭包内依赖整套面板 DOM 与网络
// （见 ai-subagents.test.ts 头注释），node 里拉不起来；tsc 也抓不到——漏传一个可选键不报错。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readImpls, readSrc} from '../../_helpers/src-read.ts';

const subagents = () => readSrc('ai/agent/ai-subagents.ts');
const hud = () => readSrc('ai/agent/ai-head-hud.ts');
const factory = () => readSrc('ai/compose/agent-factory.ts');

test('HUD：openAgentTeamTab 是 typeof 守卫的可选键，缺了只是不渲染「查看详情」', () => {
    const src = hud();
    // 这条断言解释「为什么漏键不报错」：若将来 HUD 改成必填直调，这条守卫的口径要跟着调整
    assert.match(src, /openAgentTeamTab\?: \(\(spec: \{sessionId: string; title: string\}\) => unknown\) \| null;/,
        'AIHeadHudDeps.openAgentTeamTab 应是可选且可为 null（悬浮窗注入 null）');
    assert.match(src, /typeof openAgentTeamTab === 'function'/,
        'HUD 用 typeof 守卫决定是否渲染「查看详情」——守卫在，漏键才不会抛错而是静默消失，所以需要本文件');
});

test('④ ai-subagents：HUD 调用点必须把 ctx.openAgentTeamTab 交给 createAIHeadHud', () => {
    const src = subagents();
    const at = src.indexOf('const hudMod = createAIHeadHud(');
    assert.ok(at >= 0, '应能定位到 createAIHeadHud 调用点');
    const call = src.slice(at, src.indexOf('}, {', at));
    assert.match(call, /openAgentTeamTab:\s*ctx\.openAgentTeamTab/,
        'HUD 调用点字面量必须含 openAgentTeamTab: ctx.openAgentTeamTab（本模块不读它，但 HUD 读）');
});

test('③ ai-subagents：AISubagentsDeps 声明这个键，且本模块自己不消费它', () => {
    const src = subagents();
    assert.match(src, /openAgentTeamTab\?: \(\(spec: \{sessionId: string; title: string\}\) => unknown\) \| null;/,
        'AISubagentsDeps 应声明 openAgentTeamTab（可选、可为 null）');
    // 它是透传键：本模块只应在「类型声明」「交给 HUD 的那一行」「注释」里出现。
    // 长出别的引用就意味着本模块开始依赖它——那就不再是透传，守卫口径要重新评估。
    // 转交片段只要求「行内含」：HUD 调用点是一个多键同行的紧凑字面量。
    const isTypeDecl = (t: string) => /^openAgentTeamTab\?:.*\| null;$/.test(t);
    const isHandoff = (t: string) => /openAgentTeamTab:\s*ctx\.openAgentTeamTab\b/.test(t);
    const isComment = (t: string) => t.startsWith('//') || t.startsWith('*') || t.startsWith('/**');
    const offenders: string[] = [];
    src.split('\n').forEach((line, i) => {
        if (!line.includes('openAgentTeamTab')) return;
        const t = line.trim();
        if (!isTypeDecl(t) && !isHandoff(t) && !isComment(t)) offenders.push(`${i + 1}: ${t.slice(0, 90)}`);
    });
    assert.deepEqual(offenders, [], 'openAgentTeamTab 在 ai-subagents 里只能作为透传键出现');
    assert.ok(src.split('\n').some((l) => isHandoff(l.trim())), '应确有交给 HUD 的那一行');
});

test('③ agent-factory：spawn 端口表声明并把 openAgentTeamTab 转发给 createAISubagents', () => {
    const src = factory();
    assert.match(src, /openAgentTeamTab: \(\(spec: \{sessionId: string; title: string\}\) => unknown\) \| null;/,
        'AgentPorts.spawn 应声明 openAgentTeamTab 端口');
    assert.match(src, /openAgentTeamTab: spawn\.openAgentTeamTab,/,
        '装配 subagentsDeps 时必须转发 openAgentTeamTab: spawn.openAgentTeamTab');
});

test('② ai-panel：调用 createAgentDomain 时注入 openAgentTeamTab，悬浮窗为 null', () => {
    const panel = readSrc('ai/ai-panel.ts');
    assert.match(panel, /openAgentTeamTab:\s*!openAgentTeamTab \|\| window\.__aiFloatWindow \? null : \(spec: \{sessionId: string; title: string\}\) => openAgentTeamTab\(spec\),/,
        'createAgentDomain 的 spawn 端口必须含 openAgentTeamTab（悬浮窗 → null，HUD 不渲染入口）');
});

test('① 组合根：main.ts 把 openAgentTeamTab 传给 createAIPanel', () => {
    const main = readImpls(['main', 'ai-panel-deps']);
    assert.match(main, /openAgentTeamTab/, '组合根应把 openAgentTeamTab 交给 AI 面板');
});

test('组合工厂注释：不得再把 openAgentTeamTab 列进「模块从未读过的键」', () => {
    const src = factory();
    const at = src.indexOf('不再传');
    assert.ok(at >= 0, '应能定位到「不再传 … 个模块从未读过的键」那段注释');
    // 只看该段的第一句列举（到「实测」为止），避免被后面的「不在此列」说明误伤
    const list = src.slice(at, src.indexOf('实测', at));
    assert.doesNotMatch(list, /openAgentTeamTab/,
        'openAgentTeamTab 不是死键（HUD 经 ctx 读它）；把它写进「从未读过」的清单会诱导下一次清理再删一遍');
});
