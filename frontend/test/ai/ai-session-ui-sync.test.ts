// ai-session-ui-sync 接线守卫：当前查看会话的 chrome（消息区 / 输入区 / 发送停止按钮 /
// 提醒徽标 / 计时胶囊 / 定时任务胶囊 / 隔离 worktree 芯片 / 系统提示词估算）统一走 syncActiveSessionUI，
// 凡「当前会话可能变了」的路径都必须调它，不许手写清单。
// 背景：switchSession 有一份完整清单，newSession 不走 switchSession 又手写了一份，
// 漏了隔离芯片——从隔离区会话点「新建对话」会残留「隔离 · 开」。
// 定时胶囊同理：syncActiveSessionUI 只刷计时不刷定时，绑定 A 会话的
// 任务数在 B 会话一直挂着，用户实测「定时 1 在哪个会话都显示」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {stripTypes} from '../_helpers/source-normalize.ts';

const src = stripTypes(readFileSync(fileURLToPath(new URL('../../src/ai/ai-panel.ts', import.meta.url)), 'utf8'));
const presentation = readFileSync(new URL('../../src/ai/session/ai-session-presentation.ts', import.meta.url), 'utf8');
const activation = readFileSync(new URL('../../src/ai/session/ai-session-activation.ts', import.meta.url), 'utf8');
const factory = readFileSync(new URL('../../src/ai/compose/session-factory.ts', import.meta.url), 'utf8');
const cardSrc = readFileSync(fileURLToPath(new URL('../../src/ai/tools/ai-tool-cards.ts', import.meta.url)), 'utf8');
// AP-17d：消息分发渲染已下沉 chat/ai-message-render.ts，渲染会话透传改在该模块里断言
const messageRenderSrc = readFileSync(fileURLToPath(new URL('../../src/ai/chat/ai-message-render.ts', import.meta.url)), 'utf8');

// 前台会话切换的实现搬进 session/ai-session-navigation.ts（唯一实现）
const navSrc = readFileSync(fileURLToPath(new URL('../../src/ai/session/ai-session-navigation.ts', import.meta.url)), 'utf8');
// B39：setPlanMode 的判定与刷新次序搬进 session/ai-session-permission-actions.ts
const permissionActionsSrc = readFileSync(fileURLToPath(new URL('../../src/ai/session/ai-session-permission-actions.ts', import.meta.url)), 'utf8');

/** 取导航模块里 runSwitch 的函数体：switchTo 只取世代，提交逻辑全在这里。 */
function navBody() {
    const start = navSrc.indexOf('async function runSwitch(');
    assert.ok(start >= 0, 'ai-session-navigation.ts 缺少 async function runSwitch(');
    const next = navSrc.slice(start).search(/\n    \}/);
    return next < 0 ? navSrc.slice(start) : navSrc.slice(start, start + next);
}

// 按函数声明切片：从 `function NAME(` 到下一个同缩进（4 空格）的兄弟函数声明。
// 模块惯例：createAIPanel 体内函数声明一律 4 空格缩进，嵌套箭头函数不会命中。
function fnBody(name) {
    const marker = 'function ' + name + '(';
    const start = src.indexOf(marker);
    assert.ok(start >= 0, 'ai-panel.ts 缺少 function ' + name + '(');
    const next = src.slice(start + marker.length).search(/\n    (?:async )?function /);
    return next < 0 ? src.slice(start) : src.slice(start, start + marker.length + next + 1);
}

/** 模块里 4 空格缩进的兄弟函数切片（与 fnBody 同口径，只是文件不同）。 */
function sliceModuleFn(text, name) {
    const marker = 'function ' + name + '(';
    const start = text.indexOf(marker);
    assert.ok(start >= 0, 'ai-session-permission-actions.ts 缺少 function ' + name + '(');
    const next = text.slice(start + marker.length).search(/\n    (?:async )?function /);
    return next < 0 ? text.slice(start) : text.slice(start, start + marker.length + next + 1);
}

// 统一入口必须覆盖全部会话级 chrome——以后给面板加新的会话级芯片时，这里的清单要同步补
test('syncActiveSessionUI：包含全部会话级 chrome 刷新', () => {
    const sync=sliceModuleFn(presentation,'syncActiveSessionUI');
    assert.match(sync,/controller\.switchSession\(id,\{refresh:\(\)=>paint\(keepScroll\)/);
    const body = sliceModuleFn(presentation, 'paint');
    assert.match(fnBody('syncActiveSessionUI'), /sessionDomain\.presentation\.syncActiveSessionUI\(keepScroll\)/);
    assert.match(src, /timers: \(\) => timerMod\.render\(\), schedules: \(\) => scheduleMod\.syncChip\(\)/);
    assert.match(src, /worktree: session => worktreeMod\.syncChip\(session\)/);
    const calls = [
        'syncStreamView()',
        'renderMessages(',
        'updateComposerState({contextUpdated: true})',
        'setStreamingUI()',
        'syncRemindersUI(',
        'chrome.timers()',
        'chrome.schedules()',
        'chrome.worktree(',
        'refreshSystemPromptEstimate(',
    ];
    for (const call of calls) {
        assert.ok(body.includes(call), 'syncActiveSessionUI 缺少 ' + call + '（新增会话级芯片要统一收进这里）');
    }
});

// 「当前会话可能变了」的路径：切会话 / 新建 / 删除兜底 / 跨窗口重载兜底 / 启动加载与 init
test('当前会话可能变化的路径一律走 syncActiveSessionUI', () => {
    for (const name of ['switchSession', 'newSession', 'deleteSession', 'refreshSessionUI', 'applyLoadedSessions', 'init']) {
        const body = name === 'switchSession' ? navBody()
            : name === 'deleteSession' ? readFileSync(new URL('../../src/ai/session/ai-session-lifecycle.ts', import.meta.url), 'utf8')
            : name === 'newSession' ? sliceModuleFn(activation, name)
            : name === 'init' ? fnBody(name) : sliceModuleFn(presentation, name);
        const call = name === 'switchSession' || name === 'deleteSession' ? 'deps.ui.syncActiveUi('
            : name === 'newSession' ? 'view.sync(' : 'syncActiveSessionUI(';
        if (name === 'newSession') {
            assert.match(factory, /sync: \(\) => presentation\.syncActiveSessionUI\(\)/);
            assert.match(fnBody('newSession'), /sessionDomain\.activation\.newSession\(\)/);
        }
        assert.ok(body.includes(call), name + ' 缺少 syncActiveSessionUI 调用');
    }
});

// switchSession 不再手写会话级清单：往里加第 N 个芯片刷新而不动统一入口，
// 其他路径就会各漏一份（本守卫的来历）
test('switchSession 不再手写会话级芯片清单', () => {
    const body = navBody();
    for (const call of ['worktreeMod.syncChip', 'timerMod.render', 'scheduleMod.syncChip', 'syncRemindersUI(']) {
        assert.ok(!body.includes(call), 'switchSession 里出现裸的 ' + call + '（应统一走 syncActiveSessionUI）');
    }
});

// 计划模式开关是会话级状态：plan_mode 工具必须按调用者会话改，不能按面板当前查看的会话。
// 来历：后台会话（子代理 / 切走后仍在跑的会话）调 plan_mode(true) 点亮了前台会话的计划开关，
// 自己反而没进计划模式，紧接着 submit_plan 报「尚未进入计划模式」。
test('plan_mode 工具按 ctx.session 切换，后台会话不刷新面板 UI', () => {
    // T4 起 plan_mode 的调用点在 tools/bundles/plan-bundle.ts；依赖倒置后端口是 deps.planMode.set
    const planBundle = readFileSync(new URL('../../src/ai/tools/bundles/plan-bundle.ts', import.meta.url), 'utf8');
    assert.ok(/deps\.planMode\.set\(\s*(?:true|enabled)[\s\S]{0,40}ctx\.session\s*\)/.test(planBundle),
        'plan_mode 工具必须把 ctx.session 作为目标会话传给 setPlanMode');
    assert.ok(/function setPlanMode\(on, announce, force, target\)/.test(src),
        'setPlanMode 必须接受目标会话参数');
    const body = sliceModuleFn(permissionActionsSrc, 'setPlanMode');
    assert.ok(body.includes('const isViewed = session === viewed'),
        'setPlanMode 要区分「目标会话」与「面板当前查看的会话」');
    // B39：判定与刷新都经端口（deps.sessions.isBusy / deps.ui.*），语义不变
    assert.ok(body.includes('deps.sessions.isBusy(session.id)'),
        '生成中判定要按目标会话的流，不能用面板镜像 stream');
    const earlyReturn = body.indexOf('if (!isViewed) return true;');
    assert.ok(earlyReturn > 0, '非当前会话改状态后必须早退，不刷面板 UI');
    for (const call of ['deps.view.refreshScope()', 'deps.ui.sendState()', 'deps.ui.renderMessages(', 'deps.ui.renderMessageQueue()']) {
        const at = body.indexOf(call);
        assert.ok(at > earlyReturn, call + ' 必须排在「非当前会话早退」之后（后台会话不许改前台 UI）');
    }
});

// 支线对话标签页复用面板的渲染函数（withRenderTarget），此时「渲染目标会话」才是消息的主人。
// 身份：卡内动作（查看计划）与助手操作按钮的「最后一条 / 该会话是否在生成」必须按它算，
// 按面板 currentSession() 算会把动作落到别的会话（计划模式串台的同一类）。
test('工具卡 / 助手操作按钮按渲染会话取 owner，不直接落 currentSession', () => {
    assert.ok(cardSrc.includes('function renderToolMessage(wrap: any, message: any, options: any, session: any)'),
        'renderToolMessage 必须接受所属会话参数');
    assert.ok(cardSrc.includes('openPlan(session || currentSession())'),
        '「查看计划」必须按卡片所属会话打开');
    assert.ok(cardSrc.includes('(options && options.session) || currentSession()'),
        '助手操作按钮的会话（最后一条 / 忙判定）必须取渲染会话');
    assert.ok(src.includes('renderToolMessage(wrap, message, options, session)'),
        'renderMessage 必须把渲染目标会话传给工具卡');
    assert.ok(messageRenderSrc.includes('Object.assign({}, options, {session})'),
        'renderMessage 必须把渲染目标会话传给 updateAssistantElement');
});

// 父/根会话都被删除时，子代理没有归宿：不许拿面板当前会话顶上（那会把结算与记录挂到
// 用户正看着的另一个对话）。parentSessionOfSub 的结果只喂 profileOf / entryOf，null 安全。
test('子代理父会话解析不再回落 currentSession', () => {
    const subSrc = readFileSync(fileURLToPath(new URL('../../src/ai/agent/ai-subagents.ts', import.meta.url)), 'utf8');
    const start = subSrc.indexOf('function parentSessionOfSub(');
    assert.ok(start >= 0, '找不到 parentSessionOfSub');
    const body = subSrc.slice(start, start + 400);
    assert.ok(!body.includes('currentSession()'), 'parentSessionOfSub 不得回落 currentSession');
    assert.ok(body.includes('|| null'), '找不到父/根会话时应返回 null');
});

test('主面板、标签和子代理通过公共生命周期切换、挂载和释放',()=>{
    const source=(file:string)=>readFileSync(new URL('../../src/'+file+'.ts',import.meta.url),'utf8');
    for(const host of [navSrc,source('bridge/views/bridge-sidechat-view'),source('ai/agent/agent-conversation')]){
        assert.match(host,/(?:createConversationLifecycle|mountConversationTab)\(/);
        assert.match(host,/\.switchSession\(/);
    }
    for(const host of [src,source('bridge/views/bridge-sidechat-view'),source('ai/agent/agent-conversation')]){
        assert.match(host,/(?:lifecycle|sessionNav\.view)\.mount\(/);
        assert.match(host,/(?:lifecycle|sessionNav\.view)\.dispose\(/);
    }
    assert.match(source('ai/chat/ai-transcript-bindings'),/bindConversationScroll\(host,deps\.scroll\)/);
    assert.match(source('core/conversation/conversation-scroll'),/bindConversationScroll\(body,/);
    assert.doesNotMatch(source('ai/compose/chat-factory'),/loadSideHistory/);
    assert.doesNotMatch(source('bridge/views/bridge-sidechat-view'),/POLL_MS|createTextarea/);
    assert.doesNotMatch(source('ai/compose/turn-factory'),/hostContainer/);
    for(const entry of [src,source('ai/chat/session-input-ports'),source('ai/agent/agent-conversation')]){
        assert.ok(entry.includes('.connectView('));
    }
    for(const entry of ['ai/chat/ai-transcript-bindings','bridge/views/bridge-sidechat-view','ai/agent/agent-conversation']){
        assert.ok(source(entry).includes('bindConversationMessages('));
    }
    assert.doesNotMatch(source('ai/chat/ai-input-stack'),/connectDraft|mirrors\./);
    assert.match(source('ai/chat/session-input-ports'),/sessionPorts\.bindDraft\(/);
});
