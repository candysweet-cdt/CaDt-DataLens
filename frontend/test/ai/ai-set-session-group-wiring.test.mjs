// ai-set-session-group-wiring.test.mjs —— app_control 的 ai_set_session_group 动作与
// get_ai 分组字段的接线守卫（源码级，bridge 在大闭包里无法直接实例化）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypes} from '../_helpers/source-normalize.mjs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const panel = stripTypes(read('../../src/ai/ai-panel.ts'));
const main = read('../../src/main.ts');
const constants = read('../../src/ai/core/app-action-catalog.ts');
const notices = read('../../src/ai/agent/ai-agent-notices.ts');
// ai_set_session_group 执行体已迁 ai/session/ai-session-app-actions.js（tool-action-registry P3 批2）
const sessionActions = read('../../src/ai/session/ai-session-app-actions.ts');
// APP_ACTIONS 已迁 shell/app-action-context.ts（tool-action-registry P2）
const appActionCtx = read('../../src/shell/actions/app-action-context.ts');
// get_state 执行体已迁 shell/app-action-read.ts（MB7a）
const appRead = read('../../src/shell/actions/app-action-read.ts');

function sliceFunction(source, marker, nextMarker) {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, '找不到：' + marker);
    const end = nextMarker ? source.indexOf(nextMarker, start + marker.length) : -1;
    return source.slice(start, end < 0 ? undefined : end);
}

test('bridgeSetSessionGroup：目标解析优先级与归一', () => {
    // 2026-12-03 架构评估提交 1：实现搬进 session/ai-session-commands.ts，
    // 行为断言在同目录 ai-session-commands.test.mjs（16 例）；这里只钉宿主接线。
    const commands = read('../../src/ai/session/ai-session-commands.ts');
    // 目标解析优先级（模块内唯一实现）
    assert.match(commands, /const target = wanted\s*\n?\s*\? deps\.sessionList\(\)\.find\(\(s\) => s && s\.id === wanted\)/);
    assert.match(commands, /\(caller \? deps\.sessionList\(\)\.find\(\(s\) => s && s\.id === caller\) : null\) \|\| deps\.currentSession\(\)/);
    // 归一同新建 + 走 actor='ai' 的既有分组实现（宿主 applyGroup 注入）
    assert.match(commands, /deps\.resolveGroupName\(group, deps\.existingGroupsOf\(target\)\)/);
    assert.match(panel, /applyGroup: \(target, value\) => setSessionGroup\(target, value, 'ai'\)/);
    assert.match(commands, /return \{id: target\.id, title: target\.title, group: target\.group \|\| ''\};/);
    // 宿主两个公开方法只剩一行转发
    assert.match(panel, /bridgeSetSessionGroup: \(id, group, callerSessionId\) => sessionCommands\.setGroup\(id, group, callerSessionId\)/);
    assert.match(panel, /bridgeRenameSession: \(id, title, callerSessionId\) => sessionCommands\.rename\(id, title, callerSessionId\)/);
});

test("setSessionGroup 支持 actor=ai（AI 调用不闪 user 提示、留痕记 ai）", () => {
    // phase5 C3：执行体拆到 session/ai-session-groups.js，面板留薄别名——切片改读新模块
    const groups = read('../../src/ai/session/ai-session-groups.ts');
    const fn = sliceFunction(groups, 'function setSessionGroup(target: AISessionGroupSession | null, presetValue?: string | null, actor?: string): void {', '\n    function ');
    assert.match(fn, /const who = actor === 'ai' \? 'ai' : 'user';/);
    assert.match(fn, /\{actor: who, source: who\}/);
    assert.match(fn, /if \(who === 'user'\) deps\.flash\(/);
    // 面板侧只留别名转发（别把执行体写回去）
    assert.match(panel, /const setSessionGroup = \(\.\.\.args\) => groupsMod\.setSessionGroup\(\.\.\.args\);/);
});

test('ai_set_session_group bundle 分发，透传 id/group/callerSessionId', () => {
    const body = sliceFunction(sessionActions, 'ai_set_session_group: async (p, actx) => {', '\n        ai_');
    assert.match(body, /bridgeSetSessionGroup\(p\.id, p\.group, actx\.callerSessionId\)/);
    assert.match(body, /return \{updated:/);
    // APP_ACTIONS 已登记（清单已迁 app-action-context.ts；三方一致由 ai-app-actions.test.mjs 强制）
    assert.ok(appActionCtx.includes("'ai_set_session_group'"), 'APP_ACTIONS 缺 ai_set_session_group');
});

test('技能表声明 ai_set_session_group（不传 id 改自己、空串移出）', () => {
    const line = constants.split('\n').find((l) => l.includes("name: 'ai_set_session_group'"));
    assert.ok(line, '找不到技能表 ai_set_session_group 行');
    assert.match(line, /group,id\?/);
    assert.match(line, /改的是调用者自己所在的会话/);
    assert.match(line, /空串 = 移出分组/);
});

test('get_ai 返回 session.group / callerSession / sessionGroups', () => {
    // B23（2026-12-04）：getState 的完整投影已搬进 ai/session/ai-session-queries.ts，
    // 行为断言在同目录 ai-session-queries.test.mjs（真跑一遍，含 caller 与 viewing 分离、
    // 配置只出白名单字段）。这里只钉「宿主只转发」+「字段仍在模块里」。
    assert.match(panel, /bridgeGetState: \(callerSessionId\) => sessionQueries\.getState\(callerSessionId\)/,
        '宿主必须把 get_state 转发给查询模块，不许把实现写回主文件');
    const queries = read('../../src/ai/session/ai-session-queries.ts');
    const fn = sliceFunction(queries, 'function getState(callerSessionId?: any) {', '\n    return {listSessions');
    assert.match(fn, /sessionGroups/);
    assert.match(fn, /callerSession: callerSession \? \{/);
    // callerSession 块含分组与权限档
    assert.match(fn, /callerSession\.group \|\| ''/);
    assert.match(fn, /deps\.view\.scopeOf\(callerSession\)/);
    // session 块（面板当前会话）也带 group
    assert.match(fn, /group: session\.group \|\| '',\n\s*messages:/);
    // bridgeListSessions（get_state 用）也带 group —— 2026-12-03 实现搬进
    // ai/session/ai-session-queries.ts，行为断言在同名行为测试里；这里只钉接线。
    assert.match(queries, /group: s\.group \|\| '',/, '全量列表字段仍是契约（编排页 / 窗口列表读它）');
    const forward = sliceFunction(panel, 'bridgeListSessions: (callerSessionId) => sessionQueries.listSessions(callerSessionId)', '\n        // get_state 专用');
    assert.ok(forward.length > 0, '宿主必须转发到 sessionQueries.listSessions');
});

test('session_list 输出带分组（有分组才显示）', () => {
    assert.match(notices, /session\.group \? ' · 分组：' \+ session\.group : ''/);
});

test('get_state 用精简会话列表 + 工作区列表，不再下发全量会话表', () => {
    const state = sliceFunction(appRead, 'get_state: (p, ctx) => {', '\n        get_settings: (p) => {');
    // sessions 走精简 bridge，不再调用全量 bridgeListSessions
    assert.match(state, /bridgeListSessionsBrief\(callerSessionId\)/);
    assert.doesNotMatch(state, /bridgeListSessions\(callerSessionId\)/);
    // 工作区聚合列表
    assert.match(state, /workspaces: aiPanel && aiPanel\.bridgeListWorkspaces \? aiPanel\.bridgeListWorkspaces\(\) : \[\]/);
    // 技能表同步：声明身份 2 + 运行中 20 的语义与「按 id 找走 session_list / get_ai」的指引
    const line = constants.split('\n').find((l) => l.includes("name: 'get_state'"));
    assert.ok(line, '找不到技能表 get_state 行');
    assert.match(line, /身份会话/);
    assert.match(line, /运行中会话/);
    assert.match(line, /aiPanel\.workspaces/);
    assert.match(line, /session_list \/ get_ai/);
});

// bridgeListSessionsBrief / bridgeListWorkspaces 的实现 2026-12-03 搬进
// ai/session/ai-session-queries.ts：容量与去重的**行为**断言搬到
// test/ai/session/ai-session-queries.test.mjs（真跑一遍，比源码切片强），
// 这里只留「宿主确实转发过去、没把逻辑写回主文件」的接线断言。
test('两个精简查询已搬进 session-queries 模块，宿主只转发', () => {
    const queries = read('../../src/ai/session/ai-session-queries.ts');
    // 身份会话必含 + 上限常量（真实行为在模块行为测试里跑）
    assert.match(queries, /for \(const id of \[caller, activeId\]\)/);
    assert.match(queries, /AI_BRIEF_RUNNING_LIMIT = 20/, '运行中上限 20');
    assert.match(queries, /AI_BRIEF_TOTAL_LIMIT = 22/, '合计上限 22');
    assert.match(queries, /AI_WORKSPACES_LIMIT = 8/, '工作区上限 8');
    // 宿主侧只转发，不许把实现写回来
    assert.match(panel, /bridgeListSessionsBrief: \(callerSessionId\) => sessionQueries\.listSessionsBrief\(callerSessionId\)/);
    assert.match(panel, /bridgeListWorkspaces: \(\) => sessionQueries\.listWorkspaces\(\)/);
    assert.doesNotMatch(panel, /running\.length >= 20/, '精简列表实现不许回填主文件');
});
