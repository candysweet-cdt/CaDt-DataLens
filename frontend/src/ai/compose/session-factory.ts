// session-factory.ts：session 域的组合工厂（组合工厂改造 B3）。
//
// 承接「会话列表 / 前台会话切换 / 会话回退 / 输入框草稿 / 会话历史查询」五个模块的**装配**。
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
import {createAISessionRewind} from '../session/ai-session-rewind.ts';
import {createAIComposerDrafts} from '../session/ai-composer-drafts.ts';
import {createAISessionHistory} from '../session/ai-session-history.ts';
// 纯函数与模块级状态：直连（与 `ai-panel.js` 用的是同一份实现）。
import {sessionList} from '../session/ai-session-list-state.ts';
import {workspaceKey as aiWorkspaceKey} from '../session/ai-session-scope.ts';
import {nextSwitchSeq, isSwitchCurrent} from '../session/ai-session-inflight.ts';
import {compactPreparationSessionId} from '../session/ai-compact-flow.ts';
import {aiWorkspaceName, sessionsPending} from '../panel/pure-imports.ts';
import {sessionMessageCount} from '../panel/pure-misc.ts';
import {inlineEditOf, setInlineEdit} from '../chat/ai-inline-edit-state.ts';
// B13 长尾函数迁入：纯函数与存储常量直连（与 `ai-panel.js` 用的是同一份实现）。
import {aiNowId, aiTextOf} from '../core/ai-constants.ts';
import {normalizeModelEntry, normalizeUsageConfig} from '../core/ai-config-model.ts';
import {kvGet, kvGetJson, kvRemove, kvSet, kvSetJson} from '../../core/kv-store.ts';
import {AI_SESSIONS_KEY, AI_STORAGE_MODE_KEY, AI_SESSION_MIGRATED_AT_KEY, AI_SESSION_MIGRATED_IDS_KEY, AI_LEGACY_KEEP_DAYS, AI_LEGACY_SESSION_LIMIT} from '../core/ai-constants.ts';
import {normalizeSession} from '../session/ai-session-normalize.ts';
import {isTransientSession, isNoWorkspaceSession} from '../session/ai-session-scope.ts';
import {inferSessionWorkspace} from '../panel/pure-imports.ts';
// B13 批二：归档上限 / hydration 上限 / 失败文案等纯常量与纯函数直连。
import {AI_ARCHIVE_LIMIT} from '../core/ai-constants.ts';
import {pickEvictable} from '../session/ai-session-hydration.ts';
import {sessionActivityTs} from '../session/ai-session-store.ts';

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
        readyCount: () => number;
        armReady: (p: Promise<any>) => void;
    };
    /** 工作区归属与存储模式（`useDisk` 是「磁盘模式」判定，回退的写权租约靠它）。 */
    workspace: {
        pathOf: (session: any) => string;
        windowPath: () => string;
        useDisk: () => boolean;
        viewRoot: () => string;
        syncTo: (session: any) => any;
        adopt: () => boolean;
        backing: (...args: any[]) => any;
    };
    /** 面板视图刷新与开关（切换会话后要跟着变的那批 UI）。 */
    view: {
        isOpen: () => boolean;
        ensureOpen: () => void;
        /** 头部弹层当前种类（团队 / 后台终端）：切会话要收起，它是「上个会话的」列表。 */
        chipKind: () => string;
        /** 群聊 / 会话视图切换器（`groupBridge`）。 */
        group: () => any;
        syncActiveUi: (...args: any[]) => any;
        refreshUi: () => void;
        hideChipsPop: () => void;
        setStickBottom: (value: boolean) => void;
    };
    /** 会话生命周期：补水、最近使用、淘汰、活动会话写口、模型与未读同步。 */
    lifecycle: {
        ensureLoaded: (session: any) => Promise<boolean>;
        touch: (id: string) => void;
        evict: () => void;
        setActive: (id: string, reason: string) => void;
        syncWatch: (id: string) => void;
        syncModel: (session: any) => void;
        discardVirgin: (session: any) => void;
    };
    /** 流与压缩运行时：后台轮次的停止入口要靠这一组按会话判定。 */
    runtime: {
        streams: Map<any, any>;
        /** 渲染窗口表（{start, len}）：与宿主 re-render 共管，只给一个写口与一个删口。 */
        renderWindows: Map<any, any>;
        stopGeneration: (...args: any[]) => any;
        cancelStartingTurn: (...args: any[]) => any;
        compactOf: (sessionId: string) => any;
        cancelOneShot: () => void;
        cancelCompactPreparation: (sessionId: string) => boolean;
        inboxWaiters: () => any;
        /** B13：会话级流的镜像与回合状态广播（宿主持有）。 */
        syncView: () => any;
        onTurnState: (running: boolean, sessionId: string, isCurrent: boolean) => void;
        clearUnread: (session: any) => void;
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
        getVisibleSessions: () => any[];
        openOrchestrationTab: (...args: any[]) => any;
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
        switchId: {get: () => string; set: (id: string) => void};
        edit: {set: (value: any) => void};
    };
    /** 消息队列与通知。 */
    queue: {message: (id: string) => void; clear: (id: string) => void};
    notify: {
        badge: (...args: any[]) => any;
        switchListeners: (id: string) => void;
        sideChatHosts: (sessionId: string) => void;
    };
    /** 持久化出口：会话落盘 / 配置落盘 / 日志排队。 */
    persist: {
        /** B13：hydrated LRU 的访问表 / 会话存储器 / 列表重画定时。 */
        hydratedAccess: Map<string, number>;
        store: {canStub: (s: any) => boolean; stubSession: (s: any) => boolean};
        evictProtectedIds: () => Set<string>;
        refreshTimer: {get: () => number; set: (v: number) => void};
        renderList: () => void;
        sessions: () => void;
        config: () => void;
        queueLogSave: (session: any) => void;
        /** B13：legacy 快照写失败的用户提示。 */
        storageFailed: () => void;
        /** B13：存储回退标记与写失败节流（活引用，不自持副本）。 */
        fallback: {get: () => boolean};
        failedAt: {get: () => number; set: (v: number) => void};
        showNote: (text: string, isError?: boolean) => void;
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
    storageMode: () => string;
    legacySessionsRaw: () => any[];
    loadLegacySessions: (rawList?: any) => any[];
    migratedSessionIDs: () => Set<string>;
    markMigratedSessionIDs: (ids: any[]) => void;
    cleanupLegacySessions: () => void;
    pickSessionToDrop: (list: any[], protectedId: string) => number;
    persistLegacySessions: () => void;
    effectiveStorageMode: () => string;
    pushArchivedMessages: (session: any, moved: any[]) => number;
    evictColdSessions: () => void;
    scheduleSessionListRefresh: () => void;
    notifyTurnState: (running: boolean, sessionId: string, isCurrent: boolean) => void;
    attachStream: (next: any) => any;
    detachStream: (next: any) => void;
    flashTurnStartFailure: (result: any, opts?: any) => void;
    startupHydrateTargets: () => any[];
    sessionList: any;
    sessionNavigation: any;
    sessionRewind: any;
    composerDrafts: any;
    sessionHistory: any;
};

export function createSessionDomain(ports: SessionPorts): SessionDomain {
    const el = ports.el;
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
        setRenderWindow: (sessionId: string, state: any) => { ports.runtime.renderWindows.set(sessionId, state); },
        streams: ports.runtime.streams,
        backend: ports.backend,
        // 支线对话（阶段 F）与会话信箱（阶段 H）：构造在本模块之后，惰性转发
        openSideChat: (...args: any[]) => ports.sidechat.mod().openSideChat(...args),
        openOrchestrationTab: ports.actions.openOrchestrationTab,
        promoteSideChat: (...args: any[]) => ports.sidechat.mod().promoteSideChat(...args),
        clearMailbox: (...args: any[]) => ports.notices().clearMailbox(...args),
        pendingNoticeCount: (...args: any[]) => ports.notices().outstandingCount(...args),
        // 后台轮次的停止入口（§4.14.2）：streams 按会话隔离，停谁都不用切视图
        flash: ports.host.flash,
        copyText: ports.host.copyText,
        stopSessionTurn: (sessionId: string) => {
            const target = sessionId ? (ports.runtime.streams.get(sessionId) || null) : null;
            if (target) {
                ports.runtime.stopGeneration(target);
                return;
            }
            if (ports.runtime.cancelStartingTurn(sessionId)) {
                const waiters = ports.runtime.inboxWaiters();
                if (waiters && typeof waiters.cancel === 'function') waiters.cancel(sessionId);
                ports.host.flash('已取消准备中的发送');
                return;
            }
            if (ports.runtime.compactOf(sessionId)) {
                ports.runtime.cancelOneShot();
                return;
            }
            if (ports.runtime.cancelCompactPreparation(sessionId)) ports.host.flash('已取消准备中的压缩');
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
            // 当前会话没有工作区（沙盒 / 临时 / 尚未就绪）→ 退回视图根，再不行交给调用方兜底
            return ports.workspace.viewRoot();
        },
        isOpen: ports.view.isOpen,
        ensureOpen: ports.view.ensureOpen,
        persistSessions: ports.persist.sessions,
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
        newSession: ports.actions.newSession,
        newSessionInWorkspace: ports.actions.newSessionInWorkspace,
        showContextMenu: ports.host.showContextMenu,
        workspaceMenu: ports.host.workspaceMenu,
        getSessions: () => ports.actions.getVisibleSessions(),
        setStickBottom: (value: boolean) => { ports.view.setStickBottom(value); },
        onBadgeChange: (...args: any[]) => ports.notify.badge(...args),
        getScheduleMod: () => ports.schedule(),
    });

    // ---------- 输入框草稿（ai-composer-drafts）----------
    // 两张草稿表随模块自持；宿主只提供「读/写输入区」与两个判定。
    const composerDrafts = createAIComposerDrafts({
        readComposer: () => ({text: el.input ? String(el.input.value || '') : '', attachments: composer().getAttachments()}),
        applyDraft: (draft: any) => {
            composer().setAttachments(draft ? draft.attachments.slice() : []);
            if (el.input) el.input.value = draft ? draft.text : '';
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
            isBusy: (sessionId: string, opts: any) => ports.isBusy(sessionId, opts),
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

    // ---------- 前台会话切换（ai-session-navigation）----------
    // 六个切换入口的收口处：世代令牌 / 草稿 / 支线重定向。三个宿主状态走 getter/setter。
    const sessionNav = createAISessionNavigation({
        seq: {next: () => nextSwitchSeq(), isCurrent: (seq: number) => isSwitchCurrent(seq)},
        sessions: {
            list: () => sessionList(),
            byId: (sid: string) => ports.sessions.byId(sid),
            current: () => ports.sessions.current(),
        },
        hydrate: (session: any) => ports.lifecycle.ensureLoaded(session),
        workspace: {
            syncTo: (session: any) => ports.workspace.syncTo(session),
            adopt: () => ports.workspace.adopt(),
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
            notifySwitch: (sid: string) => ports.notify.switchListeners(sid),
        },
        ui: {
            renderList: () => sessionListMod.renderSessionList(),
            syncActiveUi: () => ports.view.syncActiveUi(),
            refreshUi: () => ports.view.refreshUi(),
            hideChipsPop: () => ports.view.hideChipsPop(),
            viewOf: () => ports.view.group().getPanelView(),
            setPanelView: (view: string) => ports.view.group().setPanelView(view),
            inlineEditOf: () => inlineEditOf(),
            setInlineEdit: (edit: any) => setInlineEdit(edit),
        },
        // 每次切会话才判定「有没有标签页出口」（约定②：做成 getter，构造期判定会永远是空）
        sideChat: {
            get openTab() {
                const outlet = ports.sidechat.outlet();
                return typeof outlet === 'function' ? (info: any) => outlet(info) : undefined;
            },
        },
        pendingSwitch: {
            get: () => ports.pending.switchId.get(),
            set: (sid: string) => { ports.pending.switchId.set(sid); },
        },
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

// ---------- B13 长尾函数体（配置默认 / 存储模式 / legacy 会话加载与淘汰）----------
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

    function storageMode() {
        return kvGet(AI_STORAGE_MODE_KEY) === 'legacy' ? 'legacy' : 'disk';
    }

    function legacySessionsRaw() {
        const raw = kvGetJson(AI_SESSIONS_KEY, []);
        return Array.isArray(raw) ? raw : [];
    }

    function loadLegacySessions(rawList?: any): any[] {
        const raw: any[] = Array.isArray(rawList) ? rawList : legacySessionsRaw();
        const out: any[] = [];
        const seen = new Set<string>();
        raw.forEach((item, index) => {
            const session = normalizeSession(item, index);
            if (!session) return;
            // 临时会话只在本次运行内可见（磁盘侧由 ai-session-disk 的 keepMeta 滤掉）：
            // legacy / 磁盘不可用回退模式同样不能把它们带回来，否则「关掉应用就没了」不成立
            // （而且下面会把空 workspace 的会话回填成工作区，等于把它收养进工作区）。
            if (isTransientSession(session)) return;
            let id = session.id;
            let suffix = 2;
            while (seen.has(id)) id = session.id + '-' + suffix++;
            session.id = id;
            seen.add(id);
            out.push(session);
        });
        while (out.length > AI_LEGACY_SESSION_LIMIT) {
            out.splice(pickSessionToDrop(out, ports.sessions.activeId()), 1);
        }
        // 老会话没有 workspace：用其他会话已知的工作区 + 本会话的变更路径做一次温和回填。
        const knownWorkspaces: string[] = [];
        for (const session of out) {
            if (session.workspace && !knownWorkspaces.includes(session.workspace)) knownWorkspaces.push(session.workspace);
        }
        for (const session of out) {
            // 无工作区会话要持久保留，但不能在 legacy 回填里被收养进工作区（临时会话已在上面滤掉）
            if (!session.workspace && !isNoWorkspaceSession(session)) {
                session.workspace = inferSessionWorkspace(session, knownWorkspaces);
            }
        }
        return out;
    }

    function migratedSessionIDs() {
        const raw = kvGetJson(AI_SESSION_MIGRATED_IDS_KEY, []);
        return new Set(Array.isArray(raw) ? raw.map((id) => aiTextOf(id)).filter(Boolean) : []);
    }

    function markMigratedSessionIDs(ids: any[]): void {
        const set = migratedSessionIDs();
        for (const id of ids || []) if (id) set.add(aiTextOf(id));
        // 只留最近 2000 条：迁移标记是尽力而为的去重辅助，写不进不影响迁移本身
        kvSetJson(AI_SESSION_MIGRATED_IDS_KEY, Array.from(set).slice(-2000));
    }

    function cleanupLegacySessions() {
        if (storageMode() === 'legacy') return;
        const at = Number(kvGet(AI_SESSION_MIGRATED_AT_KEY)) || 0;
        if (!at || Date.now() - at < AI_LEGACY_KEEP_DAYS * 86400000) return;
        kvRemove(AI_SESSIONS_KEY);
        kvRemove(AI_SESSION_MIGRATED_IDS_KEY);
    }

    function pickSessionToDrop(list: any[], protectedId: string): number {
        if (!list.length) return -1;
        const oldest = (pool: any[]): number => {
            let best = -1;
            let bestAt = Infinity;
            pool.forEach((session, index) => {
                const at = sessionListMod.sessionActivity(session) || Number(session.createdAt) || 0;
                if (at < bestAt) {
                    bestAt = at;
                    best = index;
                }
            });
            return best;
        };
        const archivedIndexes: number[] = [];
        const liveIndexes: number[] = [];
        list.forEach((session, index) => {
            (session && session.archivedAt ? archivedIndexes : liveIndexes).push(index);
        });
        const archivedPick = oldest(archivedIndexes.map((index) => list[index]));
        if (archivedPick >= 0) return archivedIndexes[archivedPick];
        const safeLive = liveIndexes.filter((index) => !protectedId || list[index].id !== protectedId);
        const pick = oldest(safeLive.map((index) => list[index]));
        if (pick >= 0) return safeLive[pick];
        return safeLive.length ? safeLive[0] : (liveIndexes[0] ?? 0);
    }

    function persistLegacySessions() {
        let payload;
        try {
            // 下划线开头的字段是内存态的临时字段，不进整包快照（replacer 不能丢，kvSetJson 不支持）
            payload = JSON.stringify(ports.sessions.list(), (key, value) => (
                key && key.startsWith('_') ? undefined : value
            ));
        } catch (e) {
            ports.persist.storageFailed(); // 序列化失败：退化为只留内存态，并提示用户
            ports.persist.config();
            return;
        }
        if (!kvSet(AI_SESSIONS_KEY, payload)) ports.persist.storageFailed(); // 配额满 / 隐私模式
        ports.persist.config();
    }

// ---------- B13 长尾函数体（批二：淘汰 / 流注册表 / hydration / 归档）----------
    // 这两个上限原本是 ai-panel.js 的局部 const，随本批迁入（仅本闭包读者）。
    const AI_STARTUP_HYDRATE = 12;
    const AI_HYDRATED_MAX = 8;
    function effectiveStorageMode() {
        return ports.persist.fallback.get() ? 'legacy' : storageMode();
    }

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

    function evictColdSessions() {
        // legacy 模式的「列表」就是 localStorage 全量快照，没有懒加载这一层，不参与淘汰。
        if (!ports.workspace.useDisk()) return;
        const victims = pickEvictable({
            sessions: ports.sessions.list(),
            max: AI_HYDRATED_MAX,
            protectedIds: ports.persist.evictProtectedIds(),
            accessOf: (id) => Number(ports.persist.hydratedAccess.get(String(id))) || 0,
            canEvict: (session) => ports.persist.store.canStub(session),
        });
        for (const session of victims) {
            if (ports.persist.store.stubSession(session)) ports.persist.hydratedAccess.delete(String(session.id));
        }
    }

    function scheduleSessionListRefresh() {
        if (ports.persist.refreshTimer.get()) return;
        ports.persist.refreshTimer.set(setTimeout(() => {
            ports.persist.refreshTimer.set(0);
            ports.persist.renderList();
        }, 150));
    }

    function notifyTurnState(running: boolean, sessionId: string, isCurrent: boolean): void {
        if (!ports.runtime.onTurnState) return;
        try { ports.runtime.onTurnState(!!running, sessionId || '', !!isCurrent); } catch (e) {}
    }

    function attachStream(next: any): any {
        ports.runtime.streams.set(next.sessionId, next);
        // 正在看的会话开始新一轮：上一轮留下的「已完成未查看」已经没有意义，
        // 否则列表里会先显示绿点、要等用户再点一次条目才变成运行中。
        const viewed = ports.sessions.current();
        if (viewed && viewed.id === next.sessionId) ports.runtime.clearUnread(viewed);
        ports.runtime.syncView();
        ports.runtime.onTurnState(true, next.sessionId, !!(viewed && viewed.id === next.sessionId));
        return next;
    }

    function detachStream(next: any): void {
        if (next && ports.runtime.streams.get(next.sessionId) === next) ports.runtime.streams.delete(next.sessionId);
        ports.runtime.syncView();
        if (next) {
            const viewed = ports.sessions.current();
            ports.runtime.onTurnState(false, next.sessionId, !!(viewed && viewed.id === next.sessionId));
        }
    }

    function flashTurnStartFailure(result: any, opts?: any): void {
        const text = ports.host.turnStartFailureText(result, opts);
        if (text) ports.host.flash(text, true);
    }

    function startupHydrateTargets() {
        const out: any[] = [];
        const active = ports.sessions.list().find((session) => session.id === ports.sessions.activeId());
        if (active && active._stub) out.push(active);
        const recent = ports.sessions.list().slice().sort((a, b) => sessionActivityTs(b) - sessionActivityTs(a));
        for (const session of recent) {
            if (out.length >= AI_STARTUP_HYDRATE) break;
            if (session._stub && !out.includes(session)) out.push(session);
        }
        return out;
    }

    return {sessionList: sessionListMod, sessionNavigation: sessionNav, sessionRewind, composerDrafts, sessionHistory,
        defaultModelEntry, defaultProfile, storageMode, legacySessionsRaw, loadLegacySessions,
        migratedSessionIDs, markMigratedSessionIDs, cleanupLegacySessions, pickSessionToDrop, persistLegacySessions,
        effectiveStorageMode, pushArchivedMessages, evictColdSessions, scheduleSessionListRefresh,
        notifyTurnState, attachStream, detachStream, flashTurnStartFailure, startupHydrateTargets};
}
