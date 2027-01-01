// 权限档 / 计划模式 / 桌面控制的**动作半**（B39）。
//
// 渲染半在 ai-session-permission-view.ts，唯一写口在 ai-session-permission.ts；这里补上
// 中间那层「点了之后发生什么」：二次确认、可用性闸、提示只弹一次的记忆、后台会话只落盘
// 不刷前台 UI。它自持唯一一份状态（editHintShown），因此不是把闭包换个位置。
//
// 三个约束写在代码里而不是散在宿主：
//   1. 一律改「内存里的真身」（sessionById 取活对象）——工具 ctx 与 currentSession() 可能给副本；
//   2. 非完全权限开启桌面控制要二次确认，关闭不要（点关闭就是明确意图）；
//   3. 后台会话改计划模式只落盘，切回去时由 syncActiveSessionUI 统一刷新。
//
// DESKTOP_AVAILABILITY / desktopAvailabilitySummary 是纯常量与纯格式化函数，直接 import；
// 其余全部经端口注入，DOM 与队列、流的真身都留在宿主。

import {AI_SCOPES, aiScopeOf} from '../core/ai-constants.ts';
import {DESKTOP_AVAILABILITY, desktopAvailabilitySummary} from '../tools/ai-desktop-control.ts';
import type {AIFlash, SessionLike} from '../core/ai-contract-types.ts';
import {isChatSession} from './ai-session-scope.ts';
import {normalizeChatVisualMode} from './ai-session-visual-mode.ts';

/**
 * 桌面控制的可用性快照（只读）。
 *
 * `kind` 取 `DESKTOP_AVAILABILITY` 的五个字面量，`state` 是 MCP 连接态（connecting /
 * failed / …，字符串原因直接进文案）。这里不收紧成联合类型：字面量集合的真源是
 * `ai-desktop-control.ts` 的 Object.freeze 表，抄一份就是第二份真相。
 */
type AIDesktopAvailability = {kind?: string; state?: string; detail?: unknown};

/**
 * 权限档 / 计划模式 / 桌面控制「动作半」的依赖（B39 建立，S4 收窄）。
 *
 * 会话一律 `SessionLike`：本模块只改三个字段（scope 走唯一写口、planMode / desktopEnabled
 * 直接赋值），不碰正文。`dialog.node` / `dialog.button` 收成 `HTMLElement`——宿主就是
 * `document.createElement` 的包装，返回 `any` 会让 `.append` / `.innerHTML` 的拼写错误静默通过。
 */
export type AISessionPermissionActionsDeps = {
    /** 会话查询：当前查看的、按 id 取活对象、档位与根的只读判定、忙判定。 */
    sessions: {
        current: () => SessionLike | null;
        byId: (id: string) => SessionLike | null;
        scopeRoot: (session: SessionLike) => string;
        isBusy: (id: string) => boolean;
    };
    /** 唯一写口（ai-session-permission.ts）：写 + 落盘 + 通知。 */
    permission: {
        setScope: (session: SessionLike, scope: string, origin: string) => boolean;
        setPlanMode: (session: SessionLike, on: boolean, origin: string) => boolean;
        /** 聊天会话的配图档位（较多 / 适中 / 较少 / 禁用）。 */
        setVisualMode: (session: SessionLike, mode: string, origin: string) => boolean;
    };
    /** 桌面控制的只读状态与释放动作。 */
    desktop: {
        enabledOn: (session: SessionLike) => boolean;
        installedCount: () => number;
        availability: () => AIDesktopAvailability | null;
        refreshAvailability: () => Promise<unknown>;
        /** 退出控制模式：wasActive 表示刚才真的在控制中（只有它才需要重启 server）。 */
        exit: (session: SessionLike) => {wasActive?: boolean; owner?: string} | null;
        /** 释放 Go 控制会话，Python 则重启以释放键盘钩子。 */
        restartServer: (id: string) => Promise<unknown> | null;
    };
    /** 渲染半的刷新出口（胶囊 / 计划开关 / 桌面提示）。 */
    view: {
        refreshScope: () => void;
        syncDesktop: () => void;
    };
    /** 对话框基建：节点 / 按钮 / 开关 / 权限框外观。 */
    dialog: {
        node: (tag: string, className?: string, text?: string) => HTMLElement;
        button: (label: string, className: string, onClick: () => void) => HTMLElement;
        open: (title: string, nodes: HTMLElement[], buttons: HTMLElement[], options?: {top?: boolean}) => void;
        close: () => void;
        decorate: (title: string) => void;
        icon: (name: string, size?: number) => string;
    };
    /** 反馈与视图刷新。 */
    ui: {
        flash: AIFlash;
        note: (text:string,error:boolean,id:string)=>void;
        sendState: () => void;
        renderMessages: (keepScroll?: boolean) => void;
        renderMessageQueue: () => void;
        streaming: () => boolean;
        syncStreamView: () => void;
        focusInput: () => void;
        /** 走输入区发一条（返回值只用于 `void`：发没发出去由 composer 自己提示）。 */
        submit: (text: string) => unknown;
    };
    persist: {
        sessions: () => void;
    };
    /** 跨窗广播（desktop-grant-changed）；宿主决定走哪个频道。 */
    broadcast: {
        desktopState: (session: SessionLike) => void;
    };
};

export type AISessionPermissionActions = {
    setDesktopControlEnabled: (session: any, enabled: boolean, options?: any) => boolean;
    toggleDesktopControlForCurrent: () => void;
    releaseDesktopControl: (session: any) => any;
    confirmDesktopControl: (onConfirm: () => void, options?: any) => void;
    confirmFullPermission: (onConfirm: () => void, options?: any) => void;
    setScope: (scope: string, target?: any, valid?: () => boolean, onConfirm?:()=>void) => void;
    setPlanMode: (on: boolean, announce?: boolean, force?: boolean, target?: any) => boolean;
    togglePlanMode: () => void;
    handlePlanCommand: (arg: string,target?:any,submit?:(text:string)=>void) => void;
    setVisualMode: (mode: string, target?: SessionLike) => boolean;
};

// ===== 权限动作工厂与 shell / scope（createAISessionPermissionActions / shell / applyScope） =====
export function createAISessionPermissionActions(deps: AISessionPermissionActionsDeps): AISessionPermissionActions {
    // 提示只弹一次（按会话 + 档位记）。自持状态：宿主换人后不必重新解释「这条提示弹过没」。
    const hintShown = new Set<string>();

    // 权限框共用外观：标题图标 + 类名。内容与按钮由下面两个 confirm 各自拼。
    function shell(title: string): void {
        deps.dialog.decorate(title);
    }

    function applyScope(scope: string, session: any): void {
        if (!session) return;
        deps.permission.setScope(session, scope, 'panel');
        deps.view.refreshScope();
        deps.ui.sendState();
        // 除完全权限外都要有根：没有工作区范围时工具无处落地
        if (scope !== 'full' && !deps.sessions.scopeRoot(session)) {
            deps.ui.note('当前没有工作区范围：请先打开文件或文件夹，工具才能执行。', true, session.id);
        }
        if (scope === 'edit' && !hintShown.has(session.id)) {
            hintShown.add(session.id);
            deps.ui.flash('已切换为「每次询问」：AI 写文件前会显示 diff、执行命令前会请求确认');
        }
        if (scope === 'auto' && !hintShown.has('auto-' + session.id)) {
            hintShown.add('auto-' + session.id);
            deps.ui.flash('已启用「自动审批」：工作区写操作自动应用，低风险命令自动执行，风险操作仍会询问');
        }
        if (scope === 'full' && !hintShown.has('full-' + session.id)) {
            hintShown.add('full-' + session.id);
            deps.ui.flash('已启用「完全权限」：写操作与终端命令不再审批，且可访问工作区外路径');
        }
    }

// ===== 全权限确认（confirmFullPermission） =====
    // 完全权限确认框：会话级切换与设置页「新会话默认权限」共用同一份文案与外观。
    // options.title / intro / note 可覆盖文案（设置页用自己的措辞），top=true 挂 body 盖在设置窗之上。
    function confirmFullPermission(onConfirm: () => void, options?: any): void {
        const opts = options || {};
        const title = opts.title || '允许 AI 使用完全权限？';
        const intro = deps.dialog.node('div', 'ai-perm-intro',
            opts.intro || '开启后，AI 可以在当前设备上直接执行高权限操作，包括文件处理、命令执行和联网访问。主要范围包括：');
        const list = deps.dialog.node('div', 'ai-perm-list');
        const rows = [
            {icon: 'folder', title: '文件和文件夹', desc: '查看、新建、更新、上传或移除设备上的文件与文件夹'},
            {icon: 'terminal', title: '终端命令', desc: '执行终端命令、安装依赖，并调整必要的系统配置'},
            {icon: 'cursor', title: '桌面控制', desc: '桌面工具可用时，AI 可直接启用本会话的桌面控制，读取窗口并操作键鼠和剪贴板'},
            {icon: 'globe', title: '互联网和已连接的应用', desc: '打开网页、传输数据，并调用用户已启用的插件或连接应用'},
        ];
        for (const item of rows) {
            const row = deps.dialog.node('div', 'ai-perm-row');
            const icon = deps.dialog.node('span', 'ai-perm-row-icon');
            icon.innerHTML = deps.dialog.icon(item.icon, 18);
            const text = deps.dialog.node('div', 'ai-perm-row-text');
            text.append(
                deps.dialog.node('div', 'ai-perm-row-title', item.title),
                deps.dialog.node('div', 'ai-perm-row-desc', item.desc),
            );
            row.append(icon, text);
            list.appendChild(row);
        }
        const note = deps.dialog.node('div', 'ai-perm-note',
            opts.note || '请只在信任当前任务和上下文时开启；该权限可能增加敏感数据暴露、误操作或提示注入风险，可随时关闭。');
        const cancel = deps.dialog.button('取消', 'dlg-btn', deps.dialog.close);
        const enable = deps.dialog.button('确认', 'dlg-btn danger', () => {
            deps.dialog.close();
            onConfirm();
        });
        deps.dialog.open(title, [intro, list, note], [cancel, enable], opts.top ? {top: true} : undefined);
        shell(title);
    }

// ===== 桌面控制开关（confirm / release / set / toggleDesktopControl） =====
    // 桌面控制确认框：与完全权限同一套外观（同一批 .ai-perm-* 类），内容按桌面能力重写。
    function confirmDesktopControl(onConfirm: () => void, options?: any): void {
        const o = options || {};
        const title = o.title || '允许 AI 控制你的电脑？';
        const intro = deps.dialog.node('div', 'ai-perm-intro',
            '开启后，本会话的 AI 可以驱动 Windows 桌面上的其他应用（第三方原生窗口）。');
        const list = deps.dialog.node('div', 'ai-perm-list');
        const rows = [
            {icon: 'eye', title: '读取界面', desc: '读取窗口的控件树（名称、结构、状态），用于定位按钮与输入框'},
            {icon: 'cursor', title: '鼠标与键盘', desc: '在你指定的窗口里点击、输入文字、滚动页面'},
            {icon: 'keyboard', title: '剪贴板与快捷键', desc: '读写剪贴板内容，发送组合键'},
        ];
        for (const item of rows) {
            const row = deps.dialog.node('div', 'ai-perm-row');
            const icon = deps.dialog.node('span', 'ai-perm-row-icon');
            icon.innerHTML = deps.dialog.icon(item.icon, 18);
            const text = deps.dialog.node('div', 'ai-perm-row-text');
            text.append(
                deps.dialog.node('div', 'ai-perm-row-title', item.title),
                deps.dialog.node('div', 'ai-perm-row-desc', item.desc),
            );
            row.append(icon, text);
            list.appendChild(row);
        }
        const note = deps.dialog.node('div', 'ai-perm-note',
            '只在需要操作其他应用时开启。AI 真正动手前还要进入「控制模式」，此时面板顶部会显示跑马灯，'
            + '你随时可以点它立即收回；10 秒内有你的键鼠输入时，AI 的操作会短暂让位给你。');
        const cancel = deps.dialog.button('取消', 'dlg-btn', deps.dialog.close);
        const enable = deps.dialog.button('确认', 'dlg-btn danger', () => {
            deps.dialog.close();
            onConfirm();
        });
        deps.dialog.open(title, [intro, list, note], [cancel, enable], o.top ? {top: true} : undefined);
        shell(title);
    }

    // 先撤下会话工具，再由宿主按执行器释放控制权。
    function releaseDesktopControl(session: any): any {
        const result = deps.desktop.exit(session);
        if (!result?.wasActive) return result;
        return {...result, released: releaseHost(result.owner || session.id)};
    }

    async function releaseHost(id: string) {
        try {
            await deps.desktop.restartServer(id);
            return true;
        } catch (error) {
            deps.ui.flash('未能确认桌面控制已释放，请在外部工具 → 桌面操作中重启执行器。' + String(error), true);
            return false;
        }
    }

    // 用户手动启停（权限面板 / 标题胶囊共用）：非完全权限开启要二次确认，关闭不弹。
    function setDesktopControlEnabled(session: any, enabled: boolean, options?: any): boolean {
        if (!session) return false;
        // 一律改「内存里的真身」（currentSession() / 工具 ctx 拿到的可能是副本）
        const target = deps.sessions.byId(session.id) || session;
        const opts2 = options || {};
        if (!enabled) {
            const had = deps.desktop.enabledOn(target);
            target.desktopEnabled = false;
            releaseDesktopControl(target); // 退出控制模式 + 重启 server 释放上游键盘钩子
            deps.persist.sessions();
            deps.broadcast.desktopState(target);
            deps.view.syncDesktop();
            deps.view.refreshScope();
            if (had && opts2.announce !== false) deps.ui.flash('已关闭本会话的桌面控制');
            return true;
        }
        if (deps.desktop.enabledOn(target)) return true;
        // 装了但没连上（启动失败 / 启动中 / 未启用）也挡住：此刻授权也进不了控制模式。
        // 文案按真因给短句，别一律说「尚未安装」——那会把用户引到一个不存在的安装按钮上。
        const avail = deps.desktop.availability();
        if (avail && avail.kind !== DESKTOP_AVAILABILITY.READY) {
            deps.ui.flash(desktopAvailabilitySummary(avail) || '桌面控制当前不可用：请先到 应用页面 → 外部工具 → 桌面控制 检查', true);
            void deps.desktop.refreshAvailability(); // 顺手刷新：下次点击看到的是最新状态
            return false;
        }
        if (!avail && !deps.desktop.installedCount()) {
            deps.ui.flash('桌面控制尚未安装：请到 应用页面 → 外部工具 → 桌面控制 打开「启用桌面控制」开关（打开即安装）', true);
            void deps.desktop.refreshAvailability();
            return false;
        }
        const apply = () => {
            if (opts2.valid && (!opts2.valid() || deps.sessions.byId(target.id)!==target)) return;
            target.desktopEnabled = true;
            deps.persist.sessions();
            deps.broadcast.desktopState(target);
            deps.view.syncDesktop();
            deps.view.refreshScope();
            // announce:false 供工具通道使用（它自己向模型交代结果，不该再弹一条用户提示）
            if (opts2.announce !== false) {
                deps.ui.flash('已为本会话启用桌面控制：AI 进入控制模式时，面板顶部会显示「AI 正在控制你的电脑」');
            }
        };
        if (opts2.skipConfirm || aiScopeOf(target) === 'full') {
            apply();
            return true;
        }
        confirmDesktopControl(apply);
        return true;
    }

    function toggleDesktopControlForCurrent(): void {
        const session = deps.sessions.current();
        if (!session) return;
        setDesktopControlEnabled(session, !deps.desktop.enabledOn(session));
    }

// ===== 作用域与计划模式（setScope / setPlanMode / togglePlanMode / handlePlanCommand） =====
    function setScope(scope: string, target?: any, valid?: () => boolean, onConfirm?:()=>void): void {
        if (!AI_SCOPES.includes(scope)) return;
        const session = target || deps.sessions.current();
        if (!session) return;
        if (scope === 'full') {
            if (aiScopeOf(session) === 'full') return;
            confirmFullPermission(() => {
                if ((valid ? valid() : deps.sessions.current() === session) && deps.sessions.byId(session.id) === session) {
                    applyScope('full', session);
                    onConfirm?.();
                }
            });
            return;
        }
        applyScope(scope, session);
    }

    // target：要改的会话。省略 = 面板当前查看的会话（按钮 / 斜杠命令）。plan_mode 工具必须显式传
    // ctx.session——后台会话调它时面板当前会话往往是另一条，按 currentSession() 改会开到别人头上。
    function setPlanMode(on: boolean, announce?: boolean, force?: boolean, target?: any): boolean {
        const viewed = deps.sessions.current();
        const session = target || viewed;
        if (!session) return false;
        const isViewed = session === viewed;
        if (isViewed) deps.ui.syncStreamView();
        // 「生成中」按目标会话自己的流判定，不用面板镜像：后台会话切换不该看前台的脸
        if (deps.sessions.isBusy(session.id) && force !== true) {
            if (announce !== false) deps.ui.flash('生成中不能切换计划模式', true);
            return false;
        }
        deps.permission.setPlanMode(session, on, 'panel');
        // 面板 UI（权限 pill / 计划开关 / 消息区）只反映当前查看的会话：
        // 后台会话改自己的状态时只落盘，切回去时 syncActiveSessionUI → updateScopeUI 自会刷新。
        if (!isViewed) return true;
        deps.view.refreshScope();
        deps.ui.sendState();
        if (!deps.ui.streaming()) deps.ui.renderMessages(true);
        deps.ui.renderMessageQueue();
        if (announce !== false) {
            deps.ui.flash(session.planMode ? '已开启计划模式：AI 只读探索后给出计划' : '已关闭计划模式');
        }
        return true;
    }

    function togglePlanMode(): void {
        const session = deps.sessions.current();
        if (!session) return;
        setPlanMode(!session.planMode);
        deps.ui.focusInput();
    }

    function handlePlanCommand(arg: string,target?:any,submit?:(text:string)=>void): void {
        const value = String(arg || '').trim();
        if (value.toLowerCase() === 'off' || value === '关闭') {
            setPlanMode(false,true,false,target);
            return;
        }
        if (!setPlanMode(true, !value,false,target)) return;
        if (value) void (submit || deps.ui.submit)(value);
    }

    /**
     * 改当前查看的聊天会话的配图档位（权限菜单「聊天配图」子菜单）。
     * 生成中不切换（与计划模式同一道防误触：切了也要等这一轮结束才生效，只会让人以为没切上）；
     * 改完刷新输入区提示（「配图已禁用」只在禁用档出现）并重画消息——历史里的卡片随档位挂上或退回源码。
     * 非聊天会话与非法档位由唯一写口拒绝，这里不弹提示（菜单只对聊天会话给这一项）。
     */
    function setVisualMode(mode: string, target?: SessionLike): boolean {
        const viewed = target || deps.sessions.current();
        if (!viewed || !isChatSession(viewed)) return false;
        if (deps.sessions.isBusy(viewed.id)) {
            deps.ui.flash('生成中不能切换配图', true);
            return false;
        }
        // 改内存里的真身：currentSession() 可能是副本
        const live = deps.sessions.byId(viewed.id) || viewed;
        const changed = deps.permission.setVisualMode(live, normalizeChatVisualMode(mode), 'panel');
        if (target && target.id!==deps.sessions.current()?.id) return changed;
        deps.view.refreshScope();
        deps.ui.sendState();
        if (!deps.ui.streaming()) deps.ui.renderMessages(true);
        return changed;
    }

    return {
        setDesktopControlEnabled,
        toggleDesktopControlForCurrent,
        releaseDesktopControl,
        confirmDesktopControl,
        confirmFullPermission,
        setScope,
        setPlanMode,
        togglePlanMode,
        handlePlanCommand,
        setVisualMode,
    };
}
