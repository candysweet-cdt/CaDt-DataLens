// ai-settings-menus.test.ts —— settings 域四个菜单 / 浮层构造器（B10 从 ai-panel.ts 搬出）。
//
// 搬家的失效模式不是崩溃，而是「点开菜单少一项」「浮层关不掉」「句柄泄漏」这类静默失灵，
// 所以这里既断言菜单项结构与转调目标，也断言两个浮层的收口（弹层栈注册 + 句柄 dispose）。
//
// DOM：手写最小实现（与 test/ai/chat/ai-message-actions.test.ts 同一写法，不引 jsdom）；
// overlay-stack / popover-position 用真实实现——它们是这两类失效的判定方，mock 掉就白测了。
import test from 'node:test';
import assert from 'node:assert/strict';

import {normalizeSession} from '../../../src/ai/session/ai-session-normalize.ts';
import {createAISettingsMenus} from '../../../src/ai/settings/ai-settings-menus.ts';

function fakeStyle() {
    const props = {};
    return {
        setProperty(k, v) { props[k] = v; },
        getPropertyValue(k) { return props[k] || ''; },
        removeProperty(k) { delete props[k]; },
    };
}

function fakeEl(tag = 'div') {
    const el = {
        tagName: tag,
        className: '',
        type: '',
        // innerHTML 必须模拟真实语义：赋值即**替换全部子节点**（赋空串 = 清空）。
        // 写成普通属性会让 `innerHTML = ''` 什么都不做，重渲染时子节点不断累加
        // （实测过滤后条目数 25 → 35 而不是 10）。只读 getter 的坑见
        // ai-model-list-pop-dom.test.ts：那条守卫用真 DOM，桩永远测不出只读写入。
        _html: '',
        get innerHTML() { return el._html; },
        set innerHTML(v) { el._html = String(v); el.children.length = 0; },
        disabled: false,
        checked: false,
        hidden: false,
        isConnected: true,
        value: '',
        style: fakeStyle(),
        offsetWidth: 320,
        offsetHeight: 240,
        children: [],
        attrs: {},
        listeners: {},
        removed: false,
        // textContent 模拟真实浏览器语义：直接赋过值（无子节点）返回该值；有子节点时聚合
        // 子节点文本。这样 label.textContent 能反映其内 span 的模型 ID（搜索过滤依赖它）。
        _ownText: '',
        get textContent() {
            if (this.children.length) return this.children.map((c) => c.textContent).join('');
            return this._ownText;
        },
        set textContent(v) { this._ownText = String(v); },
        setAttribute(k, v) { el.attrs[k] = v; },
        getAttribute(k) { return el.attrs[k] === undefined ? null : el.attrs[k]; },
        appendChild(child) { el.children.push(child); return child; },
        append(...nodes) { el.children.push(...nodes); },
        remove() { el.removed = true; },
        focus() {},
        addEventListener(type, fn) { (el.listeners[type] = el.listeners[type] || []).push(fn); },
        getBoundingClientRect() { return {left: 100, top: 50, right: 220, bottom: 72, width: 120, height: 22}; },
        querySelector() { return null; },
        classList: {
            list: new Set(),
            add(name) { this.list.add(name); },
            remove(name) { this.list.delete(name); },
            contains(name) { return this.list.has(name); },
        },
        get lastChild() { return el.children.length ? el.children[el.children.length - 1] : null; },
    };
    return el;
}

function withFakeDom(fn) {
    const prevDoc = globalThis.document;
    const prevWin = globalThis.window;
    const body = fakeEl('body');
    // document / window 桩只带被测代码用到的成员（createElement / createTextNode / body / 视口尺寸），
    // 补齐 lib.dom 的完整 Document / Window 与断言无关，故按 any 赋给全局。
    globalThis.document = {
        createElement: (tag) => fakeEl(tag),
        createTextNode: (text) => ({nodeValue: text, textContent: text, children: []}),
        body,
    } as any;
    globalThis.window = {innerWidth: 1280, innerHeight: 800} as any;
    try {
        return fn({body});
    } finally {
        globalThis.document = prevDoc;
        globalThis.window = prevWin;
    }
}

/** 默认环境：停靠档、只读权限、桌面控制可用、无运行中会话。over 里同键覆盖。 */
function makeEnv(over = {}) {
    const calls = {menus: [], saved: 0, rendered: 0, applied: 0, pane: 0, list: 0, status: [], newEntry: [], side: [], settings: []};
    const session = {id: 's1', scope: 'read', planMode: false, ctxLimit: 0};
    const handles = {usageEl: null, usageHandle: null, listEl: null, listHandle: null};
    const profile = {id: 'p1', name: '账号一', models: []};
    // 桩只需行为等价：getConfig 只给两个分类器开关、settings / opt / handles 等也只带被用到的键，
    // 逐个补齐 AISettingsMenusDeps 的全字段等于把测试绑死在形状上，故按 any 处理。
    const deps: any = {
        el: {permission: fakeEl('button'), moreBtn: fakeEl('button'), gitBtn: fakeEl('button'), quotaPill: fakeEl('span')},
        panel: {querySelector: () => null},
        settings: {aiAlwaysCollapse: false},
        opt: {models: fakeEl('button')},
        modelCatalog: {fill: (entry, id) => { entry.filled = id; }},
        showContextMenu: (items, x, y, opts) => calls.menus.push({items, x, y, opts}),
        currentSession: () => session,
        getConfig: () => ({autoClassifier: false, localClassifierEnabled: false}),
        view: {
            isOpen: () => true,
            renderMessages: () => { calls.rendered += 1; },
            saveSettings: () => { calls.saved += 1; },
            applyPanelSettings: () => { calls.applied += 1; },
        },
        layout: {
            mode: () => 'dock',
            floatWindow: () => false,
            setMode: (next) => calls.settings.push(next),
            toggleSide: () => calls.side.push('toggle'),
        },
        permission: {
            currentScope: () => session.scope,
            setScope: (scope) => { session.scope = scope; },
            togglePlanMode: () => {},
            isSessionBusy: () => false,
            availability: () => ({kind: 'ready'}),
            installed: () => true,
            activeOn: () => false,
            enabledOn: () => false,
            toggle: () => {},
        },
        worktree: {
            normalize: () => null,
            relPath: (name) => name,
            openChipDialog: () => {},
            createForSession: () => null,
        },
        sessionActions: {
            newSession: () => calls.side.push('new'),
            newChatSession: () => calls.side.push('newChat'),
            rename: () => {},
            remove: () => {},
            exportSession: () => {},
            diagnostics: () => {},
            notifyRunning: () => {},
        },
        cross: {
            groupHub: null,
            setPanelView: () => {},
            openSideChat: () => {},
            gitActions: () => [{id: 'status', label: '状态', icon: 'git'}],
            runGitAction: (id) => calls.side.push('git:' + id),
        },
        dialogs: {
            openSettings: (page) => calls.settings.push('open:' + page),
            prompt: () => {},
            memory: () => {},
            skills: () => {},
            openLogDir: () => {},
        },
        modelList: {
            anchor: () => deps.opt.models,
            fill: (entry, id) => { entry.filled = id; },
            save: () => { calls.saved += 1; },
            refreshPane: () => { calls.pane += 1; },
            renderList: () => { calls.list += 1; },
            status: (text, tone) => calls.status.push({text, tone}),
        },
        usage: {
            query: async () => ({at: Date.now(), items: []}),
            refreshPill: () => {},
        },
        handles: {
            getUsageEl: () => handles.usageEl,
            setUsageEl: (next) => { handles.usageEl = next; },
            getUsageHandle: () => handles.usageHandle,
            setUsageHandle: (next) => { handles.usageHandle = next; },
            getModelListEl: () => handles.listEl,
            setModelListEl: (next) => { handles.listEl = next; },
            getModelListHandle: () => handles.listHandle,
            setModelListHandle: (next) => { handles.listHandle = next; },
        },
    };
    // 覆盖：只做一层浅合并（够用，且不会把嵌套对象整段替换掉而丢键）
    for (const [key, value] of Object.entries(over)) {
        deps[key] = (value && typeof value === 'object' && !Array.isArray(value))
            ? Object.assign({}, deps[key], value)
            : value;
    }
    return {deps, calls, session, profile, handles};
}

const labelsOf = (items) => items.filter((item) => item && item.label).map((item) => item.label);

test('权限菜单：会话模式（含桌面控制下方的隐私保护）+ 四档权限 + 分隔线，档位图标/危险色/徽标齐全', () => {
    const env = makeEnv({getConfig: () => ({autoClassifier: true, localClassifierEnabled: false})});
    withFakeDom(() => {
        createAISettingsMenus(env.deps).showPermissionMenu();
    });
    assert.equal(env.calls.menus.length, 1, '必须转调宿主的上下文菜单');
    const items = env.calls.menus[0].items;
    assert.deepEqual(labelsOf(items),
        ['计划模式', '隔离工作区', '桌面控制', '隐私保护 · 关', '只读访问', '每次询问', '自动审批', '完全权限']);
    const pvItem = items[items.findIndex((item) => String(item.label || '').startsWith('桌面控制')) + 1];
    assert.ok(pvItem && String(pvItem.label).startsWith('隐私保护') && Array.isArray(pvItem.submenu), '隐私保护必须紧跟在桌面控制正下方且为子菜单');
    // 底部权限胶囊：向上展开、底边贴胶囊，锚点必须是 el.permission
    assert.equal(env.calls.menus[0].opts.anchor, env.deps.el.permission);
    assert.equal(env.calls.menus[0].opts.anchorAbove, true);
    // 档位图标仍是单一来源 scopeIcon，danger 只给 full，AI 徽标挂在 auto
    const byLabel = (label) => items.find((item) => item.label === label);
    assert.equal(byLabel('完全权限').icon, 'warn');
    assert.equal(byLabel('完全权限').danger, true);
    assert.equal(byLabel('自动审批').icon, 'zap');
    assert.equal(byLabel('自动审批').badge, 'AI', '分类器开启时「自动审批」要标 AI 胶囊');
    assert.equal(byLabel('只读访问').badge, undefined);
    assert.equal(byLabel('只读访问').danger, false, '只有完全权限标危险色');
});

test('权限菜单：运行中「计划 / 隔离」置灰，桌面控制只按「装了没」置灰', () => {
    const env = makeEnv({permission: {isSessionBusy: () => true, installed: () => false}});
    withFakeDom(() => {
        createAISettingsMenus(env.deps).showPermissionMenu();
    });
    const items = env.calls.menus[0].items;
    assert.equal(items.find((item) => item.label === '计划模式').disabled, true);
    assert.equal(items.find((item) => item.label === '隔离工作区').disabled, true);
    assert.equal(items.find((item) => item.label === '桌面控制').disabled, true, '未安装才置灰');
});

test('工作会话在标签页仍保留隔离，并将操作交给标签页会话',()=>{
    const env=makeEnv(), session=normalizeSession({...env.session,id:'tab'})!;
    let target;
    env.deps.worktree.createForSession=s=>{target=s;};
    withFakeDom(()=>createAISettingsMenus(env.deps).showPermissionMenu({
        anchor:env.deps.el.permission,session,option:()=>{},
    }));
    env.calls.menus[0].items.find(item=>item.label==='隔离工作区').action();
    assert.equal(target,session);
});

test('工作侧聊权限菜单绑定自己的会话，隔离工作区入口不出现',()=>{
    const env=makeEnv(), calls=[];
    const before=env.session.scope;
    withFakeDom(()=>createAISettingsMenus(env.deps).showPermissionMenu({
        anchor:env.deps.el.permission,session:normalizeSession({...env.session,id:'side',sideOf:'parent',sideChatMode:'work',scope:'read'})!,
        option:(key,value)=>calls.push([key,value]),
    }));
    const items=env.calls.menus[0].items;
    assert.ok(!items.some(item=>item.label==='隔离工作区'));
    items.find(item=>item.label==='完全权限').action();
    assert.deepEqual(calls,[['scope','full']]);
    assert.equal(env.session.scope,before);
});

test('权限菜单：点档位走宿主的 setScope（菜单不自己写会话字段）', () => {
    const env = makeEnv();
    withFakeDom(() => {
        createAISettingsMenus(env.deps).showPermissionMenu();
    });
    env.calls.menus[0].items.find((item) => item.label === '完全权限').action();
    assert.equal(env.session.scope, 'full');
});

test('权限菜单：聊天会话多一行「聊天配图」子菜单（隐私保护之下、四个档位名、无说明、父行带当前档）；工作会话没有', () => {
    const isVisual = (item) => String(item && item.label).startsWith('聊天配图');
    const work = makeEnv();
    withFakeDom(() => {
        createAISettingsMenus(work.deps).showPermissionMenu();
    });
    assert.ok(!work.calls.menus[0].items.some(isVisual), '工作会话不给这一项');

    const picked = [];
    const chatSession = {id: 'c1', mode: 'chat', scope: 'edit', planMode: false, visualMode: 'normal'};
    const env = makeEnv({
        currentSession: () => chatSession,
        permission: {setVisualMode: (mode) => { picked.push(mode); return true; }},
    });
    withFakeDom(() => {
        createAISettingsMenus(env.deps).showPermissionMenu();
    });
    const items = env.calls.menus[0].items;
    // 位置：隐私保护之后、四档权限之前
    assert.deepEqual(labelsOf(items),
        ['桌面控制', '隐私保护 · 关', '聊天配图 · 适中', '只读访问', '每次询问', '自动审批', '完全权限']);
    const item = items.find(isVisual);
    assert.equal(item.icon, 'image');
    assert.deepEqual(item.submenu.map((sub) => sub.label), ['较多', '适中', '较少', '禁用']);
    assert.ok(item.submenu.every((sub) => sub.description === undefined), '子菜单不带文字讲解（作者定）');
    assert.deepEqual(item.submenu.map((sub) => !!sub.selected), [false, true, false, false], '当前档打勾');
    assert.equal(item.defaultSubKey, undefined, '不声明默认子项：点父行只展开，不替用户切换');
    // 选中走宿主的 setVisualMode（菜单不自己写会话字段）
    item.submenu[2].action();
    assert.deepEqual(picked, ['sparse']);

    // 生成中：四个档位置灰，与计划模式同一道防误触
    const busy = makeEnv({currentSession: () => chatSession, permission: {isSessionBusy: () => true}});
    withFakeDom(() => {
        createAISettingsMenus(busy.deps).showPermissionMenu();
    });
    assert.ok(busy.calls.menus[0].items.find(isVisual).submenu.every((sub) => sub.disabled === true));
});

test('更多菜单（停靠档）：显示方式三项 + 过程区折叠 + 管理入口 + 设置页两个出口', () => {
    const env = makeEnv();
    Object.assign(env.session, {messages:[{role:'user',content:'问题'}]});
    withFakeDom(() => {
        createAISettingsMenus(env.deps).showMoreMenu();
    });
    const items = env.calls.menus[0].items;
    const labels = labelsOf(items);
    for (const label of ['显示方式', '新建侧聊', '提示词与记忆', '技能管理…', '会话数据', '助手设置']) {
        assert.ok(labels.includes(label), '缺菜单项：' + label);
    }
    const group = (name: string) => items.find(item => item.label === name).submenu;
    assert.deepEqual(labelsOf(group('提示词与记忆')), ['提示词…', '记忆管理…']);
    assert.deepEqual(labelsOf(group('会话数据')), ['会话数据诊断…', '对话日志目录…']);
    const modeMenu = items.find((item) => item.label === '显示方式');
    assert.equal(modeMenu.submenu.length, 6, '停靠 / 全屏 / 悬浮 + 分隔线 + 过程区始终折叠 + 过程步骤样式');
    assert.equal(modeMenu.submenu[0].checked, true, '当前停靠档要打勾');
    assert.equal(modeMenu.submenu[1].checked, false);
    const styleItem = modeMenu.submenu.find((x) => x.label === '过程步骤样式');
    assert.ok(styleItem && Array.isArray(styleItem.submenu), '缺「过程步骤样式」二级菜单');
    assert.deepEqual(styleItem.submenu.map((x) => x.label), ['胶囊卡片', '引用块']);
    // 设置页两个出口各带页签参数
    group('助手设置').find((item) => item.label === '个性化设置…').action();
    group('助手设置').find((item) => item.label === '模型设置…').action();
    assert.deepEqual(env.calls.settings, ['open:persona', 'open:models']);
});

test('更多菜单：分屏时按停靠侧显示目标方向，只调用原有换侧动作', () => {
    const {deps, calls} = makeEnv();
    const menus = createAISettingsMenus(deps);
    for (const [side, label, icon] of [['left', '移到右侧', 'panel-expand'], ['right', '移到左侧', 'panel-collapse']]) {
        deps.settings.aiPanelSide = side;
        withFakeDom(() => menus.showMoreMenu());
        const entries = calls.menus.at(-1).items.filter((item) => /^移到[左右]侧$/.test(item.label));
        assert.equal(entries.length, 1);
        assert.equal(entries[0].label, label);
        assert.equal(entries[0].icon, icon);
        entries[0].action();
    }
    assert.deepEqual(calls.side, ['toggle', 'toggle']);
    assert.deepEqual(calls.settings, [], '换侧不切显示方式');
});

test('更多菜单：面板占满、编辑区收起和全屏时不提供换侧', () => {
    for (const state of ['ai-dock-fill', 'ai-editor-collapsed', 'fullscreen']) {
        const parentElement = fakeEl();
        parentElement.classList.add(state);
        const {deps, calls} = makeEnv({panel: {parentElement}, layout: {mode: () => state === 'fullscreen' ? state : 'dock'}});
        withFakeDom(() => createAISettingsMenus(deps).showMoreMenu());
        const labels = labelsOf(calls.menus[0].items);
        assert.ok(labels.includes('显示方式'));
        assert.ok(!labels.some((label) => /^移到[左右]侧$/.test(label)), state);
    }
});

test('更多菜单：「过程区始终折叠」写设置 + 保存 + 立即重绘', () => {
    const env = makeEnv();
    withFakeDom(() => {
        createAISettingsMenus(env.deps).showMoreMenu();
    });
    const item = env.calls.menus[0].items.find((x) => x.label === '显示方式').submenu
        .find((x) => x.label === '过程区始终折叠');
    assert.equal(item.checked, false);
    item.action();
    assert.equal(env.deps.settings.aiAlwaysCollapse, true, '开关要落到 settings 本体');
    assert.equal(env.calls.saved, 1, '改完必须 saveSettings');
    assert.equal(env.calls.rendered, 1, '面板开着且有会话时要立即重绘');
});

test('更多菜单：过程步骤样式切引用块只落设置 + 面板 class，不重绘', () => {
    const env = makeEnv();
    withFakeDom(() => {
        createAISettingsMenus(env.deps).showMoreMenu();
    });
    const style = env.calls.menus[0].items.find((x) => x.label === '显示方式').submenu
        .find((x) => x.label === '过程步骤样式').submenu;
    assert.equal(style[0].checked, true, '默认是胶囊');
    assert.equal(style[1].checked, false);
    style[1].action();
    assert.equal(env.deps.settings.aiToolChainStyle, 'quote', '样式要落到 settings 本体');
    assert.equal(env.calls.saved, 1, '改完必须 saveSettings');
    assert.equal(env.calls.applied, 1, '要立即把面板级 class 刷上去');
    // 分组容器两种样式共用，切样式不必重建消息区（重建会重启在跑的 spinner 相位）
    assert.equal(env.calls.rendered, 0, '切样式不应触发重绘');
});

test('更多菜单（悬浮窗）：没有显示方式与群聊，改补会话动作', () => {
    const env = makeEnv({
        layout: {floatWindow: () => true},
        cross: {groupHub: {list: () => [{id: 'g1', title: '群一'}]}},
        el: {gitBtn: fakeEl('button')},
    });
    // 悬浮窗里 gitBtn 不参与（没有紧凑头部补回逻辑）
    withFakeDom(() => {
        createAISettingsMenus(env.deps).showMoreMenu();
    });
    const labels = labelsOf(env.calls.menus[0].items);
    assert.deepEqual(labels.slice(0, 4), ['新建会话', '重命名会话…', '导出会话…', '删除会话']);
    assert.ok(labels.includes('会话数据'));
    const rows = env.calls.menus[0].items.flatMap(i => [i, ...(i.submenu || [])]);
    assert.equal(rows.filter(i => i.label === '会话数据诊断…').length, 1);
    assert.equal(rows.find(i => i.label === '删除会话').danger, true);
    assert.ok(!labels.includes('显示方式'), '悬浮窗下不提供显示方式切换');
    assert.ok(!labels.some((label) => /^移到[左右]侧$/.test(label)), '悬浮窗不提供换侧');
    assert.ok(!labels.includes('群聊'), '悬浮窗下没有侧栏群聊入口');
});

test('更多菜单：聊天只在工作工具开启期间显示工作项，紧凑头部也不能补回 Git', () => {
    const head = fakeEl('div');
    head.classList.add('ai-head-compact');
    const chat = {mode: 'chat', noWorkspace: false, workTools: false};
    const {deps, calls} = makeEnv({currentSession: () => chat, panel: {querySelector: () => head}});
    const menus = createAISettingsMenus(deps);
    for (const enabled of [false, true, false]) {
        chat.workTools = enabled;
        withFakeDom(() => menus.showMoreMenu());
        const items = calls.menus.at(-1).items;
        const labels = labelsOf(items);
        for (const label of ['Git 操作', '技能管理…', '会话数据']) {
            assert.equal(labels.includes(label), enabled, label);
        }
        assert.ok(!labels.includes('新建侧聊') && !labels.includes('通知运行中的会话…'));
        assert.ok(labels.includes('提示词与记忆') && labels.includes('助手设置'));
        const display = items.find(item => item.label === '显示方式').submenu;
        if (enabled) {
            assert.deepEqual(labelsOf(display).slice(-2), ['过程区始终折叠', '过程步骤样式']);
        } else {
            assert.deepEqual(display.map(item => item.label), ['停靠分屏', '全屏', '在独立悬浮窗打开']);
        }
    }
});

test('更多菜单：悬浮窗纯聊天保留会话操作，新建时继续进入聊天', () => {
    const {deps, calls} = makeEnv({currentSession: () => ({mode: 'chat'}), layout: {floatWindow: () => true}});
    withFakeDom(() => createAISettingsMenus(deps).showMoreMenu());
    const items = calls.menus[0].items;
    assert.deepEqual(labelsOf(items), ['新建聊天', '重命名会话…', '导出会话…', '删除会话', '提示词与记忆', '助手设置']);
    items[0].action();
    assert.deepEqual(calls.side, ['newChat']);
});

test('标签页菜单只操作目标会话，切换后旧菜单不能创建支线', () => {
    const targets:unknown[]=[];
    const {deps,calls}=makeEnv({
        cross:{openSideChat:({session})=>targets.push(session)},
        sessionActions:{diagnostics:session=>targets.push(session)},
    });
    const menus=createAISettingsMenus(deps);
    const tab={id:'tab',messages:[{role:'user'}]};
    let target:any=tab;
    const open=()=>{
        withFakeDom(()=>menus.showConversationMenu(fakeEl() as any,()=>target,[]));
        return calls.menus.at(-1).items;
    };
    const items=open();
    const create=items.find(i=>i.label==='新建侧聊').action;
    create();
    items.find(i=>i.label==='会话数据').submenu[0].action();
    target={id:'chat',mode:'chat',workTools:false};
    create();
    assert.deepEqual(targets,[tab,tab]);
    assert.deepEqual(labelsOf(open()),['提示词与记忆','助手设置']);
});

test('更多菜单：首发后才出现新建侧聊，清空后再次隐藏', () => {
    const {deps, calls, session} = makeEnv();
    const menus = createAISettingsMenus(deps);
    for (const hasSent of [false, true, false]) {
        Object.assign(session,{messages:hasSent ? [{role:'user'}] : []});
        withFakeDom(() => menus.showMoreMenu());
        assert.equal(labelsOf(calls.menus.at(-1).items).includes('新建侧聊'),hasSent);
    }
});

test('更多菜单（紧凑头部）：补回换侧与 Git 操作（Git 按钮可见时）', () => {
    const head = fakeEl('div');
    head.classList.add('ai-head-compact');
    const env = makeEnv({
        panel: {querySelector: () => head},
        cross: {groupHub: {list: () => [{id: 'g1', title: '群一'}], create: () => {}}},
    });
    withFakeDom(() => {
        createAISettingsMenus(env.deps).showMoreMenu();
    });
    const items = env.calls.menus[0].items;
    const labels = labelsOf(items);
    assert.deepEqual(labels.filter((label) => /^移到[左右]侧$/.test(label)), ['移到右侧']);
    assert.ok(labels.includes('Git 操作'));
    assert.ok(labels.includes('群聊'), '非浮窗时群聊入口在显示方式之后');
    const git = items.find((item) => item.label === 'Git 操作');
    git.submenu[0].action();
    assert.deepEqual(env.calls.side, ['git:status'], 'Git 动作走宿主的 runGitAction');
    items.find((item) => item.label === '移到右侧').action();
    assert.deepEqual(env.calls.side.slice(1), ['toggle']);
});

test('模型列表多选：勾选新增 → 落盘 + 三处刷新 + 状态提示', () => {
    const env = makeEnv();
    withFakeDom(({body}) => {
        const mod = createAISettingsMenus(env.deps);
        mod.showModelListPicker(env.profile, ['m-a', 'm-b']);
        assert.ok(env.handles.listEl, '浮层元素要挂进宿主句柄');
        assert.equal(body.children.length, 1, '浮层挂 body（popover 档由弹层栈管 z）');
        assert.ok(env.handles.listHandle, '必须注册进全局弹层栈（Esc / 外点关闭的唯一出口）');
        const pop = env.handles.listEl;
        const listBox = pop.children[0];
        const boxes = listBox.children.map((label) => label.children[0]);
        assert.equal(boxes.length, 2);
        // 默认一个都不勾（都没添加过）
        assert.deepEqual(boxes.map((box) => box.checked), [false, false]);
        // 勾上第一个后点「添加选中」（change 带 target=box，状态回写 Set）
        boxes[0].checked = true;
        listBox.listeners.change[0]({target: boxes[0]});
        const addBtn = pop.children[1].children[1];
        assert.equal(addBtn.disabled, false, '有新增时可点');
        addBtn.listeners.click[0]();
        assert.equal(env.profile.models.length, 1, '只加勾选且未存在的');
        assert.equal(env.profile.models[0].model, 'm-a');
        assert.equal(env.profile.models[0].filled, 'm-a', '新增条目要走 modelCatalog.fill 智能填充');
        assert.equal(env.calls.saved, 1);
        assert.equal(env.calls.pane, 1);
        assert.equal(env.calls.list, 1);
        assert.deepEqual(env.calls.status, [{text: '已添加 1 个模型条目', tone: 'ok'}]);
        // 加完即关：句柄清空、弹层栈条目 dispose
        assert.equal(env.handles.listEl, null);
        assert.equal(env.handles.listHandle, null);
        assert.equal(pop.removed, true);
    });
});

test('模型列表多选：锚点缺失时静默不弹（设置页还没渲染出附件行）', () => {
    const env = makeEnv({modelList: {anchor: () => null}});
    withFakeDom(({body}) => {
        createAISettingsMenus(env.deps).showModelListPicker(env.profile, ['m-a']);
        assert.equal(body.children.length, 0);
        assert.equal(env.handles.listEl, null);
    });
});

test('模型列表多选：分组弹窗传 anchor/onAdded —— 用弹窗按钮作锚点、落点写分组清单、加完回调重画', () => {
    // 分组弹窗是盖在设置页之上的 modal：设置页那个锚点被压住/不可见，只能靠参数换锚点；
    // 落点必须走分组清单（模型归分组的真源），加完由 onAdded 让弹窗重画自己的 chip 列表。
    const group = {id: 'g1', name: '池', models: [{id: 'e1', model: 'm-a'}]};
    const env = makeEnv({
        getConfig: () => ({autoClassifier: false, localClassifierEnabled: false, profileGroups: [group]}),
        modelList: {anchor: () => null},
    });
    const dialogBtn = fakeEl('button');
    const added = [];
    withFakeDom(({body}) => {
        createAISettingsMenus(env.deps).showModelListPicker({groupId: 'g1'}, ['m-a', 'm-b'],
            {anchor: dialogBtn as any, onAdded: (count) => added.push(count)});
        assert.equal(body.children.length, 1, '锚点由参数给出时照样弹（不再被设置页锚点拖死）');
        const pop = env.handles.listEl;
        const listBox = pop.children[0];
        const boxes = listBox.children.map((label) => label.children[0]);
        assert.deepEqual(boxes.map((box) => box.checked), [true, false], '分组已有的模型默认勾选（只作回显）');
        boxes[1].checked = true;
        listBox.listeners.change[0]({target: boxes[1]});
        const addBtn = pop.children[1].children[1];
        assert.equal(addBtn.disabled, false);
        addBtn.listeners.click[0]();
        assert.deepEqual(group.models.map((entry) => entry.model), ['m-a', 'm-b'], '落点写分组清单');
        assert.equal((group.models[1] as any).filled, 'm-b', '新增条目仍走 modelCatalog 智能填充');
        assert.deepEqual(added, [1], '回调收到新增数（弹窗据此重画 chip）');
        assert.equal(env.calls.list, 1, '设置页列表照旧刷新');
    });
});

test('模型列表多选：长列表（>20）出搜索框，输入即过滤条目', () => {
    const env = makeEnv();
    withFakeDom(() => {
        const mod = createAISettingsMenus(env.deps);
        const list = Array.from({length: 25}, (_, i) => 'org/model-' + String(i).padStart(2, '0'));
        mod.showModelListPicker(env.profile, list);
        const pop = env.handles.listEl;
        // 弹层结构：search → listBox → foot
        const searchWrap = pop.children[0];
        const listBox = pop.children[1];
        assert.equal(listBox.children.length, 25, '全部条目都在');
        const searchInput = searchWrap.children[0];
        assert.equal(searchInput.tagName.toLowerCase(), 'input', '搜索框是输入控件');
        // 输入过滤词：只渲染匹配项（不匹配的节点销毁，不靠 hidden 藏）
        searchInput.value = 'model-1';
        searchInput.listeners.input[0]();
        assert.equal(listBox.children.length, 10, 'model-10..19 命中 10 条，只渲染这 10 条');
        assert.ok(listBox.children.every((label) => label.textContent.includes('model-1')));
        // 清空恢复全部渲染
        searchInput.value = '';
        searchInput.listeners.input[0]();
        assert.equal(listBox.children.length, 25);
    });
});

test('模型列表多选：过滤切换不丢勾选（状态在 Set 里，节点销毁后回填）', () => {
    const env = makeEnv();
    withFakeDom(() => {
        const mod = createAISettingsMenus(env.deps);
        const list = Array.from({length: 25}, (_, i) => 'org/model-' + String(i).padStart(2, '0'));
        mod.showModelListPicker(env.profile, list);
        const pop = env.handles.listEl;
        const searchInput = pop.children[0].children[0];
        const listBox = pop.children[1];
        // 勾上 model-00（change 事件带 target=box，状态先回写 Set）
        const box0 = listBox.children[0].children[0];
        box0.checked = true;
        listBox.listeners.change[0]({target: box0});
        // 输入过滤词：model-00 被销毁，只剩命中的
        searchInput.value = 'model-1';
        searchInput.listeners.input[0]();
        assert.equal(listBox.children.length, 10);
        // 清空：全部回来，model-00 仍勾着（Set 回填）
        searchInput.value = '';
        searchInput.listeners.input[0]();
        assert.equal(listBox.children.length, 25);
        assert.equal(listBox.children[0].children[0].checked, true, '过滤切换后勾选不丢');
        // 添加仍取到它
        const addBtn = pop.children[2].children[1];
        assert.equal(addBtn.disabled, false);
        addBtn.listeners.click[0]();
        assert.equal(env.profile.models.length, 1);
        assert.equal(env.profile.models[0].model, 'org/model-00');
    });
});

test('模型列表多选：短列表（≤20）不出搜索框', () => {
    const env = makeEnv();
    withFakeDom(() => {
        const mod = createAISettingsMenus(env.deps);
        mod.showModelListPicker(env.profile, Array.from({length: 20}, (_, i) => 'm-' + i));
        const pop = env.handles.listEl;
        assert.equal(pop.children[0].className, 'ai-model-list-pop-items', '首个子元素直接是列表，无搜索框');
    });
});

test('用量明细：锚点定位 + 弹层栈注册 + 关闭时句柄收口', () => {
    const env = makeEnv();
    withFakeDom(({body}) => {
        const mod = createAISettingsMenus(env.deps);
        const anchor = fakeEl('button');
        mod.showUsagePopover(env.profile, {at: Date.now(), items: []}, anchor);
        const pop = env.handles.usageEl;
        assert.ok(pop, '浮层元素要挂进宿主句柄');
        assert.equal(pop.className, 'ai-usage-pop');
        assert.equal(pop.children[0].children[1].textContent, '用量 · 账号一');
        assert.equal(body.children.length, 1);
        assert.ok(env.handles.usageHandle, '必须注册进全局弹层栈');
        // 锚点定位走 popover-position：左侧钳到锚点左边（不越视口）
        assert.equal(pop.style.left, '100px');
        assert.ok(parseInt(pop.style.top, 10) >= 8, '纵向也要做视口钳制：' + pop.style.top);
        mod.closeUsagePopover();
        assert.equal(env.handles.usageEl, null);
        assert.equal(env.handles.usageHandle, null);
        assert.equal(pop.removed, true);
    });
});

test('用量明细：宿主锚点已脱离 DOM 时不出浮层（避免钳到左上角）', () => {
    const env = makeEnv();
    withFakeDom(({body}) => {
        const mod = createAISettingsMenus(env.deps);
        const anchor = fakeEl('button');
        anchor.isConnected = false; // 宿主页被切换 / 关闭后锚点的真实状态
        mod.showUsagePopover(env.profile, {at: Date.now(), items: []}, anchor);
        assert.equal(env.handles.usageEl, null, '宿主没了不该弹用量浮层');
        assert.equal(env.handles.usageHandle, null, '也不该注册进弹层栈');
        assert.equal(body.children.length, 0, 'body 上不应留下孤儿浮层');
    });
});

test('用量明细：再次打开先收掉上一份（不叠层、不漏句柄）', () => {
    const env = makeEnv();
    withFakeDom(() => {
        const mod = createAISettingsMenus(env.deps);
        const anchor = fakeEl('button');
        mod.showUsagePopover(env.profile, {at: Date.now(), items: []}, anchor);
        const first = env.handles.usageEl;
        mod.showUsagePopover(env.profile, {at: Date.now(), items: []}, anchor);
        assert.equal(first.removed, true, '旧浮层必须移除');
        assert.notEqual(env.handles.usageEl, first);
        assert.equal(env.handles.usageHandle.entry.el, env.handles.usageEl, '栈里只留新的一份');
    });
});

test('聊天标签配图仅投递给目标会话，面板当前会话不变', () => {
    const env=makeEnv();
    const options:string[]=[];
    withFakeDom(()=>{
        createAISettingsMenus(env.deps).showPermissionMenu({
            anchor:env.deps.el.permission,session:{...env.deps.currentSession(),id:'chat',mode:'chat',scope:'read',planMode:false},
            option:(name,value)=>options.push(name+'='+value),
        });
    });
    const items=env.calls.menus[0].items;
    assert.ok(!labelsOf(items).includes('计划模式'));
    items.find(item=>item.label?.startsWith('聊天配图')).submenu[3].action();
    assert.deepEqual(options,['visual=off']);
});
