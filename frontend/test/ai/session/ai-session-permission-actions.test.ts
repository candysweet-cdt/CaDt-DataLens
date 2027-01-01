// ai-session-permission-actions.test.ts —— 权限 / 计划 / 桌面控制「动作半」的行为（B39）。
//
// 这些分支原先只能在面板里靠源码切片断言「写了哪几行」：开桌面控制的二次确认、可用性
// 三态、关闭不弹框、后台会话只落盘不刷前台、生成中拒绝切计划、提示每档只弹一次。
// 搬进 session/ai-session-permission-actions.ts 后可以在这里用假对话框跑真分支。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAISessionPermissionActions} from '../../../src/ai/session/ai-session-permission-actions.ts';
import {createAIDesktopOpsView} from '../../../src/ai/desktop/ai-desktop-ops-view.ts';

function fakeNode(tag, className, text) {
    return {
        tag,
        className,
        text,
        children: [],
        innerHTML: '',
        append(...items) { this.children.push(...items); },
        appendChild(item) { this.children.push(item); },
    };
}

function makeEnv(overrides = {}) {
    const calls = {
        flash: [], note: [], sendState: 0, renderMessages: [], renderQueue: 0,
        focusInput: 0, submit: [], syncStreamView: 0, refreshScope: 0, syncDesktop: 0,
        persist: 0, broadcast: [], setScope: [], setPlanMode: [], setVisualMode: [], exit: [], restart: 0,
        refreshAvailability: 0, dialogs: [], closed: 0, decorated: [],
    };
    // sessions 是被测逻辑就地改写的事实袋（desktopEnabled / root 等字段由动作分支补写），
    // 字面量推断出的形状不够用，故整体按 any
    const sessions: any = {viewed: {id: 's1', scope: 'read', planMode: false}, byId: null};
    // state 同理：availability 等字段在各用例里换成不同 kind 的形状
    const state: any = {
        stream: null,
        busy: false,
        availability: {kind: 'ready'},
        installedCount: 1,
        exitResult: {wasActive: false},
        restartAvailable: true,
    };

    const deps = {
        sessions: {
            current: () => sessions.viewed,
            byId: (id) => (sessions.byId && sessions.byId.id === id ? sessions.byId : sessions.viewed),
            scopeRoot: (session) => (session.root === undefined ? '/work' : session.root),
            isBusy: () => state.busy,
        },
        permission: {
            setScope: (session, scope, origin) => { calls.setScope.push({session, scope, origin}); session.scope = scope; return true; },
            setPlanMode: (session, on, origin) => { calls.setPlanMode.push({session, on, origin}); session.planMode = on; return true; },
            setVisualMode: (session, mode, origin) => { calls.setVisualMode.push({session, mode, origin}); session.visualMode = mode; return true; },
        },
        desktop: {
            enabledOn: (session) => session.desktopEnabled === true,
            installedCount: () => state.installedCount,
            availability: () => state.availability,
            refreshAvailability: async () => { calls.refreshAvailability += 1; return state.availability; },
            exit: (session) => { calls.exit.push(session.id); return state.exitResult; },
            restartServer: () => { if (!state.restartAvailable) return null; calls.restart += 1; return Promise.resolve(); },
        },
        view: {
            refreshScope: () => { calls.refreshScope += 1; },
            syncDesktop: () => { calls.syncDesktop += 1; },
        },
        dialog: {
            node: fakeNode,
            button: (label, className, onClick) => ({label, className, onClick}),
            open: (title, nodes, buttons, options) => { calls.dialogs.push({title, nodes, buttons, options}); },
            close: () => { calls.closed += 1; },
            decorate: (title) => { calls.decorated.push(title); },
            icon: (name) => '<svg data-icon="' + name + '"></svg>',
        },
        ui: {
            flash: (text, isError) => { calls.flash.push({text, isError: !!isError}); },
            note: (text, isError) => { calls.note.push({text, isError: !!isError}); },
            sendState: () => { calls.sendState += 1; },
            renderMessages: (keepScroll) => { calls.renderMessages.push(!!keepScroll); },
            renderMessageQueue: () => { calls.renderQueue += 1; },
            streaming: () => state.stream,
            syncStreamView: () => { calls.syncStreamView += 1; },
            focusInput: () => { calls.focusInput += 1; },
            submit: (text) => { calls.submit.push(text); return Promise.resolve(); },
        },
        persist: {sessions: () => { calls.persist += 1; }},
        broadcast: {desktopState: (session) => { calls.broadcast.push({id: session.id, enabled: session.desktopEnabled}); }},
    };
    Object.assign(deps, overrides);

    // deps 是几十个端口的完整宿主形状，桩只给被测分支用到的几条，故整体按 any
    return {actions: createAISessionPermissionActions(deps as any), calls, sessions, state};
}

test('开启桌面控制：无可用性数据且未安装 → 提示安装并刷新可用性，不写状态', async () => {
    const {actions, calls, sessions, state} = makeEnv();
    state.availability = null;
    state.installedCount = 0;
    const ok = actions.setDesktopControlEnabled(sessions.viewed, true);
    assert.equal(ok, false);
    assert.equal(sessions.viewed.desktopEnabled, undefined);
    assert.match(calls.flash[0].text, /尚未安装/);
    assert.equal(calls.flash[0].isError, true);
    assert.equal(calls.refreshAvailability, 1, '顺手刷新，下次点击看到最新状态');
    assert.equal(calls.dialogs.length, 0);
});

test('开启桌面控制：装了但没连上 → 按真因给短句，不退化成「尚未安装」', () => {
    const {actions, calls, sessions, state} = makeEnv();
    state.availability = {kind: 'failed', message: 'server 启动失败'};
    const ok = actions.setDesktopControlEnabled(sessions.viewed, true);
    assert.equal(ok, false);
    assert.equal(calls.flash[0].isError, true);
    assert.equal(/尚未安装/.test(calls.flash[0].text), false);
    assert.equal(calls.refreshAvailability, 1);
});

test('开启桌面控制：可用时先弹二次确认，确认后才写状态并广播', () => {
    const {actions, calls, sessions} = makeEnv();
    const ok = actions.setDesktopControlEnabled(sessions.viewed, true);
    assert.equal(ok, true);
    assert.equal(sessions.viewed.desktopEnabled, undefined, '确认前不许提前写');
    assert.equal(calls.dialogs.length, 1);
    assert.equal(calls.dialogs[0].title, '允许 AI 控制你的电脑？');
    assert.equal(calls.dialogs[0].buttons.length, 2, '取消 + 确认');
    assert.equal(calls.decorated[0], '允许 AI 控制你的电脑？', '权限框外观要同步');
    // 点「确认」：先关框再执行
    calls.dialogs[0].buttons[1].onClick();
    assert.equal(calls.closed, 1);
    assert.equal(sessions.viewed.desktopEnabled, true);
    assert.equal(calls.persist, 1);
    assert.deepEqual(calls.broadcast, [{id: 's1', enabled: true}]);
    assert.equal(calls.syncDesktop, 1);
    assert.equal(calls.refreshScope, 1);
});

test('完全权限手动开启桌面控制直接落盘并广播', () => {
    const {actions, calls, sessions} = makeEnv();
    sessions.viewed.scope = 'full';
    assert.equal(actions.setDesktopControlEnabled(sessions.viewed, true), true);
    assert.equal(calls.dialogs.length, 0);
    assert.equal(sessions.viewed.desktopEnabled, true);
    assert.equal(calls.persist, 1);
    assert.deepEqual(calls.broadcast, [{id: 's1', enabled: true}]);
});

test('开启桌面控制：skipConfirm 直接写（内部恢复 / 测试路径）', () => {
    const {actions, calls, sessions} = makeEnv();
    actions.setDesktopControlEnabled(sessions.viewed, true, {skipConfirm: true});
    assert.equal(calls.dialogs.length, 0);
    assert.equal(sessions.viewed.desktopEnabled, true);
});

test('开启桌面控制：已启用时直接返回 true，不重复写也不弹框', () => {
    const {actions, calls, sessions} = makeEnv();
    sessions.viewed.desktopEnabled = true;
    assert.equal(actions.setDesktopControlEnabled(sessions.viewed, true), true);
    assert.equal(calls.persist, 0);
    assert.equal(calls.dialogs.length, 0);
});

test('关闭桌面控制：不弹框，退出控制模式 + 重启 server + 落盘 + 广播', () => {
    const {actions, calls, sessions, state} = makeEnv();
    sessions.viewed.desktopEnabled = true;
    state.exitResult = {wasActive: true};
    assert.equal(actions.setDesktopControlEnabled(sessions.viewed, false), true);
    assert.equal(calls.dialogs.length, 0, '点关闭就是明确意图，不弹二次确认');
    assert.equal(sessions.viewed.desktopEnabled, false);
    assert.deepEqual(calls.exit, ['s1']);
    assert.equal(calls.restart, 1, '控制模式仍在时重启 server 释放键盘钩子');
    assert.equal(calls.persist, 1);
    assert.deepEqual(calls.broadcast, [{id: 's1', enabled: false}]);
    assert.match(calls.flash[0].text, /已关闭/);
});

test('关闭桌面控制：announce=false 不提示；未启用过也不提示', () => {
    const env1 = makeEnv();
    env1.sessions.viewed.desktopEnabled = true;
    env1.actions.setDesktopControlEnabled(env1.sessions.viewed, false, {announce: false});
    assert.equal(env1.calls.flash.length, 0);

    const env2 = makeEnv();
    env2.actions.setDesktopControlEnabled(env2.sessions.viewed, false);
    assert.equal(env2.calls.flash.length, 0, '本来就没开，不该说「已关闭」');
});

test('关闭桌面控制：未在控制模式时不重启 server（没有钩子可释放）', () => {
    const {actions, calls, sessions} = makeEnv();
    sessions.viewed.desktopEnabled = true;
    actions.setDesktopControlEnabled(sessions.viewed, false);
    assert.equal(calls.exit.length, 1);
    assert.equal(calls.restart, 0);
});

test('桌面控制写的是内存里的真身：传进来的副本不会被改', () => {
    const {actions, calls, sessions} = makeEnv();
    const live = {id: 's1', desktopEnabled: false};
    sessions.byId = live;
    const copy = {id: 's1', desktopEnabled: false};
    actions.setDesktopControlEnabled(copy, true, {skipConfirm: true});
    assert.equal(live.desktopEnabled, true, '真身被改');
    assert.equal(copy.desktopEnabled, false, '副本不动');
    assert.deepEqual(calls.broadcast, [{id: 's1', enabled: true}]);
});

test('桌面标签页退出立即释放对应宿主，收到确认后再提示', async () => {
    const buttons: any[] = [];
    const fake = () => {
        const node: any = {dataset:{}, append(){}, addEventListener(_event, handler){this.click=handler;}};
        buttons.push(node);
        return node;
    };
    const globals = globalThis as any;
    const {document, window} = globals;
    globals.document = {createElement: fake};
    globals.window = {setInterval:()=>1,clearInterval(){}};
    try {
        const notices: string[] = [], released: string[] = [];
        let active = true;
        let confirm!: () => void;
        const pending = new Promise<void>(resolve=>{confirm=resolve;});
        const {actions} = makeEnv({desktop:{
            exit:()=>{active=false;return {wasActive:true};},
            restartServer:(id:string)=>{released.push(id);return pending;},
        }});
        const view = createAIDesktopOpsView({
            desktop:{activeOn:()=>active,enabledOn:()=>true,release:actions.releaseDesktopControl},
            sessionById:id=>({id}),currentSession:()=>({id:'other'}),
            applyEnabled:()=>false,flash:text=>notices.push(text),copyText(){},openTab(){},refreshChips(){},
        });
        view.mount({isConnected:true,replaceChildren(){},append(){}} as any,{sessionId:'owner'});
        const clicked = buttons.find(b=>b.textContent==='退出控制模式').click();
        assert.deepEqual(released,['owner']);
        assert.equal(active,false);
        assert.deepEqual(notices,[]);
        confirm();
        await clicked;
        assert.deepEqual(notices,['已退出控制模式']);
    } finally {
        globals.document=document;
        globals.window=window;
    }
});

test('宿主退出失败可见，调用者收到失败回执', async () => {
    const {actions,calls}=makeEnv({desktop:{exit:()=>({wasActive:true}),restartServer:async()=>{throw new Error('busy');}}});
    assert.equal(await actions.releaseDesktopControl({id:'a'}).released,false);
    assert.match(calls.flash[0].text,/重启执行器/);
});

test('Go 释放使用本次控制标识而非持久会话 ID', async () => {
    const owners: string[] = [];
    const {actions} = makeEnv({desktop:{exit:()=>({wasActive:true,owner:'go:abc'}), restartServer:async id=>owners.push(id)}});
    await actions.releaseDesktopControl({id:'a'}).released;
    assert.deepEqual(owners,['go:abc']);
});

test('releaseDesktopControl：后端不可重启时静默跳过（server 已停本就没钩子）', () => {
    const {actions, calls, state} = makeEnv();
    state.exitResult = {wasActive: true};
    state.restartAvailable = false;
    assert.doesNotThrow(() => actions.releaseDesktopControl({id: 's1'}));
    assert.equal(calls.restart, 0);
});

test('切换桌面控制：按当前会话的启用态反转', () => {
    const {actions, calls, sessions} = makeEnv();
    actions.toggleDesktopControlForCurrent();
    assert.equal(calls.dialogs.length, 1, '从关到开要确认');
    sessions.viewed.desktopEnabled = true;
    actions.toggleDesktopControlForCurrent();
    assert.equal(sessions.viewed.desktopEnabled, false, '从开到关直接生效');
});

test('切完全权限：已经是 full 就不再弹框', () => {
    const {actions, calls, sessions} = makeEnv();
    sessions.viewed.scope = 'full';
    actions.setScope('full');
    assert.equal(calls.dialogs.length, 0);
    assert.equal(calls.setScope.length, 0);
});

test('切完全权限：非 full 先弹确认，确认后才写', () => {
    const {actions, calls, sessions} = makeEnv();
    actions.setScope('full');
    assert.equal(calls.dialogs.length, 1);
    assert.equal(calls.setScope.length, 0, '确认前不写');
    calls.dialogs[0].buttons[1].onClick();
    assert.equal(sessions.viewed.scope, 'full');
    assert.equal(calls.setScope[0].origin, 'panel');
});

test('切档：非法档位忽略，不弹框不写', () => {
    const {actions, calls} = makeEnv();
    actions.setScope('root');
    assert.equal(calls.setScope.length, 0);
    assert.equal(calls.dialogs.length, 0);
});

test('切档：每档提示只弹一次（按会话 + 档位记）', () => {
    const {actions, calls, sessions} = makeEnv();
    actions.setScope('edit');
    actions.setScope('edit');
    assert.equal(calls.flash.filter((item) => /每次询问/.test(item.text)).length, 1, '重复切同档不重复提示');
    // 另一条会话第一次切还是提示
    const other = {id: 's2', scope: 'read', root: '/work'};
    sessions.viewed = other;
    actions.setScope('edit');
    assert.equal(calls.flash.filter((item) => /每次询问/.test(item.text)).length, 2);
});

test('切档：没有工作区范围时给错误提示（full 除外）', () => {
    const {actions, calls, sessions} = makeEnv();
    sessions.viewed.root = '';
    actions.setScope('edit');
    assert.equal(calls.note.length, 1);
    assert.equal(calls.note[0].isError, true);

    const env2 = makeEnv();
    env2.sessions.viewed.root = '';
    env2.actions.setScope('full');
    env2.calls.dialogs[0].buttons[1].onClick();
    assert.equal(env2.calls.note.length, 0, '完全权限可以访问工作区外，不提示没范围');
});

test('计划模式：后台会话只落盘，不刷前台 UI', () => {
    const {actions, calls} = makeEnv();
    const bg = {id: 'bg', planMode: false};
    assert.equal(actions.setPlanMode(true, undefined, undefined, bg), true);
    assert.equal(bg.planMode, true);
    assert.equal(calls.syncStreamView, 0, '后台会话不该动前台镜像流');
    assert.equal(calls.refreshScope, 0);
    assert.equal(calls.sendState, 0);
    assert.equal(calls.flash.length, 0, '后台改状态不打扰用户');
});

test('计划模式：生成中拒绝切换并提示，force 可越过', () => {
    const {actions, calls, sessions, state} = makeEnv();
    state.busy = true;
    assert.equal(actions.setPlanMode(true), false);
    assert.equal(sessions.viewed.planMode, false);
    assert.match(calls.flash[0].text, /生成中/);
    assert.equal(calls.flash[0].isError, true);

    assert.equal(actions.setPlanMode(true, false, true), true);
    assert.equal(sessions.viewed.planMode, true);
});

test('计划模式：前台切换要刷新胶囊 / 发送态 / 消息区与队列', () => {
    const {actions, calls, sessions} = makeEnv();
    actions.setPlanMode(true);
    assert.equal(calls.syncStreamView, 1);
    assert.equal(calls.refreshScope, 1);
    assert.equal(calls.sendState, 1);
    assert.deepEqual(calls.renderMessages, [true], '保留滚动位置');
    assert.equal(calls.renderQueue, 1);
    assert.match(calls.flash[0].text, /已开启计划模式/);
    assert.equal(sessions.viewed.planMode, true);
});

test('计划模式：正在流式时不动消息区（避免打断渲染）', () => {
    const {actions, calls, state} = makeEnv();
    state.stream = {id: 'x'};
    actions.setPlanMode(true);
    assert.deepEqual(calls.renderMessages, []);
    assert.equal(calls.refreshScope, 1, '胶囊仍要刷');
});

test('togglePlanMode：反转并聚焦输入框', () => {
    const {actions, calls, sessions} = makeEnv();
    actions.togglePlanMode();
    assert.equal(sessions.viewed.planMode, true);
    assert.equal(calls.focusInput, 1);
});

test('handlePlanCommand：off / 关闭 直接关，带文案则开计划模式并提交', () => {
    const env1 = makeEnv();
    env1.sessions.viewed.planMode = true;
    env1.actions.handlePlanCommand('off');
    assert.equal(env1.sessions.viewed.planMode, false);
    assert.equal(env1.calls.submit.length, 0);

    const env2 = makeEnv();
    env2.actions.handlePlanCommand('');
    assert.equal(env2.sessions.viewed.planMode, true);
    assert.equal(env2.calls.submit.length, 0, '空参数只开模式');

    const env3 = makeEnv();
    env3.actions.handlePlanCommand('重构登录');
    assert.equal(env3.sessions.viewed.planMode, true);
    assert.deepEqual(env3.calls.submit, ['重构登录']);
});

test('handlePlanCommand：生成中被拒时不提交文案', () => {
    const {actions, calls, state} = makeEnv();
    state.busy = true;
    actions.handlePlanCommand('重构登录');
    assert.equal(calls.submit.length, 0, '模式没开成，别把文案发出去');
});

test('完全权限确认框：title / intro / note 可覆盖，top 透传', () => {
    const {actions, calls} = makeEnv();
    actions.confirmFullPermission(() => {}, {title: '新会话默认权限', intro: '自定义说明', note: '自定义备注', top: true});
    const dialog = calls.dialogs[0];
    assert.equal(dialog.title, '新会话默认权限');
    assert.deepEqual(dialog.options, {top: true});
    const texts = dialog.nodes.map((node) => node.text || node.children.map((child) => child.text).join(''));
    assert.ok(texts.some((text) => text === '自定义说明'));
    assert.ok(texts.some((text) => text === '自定义备注'));
    assert.equal(calls.decorated[0], '新会话默认权限');
});

test('桌面控制确认框：三行能力说明都带图标', () => {
    const {actions, calls} = makeEnv();
    actions.confirmDesktopControl(() => {});
    const list = calls.dialogs[0].nodes[1];
    assert.equal(list.children.length, 3);
    for (const row of list.children) {
        const icon = row.children[0];
        assert.match(icon.innerHTML, /^<svg data-icon="/);
        assert.equal(row.children[1].children.length, 2, '每行有标题 + 说明');
    }
});

test('开启桌面控制：announce=false 不弹用户提示（工具通道自己向模型交代结果）', () => {
    const quiet = makeEnv();
    quiet.actions.setDesktopControlEnabled(quiet.sessions.viewed, true, {skipConfirm: true, announce: false});
    assert.equal(quiet.sessions.viewed.desktopEnabled, true);
    assert.equal(quiet.calls.flash.length, 0, '工具通道不该再弹「已为本会话启用…」');

    const loud = makeEnv();
    loud.actions.setDesktopControlEnabled(loud.sessions.viewed, true, {skipConfirm: true});
    assert.match(loud.calls.flash[0].text, /已为本会话启用桌面控制/);
});

test('配图档位：只改当前查看的聊天会话，写内存里的真身并刷新提示、重画；生成中拒绝；非聊天会话不动作', () => {
    const env = makeEnv();
    const other = makeEnv();
    const tab = {...other.sessions.viewed,id:'tab',mode:'chat'};
    other.sessions.byId=tab;
    assert.equal(other.actions.setVisualMode('off',tab),true);
    assert.equal(other.calls.setVisualMode[0].session,tab);
    assert.equal(other.calls.refreshScope,0);
    assert.deepEqual(other.calls.renderMessages,[]);
    // currentSession() 可能是副本：byId 给出真身，写口必须拿到后者
    env.sessions.byId = {id: 'c1', mode: 'chat', scope: 'edit', planMode: false, visualMode: 'rich'};
    env.sessions.viewed = {...env.sessions.byId};
    assert.equal(env.actions.setVisualMode('sparse'), true);
    assert.equal(env.calls.setVisualMode.length, 1);
    assert.equal(env.calls.setVisualMode[0].session, env.sessions.byId, '写口拿到的必须是内存里的真身');
    assert.equal(env.calls.setVisualMode[0].mode, 'sparse');
    assert.equal(env.calls.setVisualMode[0].origin, 'panel');
    assert.equal(env.calls.refreshScope, 1, '输入区的「配图已禁用」提示跟着刷新');
    assert.deepEqual(env.calls.renderMessages, [true], '历史里的卡片要随档位重画（卡片 ↔ 源码）');
    assert.equal(env.calls.flash.length, 0, '正常切换不弹提示，状态在菜单的勾选上');

    // 生成中：拒绝并提示，不写（切了也要等这一轮结束才生效，只会让人以为没切上）
    const busy = makeEnv();
    busy.sessions.viewed = {id: 'c2', mode: 'chat', visualMode: 'rich'};
    busy.state.busy = true;
    assert.equal(busy.actions.setVisualMode('off'), false);
    assert.equal(busy.calls.setVisualMode.length, 0);
    assert.match(busy.calls.flash[0].text, /生成中不能切换配图/);
    assert.equal(busy.calls.flash[0].isError, true);

    // 非聊天会话：菜单不给这一项，动作侧也确定性拒绝，不弹提示
    const work = makeEnv();
    assert.equal(work.actions.setVisualMode('off'), false);
    assert.equal(work.calls.setVisualMode.length, 0);
    assert.equal(work.calls.flash.length, 0);
});
