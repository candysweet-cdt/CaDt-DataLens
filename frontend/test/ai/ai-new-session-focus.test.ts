// ai-new-session-focus.test.ts —— app_control 的 ai_new_session 动作「后台新建 / focus 抢占」合同，
// 以及 scope / model / group 三个可选参数的接线（继承、越宽报错、分组归一）。
//
// **架构评估提交 2 改造**：`bridgeNewSession` 的实现搬进了
// `session/ai-session-create-command.ts`，于是这个文件按两层重新分工：
// · **行为**（focus 支路做什么、后台支路不做什么、越宽报错、继承、归一）由
// `test/ai/session/ai-session-create-command.test.ts` 的 17 例真跑断言；
// · **接线**（技能表 / main.js 分发 / bundle 透传 / createSessionData 的覆盖语义 /
// 宿主一行转发且没把实现写回来）继续留在这里做源码断言。
// 判据与前几批一致：问「这条断言在实现搬走后还红不红」——不红却重要的留下，红的搬去行为测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypes} from '../_helpers/source-normalize.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const panel = stripTypes(read('../../src/ai/ai-panel.ts'));
const main = read('../../src/main.ts');
const constants = read('../../src/ai/core/app-action-catalog.ts');
// ai_new_session 执行体已迁 ai/session/ai-session-app-actions.js（tool-action-registry P3 批2）
const sessionActions = read('../../src/ai/session/ai-session-app-actions.ts');
// 新建会话的实现（提交 2 迁出）
const commands = read('../../src/ai/session/ai-session-create-command.ts');

function sliceFunction(source, marker, nextMarker = '\n        bridge') {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, '找不到函数：' + marker);
    const end = source.indexOf(nextMarker, start + marker.length);
    return source.slice(start, end < 0 ? undefined : end);
}

test('宿主只剩一行转发，实现不许回填主文件', () => {
    const forward = sliceFunction(panel, 'bridgeNewSession: (opts2) => createCommand.createSession(opts2)', '\n        bridgeSwitchSession');
    assert.ok(forward.length > 0, '宿主必须转发到 createCommand.createSession');
    assert.doesNotMatch(panel, /if \(focus\) \{\n\s+open\(true\);/, 'focus 支路不许回填主文件');
    assert.doesNotMatch(panel, /const focus = !!\(opts2 && opts2\.focus\);/, '参数解析也不许回填');
});

test('focus 支路：抢占面板三件套 + 如实带出 sent', () => {
    // 行为由 ai-session-create-command.test.ts 覆盖；这里钉「模块确实按这个顺序调」
    const focusBranch = commands.slice(commands.indexOf('if (focus) {'), commands.indexOf('// 后台路径'));
    assert.match(focusBranch, /deps\.openPanel\(\);/);
    assert.match(focusBranch, /deps\.newSession\(\);/);
    // 第二参是跨会话来源标记（渲染层据此在气泡上方画「由 X 从另一个会话发送」）
    assert.match(focusBranch, /deps\.sendFromComposer\(message, cross \? \{crossSession: cross\} : undefined\)/);
    // 抢占路径也如实带出发送结果（sent），不能误报「已发送」
    assert.match(focusBranch,
        /const sent = message\s*\?\s*!!\(await deps\.sendFromComposer\(message, cross \? \{crossSession: cross\} : undefined\)\)\s*:\s*null;/);
    assert.match(focusBranch, /id: session\.id, title: session\.title, sent,/);
    // 来源标记与目标会话同一个时不给（复用调用方自己的空会话 = 自己发给自己）
    assert.match(commands, /function crossSourceOf\(target: SessionLike, baseSession: SessionLike \| null\)[\s\S]{0,400}String\(target\.id \|\| ''\) === fromId\) return null;/);
});

test('后台支路：不碰抢占三件套，经统一入口建会话 + 注册表 + 起轮', () => {
    const bg = commands.slice(commands.indexOf('// 后台路径'));
    assert.doesNotMatch(bg, /deps\.openPanel/);
    assert.doesNotMatch(bg, /deps\.newSession/);
    assert.doesNotMatch(bg, /deps\.sendFromComposer/);
    // 建会话走统一入口（多工作区下补视图根，见 ai-session-root-binding.test.ts）
    assert.match(bg, /deps\.createSession\(title \|\| undefined, \{/);
    // 加进列表走会话注册表（P：sessions.push 收口到 createSessionRegistry.add）
    assert.match(bg, /deps\.registerSession\(session\);/);
    assert.match(bg, /deps\.persist\(\);/);
    assert.match(bg, /deps\.startTurn\(session, message, cross \? \{crossSession: cross\} : undefined\)/);
});

test('后台继承调用方会话：省略 scope/model 走继承，callerSessionId 命中优先', () => {
    // 基准是「调用方自己的会话」：callerSessionId 命中优先，回退面板当前会话
    assert.match(commands, /const baseSession = \(callerId \? deps\.sessionById\(callerId\) : null\) \|\| deps\.currentSession\(\);/);
    assert.match(commands, /const baseScope = deps\.scopeOf\(baseSession\) \|\| 'read';/);
    // 省略 scope = 继承调用方档位（resolvedScope 初值 = baseScope）
    assert.match(commands, /let resolvedScope = baseScope;/);
    // 调用方在后台时，省略 model 从 baseSession 取（不读 currentSession——那是别人的会话）
    assert.match(commands, /else if \(baseSession && baseSession !== deps\.currentSession\(\)\)/);
});

test('scope 越宽报错：只许继承或更严（SCOPE_RANK 单向）', () => {
    assert.match(commands, /const SCOPE_RANK: Record<string, number> = \{full: 0, auto: 1, edit: 2, read: 3\};/);
    assert.match(commands, /if \(!AI_SCOPES\.includes\(wanted\)\)/);
    assert.match(commands, /\(SCOPE_RANK\[wanted\] \|\| 0\) < \(SCOPE_RANK\[baseScope\] \|\| 0\)/);
    assert.match(commands, /新会话不能更宽（只能继承或更严）/);
});

test('model 走子代理自选模型白名单，group 走 resolveSessionGroupName 归一', () => {
    assert.match(commands, /resolvedModel = deps\.pickModel\(opts\.model\);/);
    assert.match(commands, /deps\.resolveGroupName\(opts\.group, existingGroups\)/);
});

test('focus 复用空会话：scope 无条件应用 resolvedScope（杜绝继承更宽档提权）', () => {
    const focusBranch = commands.slice(commands.indexOf('if (focus) {'), commands.indexOf('// 后台路径'));
    assert.match(focusBranch, /deps\.writeTitle\(session, title\.slice\(0, CREATE_TITLE_MAX\)\);/);
    // scope 无条件应用（省略时 resolvedScope=调用方档位），不能让复用会话保留更宽档位
    assert.match(focusBranch, /const appliedScope = resolvedScope \|\| 'read';/);
    assert.match(focusBranch, /const scopeChanged = deps\.scopeOf\(session\) !== appliedScope;/);
    assert.match(focusBranch, /if \(scopeChanged\) deps\.writeScope\(session, appliedScope\);/,
        '改档必须经唯一写口（B37）：直接赋值会绕过通知与校验');
    // model 有 resolvedModel（显式或调用方在后台）时无条件 pin
    assert.match(focusBranch, /if \(resolvedModel\) deps\.pinModel\(session, resolvedModel\.account, resolvedModel\.entry\);/);
    // group 省略表示不改（复用空会话可能用户已归类）
    assert.match(focusBranch, /if \(hasGroup\) session\.group = resolvedGroup;/);
});

test('createSessionData 接受 scope/model/group 覆盖，省略仍走继承', () => {
    // B40：数据构造搬进 session/ai-session-new-data.ts（主文件只剩一行转发）
    const newData = read('../../src/ai/session/ai-session-new-data.ts');
    const create = sliceFunction(newData, 'function build(', '\n    function ');
    assert.match(create, /const modelTarget = sessionOpts && sessionOpts\.model;/);
    assert.match(create, /const scopeOverride = sessionOpts && sessionOpts\.scope;/);
    assert.match(create, /const inherited = inheritModelRef\(\);/);
    // 宿主只留一行转发，不许把实现写回来（写回来就会出现两份形状）
    assert.match(panel, /function createSessionData\(title, sessionOpts\) \{\n        return sessionNewData\.build\(title, sessionOpts\);/);
    assert.match(create, /profileId: modelTarget \? /);
    assert.match(create, /const chat = !!\(sessionOpts && sessionOpts\.mode === 'chat'\);/);
    assert.match(create, /scope: chat\s*\? \(AI_SCOPES\.includes\(scopeOverride\)[\s\S]*?: noWorkspace \? 'read'/, '聊天会话取默认档，旧沙盒固定只读');
    assert.match(create, /group: normalizeSessionGroup\(groupOverride\),/);
});

test('ai_new_session bundle 透传全部新参数，note 带生效档位/模型/分组', () => {
    const start = sessionActions.indexOf('ai_new_session: async (p, actx) => {');
    assert.notEqual(start, -1);
    const body = sessionActions.slice(start, sessionActions.indexOf('ai_set_session_group: async', start));
    assert.match(body, /const focus = p\.focus === true;/);
    assert.match(body, /scope: p\.scope, model: p\.model, group: p\.group,/);
    // 调用者会话 id 经 actx 透传（runAppAction bundle 契约），语义与原 case 一致
    assert.match(body, /callerSessionId: actx\.callerSessionId,/);
    assert.match(body, /focus \? '并已切到该会话' : '（后台运行，面板当前会话未变）'/);
    assert.match(body, /'权限：' \+ session\.scope/);
    assert.match(body, /'分组：' \+ session\.group/);
    // note 按 sent 如实生成：发送失败时不说「已发送」
    assert.match(body, /else if \(session && session\.sent === false\) sendPart = '会话已建但消息发送失败（见面板错误提示）'/);
});

test('技能表声明全部参数与继承/更严语义', () => {
    const line = constants.split('\n').find((l) => l.includes("name: 'ai_new_session'"));
    assert.ok(line, '找不到技能表 ai_new_session 行');
    assert.match(line, /focus\?/);
    assert.match(line, /默认后台创建/);
    assert.match(line, /focus=true 才抢占面板/);
    assert.match(line, /scope\?/);
    assert.match(line, /只能继承或向下/);
    assert.match(line, /model\?/);
    assert.match(line, /子代理模型/);
    assert.match(line, /contextWindow\?/);
    assert.match(line, /created\.contextWindow/);
    assert.match(line, /reasoning\?/);
    assert.match(line, /group\?/);
    assert.match(line, /归一/);
});
