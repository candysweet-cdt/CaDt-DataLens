// ai-settings-menus.ts：settings 域的四个「菜单 / 浮层构造器」（组合工厂改造 B10）。
//
// 逐字从 ai-panel.js 迁入：showPermissionMenu（权限档菜单）/ showMoreMenu（面板更多菜单）/
// showUsagePopover（账号用量明细）/ showModelListPicker（模型列表多选）。四个都是纯 UI 动作
// ——拼菜单项、造浮层、转调宿主动作，没有跨域状态机；搬走之后主文件只剩「宿主能力接线」。
//
// 约定（与 compose/README.md 三条约束对齐）：
//   ① 弹层一律经 core/overlay-stack 注册（Esc 栈序分发 + 外点关闭都由栈收口），本文件
//      **不挂任何 document / window 级 keydown / pointerdown 监听**；锚点定位统一走
//      core/popover-position 的 placePopover（AGENTS.md 弹层硬规范）。
//   ② 图标一律 iconSvg()（icon-guard 规则①），菜单项数据只给图标键名。
//   ③ 两个浮层的 DOM 句柄与栈句柄仍是**宿主状态**（四个 let 留在 ai-panel.js），本模块只经
//      handles 端口的 getter/setter 读写——B10 不搬宿主状态（那是 B18 的授权）。
//   ④ 纯函数直接 import（scopeLabel / normalizeModelEntry / paintUsageBody 等），
//      可变 let（config / mode / settings.aiAlwaysCollapse 所在对象）走 getter 或活引用。
//   ⑤ 跨域对象（gitUiMod / sidechatMod / groupBridge）构造于本模块之后，一律惰性箭头。

import {AI_SCOPES, aiNowId} from '../core/ai-constants.ts';
import {canCreateSideChat, canShowConversationWorkActions, conversationKind} from '../../core/conversation-policy.ts';
import {isChatSession} from '../session/ai-session-scope.ts';
import {resolveSessionModelRef} from '../session/ai-session-model-ref.ts';
import {buildPrivacyMenuItem} from '../chat/ai-privacy-session-menu.ts';
import {CHAT_VISUAL_MODES, CHAT_VISUAL_MODE_LABELS, chatVisualModeOf} from '../session/ai-session-visual-mode.ts';
import {createInput} from '../../core/ui/public.ts';
import {iconSvg} from '../../core/icons.ts';
import {overlayStack} from '../../core/ui/overlay-stack.ts';
import {placePopover} from '../../core/ui/popover-position.ts';
import {normalizeModelEntry} from '../core/ai-config-model.ts';
import {scopeDescription, scopeIcon, scopeLabel} from '../panel/pure-misc.ts';
import {DESKTOP_AVAILABILITY, desktopAvailabilitySummary} from '../tools/ai-desktop-control.ts';
import {normalizeWorktreeState, worktreeRelPath} from '../tools/ai-worktree.ts';
import {formatUsageAge} from '../usage/ai-usage-quota.ts';
import {paintUsageBody} from '../usage/ai-usage-render.ts';
import {effectiveModelsOf} from '../config/ai-account-groups.ts';
import type {AIAppConfig, SessionLike} from '../core/ai-contract-types.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {AISettingsModelCatalogPort, AIUsageSnapshotPort} from './ai-settings-shapes.ts';

/**
 * 浮层句柄：关闭时释放外点监听与定位钩子。
 *
 * dispose 声明成 Function 而不是 `() => void`，是因为真源（core/overlay-stack 的
 * push 返回值）就是 `{dispose: Function; entry: OverlayEntry}`——写成精确签名会让
 * 两处 setHandle 调用直接赋不过去，而改那边的签名不在本片范围。
 */
interface AIPopoverHandle {
    dispose: Function;
}

export type AISettingsMenusDeps = {
    /** 面板元素引用表（本模块只用 permission / moreBtn / gitBtn 三个节点）。 */
    el: AIDomRefs;
    /** 面板骨架（更多菜单检查分屏和头部紧凑状态）。 */
    panel: HTMLElement;
    /** 宿主设置活引用：换侧只读当前停靠侧，实际切换走 layout.toggleSide。 */
    settings: {aiAlwaysCollapse?: boolean; aiToolChainStyle?: string; aiPanelSide?: string};
    /**
     * 设置页节点表（模型列表浮层的锚点）。
     *
     * **保持 any 是刻意的**：只为 `opt.models` 一个键给 165 键的表造类型不划算，
     * 与 ai-schedule / ai-settings-dialog 的 opt 同一口径，等 settings 域统一收口。
     */
    opt: any;
    /** 模型目录（新增条目时顺手填窗口/能力）：填充经 modelList.fill 按账号上下文执行。 */
    modelCatalog: AISettingsModelCatalogPort;
    /** 宿主上下文菜单（依赖注入；未提供时为 null，菜单静默不弹）。 */
    showContextMenu: ((items: unknown[], x: number | null, y: number | null, options?: {anchor?: unknown; anchorAbove?: boolean; focusFirst?: boolean; variant?: 'command'}) => void) | null;
    /** 当前查看会话（活引用）。 */
    currentSession: () => SessionLike | null;
    /** 可变 let config 的只读访问（权限菜单的 AI / 端侧分类器徽标）。 */
    getConfig: () => AIAppConfig;
    /** 面板开合与刷新出口。 */
    view: {
        isOpen: () => boolean;
        renderMessages: (keepScroll?: boolean) => void;
        saveSettings: () => void;
        /** 面板级显示设置落地（本模块用它把「过程步骤样式」的 class 立即刷到面板上）。 */
        applyPanelSettings: () => void;
    };
    /** 显示方式（dock / fullscreen / 独立悬浮窗）。 */
    layout: {
        mode: () => string;
        floatWindow: () => boolean;
        setMode: (mode: string) => void;
        toggleSide: () => void;
    };
    /** 权限档 / 计划模式 / 桌面控制。 */
    permission: {
        currentScope: () => string;
        setScope: (scope: string) => void;
        togglePlanMode: () => void;
        /** 改当前聊天会话的配图档位（较多 / 适中 / 较少 / 禁用）；非聊天会话与生成中返回 false。 */
        setVisualMode: (mode: string) => boolean;
        /** 隐私模式开关写入 session.privacyMode/privacyLevel 后触发会话元数据落盘。 */
        persistSessionMeta?: () => void;
        isSessionBusy: (id: string) => boolean;
        /** 桌面控制可用性快照（可变 let，getter 只读）：kind 五态决定菜单描述文案。 */
        availability: () => {kind?: string; state?: string} | null;
        installed: () => boolean;
        activeOn: (session: SessionLike) => boolean;
        enabledOn: (session: SessionLike) => boolean;
        toggle: () => void;
    };
    /** 隔离工作区（tools 域）。 */
    worktree: {
        normalize: (value: unknown) => unknown;
        relPath: (name: string) => string;
        openChipDialog: (session?:any) => void;
        createForSession: (session: SessionLike, note: string) => unknown;
    };
    /** 会话动作（session 域）。 */
    sessionActions: {
        newSession: () => void;
        newChatSession: () => void;
        rename: () => void;
        remove: () => void;
        exportSession: () => void;
        diagnostics: (session: SessionLike) => void;
        notifyRunning: () => void;
    };
    /** 跨域入口（群聊 / 支线 / Git）：全部惰性，这些对象构造于本模块之后。 */
    cross: {
        /** 群聊 hub 的句柄（本模块只探 list / create 两个动作，句柄形状归 group 域）。 */
        groupHub: any;
        setPanelView: (kind: string, payload: unknown) => void;
        /**
         * 新建支线对话。
         *
         * 参数写 any 是刻意的：真实形状是 side-chat 域的 SideChatSession（`{session?, index?, quote?}`），
         * 而参数位置是逆变的——写 `unknown` 会让宿主那个更窄的签名赋不过来，为一个转发点引入
         * 跨域类型依赖也不划算。本模块只传 `{session}` 一个键。
         */
        openSideChat: (options?: any) => unknown;
        /** Git 快捷操作表（tools/ai-git.ts 的 GIT_ACTIONS，纯常量）。 */
        gitActions: () => unknown[];
        runGitAction: (id: string) => void;
    };
    /** 设置页与三个管理对话框（settings 域兄弟模块的转发别名）。 */
    dialogs: {
        openSettings: (page: string) => void;
        prompt: (session?:any) => void;
        memory: () => void;
        skills: () => void;
        openLogDir: () => void;
    };
    /** 模型列表多选弹层：锚点 + 新增条目落盘 + 三处刷新。fill 带账号上下文（协议 + catalogPlatform）。 */
    modelList: {
        anchor: () => HTMLElement | null;
        fill: (entry: unknown, id: string, profile?: unknown) => void;
        save: () => void;
        refreshPane: () => void;
        renderList: () => void;
        status: (text: string, tone: string) => void;
    };
    /** 账号用量查询（结果只消费快照里的 at / state / error / items）、胶囊与账号卡余额行刷新。 */
    usage: {
        query: (profile: unknown) => Promise<AIUsageSnapshotPort | null>;
        refreshPill: () => void;
        refreshLine?: (profile: unknown) => void;
    };
    /** 两个浮层的宿主句柄（let 留在主文件：本批不搬宿主状态）。 */
    handles: {
        getUsageEl: () => HTMLElement | null;
        setUsageEl: (el: HTMLElement | null) => void;
        getUsageHandle: () => AIPopoverHandle | null;
        setUsageHandle: (handle: AIPopoverHandle | null) => void;
        getModelListEl: () => HTMLElement | null;
        setModelListEl: (el: HTMLElement | null) => void;
        getModelListHandle: () => AIPopoverHandle | null;
        setModelListHandle: (handle: AIPopoverHandle | null) => void;
    };
};

export function createAISettingsMenus(deps: AISettingsMenusDeps) {
    // 宿主对象与刷新出口先取局部名：函数体与搬出前**逐字同形**（diff 才看得见改了什么），
    // 且这些都是活引用（对象本体 / 宿主函数），不是副本。
    const {el, panel, settings, opt, showContextMenu} = deps;
    const currentSession = (): any => deps.currentSession();
    const saveSettings = () => deps.view.saveSettings();
    const isOpen = () => deps.view.isOpen();
    const renderMessages = (keepScroll?: any) => deps.view.renderMessages(keepScroll);

    /** 过程步骤样式（胶囊 / 引用块）：只换面板级 class，消息区不必重绘（分组容器两种样式共用）。 */
    function setToolChainStyle(style: string) {
        settings.aiToolChainStyle = style === 'quote' ? 'quote' : 'card';
        saveSettings();
        deps.view.applyPanelSettings();
    }

    // ---------- 权限菜单（底边贴住权限胶囊，菜单向上展开） ----------

    // 「聊天配图」子菜单：只对聊天会话出现。子项只有四个档位名，不带文字讲解（作者定）；
    // 父行直接带当前档，不展开也看得到状态。不声明默认子项——点父行只展开，不替用户切换。
    function chatVisualItem(session: any, running: boolean, option?: (key:string,value:string)=>void): any | null {
        if (!isChatSession(session)) return null;
        const current = chatVisualModeOf(session);
        return {
            label: '聊天配图 · ' + CHAT_VISUAL_MODE_LABELS[current],
            icon: 'image',
            submenu: CHAT_VISUAL_MODES.map((value) => ({
                label: CHAT_VISUAL_MODE_LABELS[value],
                selected: value === current,
                // 与计划模式同一道防误触：生成中不切换
                disabled: running,
                action: () => option ? option('visual',value) : deps.permission.setVisualMode(value),
            })),
        };
    }

    function showPermissionMenu(side?: {anchor:HTMLElement; session:SessionLike; option:(key:string,value:string)=>void}) {
        const anchor = side ? side.anchor : el.permission;
        if (!anchor || !showContextMenu) return;
        const session = side ? side.session : currentSession();
        const scope = side ? side.session.scope : deps.permission.currentScope();
        const worktree = normalizeWorktreeState(session && session.worktree);
        const config = deps.getConfig();
        const desktopAvail = deps.permission.availability();
        // 会话运行中：与两个 pill 同源的纯 UI 防误触（底层 AI 工具路径仍可 force/allowRunning 进入）。
        const running = !!(session && deps.permission.isSessionBusy(session.id));
        // 权限菜单始终提供开启计划和隔离的入口，底栏只显示已开启的模式。
        const modeItems: any[] = [
            {
                label: '计划模式',
                description: running
                    ? '生成中不能切换，请先停止当前轮次'
                    : '先出计划，批准后再改',
                icon: 'compass',
                selected: !!(session && session.planMode),
                disabled: running,
                action: () => side ? side.option('plan',String(!side.session.planMode)) : deps.permission.togglePlanMode(),
            },
            {
                label: '隔离工作区',
                description: running
                    ? '生成中不能切换，请先停止当前轮次'
                    : (worktree
                        ? '查看路径与改动：' + worktreeRelPath(worktree.name) + '/'
                        : '在副本中修改，逐文件确认后合并'),
                icon: 'folder',
                selected: !!worktree,
                disabled: running,
                // 已开启时进入信息卡（丢弃要再点一次弹窗按钮），不做"点一下即退出"的危险开关
                action: () => (worktree
                    ? deps.worktree.openChipDialog(session)
                    : deps.worktree.createForSession(session, '')),
            },
            {
                label: '桌面控制',
                // 描述按可用性五态给（未安装 / 已装未启用 / 启动中 / 启动失败），不能只用
                // 工具数判「未安装」——server 启动失败时工具数也是 0（实测）。
                description: (desktopAvail && desktopAvail.kind !== DESKTOP_AVAILABILITY.READY)
                    ? (desktopAvailabilitySummary(desktopAvail) || '不可用：请到 应用页面 → 外部工具 → 桌面控制 检查')
                    : (session && deps.permission.activeOn(session)
                        ? 'AI 正在控制电脑，点击立即收回'
                        : '进入控制模式后，AI 才能操作其他窗口'),
                icon: 'cursor',
                selected: !!(session && deps.permission.enabledOn(session)),
                // 只有真没装才置灰；已装但没起来要让用户点得动（点了会给出真因与修法）
                disabled: !deps.permission.installed(),
                danger: !!(session && deps.permission.activeOn(session)),
                action: () => side ? side.option('desktop',String(!deps.permission.enabledOn(side.session))) : deps.permission.toggle(),
            },
        ];
        // 隐私保护入口排在「桌面控制」正下方：复用原生 ctx-menu 二级菜单，不另挂底栏胶囊。
        modeItems.push(buildPrivacyMenuItem({
            session,
            accountPrivacy: resolveSessionModelRef(session as any, config).profile?.privacy,
            onApply: (patch) => {
                if (!session) return;
                if (patch.privacyMode) (session as any).privacyMode = patch.privacyMode;
                if (patch.privacyLevel) (session as any).privacyLevel = patch.privacyLevel;
                if (!(session as any).privacyLevel) (session as any).privacyLevel = 'l2';
                deps.permission.persistSessionMeta?.();
                window.dispatchEvent(new CustomEvent('ai-privacy-changed'));
            },
            onOpenRules: () => deps.dialogs.openSettings('privacy'),
        }));
        // 「聊天配图」排在模式项之后、权限档之前：它也是会话级的状态，只是只对聊天会话存在
        if (session?.sideOf || isChatSession(session)) modeItems.splice(1,1); // 侧聊与父会话共用工作区，不能另建隔离区。
        // 已开启的计划保留退出入口，普通聊天不展示工作流开关。
        if (isChatSession(session) && !session?.planMode) modeItems.shift();
        const visualItem = chatVisualItem(session, running, side?.option);
        const items: any[] = modeItems.concat(
            visualItem ? [visualItem] : [],
            {sep: true},
            AI_SCOPES.map((value) => ({
            label: scopeLabel(value),
            description: scopeDescription(value),
            icon: scopeIcon(value),
            selected: scope === value,
            danger: value === 'full',
            // 分类器开启时在「自动审批」旁标注 AI 胶囊，提示该档位会额外请求模型判定
            ...(value === 'auto' && config.autoClassifier === true ? {badge: 'AI'} : {}),
            ...(value === 'auto' && config.localClassifierEnabled === true ? {badgeIcon: 'zap'} : {}),
            action: () => side ? side.option('scope',value) : deps.permission.setScope(value),
        })));
        // 底部的权限胶囊：菜单向上展开、底边贴住胶囊，按实测高度定位——写死偏移会在
        // 菜单高度变化（描述行 / 缩放）时飘出一段空档
        showContextMenu(items, null, null, {anchor, anchorAbove: true});
    }

    // ---------- 面板「更多」菜单 ----------

    // 只捕获菜单打开时的目标。布局和窗口操作留在各宿主。
    function conversationItems(target:()=>any){
        const session=target();
        if(!session || session._stub || session.sideChatMode==='ask') return [];
        const kind=conversationKind(session);
        const showWork=canShowConversationWorkActions(session);
        const items:any[]=[];
        if (canCreateSideChat(session)) items.push(
            {label: '新建侧聊', icon: 'sidechat', action: () => session === target() && deps.cross.openSideChat({session})},
        );
        if (showWork && kind === 'main') items.push(
            {label: '通知运行中的会话…', icon: 'bell', action: () => deps.sessionActions.notifyRunning()},
            {sep: true},
        );
        items.push(
            {label: '提示词与记忆', icon: 'doc', submenu: [
                {label: '提示词…', icon: 'doc', action: () => deps.dialogs.prompt(session)},
                {label: '记忆管理…', icon: 'save', action: () => deps.dialogs.memory()},
            ]},
        );
        if (showWork) items.push(
            {label: '技能管理…', icon: 'sparkles', action: () => deps.dialogs.skills()},
            {label: '会话数据', icon: 'database', submenu: [
                {label: '会话数据诊断…', icon: 'info', action: () => deps.sessionActions.diagnostics(session)},
                {label: '对话日志目录…', icon: 'open-folder', action: () => deps.dialogs.openLogDir()},
            ]},
        );
        items.push(
            {label: '助手设置', icon: 'gear', submenu: [
                {label: '个性化设置…', icon: 'star', action: () => deps.dialogs.openSettings('persona')},
                {label: '模型设置…', icon: 'gear', action: () => deps.dialogs.openSettings('models')},
            ]},
        );
        return items;
    }
    function showConversationMenu(anchor:HTMLElement,target:()=>any,extra:any[]){
        const items=[...extra,...conversationItems(target)];
        if(!items.length || !showContextMenu) return;
        const rect=anchor.getBoundingClientRect();
        showContextMenu(items,rect.left-160,rect.bottom+4,{anchor,focusFirst:true,variant:'command'});
    }
    function showMoreMenu() {
        if (!el.moreBtn || !showContextMenu) return;
        const rect = el.moreBtn.getBoundingClientRect();
        const floatWindow = deps.layout.floatWindow();
        // 每次打开按当前会话重新判断，工作工具可在同一轮内开启或收回。
        const session = currentSession();
        const kind = conversationKind(session);
        const showWork = canShowConversationWorkActions(session);
        const items: any[] = floatWindow ? [
            kind === 'chat' && !showWork
                ? {label: '新建聊天', icon: 'plus', action: () => deps.sessionActions.newChatSession()}
                : {label: '新建会话', icon: 'plus', action: () => deps.sessionActions.newSession()},
            {label: '重命名会话…', icon: 'rename', action: () => deps.sessionActions.rename()},
            {label: '导出会话…', icon: 'export', action: () => deps.sessionActions.exportSession()},
            {label: '删除会话', icon: 'trash', danger: true, action: () => deps.sessionActions.remove()},
            {sep: true},
        ] : [];
        // 显示方式收进二级菜单：头部不再常驻三形态切换按钮（默认停靠，调整走这里或设置页）
        if (!floatWindow) {
            const displayItems: any[] = [
                {label: '停靠分屏', checked: deps.layout.mode() === 'dock', action: () => deps.layout.setMode('dock')},
                {label: '全屏', checked: deps.layout.mode() === 'fullscreen', action: () => deps.layout.setMode('fullscreen')},
                {label: '在独立悬浮窗打开', action: () => deps.layout.setMode('float')},
            ];
            if (showWork) displayItems.push(
                {sep: true},
                {label: '过程区始终折叠', checked: settings.aiAlwaysCollapse === true, action: () => {
                    settings.aiAlwaysCollapse = settings.aiAlwaysCollapse !== true;
                    saveSettings();
                    if (isOpen() && currentSession()) renderMessages(true);
                }},
                {label: '过程步骤样式', icon: 'list', submenu: [
                    {label: '胶囊卡片', checked: settings.aiToolChainStyle !== 'quote', action: () => setToolChainStyle('card')},
                    {label: '引用块', checked: settings.aiToolChainStyle === 'quote', action: () => setToolChainStyle('quote')},
                ]},
            );
            items.push({label: '显示方式', icon: 'layout-dock', submenu: displayItems});
            // 换侧只在面板和编辑区并排时有意义，与标题栏宽度无关。
            const dock = panel.parentElement?.classList;
            if (deps.layout.mode() === 'dock' && !dock?.contains('ai-dock-fill') && !dock?.contains('ai-editor-collapsed')) {
                const moveLeft = settings.aiPanelSide === 'right';
                items.push({label: moveLeft ? '移到左侧' : '移到右侧', icon: moveLeft ? 'panel-collapse' : 'panel-expand',
                    action: () => deps.layout.toggleSide()});
            }
            // 群聊（G6 面板化）：侧栏不在 chats 视图时也能从这里切群 / 建群
            const groupHub = deps.cross.groupHub;
            if (groupHub && typeof groupHub.list === 'function') {
                const groupItems = (groupHub.list() || []).slice(0, 12).map((meta: any) => ({
                    label: meta.title || '未命名群聊',
                    icon: 'group',
                    action: () => deps.cross.setPanelView('group', {groupId: meta.id, title: meta.title}),
                }));
                if (typeof groupHub.create === 'function') {
                    groupItems.push({label: '新建群聊…', icon: 'plus', action: () => groupHub.create()});
                }
                items.push({label: '群聊', icon: 'group', submenu: groupItems.length ? groupItems : [{label: '还没有群聊', disabled: true}]});
            }
        }
        // 头部宽度不足时在菜单里补回 Git 入口。
        const head = panel.querySelector('.ai-head-title-row');
        if (showWork && head?.classList.contains('ai-head-compact')) {
            // Git 快捷操作的唯一入口就是头部按钮，仅 Git 可用时补回（与按钮显隐条件一致）
            if (el.gitBtn && !el.gitBtn.classList.contains('hidden')) {
                items.push({label: 'Git 操作', icon: 'git', submenu: deps.cross.gitActions().map((a: any) => ({
                    label: a.label,
                    icon: a.icon,
                    action: () => deps.cross.runGitAction(a.id),
                }))});
            }
        }
        if (!floatWindow) items.push({sep: true});
        items.push(...conversationItems(currentSession));
        showContextMenu(items, rect.left - 160, rect.bottom + 4, {anchor: el.moreBtn, focusFirst: true, variant: 'command'});
    }

    // ---------- 模型列表多选弹层（勾选模型 ID 批量添加为该账号的模型条目） ----------

    function closeModelListPicker() {
        const handle = deps.handles.getModelListHandle();
        if (handle) {
            handle.dispose();
            deps.handles.setModelListHandle(null);
        }
        const pop = deps.handles.getModelListEl();
        if (pop) {
            pop.remove();
            deps.handles.setModelListEl(null);
        }
    }

    // 模型列表多选（账号编辑器「获取列表」与分组弹窗「拉取模型列表」共用同一条）：
    // opts.anchor 换锚点——分组弹窗里的按钮在弹窗卡片上，设置页那个锚点被弹窗盖住/不可见；
    // opts.onAdded 在条目落盘后回调（分组弹窗拿它重画自己的 chip 列表）。
    // 落点仍按 profile.groupId 判定：组内成员写分组清单（真源），散账号写自己的。
    function showModelListPicker(profile: any, list: any[],
        opts: {anchor?: HTMLElement | null; onAdded?: (count: number) => void} = {}) {
        const anchor = opts.anchor || deps.modelList.anchor();
        if (!anchor) return;
        closeModelListPicker();
        const pop = document.createElement('div');
        pop.className = 'ai-model-list-pop';
        deps.handles.setModelListEl(pop);
        const listBox = document.createElement('div');
        listBox.className = 'ai-model-list-pop-items';
        // 模型归分组：回显与落点看生效清单（组内看分组清单，散账号看自己的）。
        // 编辑器打开组内成员时已把分组清单镜像到该成员的 models[]，口径一致。
        const holder = {models: effectiveModelsOf(deps.getConfig(), profile)};
        const existing = new Set((holder.models || []).map((entry: any) => entry.model).filter(Boolean));
        // 勾选状态的真源是这个 Set（初始 = 已添加项，作回显），不是 DOM 节点：
        // 过滤时只渲染匹配项、销毁不匹配节点，勾选靠 Set 跨过滤保留，
        // 计数与「添加选中」都读它——过滤切换不会丢勾选。
        const checkedSet = new Set<string>([...existing]);
        // 只渲染匹配项：清空 listBox 后按 query 子串匹配（大小写不敏感）逐项建节点。
        // 条目 texts 含「（已添加）」后缀，匹配对纯 ID 做（后缀不进搜索口径）。
        function renderItems(query: string) {
            const q = query.trim().toLowerCase();
            listBox.innerHTML = '';
            for (const id of list) {
                if (q !== '' && !String(id).toLowerCase().includes(q)) continue;
                const label = document.createElement('label');
                label.className = 'ai-model-list-pop-item';
                const box = document.createElement('input');
                box.type = 'checkbox';
                box.value = id;
                // 已添加的模型默认勾选（回显当前账号已有的模型）；未添加的保持未勾选。
                // 添加时只取「勾选且尚未存在」的，已存在的勾不会重复建条目。
                box.checked = checkedSet.has(id);
                box.disabled = existing.has(id);
                const text = document.createElement('span');
                text.textContent = id + (existing.has(id) ? '（已添加）' : '');
                label.append(box, text);
                listBox.appendChild(label);
            }
        }
        renderItems('');
        // 搜索过滤：模型列表动辄几百个（OpenRouter 400+），平铺没法看。大小写不敏感的
        // 子串匹配，只渲染匹配项；勾选状态在 checkedSet 里，过滤切换不丢。
        // 条目少（≤20）时不加搜索框，避免给小列表添噪。
        if (list.length > 20) {
            const searchWrap = document.createElement('div');
            searchWrap.className = 'ai-model-list-pop-search';
            const search = createInput({placeholder: '搜索模型 ID…'});
            searchWrap.appendChild(search.element);
            search.control.addEventListener('input', () => {
                renderItems(search.control.value);
            });
            pop.appendChild(searchWrap);
            // 打开即聚焦，直接打字就能过滤
            setTimeout(() => search.control.focus(), 0);
        }
        const foot = document.createElement('div');
        foot.className = 'ai-model-list-pop-foot';
        const count = document.createElement('span');
        count.className = 'ai-model-list-pop-count';
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'dlg-btn primary';
        addBtn.textContent = '添加选中';
        const syncCount = () => {
            // 只统计「勾选且尚未添加」的：已添加的默认勾选只是回显，不该计入新增数。
            let added = 0;
            for (const id of checkedSet) if (!existing.has(id)) added += 1;
            count.textContent = added ? '新增 ' + added + ' 个' : '已选中的都已添加';
            addBtn.disabled = added === 0;
        };
        // 勾选变化先回写 Set 再计数：过滤重渲染时节点销毁，状态靠 Set 续命。
        listBox.addEventListener('change', (event: any) => {
            const box = event && event.target;
            if (box && box.type === 'checkbox') {
                if (box.checked) checkedSet.add(box.value);
                else checkedSet.delete(box.value);
            }
            syncCount();
        });
        addBtn.addEventListener('click', () => {
            const picked = [...checkedSet].filter((id) => !existing.has(id));
            // 落点：组内成员写分组清单（真源），散账号写自己的。编辑器镜像在保存时还会再写回。
            const gid = String((profile && profile.groupId) || '');
            const group = gid ? ((deps.getConfig().profileGroups || []) as any[])
                .find((g: any) => g && g.id === gid) : null;
            const targetList = group ? (group.models = group.models || []) : (profile.models = profile.models || []);
            for (const id of picked) {
                const entry = normalizeModelEntry({model: id, autoFilled: true}, () => aiNowId('model-'));
                // 拉下来的 ID 直接在配置表里有的，顺手把窗口/能力填好——这是「智能填充」命中率最高的一步。
                // 传账号上下文：v2 目录按账号协议与 catalogPlatform 解析（跨平台同 ID 不串能力）。
                deps.modelList.fill(entry, id, profile);
                targetList.push(entry);
            }
            closeModelListPicker();
            deps.modelList.save();
            deps.modelList.refreshPane();
            deps.modelList.renderList();
            if (picked.length) deps.modelList.status('已添加 ' + picked.length + ' 个模型条目', 'ok');
            // 宿主自己的列表（分组弹窗的 chip）不在 modelList 三处刷新里，交给回调重画
            if (picked.length && opts.onAdded) opts.onAdded(picked.length);
        });
        foot.append(count, addBtn);
        pop.append(listBox, foot);
        listBox.style.maxHeight = '260px';
        document.body.appendChild(pop);
        const width = Math.min(320, window.innerWidth - 16);
        pop.style.width = width + 'px';
        // 定位统一走 core/popover-position（底部优先、放不下翻上方、视口钳制）
        placePopover(pop, anchor, {gap: 6});
        // Esc 与外点关闭都归全局弹层栈（body 浮层，popover 档）
        deps.handles.setModelListHandle(overlayStack.open({
            id: 'ai-model-list-pop', kind: 'popover', el: pop,
            closeOnOutsideClick: true,
            onClose: () => { closeModelListPicker(); return true; },
        }));
        syncCount();
    }

    // ---------- 账号用量明细浮层（账号卡余额行与 composer 额度胶囊共用） ----------

    // 浮层挂在 body 上、绝对定位，宿主（账号卡余额行 / composer 胶囊）随页面切换被卸载或
    // 用 .hidden 藏起时，锚点矩形归零 → placePopover 会把浮层钳到左上角（实测截图）。
    // 这里按锚点探活：无锚点（居中弹层）恒活；已脱离 DOM 或无可视矩形即视为宿主已消失。
    // 严格判 === false / length===0：测试桩没有这两个属性时不应误杀。
    function usageAnchorAlive(anchor: any): boolean {
        if (!anchor || typeof anchor.getBoundingClientRect !== 'function') return true;
        if (anchor.isConnected === false) return false;
        if (typeof anchor.getClientRects === 'function' && anchor.getClientRects().length === 0) return false;
        return true;
    }

    // 宿主消失时主动收口：浮层本体一直挂在 body 上，栈的 defaultIsAlive 判它永远活着，
    // 只能靠观察 body 的 DOM 变化来发现锚点被卸载 / 宿主 pane 被 hidden。
    let usageAnchorObserver: MutationObserver | null = null;

    function closeUsagePopover() {
        if (usageAnchorObserver) {
            usageAnchorObserver.disconnect();
            usageAnchorObserver = null;
        }
        const handle = deps.handles.getUsageHandle();
        if (handle) {
            handle.dispose();
            deps.handles.setUsageHandle(null);
        }
        const pop = deps.handles.getUsageEl();
        if (pop) {
            pop.remove();
            deps.handles.setUsageEl(null);
        }
    }

    // 明细弹层：只换锚点，内容与胶囊同一份渲染（paintUsageBody 是唯一绘制口）。
    function showUsagePopover(profile: any, snapshot: any, anchor: any) {
        closeUsagePopover();
        // 查询是 await 出来的：期间用户切页 / 关设置 → 锚点已死，此时再弹只会飘在左上角。
        // 宿主都没了就不该出现这个浮层，直接收掉。
        if (!usageAnchorAlive(anchor)) return;
        const pop = document.createElement('div');
        pop.className = 'ai-usage-pop';
        deps.handles.setUsageEl(pop);
        const head = document.createElement('div');
        head.className = 'ai-usage-pop-head';
        const icon = document.createElement('span');
        icon.className = 'ai-usage-pop-icon';
        icon.innerHTML = iconSvg('chart', 14);
        const title = document.createElement('span');
        title.className = 'ai-usage-pop-title';
        title.textContent = '用量 · ' + (profile.name || '未命名账号');
        const age = document.createElement('span');
        age.className = 'ai-usage-pop-age';
        age.textContent = snapshot && snapshot.at ? formatUsageAge(snapshot.at, Date.now()) : '';
        const closeBtn = document.createElement('button');
        closeBtn.type = 'button';
        closeBtn.className = 'ai-usage-pop-close';
        closeBtn.setAttribute('aria-label', '关闭');
        closeBtn.innerHTML = iconSvg('close', 14);
        closeBtn.addEventListener('click', closeUsagePopover);
        head.append(icon, title, age, closeBtn);
        const body = document.createElement('div');
        body.className = 'ai-usage-pop-body';
        paintUsageBody(body, snapshot);
        const foot = document.createElement('div');
        foot.className = 'ai-usage-pop-foot';
        const refresh = document.createElement('button');
        refresh.type = 'button';
        refresh.className = 'ai-usage-pop-refresh';
        refresh.innerHTML = iconSvg('refresh', 12);
        refresh.appendChild(document.createTextNode('重新查询'));
        // 原地刷新：不关弹层、不依赖锚点（锚点可能被重渲染销毁）。查询期间禁用按钮 + 文案反馈。
        refresh.addEventListener('click', async () => {
            if (refresh.disabled) return;
            refresh.disabled = true;
            refresh.classList.add('loading');
            (refresh.lastChild as Text).textContent = '查询中…';
            try {
                const fresh = await deps.usage.query(profile);
                // 弹层可能在外点 / Esc / 切会话时被关掉，关掉后不再往游离节点写
                if (deps.handles.getUsageEl() !== pop) return;
                paintUsageBody(body, fresh);
                age.textContent = fresh && fresh.at ? formatUsageAge(fresh.at, Date.now()) : '';
                // 原地重画账号卡余额行：不换按钮节点，弹层锚点与外点判定不受影响
                if (typeof deps.usage.refreshLine === 'function') deps.usage.refreshLine(profile);
                deps.usage.refreshPill();
            } finally {
                refresh.disabled = false;
                refresh.classList.remove('loading');
                (refresh.lastChild as Text).textContent = '重新查询';
            }
        });
        foot.appendChild(refresh);
        pop.append(head, body, foot);
        document.body.appendChild(pop);
        const width = Math.min(400, window.innerWidth - 16);
        pop.style.width = width + 'px';
        if (anchor && anchor.getBoundingClientRect) {
            // 锚点定位统一走 core/popover-position（底部优先、放不下翻上方、视口钳制）
            placePopover(pop, anchor, {gap: 6});
        } else {
            // 无锚点（先查后弹）：屏幕居中，四周留 8px 让开
            const height = pop.offsetHeight || 0;
            pop.style.left = Math.max(8, window.innerWidth / 2 - width / 2) + 'px';
            pop.style.top = Math.max(8, Math.min(window.innerHeight / 2 - height / 2, window.innerHeight - height - 8)) + 'px';
        }
        // 外点 / Esc 收口到全局弹层栈（弹层硬规范）：anchor 支持元素或选择器
        const anchors = anchor ? [anchor] : [];
        deps.handles.setUsageHandle(overlayStack.open({
            id: 'ai-usage-detail', kind: 'popover', el: pop,
            closeOnOutsideClick: true, anchors,
            // 宿主被卸载 / hidden 后，本层当死层剔除：Esc 不再被它吞掉（浮层挂在 body，
            // 默认探活只看 el 自己，永远为真）。
            isAlive: () => usageAnchorAlive(anchor),
            onClose: () => { closeUsagePopover(); return true; },
        }));
        // 主动收口：宿主 pane 被移除 / hidden 时立即关掉浮层，不等下一次 Esc / 外点。
        // 测试桩没有 MutationObserver，跳过（真浏览器恒有）。
        if (typeof MutationObserver === 'function') {
            usageAnchorObserver = new MutationObserver(() => {
                if (!usageAnchorAlive(anchor)) closeUsagePopover();
            });
            usageAnchorObserver.observe(document.body, {
                childList: true, subtree: true, attributes: true, attributeFilter: ['class', 'style', 'hidden'],
            });
        }
    }

    return {
        showPermissionMenu,
        showMoreMenu, showConversationMenu,
        showUsagePopover,
        closeUsagePopover,
        showModelListPicker,
        closeModelListPicker,
        setToolChainStyle,
    };
}
