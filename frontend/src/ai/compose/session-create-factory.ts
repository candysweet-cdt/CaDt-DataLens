// session-create-factory.ts：session 域「新建会话」入口族的函数体（组合工厂改造 B15）。
//
// 承接 ai-panel.js「会话管理」分节里的六种新建方式：常规（当前根）/ 临时 / 会话沙盒 /
// 指定工作区 / 分组内 / ⌄ 选择器（最近工作区 · 打开文件夹 · 会话沙盒）。它们原本是一组
// 互相调用的函数声明，散在宿主闭包里；搬进工厂后同一份闭包内互调不再付 deps 键
// （这正是长尾批唯一能真正压行数的原因，见 compose/README.md）。
//
// **为什么另起一个文件而不并进 session-factory.ts**：与 B4 的 session-actions-factory 同因
// ——session-factory 是 B3 的落点，并行的长尾批还在改它；另起文件把「新建入口」整块隔离，
// 合并时零冲突。两个文件都属 session 域，跨域能力仍由主文件经端口传入（compose-boundary ①）。
//
// 四条写在这里免得下次当成 bug「修掉」的约定：
//   ① 宿主状态一律经端口：`pendingEdit` 的置空、在飞切换的作废、activeSessionId 的写口、
//      `cfgWriter` 的落盘都在 main 里，本文件不存副本（compose-boundary ③）。
//   ② `newSession` 本身**没有搬**：它是 ai-panel.js 提升语义的支柱（939 行注释 + 多处构造期
//      取值），这里只经 `actions.newSession` 调宿主那一份——所以「新建会话」的行为链一个字没变。
//   ③ `sessionStore.flush()` 的「有就冲、没有就算了」判定留在宿主（端口 storeFlush 里是那段
//      三元），本文件只当它是「落盘后回调」。
//   ④ 纯函数直接 import（isTransientSession / isNoWorkspaceSession / aiNormalizePath /
//      aiWorkspaceKey / aiTextOf / isMultiWorkspace / showNewSessionPicker），不占端口键。
import {
    isNoWorkspaceSession,
    isTransientSession,
    normalizePath as aiNormalizePath,
    workspaceKey as aiWorkspaceKey,
} from '../session/ai-session-scope.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import {isMultiWorkspace} from '../../core/root-scope.ts';
import {showNewSessionPicker} from '../session/ai-new-session-picker.ts';

export type SessionCreatePorts = {
    /** 面板 DOM 引用表（输入框 / 新建按钮）。 */
    el: any;
    /** 宿主提示（复用提示 / 失败提示）。 */
    ui: {flash: (...args: any[]) => void};
    /** 后端（「打开文件夹…」的系统目录对话框）。 */
    backend: any;
    /** 宿主上下文菜单（未注入时为 null：菜单静默退化成直接新建）。 */
    showContextMenu: any;
    /** 内容视图与面板开合：新建会话即回到会话视图。 */
    view: {
        kind: () => string;
        set: (kind: string, payload?: any) => void;
        ensureOpen: () => void;
    };
    /** 会话状态读写（数组本体只读；写口是 active / 登记 / 落盘 / 操作留痕）。 */
    sessions: {
        current: () => any;
        list: () => any[];
        /** 会话列表的「展开分组并滚到可见」（多工作区下新建在哪要看得见）。 */
        reveal: (id: string, session?: any) => void;
        activeUiSync: (...args: any[]) => void;
        setActive: (...args: any[]) => any;
        registryAdd: (session: any) => void;
        /** 落盘后回调（用于跨窗口建会话前先等写盘）。 */
        storeFlush: () => any;
        persist: () => void;
        log: (...args: any[]) => void;
    };
    /** 输入框草稿（切走存 / 新建接回）。 */
    drafts: {
        save: (...args: any[]) => void;
        load: (...args: any[]) => void;
    };
    /** 会话生命周期（空会话丢弃 / 造会话数据 / 沙盒根预取）。 */
    lifecycle: {
        discardVirgin: (session: any) => void;
        create: (...args: any[]) => any;
        backing: (...args: any[]) => any;
    };
    /** 工作区口径（视图根 / 会话归属路径 / 单工作区换根）。 */
    scope: {
        viewRoot: () => string;
        pathOf: (session: any) => string;
        /** 单工作区的轻换根；多工作区下宿主侧本就是 undefined（判定留在本文件）。 */
        switchRootLight: any;
    };
    /** 待生效状态：置空 pendingEdit、作废在飞的切换意图。 */
    pending: {
        clearEdit: () => void;
        invalidateSwitch: () => void;
    };
    /** 新建 / 切换会话与配置落盘。 */
    actions: {
        newSession: () => void;
        switchSession: (...args: any[]) => any;
        saveConfig: () => void;
    };
    /** 三个「新建」按钮节点（部分窗口形态下不存在）。 */
    nodes: {
        newMore: any;
        newBtn: any;
        moreBtn: any;
    };
    /** 临时会话标题（宿主常量 AI_TEMP_SESSION_TITLE）。 */
    tempSessionTitle: string;
};

export type SessionCreateDomain = {
    newTempSession: () => void;
    newNoWorkspaceSession: () => void;
    showNewSessionMenu: () => void;
    newSessionInWorkspace: (group: any) => void;
    requestNewSession: () => void;
    requestNewSessionHere: (anchor?: any) => void;
};

export function createSessionCreateDomain(ports: SessionCreatePorts): SessionCreateDomain {
    // 局部名与搬出前逐字同形（函数体里读的是这些别名，diff 才看得出只换了取值来源）。
    const el = ports.el;
    const flash = (...args: any[]) => ports.ui.flash(...args);
    const setPanelView = (kind: string, payload?: any) => ports.view.set(kind, payload);
    const ensureOpen = () => ports.view.ensureOpen();
    const currentSession = () => ports.sessions.current();
    const sessionList = () => ports.sessions.list();
    const revealSession = (id: string, session?: any) => ports.sessions.reveal(id, session);
    const syncActiveSessionUI = (...args: any[]) => ports.sessions.activeUiSync(...args);
    const setActiveSessionId = (...args: any[]) => ports.sessions.setActive(...args);
    const sessionRegistry = {add: (session: any) => ports.sessions.registryAdd(session)};
    const sessionStore = {flush: () => ports.sessions.storeFlush()};
    const persistSessions = () => ports.sessions.persist();
    const logActivity = (...args: any[]) => ports.sessions.log(...args);
    const saveComposerDraft = (...args: any[]) => ports.drafts.save(...args);
    const loadComposerDraft = (...args: any[]) => ports.drafts.load(...args);
    const discardVirginOnLeave = (session: any) => ports.lifecycle.discardVirgin(session);
    const createSessionData = (...args: any[]) => ports.lifecycle.create(...args);
    const sessionBackingWorkspace = (session: any) => ports.lifecycle.backing(session);
    const viewRoot = () => ports.scope.viewRoot();
    const sessionWorkspacePath = (session: any) => ports.scope.pathOf(session);
    const clearPendingEdit = () => ports.pending.clearEdit();
    const invalidatePendingSwitch = () => ports.pending.invalidateSwitch();
    const newSession = () => ports.actions.newSession();
    const switchSession = (...args: any[]) => ports.actions.switchSession(...args);
    const saveConfig = () => ports.actions.saveConfig();
    const groupBridge = {getPanelView: () => ports.view.kind()};

    // 临时会话（侧栏「新建会话」右侧「⋯」→ 新建临时会话）：一次性对话。
    // 语义：默认只读、不绑定工作区、不注入 AGENTS.md / 记忆 / 认知索引等工作区知识；
    // 落盘只作留档（meta.temp），重启后启动加载一律滤掉——对用户来说关掉应用就没了。
    // 不复用空会话、不接管工作区草稿：它就该是一张干净的白纸。
    function newTempSession(): void {
        if (groupBridge.getPanelView() !== 'session') setPanelView('session');
        const current = currentSession();
        // 当前就是一张没写过的临时会话：直接复用（连点不刷一堆空临时会话）
        if (isTransientSession(current) && !current.archivedAt && !(current.messages || []).length) {
            clearPendingEdit();
            flash('当前临时会话为空，已复用');
            if (el.input) el.input.focus();
            return;
        }
        saveComposerDraft(current && current.id);
        // 离开的会话若也是「没写过」的空会话（普通或临时）就顺手删掉，别在列表里留占位；
        // discardVirginOnLeave 自带 active / 支线 / 运行中守卫，对写过的会话是空操作。
        discardVirginOnLeave(current);
        const session = createSessionData(ports.tempSessionTitle, {transient: true});
        clearPendingEdit();
        // 同 newSession：新建即作废在飞的切换意图
        invalidatePendingSwitch();
        sessionRegistry.add(session);
        setActiveSessionId(session.id, 'new-session');
        // 立刻落盘，理由同 newSession：别的工作区那条老会话不能把面板带回去
        saveConfig();
        // 不接工作区草稿（第二个参数传 null 跳过「空会话接工作区草稿」分支）
        loadComposerDraft(session.id, null);
        persistSessions();
        logActivity('ai.session', session.id, {op: 'create', title: session.title || '', temp: true}, {actor: 'user', source: 'user'});
        // 临时会话归「未关联工作区」分组：展开并滚到可见，否则点完看不到它
        revealSession(session.id, session);
        syncActiveSessionUI();
        if (el.input) el.input.focus();
    }

    // 会话沙盒（侧栏「新建会话」右侧「⋯」→ 新建会话沙盒）：持久会话。
    // 语义：不绑定工作区，根是应用数据下的会话沙盒目录（批次 F4 的 backing workspace）；
    // 不注入 AGENTS.md / 记忆 / 认知索引等工作区知识，默认只读（用户可自行提权）。
    // 与临时会话的区别：标题正常生成、不显示「临时」徽标、重启后仍留在会话列表里。
    function newNoWorkspaceSession(): void {
        if (groupBridge.getPanelView() !== 'session') setPanelView('session');
        const current = currentSession();
        // 当前就是一张没写过的会话沙盒：直接复用（连点不刷一堆空会话）。
        // 排除 _stub：会话沙盒持久保留，重启后会被懒加载成占位（messages 空但正文未读），
        // 复用它会提示「已复用」却不新建——临时会话读盘被滤、永不成为 _stub，没有这个问题。
        if (isNoWorkspaceSession(current) && !current._stub && !current.archivedAt && !(current.messages || []).length) {
            clearPendingEdit();
            flash('当前会话沙盒为空，已复用');
            if (el.input) el.input.focus();
            return;
        }
        saveComposerDraft(current && current.id);
        // 离开的会话若也是「没写过」的空会话就顺手删掉，别在列表里留占位
        discardVirginOnLeave(current);
        // 标题留空 → createSessionData 回落「新会话」，首条消息与 AI 标题都能正常生成
        const session = createSessionData('', {noWorkspace: true});
        clearPendingEdit();
        invalidatePendingSwitch();
        sessionRegistry.add(session);
        setActiveSessionId(session.id, 'new-session');
        saveConfig();
        // 不接工作区草稿（会话沙盒不该吃工作区草稿）
        loadComposerDraft(session.id, null);
        persistSessions();
        logActivity('ai.session', session.id, {op: 'create', title: session.title || '', noWorkspace: true}, {actor: 'user', source: 'user'});
        // 展开它所在的工作区分组并滚到可见（多工作区下新会话归它自己的分组，
        // 那个分组若收着或在滚动区外，用户建完看不到它建在哪）
        revealSession(session.id, session);
        syncActiveSessionUI();
        // 沙盒目录预取：建完就发 IPC，用户写第一条消息时根已经就位（失败按无根处理）
        sessionBackingWorkspace(session);
        if (el.input) el.input.focus();
    }

    // 侧栏「新建会话」右侧的「⋯」：新建方式的菜单（常规 / 临时 / 会话沙盒）
    function showNewSessionMenu(): void {
        if (!ports.showContextMenu) {
            newSession();
            return;
        }
        const anchor = ports.nodes.newMore || ports.nodes.newBtn;
        if (!anchor) return;
        const rect = anchor.getBoundingClientRect();
        ports.showContextMenu([
            {label: '新建会话', icon: 'plus', description: '绑定当前工作区，权限取「新会话默认读写权限」', action: () => { ensureOpen(); requestNewSession(); }},
            {label: '新建临时会话', icon: 'clock', description: '只读 · 不绑工作区 · 不注入 AGENTS.md 与记忆，关闭应用后不再显示', action: () => { ensureOpen(); newTempSession(); }},
            {label: '新建会话沙盒', icon: 'circle', description: '不绑工作区 · 根是应用数据下的会话沙盒 · 不注入 AGENTS.md 与记忆，重启后仍保留在会话列表', action: () => { ensureOpen(); newNoWorkspaceSession(); }},
        ], rect.left - 120, rect.bottom + 4);
    }

    // 分组头「+」：在当前工作区直接新建；别的工作区把会话建在它的名下，
    // 落盘后走软切换（目标工作区在新窗口打开并选中该会话），避免会话落到错误的分组。
    // 「未关联工作区」组（没有 path）→ 建**会话沙盒**：那一组装的就是不绑工作区的会话，
    // 在那里点「+」却建出一条绑当前仓库的会话，用户会以为按钮绑错了组。
    function newSessionInWorkspace(group: any): void {
        const path = group && group.path ? aiNormalizePath(group.path) : '';
        if (!path) {
            newNoWorkspaceSession();
            return;
        }
        // 多工作区下没有「窗口工作区」，取视图根（聚焦会话的工作区）作为「当前在哪」；
        // 用窗口绑定的工作区路径会恒为空（多工作区下）→ 下面的 !now 短路 → 丢 path 走 newSession()，
        // 结果在「日记星辰」组头点「+」却建出一条无根会话（视图跳到「无工作区」）。
        // 换用 viewRoot 后两种情况都正确：
        //   path == 视图根 → newSession()（它会把视图根绑给新会话）
        //   path != 视图根 → 走下面的跨根路径，显式带 path 建会话
        const now = viewRoot();
        if (!now || aiWorkspaceKey(path) === aiWorkspaceKey(now)) {
            newSession();
            return;
        }
        const session = createSessionData();
        session.workspace = path;
        clearPendingEdit();
        sessionRegistry.add(session);
        persistSessions();
        logActivity('ai.session', session.id, {op: 'create', title: session.title || ''}, {actor: 'user', source: 'user'});
        // 建在**别的工作区**名下：展开那个分组并滚到可见，否则用户点完组头「+」
        // 在当前分组里找不到新会话（它跑到另一个分组去了）。
        revealSession(session.id, session);
        // 先等新会话落盘，目标工作区的新窗口才能按 --ai-session 恢复它。
        Promise.resolve(sessionStore.flush())
            .catch(() => {})
            .then(() => switchSession(session.id));
    }

    // ---- harness 窗口的「新建会话」：先选根（最近工作区 / 打开文件夹 / 会话沙盒）----
    // 非 harness 窗口行为逐字不变（直接 newSession()）。背景见
    // docs/finished-plans/agent-host-platform.md §4.8：harness 不带工作区，静默建一条无根会话
    // 会让模型没有可解析的相对路径。

    // 最近工作区：会话表里出现过的 workspace，按最近更新排序（去重后取前 N 个）。
    function recentSessionWorkspaces(limit?: number): string[] {
        const best = new Map();
        for (const item of sessionList()) {
            const dir = sessionWorkspacePath(item);
            if (!dir) continue;
            const key = aiWorkspaceKey(dir);
            if (!key) continue;
            const at = Number(item.updatedAt) || 0;
            const prev = best.get(key);
            if (!prev || prev.at < at) best.set(key, {dir, at});
        }
        return [...best.values()]
            .sort((a, b) => b.at - a.at)
            .slice(0, limit || 5)
            .map((entry) => entry.dir);
    }

    // 换根 + 在新根上建会话：只切根 + 轻刷（switchRootLight，不跑 lifecycle 钩子），
    // 再走 newSessionInWorkspace——同根时它就是 newSession()，跨根时回到既有「另一窗口建会话」路径。
    function adoptWorkspaceForNewSession(dir: any): void {
        const root = aiTextOf(dir).trim();
        if (!root) return;
        // 多工作区窗口**不能**调 switchRootLight：它会把 dir 写进 workspaceFolder，而多工作区
        // 的窗口级工作区必须恒为空（否则模式 chip / 会话快照槽 / activeSession key 全部跟着错，
        // 还会连带触发会话切换级联）。这里只建一条带 root 的会话，视图跟随交给会话切换回调。
        if (!isMultiWorkspace() && typeof ports.scope.switchRootLight === 'function') {
            try {
                ports.scope.switchRootLight(root);
            } catch (e: any) {
                // 换根失败不拦建会话：会话自己带 workspace，工具路径按会话根解析仍然对
                console.debug('[新建会话] switchRootLight 失败：' + ((e && e.message) || e));
            }
        }
        newSessionInWorkspace({path: root});
    }

    // 「打开文件夹…」：系统目录对话框 → 换根 → 建会话。
    function pickWorkspaceForNewSession(): void {
        if (!ports.backend || typeof ports.backend.OpenFolderDialog !== 'function') {
            newSession();
            return;
        }
        Promise.resolve(ports.backend.OpenFolderDialog(''))
            .then((dir: any) => {
                const root = aiTextOf(dir).trim();
                if (!root) return; // 用户取消
                adoptWorkspaceForNewSession(root);
            })
            .catch((e: any) => flash('打开文件夹失败：' + ((e && (e.message || e)) || e), true));
    }

    // 「新建会话」统一入口：**始终在当前根建**，不再弹选择器。
    //   当前根 = 单工作区：窗口工作区；多工作区：聚焦会话的工作区。
    //   没有当前根（没开文件夹 / 聚焦的是沙盒会话）→ 建成会话沙盒。
    // 需要挑**别的工作区**时才走按钮右侧的 ⌄（showNewSessionPicker）：挑工作区是例外情况，
    // 不该成为每次新建的必经步骤。
    function requestNewSession(): void {
        if (!viewRoot()) {
            newNoWorkspaceSession();
            return;
        }
        newSession();
    }

    // 按钮右侧 ⌄：列出最近工作区 / 打开文件夹 / 会话沙盒（图3 那份菜单）。
    function requestNewSessionHere(anchor?: any): void {
        showNewSessionPicker({
            anchor: anchor || ports.nodes.newBtn || el.newBtn || ports.nodes.moreBtn,
            recents: recentSessionWorkspaces(5),
            // 多工作区下窗口绑定的工作区路径恒空，选择器就没法标出「当前在哪」。
            // 用视图根（聚焦会话的工作区）代替。
            currentWorkspace: viewRoot(),
            onPickWorkspace: (dir) => adoptWorkspaceForNewSession(dir),
            onOpenFolder: () => pickWorkspaceForNewSession(),
            onSandbox: () => newNoWorkspaceSession(),
        });
    }

    return {
        newTempSession,
        newNoWorkspaceSession,
        showNewSessionMenu,
        newSessionInWorkspace,
        requestNewSession,
        requestNewSessionHere,
    };
}
