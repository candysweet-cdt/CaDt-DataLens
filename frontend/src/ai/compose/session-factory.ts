// session-factory.ts：session 域的组合工厂（组合工厂改造 B3）。
//
import {composerControl} from '../../core/text/composer-editor.ts';
// 装配列表、常规新建与工作区对齐、界面投影、前台切换、回退、输入框草稿与历史查询。
// 它们在 `ai-panel.js` 里各自写死一段 deps 字面量（合计 197 行 / 88 个顶层键），其中大半是
// 「惰性转发的宿主别名」与「解释为什么这样接线」的注释；搬进工厂后主文件只付一次端口成本。
// **函数体仍在 `session/` 下的模块里**，本批一行不动（判据：一次只动一个变量——先证明装配
// 搬家不失真，再谈下沉）。
//
// 四条写在这里免得下次当成 bug「修掉」的约定：
//   ① 端口里多数值是**惰性取值的宿主能力**（`sidechat: {mod: () => sidechatMod}` 这类）。被取
//      的对象在 `ai-panel.js` 里的构造位置**晚于**本工厂的调用点（会话列表那一段在 2911 行
//      附近），提前求值会撞 TDZ。
//   ② `sideChat.openTab` 写成 **getter**：它在每次切会话时才判定「有没有标签页出口」。悬浮窗
//      没有出口，导航模块靠 `openTab` 缺失来决定「不重定向」（否则会把用户困在母会话里）。
//      构造期一次性判定会让它永远是空的——这一条最容易在重构时被抹平。
//   ③ 宿主状态（`pendingSwitchId` / `pendingEdit` / `chipsPopKind`）只经 getter/setter 读写，
//      工厂内不自持副本：它们还有别的读者，各存一份就是两份真相。
//   ④ 同域协作不经端口：切会话要的「存草稿 / 载草稿 / 清未读 / 重画会话列表」直接调本工厂里
//      composerDrafts 与 sessionList 的方法；纯函数（工作区 key / 消息条数 / 切换世代 /
//      原地编辑态）直接 import——宿主侧本来就是同一份 import，绕一圈只是多一个键。
import {createAISessionList} from '../session/ai-session-list.ts';
import {createAISessionNavigation} from '../session/ai-session-navigation.ts';
import {createAISessionActivation, type AISessionActivationDeps} from '../session/ai-session-activation.ts';
import {createAISessionPresentation, type AISessionPresentationDeps} from '../session/ai-session-presentation.ts';
import {createAISessionRewind} from '../session/ai-session-rewind.ts';
import {createAIComposerDrafts} from '../session/ai-composer-drafts.ts';
import {createAISessionHistory} from '../session/ai-session-history.ts';
// 纯函数与模块级状态：直连（与 `ai-panel.js` 用的是同一份实现）。
import {sessionList} from '../session/ai-session-list-state.ts';
import {workspaceKey as aiWorkspaceKey} from '../session/ai-session-scope.ts';
import type {createAISessionSelection} from '../session/ai-session-selection.ts';
import {compactRunOf} from '../session/ai-compact-run.ts';
import {sessionStopAction} from '../session/session-list-model.ts';
import {createComposerSessionContext} from '../session/composer-session-context.ts';
import {compactStartingOf, compactPreparationSessionId} from '../session/ai-compact-flow.ts';
import {aiWorkspaceName, sessionsPending} from '../panel/pure-imports.ts';
import {sessionMessageCount} from '../panel/pure-misc.ts';
import {inlineEditOf, setInlineEdit} from '../chat/ai-inline-edit-state.ts';
// B13 长尾函数迁入：纯函数与存储常量直连（与 `ai-panel.js` 用的是同一份实现）。
import {aiNowId, aiTextOf} from '../core/ai-constants.ts';
import {normalizeModelEntry, normalizeUsageConfig} from '../core/ai-config-model.ts';
// B35：旧存储（storageMode / legacy 加载 / 迁移记录 / 到期清理 / 整包写盘）已整体迁入
// `session/ai-session-persistence.ts`——本工厂只剩「装配」，不再持有任何存储策略。
// B13 批二：归档上限 / hydration 上限 / 失败文案等纯常量与纯函数直连。
import {AI_ARCHIVE_LIMIT} from '../core/ai-constants.ts';

export type SessionPorts = {
    /** 面板骨架（DOM 引用表）。 */
    el: any;
    /** 侧栏会话列表的四个节点：列表本体 + 过滤漏斗 / 过滤行 / 输入框。 */
    els: {list: any; filterBtn: any; filterRow: any; filterInput: any};
    /** 宿主 UI 端口对象（散回调收成一个契约，见 `core/ai-ui-port.ts`）。 */
    ui: any;
    /** 会话状态读写（只读；写入仍由宿主负责）。 */
    sessions: {
        current: () => any;
        byId: (id: string) => any;
        /** 活动会话 id（`activeSessionId()`：按窗口工作区分桶的那份）。 */
        activeId: () => string;
        hasLiveBgJob: (...args: any[]) => any;
        /** B13：本地会话表与活动 id（只经端口现取，不存快照）。 */
        list: () => any[];
        armReady: (p: Promise<any>) => void;
    };
    /** 工作区归属与存储模式（`useDisk` 是「磁盘模式」判定，回退的写权租约靠它）。 */
    workspace: {
        pathOf: (session: any) => string;
        windowPath: () => string;
        useDisk: () => boolean;
        viewRoot: () => string;
        open: AISessionActivationDeps['workspace']['open'];
        multi: () => boolean;
        errorText: (reason: unknown) => string;
        backing: (...args: any[]) => any;
    };
    /** 面板视图刷新与开关（切换会话后要跟着变的那批 UI）。 */
    view: {
        isOpen: () => boolean;
        reading:(id:string)=>boolean;
        ensureOpen: () => void;
        /** 头部弹层当前种类（团队 / 后台终端）：切会话要收起，它是「上个会话的」列表。 */
        chipKind: () => string;
        /** 群聊 / 会话视图切换器（`groupBridge`）。 */
        group: () => any;
        chrome: Omit<AISessionPresentationDeps['chrome'], 'isOpen' | 'controller'>;
        hideChipsPop: () => void;
        setStickBottom: (value: boolean) => void;
        /** 进入会话时把待答的非阻塞提问弹回接管区：切换收尾与启动恢复（onBootLoaded）两处都调，内存里的卡片记录靠它重建。 */
        reopenPendingAsk: (session: any) => void;
    };
    /** 会话生命周期：补水、最近使用、淘汰、活动会话写口、模型与未读同步。 */
    lifecycle: {
        ensureLoaded: (session: any) => Promise<boolean>;
        touch: (id: string) => void;
        evict: () => void;
        setActive: (id: string, reason: string) => void;
        selection: AISessionActivationDeps['selection'];
        creation: AISessionActivationDeps['creation'];
        boot: Omit<AISessionPresentationDeps['boot'], 'adopt'>;
        syncWatch: (id: string) => void;
        syncModel: (session: any) => void;
        discardVirgin: (session: any) => void;
    };
    /** 流与压缩运行时：后台轮次的停止入口要靠这一组按会话判定。 */
    runtime: {
        streams: ReadonlyMap<string, unknown>;
        starting: (id: string) => boolean;
        /** 渲染窗口表（{start, len}）：与宿主 re-render 共管，只给一个写口与一个删口。 */
        renderWindows: Map<any, any>;
        stopGeneration: (...args: any[]) => any;
        cancelStartingTurn: (...args: any[]) => any;
        compactOf: (sessionId: string) => any;
        cancelOneShot: () => void;
        cancelCompactPreparation: (sessionId: string) => boolean;
        inboxWaiters: () => any;
        /** B13：会话级流的镜像与回合状态广播（宿主持有）。 */
    };
    /** 写权租约与磁盘日志（回退是安全路径：没有租约就不裁历史）。 */
    lease: {
        releaseTurn: (...args: any[]) => any;
        releaseLeaseNow: (...args: any[]) => any;
        ownerLabel: () => string;
        sameLogStat: (a: any, b: any) => boolean;
        reloadSession: (session: any) => Promise<boolean>;
    };
    /** 会话动作（列表右键菜单 / 操作条 / 分支与归档的出口）。 */
    actions: {
        switchSession: (...args: any[]) => any;
        toggleSessionPin: (...args: any[]) => any;
        renameSession: (...args: any[]) => any;
        setSessionGroup: (...args: any[]) => any;
        renameSessionGroup: (...args: any[]) => any;
        dissolveSessionGroup: (...args: any[]) => any;
        newSessionInGroup: (...args: any[]) => any;
        exportSession: (...args: any[]) => any;
        showSessionDiagnostics: (...args: any[]) => any;
        archiveSession: (...args: any[]) => any;
        deleteSession: (...args: any[]) => any;
        vacuumSessionArchive: (...args: any[]) => any;
        newSession: (...args: any[]) => any;
        newSessionInWorkspace: (...args: any[]) => any;
        /** 新建聊天（聊天模式会话）：侧栏「聊天」段的入口。 */
        newChatSession: (...args: any[]) => any;
        /** 菜单「更多 → 重新生成标题」：显式重算一次会话标题（不吃自动开关 / 节流 / 钉住）。 */
        regenerateTitle: (...args: any[]) => any;
        getVisibleSessions: () => any[];
    };
    /** 宿主人格化出口（面板 options 注入的那批：提示 / 确认 / 复制 / 右键菜单 / 审计）。 */
    host: {
        /** B13：归档溢出提示 / 起轮失败文案 / 插件钩子与诊断日志。 */
        archiveNotice: {notifyArchiveOverflow: (n: number) => void};
        turnStartFailureText: (result: any, opts?: any) => string;
        flash: (...args: any[]) => void;
        askConfirm: (...args: any[]) => any;
        copyText: (...args: any[]) => any;
        showContextMenu: any;
        workspaceMenu: any;
        logActivity: (...args: any[]) => any;
    };
    /** 输入区：读 / 灌草稿要走宿主 composer 与命令面板（懒取，两者都构造在本工厂之后）。 */
    composer: {
        mod: () => any;
        slash: () => any;
        isVirgin: (session: any) => boolean;
    };
    /** 待生效状态（宿主自持；切会话的并发守卫靠 `switchId` 的读回）。 */
    pending: {
        switchId: ReturnType<typeof createAISessionSelection>['switchId'];
        seq: ReturnType<typeof createAISessionSelection>['seq'];
        edit: {set: (value: any) => void};
    };
    /** 消息队列与通知。 */
    queue: {message: (id: string) => void; clear: (id: string) => void};
    notify: {
        badge: (...args: any[]) => any;
        sideChatHosts: (sessionId: string) => void;
    };
    /** 持久化出口：会话落盘 / 配置落盘 / 日志排队。 */
    persist: {
        /** B28：淘汰 / 补水定时器 / 列表重绘都归 ai-session-hydration-controller，这里只剩落盘出口。 */
        sessions: (target?: any) => void;
        config: () => void;
        queueLogSave: (session: any) => void;
    };
    /** 生成 / 压缩忙判定（回退的前置闸）。 */
    isBusy: (sessionId: string, opts: {includeCompactStarting?: boolean}) => boolean;
    backend: any;
    /** 定时任务域（会话条目上的定时胶囊惰性取）。 */
    schedule: () => any;
    /** 支线对话域（打开 / 提升）与标签页出口（悬浮窗里是 null）。 */
    sidechat: {mod: () => any; outlet: () => any};
    /** 会话信箱（未消费条数 / 清空 / 切换时冲刷）。 */
    notices: () => any;
};

export type SessionDomain = {
    // B13 长尾函数（从 ai-panel.js 迁入，调用点沿用原名）。
    defaultModelEntry: () => any;
    defaultProfile: () => any;
    pushArchivedMessages: (session: any, moved: any[]) => number;
    flashTurnStartFailure: (result: any, opts?: any) => void;
    syncComposerContext: (showOthers?: boolean) => void;
    sessionList: any;
    sessionNavigation: ReturnType<typeof createAISessionNavigation>;
    activation: ReturnType<typeof createAISessionActivation>;
    presentation: ReturnType<typeof createAISessionPresentation>;
    sessionRewind: any;
    composerDrafts: any;
    sessionHistory: any;
};

export function createSessionDomain(ports: SessionPorts): SessionDomain {
    const el = ports.el;
    el.headTitleEdit?.addEventListener('click', () => ports.actions.renameSession());
    /** 宿主的 composer 模块：构造在本工厂之后，每次用都现取（端口不存快照）。 */
    const composer = () => ports.composer.mod();

    // ---------- 会话列表（ai-session-list）----------
    // sessions 只读经 getSessions，贴底经 view.setStickBottom；渲染窗口只给「设一个」的写口。
    const sessionListMod = createAISessionList({
        ui: ports.ui,
        el,
        sessionListEl: ports.els.list,
        // 会话过滤（漏斗 + 过滤行 + 输入）：交互与状态都在会话列表域内
        sessionFilterBtn: ports.els.filterBtn,
        sessionFilterRow: ports.els.filterRow,
        sessionFilterInput: ports.els.filterInput,
        // 只露「设渲染窗口」一个写口：表本身与宿主 re-render 共管，不给模块拿 Map
        setRenderWindow: (sessionId: string, state) => { ports.runtime.renderWindows.set(sessionId, state); },
        streams: ports.runtime.streams,
        backend: ports.backend,
        // 支线对话（阶段 F）与会话信箱（阶段 H）：构造在本模块之后，惰性转发
        side: {
            outlet:ports.sidechat.outlet, open: opts => ports.sidechat.mod().openSideChat(opts),
            drafts: () => ports.sidechat.mod().sideDraftRows(),
            reopen: id => ports.sidechat.mod().reopenDraft(id),
            promote: session => ports.sidechat.mod().promoteSideChat(session),
        },
        clearMailbox: (...args: any[]) => ports.notices().clearMailbox(...args),
        pendingNoticeCount: (...args: any[]) => ports.notices().outstandingCount(...args),
        // 后台轮次的停止入口（§4.14.2）：streams 按会话隔离，停谁都不用切视图
        flash: ports.host.flash,
        copyText: ports.host.copyText,
        stop: {
            action: id => sessionStopAction(ports.runtime.streams.get(id), ports.runtime.starting(id),
                !!compactRunOf(id), compactStartingOf(id)),
            request: (id, action) => {
                const runtime = ports.runtime;
                if (action === 'generate') {
                    const stream = runtime.streams.get(id) as {stopped?: boolean; finished?: boolean} | undefined;
                    if (!stream || stream.finished || stream.stopped) return '';
                    runtime.stopGeneration(stream, true);
                    return stream.stopped ? '已请求停止生成' : '';
                }
                if (action === 'starting' && runtime.cancelStartingTurn(id)) {
                    runtime.inboxWaiters()?.cancel?.(id);
                    return '已取消准备中的发送';
                }
                if (action === 'compact' && runtime.compactOf(id)) {
                    runtime.cancelOneShot();
                    return runtime.compactOf(id) ? '已请求取消压缩' : '已取消压缩';
                }
                return action === 'preparing' && runtime.cancelCompactPreparation(id) ? '已取消准备中的压缩' : '';
            },
        },
        aiWorkspaceKey,
        aiWorkspaceName,
        sessionWorkspacePath: ports.workspace.pathOf,
        sessionUseDisk: ports.workspace.useDisk,
        // 首次读盘未完成：列表给加载态，别把占位会话当列表画出来（启动闪烁的根因之一）
        sessionsPending,
        // 条数单一来源：懒加载占位读 meta 缓存，已载体的现算
        messageCount: sessionMessageCount,
        currentSession: ports.sessions.current,
        // **窗口绑定**的工作区（多工作区下恒空）。会话列表用它算 activeSessionByWorkspace 的
        // key 与「当前工作区分组」——这两件事本来就是窗口级语义，不是「当前在哪个目录」。
        // 名字带 window 前缀是刻意的：它曾被误当作「当前根」注入给 Git 入口等模块，
        // 结果那些功能在多工作区下永久失效（实测）。
        windowWorkspacePath: ports.workspace.windowPath,
        // 「聚焦会话所在工作区」的路径：默认展开哪个分组由它决定。
        // **直接读当前会话的 workspace**，不经过 viewRoot()（= lastFocusedRoot）——
        // 后者由 followActiveSession 在异步阶段才设置，第一帧渲染时还是空，会先落到
        // 「名字序第一组」，几帧后才纠正，用户能肉眼看到分组先展开别的再收起的跳动。
        // 会话对象在启动恢复时就带着 workspace，第一帧即可命中。
        focusedWorkspaceKey: () => {
            // 不用 currentSession()：它末尾有 `|| sessions[0]` 兜底，active 还没恢复时会
            // 返回列表第一条会话（可能是别的工作区），照样跳一次。这里只认 active 精确命中的那条。
            const id = ports.sessions.activeId();
            const sess = id ? sessionList().find((s) => s.id === id) : null;
            const own = ports.workspace.pathOf(sess);
            if (own) return own;
            // 当前会话没有工作区（沙盒 / 尚未就绪）→ 退回视图根，再不行交给调用方兜底
            return ports.workspace.viewRoot();
        },
        reading: ports.view.reading,
        ensureOpen: ports.view.ensureOpen,
        persistSessions: (target) => ports.persist.sessions(target),
        sessionById: ports.sessions.byId,
        // 惰性转发：sessionHasLiveBgJob 别名随子代理域构造于本模块之后
        sessionHasLiveBgJob: (...args: any[]) => ports.sessions.hasLiveBgJob(...args),
        switchSession: ports.actions.switchSession,
        toggleSessionPin: ports.actions.toggleSessionPin,
        renameSession: ports.actions.renameSession,
        setSessionGroup: (...args: any[]) => ports.actions.setSessionGroup(...args),
        renameSessionGroup: (...args: any[]) => ports.actions.renameSessionGroup(...args),
        dissolveSessionGroup: (...args: any[]) => ports.actions.dissolveSessionGroup(...args),
        newSessionInGroup: ports.actions.newSessionInGroup,
        exportSession: ports.actions.exportSession,
        showSessionDiagnostics: ports.actions.showSessionDiagnostics,
        archiveSession: ports.actions.archiveSession,
        deleteSession: ports.actions.deleteSession,
        // 右键「瘦身归档」（≥16 MB）：vacuum 出栈归档 + 内存对账，面板侧统一守卫与提示
        vacuumSessionArchive: (...args: any[]) => ports.actions.vacuumSessionArchive(...args),
        // 右键「更多 → 重新生成标题」：显式重算一次（返回 false = 暂时无法发起）
        regenerateTitle: (...args: any[]) => ports.actions.regenerateTitle(...args),
        newSession: ports.actions.newSession,
        newSessionInWorkspace: ports.actions.newSessionInWorkspace,
        newChatSession: (...args: any[]) => ports.actions.newChatSession(...args),
        showContextMenu: ports.host.showContextMenu,
        workspaceMenu: ports.host.workspaceMenu,
        getSessions: () => ports.actions.getVisibleSessions(),
        setStickBottom: (value: boolean) => { ports.view.setStickBottom(value); },
        onBadgeChange: (...args: any[]) => ports.notify.badge(...args),
        getScheduleMod: () => ports.schedule(),
    });
    // 会话自定义标签：审计留痕与宿主确认框在列表挂载后注入（不往 AISessionListDeps 增键、不碰 ai-panel）
    sessionListMod.tagsView.attachHost({
        logEvent: (channel: string, id: string, detail: Record<string, unknown>, meta: Record<string, unknown>) =>
            ports.host.logActivity(channel, id, detail, meta),
        confirm: (message: string, onOk: () => void, okLabel?: string, opts?: unknown, tone?: string) =>
            ports.host.askConfirm(message, onOk, okLabel, opts, tone),
    });

    // ---------- 输入框草稿（ai-composer-drafts）----------
    // 两张草稿表随模块自持；宿主只提供「读/写输入区」与两个判定。
    const composerDrafts = createAIComposerDrafts({
        readComposer: () => ({text: el.input ? String(composerControl(el.input).value || '') : '',
            attachments: composer().getAttachments(), links: composer().rich?.sessionSpans()}),
        applyDraft: (draft) => {
            const missing=draft?.attachments.find(item=>item?.kind==='missing-media');
            if (missing) ports.host.flash(missing.label,true);
            else if (draft?.detached) ports.host.flash('部分行内引用仅恢复为文字，请重新附加');
            composer().setAttachments(draft ? draft.attachments.slice() : []);
            if (el.input) {
                if (draft?.links?.length && composer().rich) composer().rich.reset(draft.text,draft.links);
                else composerControl(el.input).value = draft ? draft.text : '';
                // 程序化写值也要走一遍 input 事件：否则依赖「输入区有字/空」的视图（预测下一句
                // 覆盖层、发送态、上下文估算）停在旧状态——实测切窗口回来草稿被恢复，覆盖层压在
                // 已输入的文字上。发事件比逐个调更稳：宿主那边只有一个入口。
                el.input.dispatchEvent(new Event('input', {bubbles: true}));
            }
            composer().resizeInput();
            composer().renderAttachments();
            ports.composer.slash().hideSlash();
        },
        isVirginSession: (session: any) => ports.composer.isVirgin(session),
        workspaceKeyOf: (session: any) => aiWorkspaceKey(ports.workspace.pathOf(session)),
    });

    // ---------- 会话回退（ai-session-rewind，安全路径）----------
    // 忙则拒 / 写权租约 / 重读后按 _mid 重新定位 / 截断落盘 / finally 释放——四步顺序在模块里，
    // 少一步就会两个窗口互相覆盖。这里只给能力。
    const sessionRewind = createAISessionRewind({
        currentSession: ports.sessions.current,
        busy: {
            isBusy: (sessionId: string, opts) => ports.isBusy(sessionId, opts),
            compactOf: (sessionId: string) => ports.runtime.compactOf(sessionId),
            compactPreparing: () => compactPreparationSessionId(),
        },
        flash: (...args: any[]) => ports.host.flash(...args),
        askConfirm: (...args: any[]) => ports.host.askConfirm(...args),
        backend: ports.backend,
        lease: {
            acquire: (sessionId: string, purpose: string, owner: string, waitMs: number) =>
                ports.backend.AISessionLeaseAcquire(sessionId, purpose, owner, waitMs),
            release: (sessionId: string) => ports.lease.releaseTurn(sessionId),
            releaseNow: (sessionId: string) => ports.lease.releaseLeaseNow(sessionId),
            ownerLabel: () => ports.lease.ownerLabel(),
            usesDisk: () => ports.workspace.useDisk(),
        },
        sameLogStat: (a: any, b: any) => ports.lease.sameLogStat(a, b),
        reloadSession: (session: any) => ports.lease.reloadSession(session),
        host: {
            persistSessions: () => ports.persist.sessions(),
            queueLogSave: (session: any) => ports.persist.queueLogSave(session),
            dropRenderWindows: (sessionId: string) => { ports.runtime.renderWindows.delete(sessionId); },
            clearQueue: (sessionId: string) => ports.queue.clear(sessionId),
            setPendingEdit: (value: any) => { ports.pending.edit.set(value); },
        },
        ui: {
            stickBottom: () => ports.view.setStickBottom(true),
            renderMessages: (force: boolean) => ports.ui.renderMessages(force),
            updateContextCount: () => ports.ui.updateContextCount(),
            updateComposerState: () => ports.ui.updateComposerState(),
            updateComposerTakeover: (force?: boolean) => ports.ui.updateComposerTakeover(force),
            notifySideChatHosts: (sessionId: string) => ports.notify.sideChatHosts(sessionId),
            renderSessionList: () => sessionListMod.renderSessionList(),
        },
    });

    // 归属、草稿、订阅和切换只复用本窗口现有端口；构造时不读取面板、输入框。
    const activation = createAISessionActivation({
        sessions: {
            pending: sessionsPending, current: ports.sessions.current, visible: ports.actions.getVisibleSessions,
            busy: id => ports.isBusy(id, {}), isVirgin: ports.composer.isVirgin,
            discardVirgin: ports.lifecycle.discardVirgin,
        },
        workspace: {
            windowPath: ports.workspace.windowPath, pathOf: ports.workspace.pathOf, viewRoot: ports.workspace.viewRoot,
            open: ports.workspace.open, multi: ports.workspace.multi, name: aiWorkspaceName, errorText: ports.workspace.errorText,
        },
        selection: ports.lifecycle.selection,
        drafts: composerDrafts,
        creation: ports.lifecycle.creation,
        effects: {
            persist: () => ports.persist.sessions(), saveConfig: ports.persist.config,
            clearEdit: () => ports.pending.edit.set(null),
            switchTo: (id, origin) => sessionNav.switchTo(id, origin),
            logCreation: session => ports.host.logActivity('ai.session', session.id,
                {op: 'create', title: session.title || ''}, {actor: 'user', source: 'user'}),
        },
        view: {
            showSession: () => {
                const group = ports.view.group();
                if (group.getPanelView() !== 'session') group.setPanelView('session');
            },
            typing: () => !!(el.input && String(composerControl(el.input).value || '').trim()) || composer().getAttachments().length > 0,
            focus: () => el.input?.focus(), flash: ports.host.flash,
            renderList: () => sessionListMod.renderSessionList(),
            reveal: session => sessionListMod.revealSession(session.id, session),
            sync: () => presentation.syncActiveSessionUI(),
        },
    });

    const presentation = createAISessionPresentation({
        ui: ports.ui,
        sessions: {
            current: ports.sessions.current, list: ports.sessions.list, activeId: ports.sessions.activeId,
            syncWatch: ports.lifecycle.syncWatch, evict: ports.lifecycle.evict,
        },
        chrome: {...ports.view.chrome, isOpen: ports.view.isOpen, controller: () => sessionNav.view},
        boot: {
            ...ports.lifecycle.boot,
            adopt: activation.adoptWorkspaceSession,
            // 启动恢复的活动会话不经过切换，待答的非阻塞提问在这里补一次弹回
            reopenPendingAsk: () => {
                const current = ports.sessions.current();
                if (current) ports.view.reopenPendingAsk(current);
            },
        },
    });

    // ---------- 前台会话切换（ai-session-navigation）----------
    // 六个切换入口的收口处：世代令牌 / 草稿 / 支线重定向。三个宿主状态走 getter/setter。
    const sessionNav = createAISessionNavigation({
        seq: ports.pending.seq,
        sessions: {
            list: () => sessionList(),
            byId: (sid: string) => ports.sessions.byId(sid),
            current: () => ports.sessions.current(),
        },
        hydrate: (session: any) => ports.lifecycle.ensureLoaded(session),
        workspace: {
            syncTo: activation.syncWorkspaceToSession,
            adopt: activation.adoptWorkspaceSession,
        },
        drafts: {
            save: (sid: string) => composerDrafts.save(sid),
            load: (sid: string, session: any) => composerDrafts.load(sid, session),
            discardVirgin: (session: any) => ports.lifecycle.discardVirgin(session),
        },
        session: {
            setActive: (sid: string, reason: string) => ports.lifecycle.setActive(sid, reason),
            syncWatch: (sid: string) => ports.lifecycle.syncWatch(sid),
            syncModel: (session: any) => ports.lifecycle.syncModel(session),
            // 未读清零是会话列表域的方法（宿主那层只是同名转发）
            clearUnread: (session: any) => sessionListMod.clearSessionUnread(session),
            touch: (sid: string) => ports.lifecycle.touch(sid),
            scheduleEvict: () => ports.lifecycle.evict(),
        },
        ui: {
            body: el.messages,
            renderList: () => sessionListMod.renderSessionList(),
            followTail:()=>ports.view.setStickBottom(true),
            syncActiveUi: keep=>presentation.syncActiveSessionUI(keep),
            refreshUi: presentation.refreshSessionUI,
            hideChipsPop: () => ports.view.hideChipsPop(),
            viewOf: () => ports.view.group().getPanelView(),
            setPanelView: (view: string) => ports.view.group().setPanelView(view),
            inlineEditOf: () => inlineEditOf(),
            setInlineEdit: (edit: any) => setInlineEdit(edit),
            reopenPendingAsk: (session: any) => ports.view.reopenPendingAsk(session),
        },
        // 每次切会话才判定「有没有标签页出口」（约定②：做成 getter，构造期判定会永远是空）
        sideChat: {
            get openTab() {
                const outlet = ports.sidechat.outlet();
                return typeof outlet === 'function' ? (info: any) => outlet(info) : undefined;
            },
        },
        pendingSwitch: ports.pending.switchId,
        pendingEdit: {set: (edit: any) => { ports.pending.edit.set(edit); }},
        chipsPop: {kind: () => ports.view.chipKind()},
        persistSessions: () => ports.persist.sessions(),
        saveConfig: () => ports.persist.config(),
        logActivity: (...args: any[]) => ports.host.logActivity(...args),
        flash: (...args: any[]) => ports.host.flash(...args),
        sessionBackingWorkspace: (...args: any[]) => ports.workspace.backing(...args),
        flushMessageQueue: (sid: string) => ports.queue.message(sid),
        flushAgentNotices: (sid: string) => ports.notices().flushNotices(sid),
    });

    // ---------- 会话历史查询（ai-session-history）----------
    // 数据源（磁盘 JSONL → 内存会话）、归档 sidecar 拼接、硬预算截断都在模块里；
    // 这里只注入后端与存储模式两个活引用。
    const sessionHistory = createAISessionHistory({
        backend: () => ports.backend,
        sessionUseDisk: () => ports.workspace.useDisk(),
    });

// ---------- B13 长尾函数体（配置默认；存储模式与 legacy 加载已迁 B35 控制器）----------
    function defaultModelEntry() {
        // autoFilled=true：新条目还没被手改，填模型 ID 时允许配置表接管窗口/能力
        return normalizeModelEntry({autoFilled: true}, () => aiNowId('model-'));
    }

    function defaultProfile() {
        return {
            id: aiNowId('profile-'),
            name: '配置',
            provider: 'openai',
            baseURL: '',
            apiKey: '',
            temperature: 0.7,
            proxy: '',
            extraHeaders: {},
            models: [defaultModelEntry()],
            lastModelId: '',
            // 额度查询配置（cc-switch 式账号额度外显）：归一化进 ai-config-model
            usage: normalizeUsageConfig(null),
            // 旧字段镜像（仅旧版本 exe 回滚时读取）
            model: '',
            maxTokens: 4096,
            thinking: false,
            thinkingBudget: 8000,
            reasoningEffort: '',
            contextWindow: 128000,
        };
    }

    // B35：旧存储（storageMode / legacy 加载 / 迁移记录 / 到期清理 / 整包写盘）整体迁入
    // `session/ai-session-persistence.ts`。本工厂只保留「装配」，不再持有任何存储策略位。

// ---------- B13 长尾函数体（批二：淘汰 / 流注册表 / hydration / 归档）----------
    function pushArchivedMessages(session: any, moved: any[]): number {
        if (!session || !moved || !moved.length) return 0;
        const list = (session.archived || []).concat(moved);
        const overflow = Math.max(0, list.length - AI_ARCHIVE_LIMIT);
        session.archived = overflow ? list.slice(-AI_ARCHIVE_LIMIT) : list;
        // _archivedMids 必须与 archived 同长同序：整份重写按位置取 mid，错位会给归档消息
        // 分配别人的 mid（重复追加 / truncate 截错内容）。
        if (Array.isArray(session._archivedMids)) {
            session._archivedMids = session.archived.map((message: any) => aiTextOf(message && message._mid));
        }
        if (overflow) ports.host.archiveNotice.notifyArchiveOverflow(overflow);
        return overflow;
    }

    function flashTurnStartFailure(result: any, opts?: any): void {
        const text = ports.host.turnStartFailureText(result, opts);
        if (text) ports.host.flash(text, true);
    }

    const syncComposerContext = createComposerSessionContext(ports);
    return {syncComposerContext, sessionList: sessionListMod, sessionNavigation: sessionNav, activation, presentation, sessionRewind, composerDrafts, sessionHistory,
        defaultModelEntry, defaultProfile, pushArchivedMessages,
        flashTurnStartFailure};
}
