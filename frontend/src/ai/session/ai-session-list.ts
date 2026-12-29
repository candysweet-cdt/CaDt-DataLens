import {groupWorkSides} from './side-work.ts';
import {createSessionRowPool} from './session-list-rows.ts';
// ai-session-list.ts：会话列表的**渲染层**（侧栏列表 / 工作区分组 / 未读标记 + 搜索 + 右键菜单）。
//
// 拆分：决策层（徽标聚合 / 排序 / 分组 / 过滤 / 菜单项构建 / 超限判定）已迁到
// session-list-model.ts —— 那部分是零依赖纯函数，可以穷举测试；本文件只留渲染与交互。
//
// 为什么渲染器不强行「包化」：它需要的 53 个 ctx 键里，DOM 元素、状态读取、操作回调各占一部分，
// 这是 UI 组件的固有形态。把它拆成「纯函数 + 端口」只会多出一层没有收益的转发。
// 判断标准不是依赖数多少，而是**这块逻辑能不能脱离宿主被验证**——决策层能，渲染层不能。
//
// 本文件转导出 model 的一批符号，供既有 import 点零改动（no-dead-aliases 守卫不许留无人使用的别名）；
// 新增的纯函数不必补转导出——调用方直接从 model 引入即可（如 normalizeWorkspaceOrder / moveWorkspaceKey /
// emptyWorkspaceKeys / compareWorkspaceGroups 的自定义顺序参数）。

import {iconSvg} from '../../core/icons.ts';
import {Button, IconButton, renderEmptyState} from '../../core/ui/public.ts';
import {aiFormatSessionTime, aiFormatBytes, describeAISchedule, AI_SESSION_READ_LIMIT} from '../core/ai-constants.ts';
import {
    AI_SESSION_GROUP_PAGE, RECENT_PAGE_KEY, type SessionSection,
    resolveListClickTarget,
} from './session-list-structure.ts';
import {
    buildOrchMaps,
    createSessionListIncremental,
    isOrchGroupExpanded,
    orchChildrenOf,
    sessionItemClassList,
    sideBadgeOn,
} from './ai-session-list-incremental.ts';
import {sessionActivityTs} from './ai-session-store.ts';
import {transcriptRangeAt, type TranscriptRange} from '../chat/ai-transcript-window.ts';
import {normalizeSessionTags, tagBadgePlan} from './ai-session-tags.ts';
import {createSessionTagsView} from './ai-session-tags-view.ts';
import {isChatSession} from './ai-session-scope.ts';
import {isMultiWorkspace} from '../../core/root-scope.ts';
import {kvGet, kvSet} from '../../core/kv-store.ts';
import {SESSION_SECTION_FOLD_PREFIX, SESSION_WORKSPACE_SORT_KEY} from '../../core/storage-keys.ts';
import {workspaceProfileColorToken} from '../../core/workspace/workspace-profile-appearance.ts';
import type {WorkspaceProfile} from '../../core/workspace/workspace-profile-path.ts';
import {isWorkspaceHidden} from './hidden-workspaces.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {AIFlash, AIPathFn, SessionLike} from '../core/ai-contract-types.ts';
import type {Backend} from '../../types/backend.d';
import {
    aggregateSessionBadge,
    sessionAttentionKind,
    orderSessionsWithSides,
    orderSessionsWithOrchestration,
    sessionFilterHit,
    workspaceGroupExpanded,
    buildWorkspaceSubgroups,
    subgroupPageKey,
    sessionOverLimitOf,
    sessionOverLimitTip,
    buildSessionMenuItems,
    buildWorkspaceMenuItems,
    buildSubgroupMenuItems,
    subgroupFolded,
    sessionMetaText,
    sessionScheduleTasksOf,
    sessionScheduleTip,
    resolveWorkspaceSortMode,
    compareWorkspaceGroups,
    moveWorkspaceKey,
    emptyWorkspaceKeys,
} from './session-list-model.ts';
import {createWorkspaceGroupReorder, getWorkspaceOrder, saveWorkspaceOrder} from './session-workspace-order.ts';

// 转导出：保持 `from './ai-session-list.ts'` 的既有调用点不变
export {
    aggregateSessionBadge,
    planPendingNeedsAttention,
    orderSessionsWithSides,
    orderSessionsWithOrchestration,
    sessionFilterHit,
    workspaceGroupExpanded,
    buildWorkspaceSubgroups,
    subgroupPageKey,
    sessionOverLimitOf,
    sessionOverLimitTip,
    AI_ARCHIVE_VACUUM_MIN_BYTES,
    buildSessionMenuItems,
    buildWorkspaceMenuItems,
    buildSubgroupMenuItems,
    subgroupFolded,
    sessionMetaText,
    sessionScheduleTasksOf,
    sessionScheduleTip,
    resolveWorkspaceSortMode,
    compareWorkspaceGroups,
} from './session-list-model.ts';

/**
 * 侧栏工作区分组（buildWorkspaceGroups 的产物）。
 *
 * 形状在这里定一次：会话列表内部渲染、分组右键菜单、子分组菜单都读同一批字段，
 * 三个消费方各写一份就会漂移。`key` 是 `aiWorkspaceKey` 归一后的键，`path` 是原始路径
 * （无工作区的会话归 key='' / path='' 那一组）。
 */
type AISessionGroup = {
    key: string;
    path: string;
    sessions: SessionLike[];
    latest: number;
    current: boolean;
};

/**
 * 渲染窗口：视口起点 + 长度。
 * 表与宿主共管（宿主 renderWindowState / loadEarlierMessages / 大纲控制器都读写它），
 * 所以这里只借「设一格」的写口，形状必须与宿主那份一致。
 */
type AISessionRenderWindow = TranscriptRange;

/**
 * 会话条目的层级缩进（px，写到条目的 --ai-session-indent 上，见 app.css 的 .ai-session-item）。
 *
 * 口径是「让条目标题对齐所属分组头的**文字**起点」，不在头文字上再加一级：
 *   · 工作区分组头 = padding-left 8 + 图标 14 + gap 4 → 组名在 26px；
 *     条目文字 = 内边距 8px + 1px 透明边框 = 9px，故差 17px；
 *   · 子分组头 = padding-left 14 + 箭头 11 + gap 5 + 图标 11 + gap 5 → 组名在 46px，故差 37px。
 * 改分组头 / 子分组头的 padding、图标尺寸、gap，或改条目的内边距 / 边框宽度时，这三个数要一起算
 * （2026-12-13 实测：漏了那条透明边框会各差 1px）。
 * 置顶与最近没有分组头，走直属列（与分区文字同列，不加缩进）。
 */
const SESSION_INDENT_SECTION = 0;
const SESSION_INDENT_GROUP = 17;
const SESSION_INDENT_SUBGROUP = 37;

/**
 * 定时任务域的最小面（会话条目上的定时胶囊）。
 *
 * 只借两个动作：按会话取它的定时任务、打开该会话的定时弹层。整份 schedule 模块不进
 * 本域——那会把「定时任务的渲染与调度」也拖进来，而这里只画一个徽标。
 */
type AIScheduleModule = {
    /** 绑定该会话的定时任务（未绑定返回空数组，不返回 null）。 */
    tasksOf: (sessionId: string) => unknown[];
    /** 打开该会话的定时任务弹层；anchor 是触发按钮（浮层定位用）。 */
    openPopForSession: (session: SessionLike, anchor: unknown) => void;
};

/**
 * 工作区管理菜单的宿主能力（`main` 侧注入）。
 *
 * 全部可选：宿主没提供的动作就不出现在菜单里（`buildWorkspaceMenuItems` 按缺省裁剪），
 * 所以这里不能写成必填——必填会逼宿主造一堆空函数，菜单反而永远显示这些项。
 */
export function workspaceRepoOwnershipMenuItem(profile: WorkspaceProfile | null | undefined,
    host: Pick<AIWorkspaceMenuHost, 'canInspectWorkspaceRepoOwnership' | 'inspectWorkspaceRepoOwnership'>, anchor?: HTMLElement) {
    if (!profile || !host.inspectWorkspaceRepoOwnership || !host.canInspectWorkspaceRepoOwnership?.(profile)) return;
    return {label: '查看仓库归属（只读）', icon: 'code', action: () => host.inspectWorkspaceRepoOwnership?.(profile, anchor)};
}

type AIWorkspaceMenuHost = {
    createWorkspace?: () => void;
    /** 把没有工作区配置的普通文件夹转为工作区（预填为源文件夹，不重新打开/切视图）。 */
    promoteWorkspaceFolder?: (path: string) => void;
    workspaceProfiles?: () => WorkspaceProfile[];
    onWorkspaceProfilesChanged?: (callback: () => void) => void;
    editWorkspaceProfile?: (profile: WorkspaceProfile) => void;
    canInspectWorkspaceRepoOwnership?: (profile: WorkspaceProfile) => boolean;
    inspectWorkspaceRepoOwnership?: (profile: WorkspaceProfile, anchor?: HTMLElement) => void;
    removeWorkspaceProfile?: (profile: WorkspaceProfile) => void;
    reveal?: (path: string) => void;
    openNewWindow?: (path: string) => void;
    /** 多工作区：把视图（树 / 面包屑 / git / 便签）切到该仓库，不新建会话。 */
    switchToWorkspace?: (path: string) => void;
    /** 只切到该工作区（多工作区切视图根；单工作区就地打开目录），不打开该工作区的会话。 */
    switchRoot?: (path: string) => void;
    openFolder?: () => void;
    /** 打开最近目录：arg 由菜单项给（'folder' / 具体路径）。 */
    openFolderSmart?: (arg: unknown) => void;
    closeWorkspace?: (path: string) => void;
    unhideWorkspace?: (path: string) => void;
    /** 路径 → 末段名（菜单标题用）。 */
    baseName?: (path: unknown) => string;
    /** 最近打开的工作区列表（菜单「打开最近」子项的来源）。 */
    recent?: () => unknown[];
};

/**
 * createAISessionList 的依赖。
 *
 * **类型由本模块内实际的 `ctx.xxx` 用法反推**（依赖倒置第 1 步：
 * 先让 deps-shape 守卫能看见这个工厂，再做契约收口）。
 *
 * （S4 切片）把值类型从 `any` 收成精确形状：会话一律走 `SessionLike`
 * （结构真源在 `normalizeSession`），横切字段走 `ai-contract-types.ts` 的统一出口
 * （`Backend` / `AIDomRefs` / `AIFlash` / `AIPathFn` / `SessionLike`）。
 * 约定：**只收窄、不删键**——删键会让注入点报多余属性，收口由主线统一做。
 */
export type AISessionListDeps = {
    /** 宿主界面重绘出口（D 类：散回调收成 1 个契约，见 core/ai-ui-port.ts）。 */
    ui: AIUiPort;
    /**
     * 设置某个会话的渲染窗口（{start, len}）。**不是表**：窗口状态与宿主 re-render 共管
     * （宿主 renderWindowState / loadEarlierMessages / 大纲控制器都读写它），所以这里只收
     * 一个写口——把原来的 `renderWindows: Map` 收成这个窄函数。
     */
    setRenderWindow: (sessionId: string, state: AISessionRenderWindow) => void;
    aiWorkspaceKey: AIPathFn<'aiWorkspaceKey'>;
    aiWorkspaceName: (path: unknown) => string;
    archiveSession: (session: SessionLike, archived: boolean) => void;
    backend: Backend;
    clearMailbox: (sessionId: string) => number;
    /** 复制到剪贴板并自己闪提示：label 是提示里的宾语（'会话ID' / '工作区路径'）。 */
    copyText: (text: string, label: string) => Promise<unknown> | void;
    currentSession: () => SessionLike | null;
    deleteSession: (session: SessionLike) => void;
    dissolveSessionGroup: (name: string, group: AISessionGroup, archived: boolean) => void;
    el: AIDomRefs;
    ensureOpen: () => void;
    exportSession: (session: SessionLike) => void;
    flash: AIFlash;
    focusedWorkspaceKey: () => string;
    getScheduleMod: () => AIScheduleModule | null;
    getSessions: () => SessionLike[];
    isOpen: () => boolean;
    messageCount: (session: SessionLike) => number;
    newSession: () => void;
    /** 新建聊天（聊天模式会话）：侧栏「聊天」段的新建入口（缺省空操作，浮窗/测试不报错）。 */
    newChatSession?: () => void;
    newSessionInGroup: (name: string, group: AISessionGroup) => void;
    newSessionInWorkspace: (group: AISessionGroup) => void;
    onBadgeChange: (kind: string) => void;
    openOrchestrationTab: (target: {id: string; title: string; workspace: string}) => void;
    side: {
        open: (opts: {session: SessionLike}) => void;
        drafts: () => any[];
        reopen: (id:string) => void;
        promote: (session:SessionLike) => void;
    };
    pendingNoticeCount: (sessionId: string) => number;
    persistSessions: (target: any) => void;
    renameSession: (session: SessionLike) => void;
    renameSessionGroup: (name: string, group: AISessionGroup, archived: boolean) => void;
    /** 重新生成标题（菜单「更多」）：显式动作，不吃自动开关 / 节流 / 名字钉住；false = 暂时无法发起。 */
    regenerateTitle?: (session: SessionLike) => boolean | void;
    sessionById: (id: string) => SessionLike | null;
    sessionFilterBtn: HTMLElement;
    sessionFilterInput: HTMLInputElement;
    sessionFilterRow: HTMLElement;
    sessionHasLiveBgJob: (sessionId: string) => boolean;
    sessionListEl: HTMLElement;
    sessionUseDisk: () => boolean;
    sessionWorkspacePath: (session: SessionLike) => string;
    sessionsPending: () => boolean;
    setSessionGroup: (session: SessionLike) => void;
    setStickBottom: (value: boolean) => void;
    showContextMenu: (items: unknown[], x: number, y: number, options?: {anchor?: HTMLElement; focusFirst?: boolean}) => void;
    showSessionDiagnostics: (session: SessionLike) => void;
    stop: {
        action: (sessionId: string) => string;
        request: (sessionId: string, action: string) => string;
    };
    streams: ReadonlyMap<string, unknown>;
    switchSession: (sessionId: string, reason: string) => Promise<unknown> | void;
    toggleSessionPin: (session: SessionLike) => void;
    vacuumSessionArchive: (session: SessionLike) => void;
    windowWorkspacePath: () => string;
    workspaceMenu: AIWorkspaceMenuHost;
};

export function createAISessionList(ctx: AISessionListDeps) {
    const el = ctx.el;
    const sessionListEl = ctx.sessionListEl;
    const plainRows = new WeakSet<HTMLElement>();
    // 会话过滤（侧栏头部漏斗按钮 + 分段下方的过滤行，同文件树的过滤交互）
    const sessionFilterBtn = ctx.sessionFilterBtn;
    const sessionFilterRow = ctx.sessionFilterRow;
    const sessionFilterInput = ctx.sessionFilterInput;
    const streams = ctx.streams;
    const backend = ctx.backend;
    const aiWorkspaceKey = ctx.aiWorkspaceKey;
    const aiWorkspaceName = ctx.aiWorkspaceName;
    const sessionWorkspacePath = ctx.sessionWorkspacePath;
    const sessionUseDisk = ctx.sessionUseDisk;
    // 支线对话动作（阶段 F）：面板经惰性转发注入，缺省时菜单项空操作不报错
    const openSideChat = ctx.side?.open || (() => {});
    const openOrchestrationTab = typeof ctx.openOrchestrationTab === 'function' ? ctx.openOrchestrationTab : null;
    const promoteSideChat = ctx.side?.promote || (() => {});
    // 会话信箱（阶段 H）：未消费条数与清空入口
    const clearMailbox = typeof ctx.clearMailbox === 'function' ? ctx.clearMailbox : () => 0;
    const pendingNoticeCount = typeof ctx.pendingNoticeCount === 'function' ? ctx.pendingNoticeCount : () => 0;
    const {action: stopAction, request: stopSessionTurn} = ctx.stop;
    const listFlash = typeof ctx.flash === 'function' ? ctx.flash : () => {};
    const copyText = typeof ctx.copyText === 'function' ? ctx.copyText : async () => {};
    // 定时胶囊（会话列表条目）：任务域构造在本模块之后，经 getScheduleMod() 惰性取（闭包活引用），
    // 缺省空操作保证浮窗与单测不报错。口径与头部定时胶囊同源，只是按每条会话取。
    const getScheduleMod = typeof ctx.getScheduleMod === 'function' ? ctx.getScheduleMod : () => null;
    const currentSession = ctx.currentSession;
    // 首次读盘未完成（磁盘模式的启动瞬间）：sessions 还是占位，不能当真实列表画出来
    const sessionsPending = typeof ctx.sessionsPending === 'function' ? ctx.sessionsPending : () => false;
    // 条数单一来源：懒加载占位（_stub）读 meta 里缓存的条数，已载体的会话现算
    const messageCountOf = typeof ctx.messageCount === 'function'
        ? ctx.messageCount
        : ((session: any) => (session && session.messages ? session.messages.length : 0));
    const windowWorkspacePath = ctx.windowWorkspacePath;
    const isOpen = ctx.isOpen;
    const ensureOpen = ctx.ensureOpen;
    const persistSessions = ctx.persistSessions;
    const sessionById = ctx.sessionById;
    const sessionHasLiveBgJob = ctx.sessionHasLiveBgJob;
    const switchSession = ctx.switchSession;
    // 切换现在返回 Promise：列表点击不等它，但意外 rejection 不能变成 unhandled rejection
    // 静默消失（导航里的可判定失败已经自己 flash 过，这里只兜住实现异常）。
    const switchFromList = (sessionId: string) => {
        const pending = switchSession(sessionId, 'list-click');
        if (pending && typeof pending.catch === 'function') {
            pending.catch((e: any) => listFlash('切换会话失败：' + ((e && e.message) || e), true));
        }
    };
    const toggleSessionPin = ctx.toggleSessionPin;
    const renameSession = ctx.renameSession;
    // 重新生成标题（菜单「更多」）：宿主注入；缺省为 null，菜单项点了直接 no-op（浮窗/测试不报错）
    const regenerateTitle = typeof ctx.regenerateTitle === 'function' ? ctx.regenerateTitle : null;
    // 会话自定义分组：缺省空操作，保证浮窗/测试不报错
    const setSessionGroup = typeof ctx.setSessionGroup === 'function' ? ctx.setSessionGroup : () => {};
    // 子分组头操作：重命名 / 解散 / 在此分组新建（宿主惰性注入，缺省空操作）
    const renameSessionGroup = typeof ctx.renameSessionGroup === 'function' ? ctx.renameSessionGroup : () => {};
    const dissolveSessionGroup = typeof ctx.dissolveSessionGroup === 'function' ? ctx.dissolveSessionGroup : () => {};
    const newSessionInGroup = typeof ctx.newSessionInGroup === 'function' ? ctx.newSessionInGroup : () => {};
    const exportSession = ctx.exportSession;
    const showSessionDiagnostics = ctx.showSessionDiagnostics;
    const archiveSession = ctx.archiveSession;
    const deleteSession = ctx.deleteSession;
    // 手动「瘦身归档」（vacuum）：面板侧处理忙碌守卫与结果提示；缺省时空操作
    const vacuumSessionArchive = typeof ctx.vacuumSessionArchive === 'function' ? ctx.vacuumSessionArchive : () => {};
    const newSession = ctx.newSession;
    const newSessionInWorkspace = ctx.newSessionInWorkspace;
    // 聊天段「新建聊天」入口（缺省空操作：浮窗/测试不报错）
    const newChatSession = typeof ctx.newChatSession === 'function' ? ctx.newChatSession : () => {};
    const showContextMenu = ctx.showContextMenu;
    // 工作区管理菜单的宿主能力（由 main.js 注入；缺省空操作，浮窗/测试不报错）
    const workspaceMenuHost = ctx.workspaceMenu || {};
    function profileFor(path: string) {
        const key = aiWorkspaceKey(path);
        if (!key) return undefined;
        return workspaceMenuHost.workspaceProfiles?.().find(profile =>
            aiWorkspaceKey(profile.roots.find(root => root.id === profile.major)?.path) === key);
    }
    // 各工作区配置的主根键（'' = 没有主根），顺序同配置列表。与 buildWorkspaceGroups 追加空分组
    // 时取键的口径一致：结构键靠它算出「有配置但没有会话」的空分组集合（见 emptyWorkspaceKeys）。
    const profileWorkspaceKeys = (profiles: any[]) => profiles.map(profile => {
        const path = profile.roots.find((root: any) => root.id === profile.major)?.path;
        return path && !isWorkspaceHidden(path) ? (aiWorkspaceKey(path) || '') : '';
    });
    // 「聚焦会话所在工作区」的分组 key（决定默认展开哪个组）。宿主没注入时回落到
    // 「单工作区看窗口工作区 / 多工作区看聚焦会话」，都不行就返回空（展开第一组）。
    const focusedWorkspaceKeyOf = typeof ctx.focusedWorkspaceKey === 'function'
        ? ctx.focusedWorkspaceKey
        : () => '';
    function focusedWorkspaceKey() {
        try { return aiWorkspaceKey(focusedWorkspaceKeyOf()) || ''; } catch (e) { return ''; }
    }
    const getSessions = ctx.getSessions;
    const setStickBottom = ctx.setStickBottom;
    // 活动栏会话图标状态点：宿主注入的回调（缺省空操作），由本域统一计算并推送
    const onBadgeChange = typeof ctx.onBadgeChange === 'function' ? ctx.onBadgeChange : () => {};

    // —— 随域迁入的列表状态（原 ai-panel.js 闭包级）；会话搜索框已删（并入全局搜索的「AI 会话」分类）——
    let archivedExpanded = false;
    // 聊天段（mode=chat 的会话）：独立容器与独立折叠状态（会话段不列它们；容器缺失时跳过）。
    const chatSectionHost = typeof document !== 'undefined' ? document.getElementById('ai-chat-section-host') : null;
    let chatSectionFolded = kvGet(SESSION_SECTION_FOLD_PREFIX + 'chats') === '1';
    let chatArchivedOpen = false;
    // 用户偏好按三个独立键保存；读取失败时仍可在此窗口内操作。
    const sectionFolds = new Map<SessionSection, boolean>();
    for (const section of ['pinned', 'workspace', 'tags', 'recent'] as const) {
        sectionFolds.set(section, kvGet(SESSION_SECTION_FOLD_PREFIX + section) === '1');
    }
    function setFold(section: SessionSection, folded: boolean) {
        sectionFolds.set(section, folded);
        kvSet(SESSION_SECTION_FOLD_PREFIX + section, folded ? '1' : '0');
    }
    function renderSection(list: HTMLElement, section: SessionSection | 'archive', label: string) {
        const open = !!sessionFilterText || (section === 'archive' ? archivedExpanded : !sectionFolds.get(section));
        const region = document.createElement('section');
        region.className = 'ai-session-section';
        region.dataset.aiSessionSection = section;
        const head = document.createElement('div');
        head.className = 'ai-session-section-head';
        const body = document.createElement('div');
        body.className = 'ai-session-section-body';
        body.id = list.id + '-section-' + section;
        body.hidden = !open;
        const button = Button({label, icon: 'chevron-right', iconSize: 12, appearance: 'plain',
            className: 'ai-session-section-toggle', onClick: () => {
                if (sessionFilterText) return;
                if (section === 'archive') archivedExpanded = !open;
                else setFold(section, open);
                renderSessionList();
            }});
        button.id = body.id + '-title';
        button.dataset.aiListFocus = section === 'archive' ? 'archive' : 'section:' + section;
        button.setAttribute('aria-expanded', String(open));
        button.setAttribute('aria-controls', body.id);
        if (sessionFilterText) button.setAttribute('aria-disabled', 'true');
        region.setAttribute('aria-labelledby', button.id);
        head.appendChild(button);
        region.append(head, body);
        list.appendChild(region);
        return {head, body};
    }
    // 会话过滤词（漏斗开合 + 输入去空格转小写后的命中词）：只在会话分段生效，
    // 群聊分段由 CSS 隐藏按钮与输入行（过滤不作用于群聊列表）。
    let sessionFilterText = '';
    // 用户显式切换过的分组展开状态：key → boolean。无记录的分组走默认判定
    //（只展开当前工作区，其余收起，见 workspaceGroupExpanded），切换后记住选择。
    const workspaceGroupOverrides = new Map();
    // 工作区组头双击的幂等窗口：第二击 click（detail > 1）与 dblclick 都可能触发同一动作。
    let workspaceDblActivation = {key: '', at: 0};
    // 工作区分组排序方式（分区头排序图标）：'name' 按名称 / 'recent' 按最近活动倒序 /
    // 'custom' 自定义顺序（按住组头拖出来的顺序，顺序表在 session-workspace-order.ts）。
    // 只存用户显式选过的值（null = 没选过）；缺省每次现算（resolveWorkspaceSortMode）——
    // 窗口模式运行时可切换、面板可能在模式探针就绪前构造，构造期冻结缺省会停在旧模式。
    let workspaceSortMode: string | null = (() => {
        const saved = kvGet(SESSION_WORKSPACE_SORT_KEY);
        return saved === 'name' || saved === 'recent' || saved === 'custom' ? saved : null;
    })();
    const effectiveSortMode = () => resolveWorkspaceSortMode(workspaceSortMode, isMultiWorkspace());
    // 编排批次子项的折叠态（orchestrationId → true=展开）。内存态、不持久化，与工作区分组同款；
    // 默认折叠，有 failed / blocked 批次时默认展开（用户显式操作后尊重用户）。
    const orchestrationExpanded = new Map();
    const sideExpanded = new Map<string, boolean>();
    // 自定义子分组的折叠状态：分页键 → true 表示用户显式折叠。默认展开，见 subgroupFolded。
    const subgroupFoldedKeys = new Set<string>();

    // 过滤行开合（对齐文件树 toggleSidebarFilter）：显示时聚焦并全选输入，收起时清词重画。
    function toggleSessionFilter(force?: any) {
        if (!sessionFilterRow || !sessionFilterInput) return;
        const show = typeof force === 'boolean' ? force : sessionFilterRow.classList.contains('hidden');
        sessionFilterRow.classList.toggle('hidden', !show);
        if (sessionFilterBtn) {
            sessionFilterBtn.classList.toggle('active', show);
            sessionFilterBtn.setAttribute('aria-pressed', String(show));
        }
        if (show) {
            sessionFilterInput.focus();
            sessionFilterInput.select();
        } else {
            sessionFilterInput.value = '';
            setSessionFilter('');
        }
    }

    function setSessionFilter(text: any) {
        const next = String(text || '').trim().toLowerCase();
        if (next === sessionFilterText) return;
        sessionFilterText = next;
        renderSessionList();
    }

    // 过滤按钮 / 输入行的事件接线（图标走注册表，按钮留空由这里填充）。
    if (sessionFilterBtn) {
        sessionFilterBtn.innerHTML = iconSvg('filter', 14);
        sessionFilterBtn.addEventListener('click', () => toggleSessionFilter());
    }
    if (sessionFilterInput) {
        // 输入防抖 150ms（对齐文件树过滤输入）；Esc 收起过滤行（元素级监听，非全局 Esc）
        let filterDebounce = 0;
        sessionFilterInput.addEventListener('input', () => {
            clearTimeout(filterDebounce);
            filterDebounce = setTimeout(() => setSessionFilter(sessionFilterInput.value), 150);
        });
        sessionFilterInput.addEventListener('keydown', (e) => {
            if (e.key !== 'Escape') return;
            e.stopPropagation();
            toggleSessionFilter(false);
        });
    }

    // 把某个工作区分组显式展开（新建会话沙盒时用：它归「未关联工作区」分组，
    // 那个分组默认收起——不展开的话用户点完「新建会话沙盒」在列表里看不到它）。
    function expandWorkspaceGroup(key: any) {
        if (sectionFolds.get('workspace')) setFold('workspace', false);
        workspaceGroupOverrides.set(String(key || ''), true);
    }

    // 双击工作区分组头：切到该工作区并直接进入新会话页（不是打开该工作区最近的一条会话）。
    // 切根走 workspaceMenu.switchRoot（多工作区只切视图根 / 单工作区就地打开目录，不碰会话），
    // 再由 newSessionInWorkspace 按新视图根建/复用空会话——多工作区下 viewRoot() 此时已是目标根，
    // 它走 newSession()；单工作区下窗口工作区同步更新后同样落在新会话页。
    function openNewSessionForWorkspace(group: any) {
        const key = String(group && group.key != null ? group.key : '');
        const now = Date.now();
        if (workspaceDblActivation.key === key && now - workspaceDblActivation.at < 600) return;
        workspaceDblActivation = {key, at: now};
        const path = group && group.path ? String(group.path) : '';
        workspaceGroupOverrides.set(group.key, true);
        ensureOpen();
        if (path && typeof workspaceMenuHost.switchRoot === 'function') workspaceMenuHost.switchRoot(path);
        newSessionInWorkspace(group);
        renderSessionList();
    }

    // 最近一次渲染出现过的分组 key（渲染顺序）。右键菜单的「展开/折叠所有」按它遍历；
    // 空列表时先渲染一次再取，保证菜单作用于「用户眼前这些分组」。
    let lastGroupKeys: any[] = [];

    // 一次性展开 / 折叠所有分组。只写 override（用户显式意图），不清 override 表——
    // 清掉会让「没有 override 的分组」回落到默认展开规则，表现为部分分组行为突变。
    function setAllGroupsExpanded(expanded: any) {
        const keys = lastGroupKeys.length ? lastGroupKeys : [];
        for (const key of keys) workspaceGroupOverrides.set(key, !!expanded);
        renderSessionList();
    }

    // 让某条会话在列表里可见：展开它所在的工作区分组（用户折叠过也要展开），
    // 重绘后把条目滚进视野。多工作区下「新建会话」必须走这里——新会话归它自己的工作区
    // 分组，那个分组若收着/在滚动区外，用户建完根本看不到它建在哪。
    function revealSession(sessionId: any, session: any) {
        const id = String(sessionId || '');
        if (!id || !sessionListEl) return;
        const target = session || sessionById(id);
        // 拿不到会话就没有「它属于哪个分组」这件事可做：滚到条目也只会停在折叠的分组里。
        if (!target) return;
        // 分组 key 与 buildWorkspaceGroups 同源：会话的 workspace（无 → '' = 未关联工作区）
        if (target.archivedAt) archivedExpanded = true;
        else {
            const section = target.pinned ? 'pinned' : 'workspace';
            if (sectionFolds.get(section)) setFold(section, false);
        }
        workspaceGroupOverrides.set(aiWorkspaceKey(sessionWorkspacePath(target)) || '', true);
        renderSessionList();
        // 渲染是同步的，但滚动要等 DOM 落地：条目多时列表会整段换掉。
        setTimeout(() => {
            if (!sessionListEl) return;
            const node = Array.from(sessionListEl.querySelectorAll('[data-ai-session-id]'))
                .find((item: any) => item.dataset.aiSessionId === id && item.dataset.aiListSection !== 'recent' && item.dataset.aiListSection !== 'tags');
            if (!node) return;
            const box = sessionListEl.getBoundingClientRect();
            const rect = (node as HTMLElement).getBoundingClientRect();
            // 已经整条在可视区内：不动。新建会话往往就在眼前，这时再滚一下反而打断视线。
            if (rect.top >= box.top && rect.bottom <= box.bottom) return;
            // 不在视野内才滚，且**尽量靠上**（第一眼要看到它，而不是停在列表最下一行）。
            // 直接改 scrollTop 而不是 scrollIntoView：只动会话列表这一个容器，不波及其它滚动区；
            // 末尾几条没有余量时 scrollTop 会被浏览器 clamp，自然落在偏低处——正是想要的。
            const PAD = 6; // 与 .ai-session-item 的 scroll-margin-top 一致，避免贴着分组头
            sessionListEl.scrollTop += (rect.top - box.top) - PAD;
        }, 0);
    }
    // 每个工作区分组一次只渲染最近 AI_SESSION_GROUP_PAGE 条会话，点分组底部的「···」再追加一页。
    // key = 列表类型 + 工作区 key，进行中与已归档互不影响；只是渲染层的展开状态，不动会话数据。
    // 常量在 session-list-structure.ts（结构键与渲染共用同一个分页大小）。
    const workspaceGroupVisibleCounts = new Map();
    // 配置切换走「模型列表」卡片；旧的 <select id="ai-opt-profile"> 已从 HTML 移除
    function renderProfileSelect() {
        ctx.ui.renderModelChip();
    }

    function sessionActivity(session: any) {
        // 轮次起点，不是最后一条消息：工具刷屏、审批改写、标题生成都不该让条目在列表里跳。
        return sessionActivityTs(session);
    }

    function jumpToMessage(session: any, index: any) {
        if (!session || index < 0 || index >= (session.messages || []).length) return;
        setStickBottom(false);
        ctx.setRenderWindow(session.id, transcriptRangeAt(session, index));
        if (currentSession() === session) ctx.ui.renderMessages(true);
        setTimeout(() => {
            if (!el.messages || currentSession() !== session) return;
            const node = el.messages.querySelector('.ai-msg[data-ai-idx="' + index + '"]');
            if (!node) return;
            node.scrollIntoView({block: 'center'});
            node.classList.add('ai-msg-jump');
            setTimeout(() => node.classList.remove('ai-msg-jump'), 1600);
        }, 80);
    }

    // ---------- 会话条目状态 ----------
    function sessionEntryStatus(session: any, archived: boolean) {
        if (!session || archived || session.archivedAt) return '';
        const attention = sessionAttentionKind(session, streams.has(session.id));
        if (attention) return attention;
        const stream = streams.get(session.id) as {stopped?: boolean} | undefined;
        if (stream?.stopped) return 'stopping';
        if (stream || stopAction(session.id)) return 'running';
        if (sessionHasLiveBgJob(session.id)) return 'job';
        if (session.unread === 'done' || session.unread === 'error') {
            // 正在看这个会话（面板打开且就是当前会话）时没有「未查看」可言：磁盘重读、
            // 另一窗口写入都可能把未读标记带回来，显示出来就是用户盯着的条目上挂绿点，
            // 得再点一次才会消失。这里直接不显示。
            if (isOpen() && currentSession() === session) return '';
            return session.unread;
        }
        return '';
    }

    // 活动栏会话图标状态点：复用逐条状态判定（含「正在查看时抑制未读」的语义），
    // running 归一为空（活动栏不提示运行中），再交给纯函数按工作区与优先级聚合。
    function refreshBadge() {
        const kind = aggregateSessionBadge(getSessions(), {
            sessionStatus: (session: any) => {
                const status = sessionEntryStatus(session, false);
                if (['question', 'approval', 'environment', 'plan'].includes(status)) return 'pending';
                return status === 'done' || status === 'error' ? status : '';
            },
            workspaceKeyOf: (session: any) => aiWorkspaceKey(sessionWorkspacePath(session)),
            currentWorkspaceKey: () => aiWorkspaceKey(windowWorkspacePath()),
        });
        onBadgeChange(kind);
    }

    // 后台结束的会话标一个「未查看」；落盘进 meta，重启后仍然保留。
    // `force`：失败标记（如工具循环超时）要持久可见——即便用户正看着这个会话也落盘。
    // 注意它只解决**写入侧**；渲染侧 sessionEntryStatus 仍会在「正看着该会话」时隐藏状态点，
    // 所以红点保证的是「切走 / 切回、或从别的会话看时可见」（已与作者确认按此口径）。
    function setSessionUnread(session: any, kind: any, opts?: {force?: boolean}) {
        if (!session || session.archivedAt) return;
        // 面板开着且正看着这个会话：用户当场就看到了结果，不该留未读标记。
        if (!(opts && opts.force === true) && isOpen() && currentSession() === session) {
            if (session.unread) {
                session.unread = '';
                persistSessions(session);
            }
            return;
        }
        const next = kind === 'error' ? 'error' : 'done';
        if (session.unread === next) return;
        session.unread = next;
        persistSessions(session);
    }

    function clearSessionUnread(session: any) {
        if (!session || !session.unread) return;
        session.unread = '';
        persistSessions(session);
    }

    // ---------- 结构签名 / 增量更新 ----------
    // 自定义标签（badge + 「标签 ›」聚合区 + 编辑/管理弹层）：DOM 细节外置，列表只做挂载与事件委托。
    const tagsView = createSessionTagsView({
        sessions: () => getSessions(), current: () => currentSession(),
        wsPathOf: sessionWorkspacePath, wsNameOf: aiWorkspaceName,
        persistAll: () => persistSessions(null), redrawList: () => renderSessionList(),
        flash: listFlash, listEl: () => sessionListEl,
    });
    const activeSchedCountFor = (session: any) => {
        const mod = getScheduleMod();
        return mod ? sessionScheduleTasksOf(mod.tasksOf(session.id), session.id).length : 0;
    };
    const hasOrchBadgesFor = (session: any, hasOrchChildren: boolean) =>
        hasOrchChildren || !!(session.orchestration && (session.orchestration.role === 'work' || session.orchestration.role === 'review'));

    // 会话列表的刷新分两条路：结构没变（运行期绝大多数刷新：状态 / 标题 / 条数 / 高亮）
    // 只原地刷新条目内容；结构变了才整树重建。判据与刷新逻辑在 ai-session-list-incremental.ts
    // （结构键纯函数在 session-list-structure.ts，改渲染时必须同步它，否则会「结构变了但不重建」）。
    const incremental = createSessionListIncremental({
        listEl: () => sessionListEl,
        pending: () => sessionsPending(),
        sessions: () => getSessions(),
        currentSession,
        entryStatus: (session: any, archived: boolean) => ({
            kind: sessionEntryStatus(session, archived),
            action: archived || session.archivedAt ? '' : stopAction(session.id),
        }),
        messageCount: (session: any) => messageCountOf(session),
        sessionWorkspacePath,
        aiWorkspaceKey: (p: string) => aiWorkspaceKey(p),
        isMultiWorkspace,
        // 窗口绑定工作区的键在这里归一：deps 只收「值 + 读口」，不把容器或窗口绑定带进兄弟模块。
        windowWorkspaceKey: () => aiWorkspaceKey(windowWorkspacePath()) || '',
        focusedWorkspaceKey,
        sortMode: effectiveSortMode,
        workspaceOrder: getWorkspaceOrder,
        filterText: () => sessionFilterText,
        archivedOpen: () => archivedExpanded,
        sectionFolded: (section: SessionSection) => !!sectionFolds.get(section),
        groupOverrideOf: (key: string) => workspaceGroupOverrides.get(key),
        pageCountOf: (pageKey: string) => workspaceGroupVisibleCounts.get(pageKey),
        subgroupFoldedOf: (pageKey: string) => subgroupFoldedKeys.has(pageKey),
        orchExpandedOf: (id: string) => orchestrationExpanded.get(id),
        scheduleTasks: (id: string) => {
            const schedMod = getScheduleMod();
            return schedMod ? schedMod.tasksOf(id) : [];
        },
        canOpenOrchestration: () => !!openOrchestrationTab,
    });

    // 工作区分组头的拖动排序（按住整头上下拖）。内核挂在稳定的列表容器上，挂一次即可——
    // 组头节点随每次整树重建更换，内核靠事件委托与起拖时测量，不持有具体节点。
    const workspaceReorder = createWorkspaceGroupReorder({
        listEl: sessionListEl,
        // 过滤态命中集不全、读盘中列表还是占位：这两种情况拖了会得到误导性的顺序
        canDrag: () => !sessionFilterText && !sessionsPending(),
        onDrop: (draggedId: string, targetId: string, before: boolean) => {
            // 以当前显示顺序为底应用这次移动；未关联组（空 key）不参与、恒置底。
            saveWorkspaceOrder(moveWorkspaceKey(lastGroupKeys.filter(Boolean), draggedId, targetId, before));
            workspaceSortMode = 'custom';
            kvSet(SESSION_WORKSPACE_SORT_KEY, 'custom');
            // 此刻仍在拖动收尾流程里：这次渲染会被推迟，拖动结束后回放
            renderSessionList();
        },
        onDragEnd: () => renderSessionList(),
    });

    /**
     * 列表的事件委托（构造时挂一次）。
     *
     * 为什么必须委托：结构重建会替换全部节点（节点复用也要按结构键搬移），逐节点闭包捕获的
     * `session` 是渲染那一刻的实例——切工作区 / 重读会换实例，菜单与停止动作就会落到废弃对象上。
     * 委托后一律按 `dataset.aiSessionId` 现查，节点复用与重建都不会留旧引用。
     */
    function bindListEvents(container?: HTMLElement | null) {
        const host = container || sessionListEl;
        if (!host) return;
        const itemOf = (target: any): HTMLElement | null => {
            if (!target || typeof target.closest !== 'function') return null;
            return target.closest('.ai-session-item') as HTMLElement | null;
        };
        const sessionOf = (itemEl: HTMLElement | null): any => {
            const id = itemEl ? String(itemEl.dataset.aiSessionId || '') : '';
            return id ? sessionById(id) : null;
        };
        host.addEventListener('click', (e) => {
            const target = e.target as HTMLElement | null;
            if (!target || typeof target.closest !== 'function') return;
            const kind = resolveListClickTarget((selector: string) => target.closest(selector));
            if (kind === 'none') return;
            const itemEl = itemOf(target);
            const session = sessionOf(itemEl);
            if (kind === 'tag') {
                // 归档区与聊天段 badge 只作展示；未归档主列表 badge 点击切换标签区 chip 筛选并展开标签区
                if (!session || session.archivedAt || itemEl?.dataset.aiListSection === 'chat') return;
                const tag = String(target.closest('.ai-session-tag-badge')?.getAttribute('data-tag') || '');
                tagsView.toggleFilterTag(tag, () => { if (sectionFolds.get('tags')) setFold('tags', false); });
                const sec = sessionListEl.querySelector('[data-ai-session-section="tags"]');
                if (sec) {
                    const box = sessionListEl.getBoundingClientRect(), rect = sec.getBoundingClientRect();
                    if (rect.top < box.top || rect.top > box.bottom) sessionListEl.scrollTop += rect.top - box.top - 4;
                }
                return;
            }
            if (kind === 'item') {
                if (!session) return;
                ensureOpen();
                clearSessionUnread(session);
                // 即便点回当前项也需把意图送到导航层，否则仍在读取的上一项会抢走面板。
                switchFromList(session.id);
                return;
            }
            if (!session) return;
            if (kind === 'stop') {
                const action = target.closest('.ai-session-stop')?.getAttribute('data-stop-action');
                try {
                    const feedback = action && action === stopAction(session.id) && !session.archivedAt
                        ? stopSessionTurn(session.id, action) : '';
                    listFlash(feedback ? feedback + ' · ' + (session.title || '新会话') : '当前任务已结束或状态已变化');
                } catch (error) {
                    listFlash('停止失败：' + String(error), true);
                }
                renderSessionList();
                return;
            }
            if (kind === 'more') {
                const moreEl = target.closest('.ai-session-more') as HTMLElement | null;
                if (!moreEl) return;
                const rect = moreEl.getBoundingClientRect();
                showSessionMenu(session, rect.left, rect.bottom + 4, moreEl);
                return;
            }
            if (kind === 'sched') {
                const schedMod = getScheduleMod();
                if (!schedMod) return;
                schedMod.openPopForSession(session, target.closest('.ai-session-badge.sched'));
                return;
            }
            if (kind === 'orch-open') {
                const children = orchChildrenOf(getSessions(), session.id);
                const childOrch = children.find((child: any) => child.orchestration && child.orchestration.id);
                const orchId = (session.orchestration && session.orchestration.id)
                    || (session._orchestrationSummary && session._orchestrationSummary.id)
                    || (childOrch && childOrch.orchestration && childOrch.orchestration.id) || '';
                if (openOrchestrationTab && orchId) {
                    openOrchestrationTab({id: orchId, title: session.title || '编排', workspace: sessionWorkspacePath(session)});
                }
                return;
            }
            if (kind === 'orch-toggle') {
                const id = (session.orchestration && session.orchestration.id) || session.id;
                orchestrationExpanded.set(id, !isOrchGroupExpanded(session, orchChildrenOf(getSessions(), session.id), (key: string) => orchestrationExpanded.get(key)));
                renderSessionList();
            }
        });
        bindHeaderMenu(host, null, (x, y, anchor, target) => {
            const item = itemOf(target);
            const session = sessionOf(item);
            if (!item || !session) return false;
            showSessionMenu(session, x, y, anchor || item.querySelector<HTMLElement>('.ai-session-open') || undefined);
        });
    }

    // 只截获真正的上下文菜单快捷键；Enter/Space 留给原生按钮。
    function bindHeaderMenu(host: HTMLElement, fallback: HTMLElement | null,
        open: (x: number, y: number, anchor: HTMLElement | undefined, target: EventTarget | null) => false | void) {
        const anchorOf = (target: EventTarget | null) => (target instanceof Element
            ? target.closest<HTMLElement>('button') || undefined : undefined) || fallback || undefined;
        host.addEventListener('keydown', e => {
            if (e.isComposing || (e.key !== 'ContextMenu' && !(e.key === 'F10' && e.shiftKey))) return;
            const anchor = anchorOf(e.target);
            if (!anchor) return;
            const rect = anchor.getBoundingClientRect();
            if (open(rect.left, rect.bottom + 4, anchor, e.target) === false) return;
            e.preventDefault();
            e.stopPropagation();
        });
        host.addEventListener('contextmenu', e => {
            const anchor = anchorOf(e.target);
            const rect = anchor?.getBoundingClientRect();
            const keyboard = e.clientX === 0 && e.clientY === 0 && rect;
            if (open(keyboard ? rect.left : e.clientX, keyboard ? rect.bottom + 4 : e.clientY, anchor, e.target) === false) return;
            e.preventDefault();
            e.stopPropagation();
        });
    }

    function renderSessionList() {
        // 头部身份（会话标题）与 chips 角标跟随会话列表刷新点（改名/切换/自动标题都会走到这里）
        // 读盘中不给——占位会话的「新会话」标题闪一下没有意义
        if (!sessionsPending()) ctx.ui.updateHeadHud();
        // 活动栏状态点跟随每次列表刷新（读盘期间也重算一次，占位会话不产生点）
        refreshBadge();
        // 结构键、标签区和条目共用本次宽度。逐行插入 DOM 后再读 clientWidth 会反复触发布局。
        const listWidth = sessionListEl?.clientWidth || 0;
        renderChatSection(listWidth);
        if (!sessionListEl) return;

        // 过滤态 / 读盘中不可拖动排序：容器属性驱动光标还原（canDrag 同时拦截起拖）。
        sessionListEl.toggleAttribute('data-ws-reorder-off', !!sessionFilterText || sessionsPending());
        // 工作区拖动排序中不碰列表 DOM：整树重建会销毁拖动源、这次拖动作废。期间触发的那次
        // 渲染记在拖拽模块里，拖动结束后回放。必须排在 computeStructure 之前——
        // refreshIfStructureUnchanged 在键变化时会立刻记下新键，只推迟重建那一步的话回放会
        // 命中快路径，被推迟的重建永远不会发生。
        if (workspaceReorder.deferRender()) return;

        // 结构相同（运行期绝大多数刷新：状态 / 标题 / 条数 / 高亮）→ 只原地刷新条目内容。
        // 整树重建会把转环相位拨回起点、丢键盘焦点、让滚动条微抖——这三样都由结构没变引起，
        // 没有重建的必要。注意 updateHeadHud / refreshBadge 已在上面跑过，快路径同样带上。
        const snapshot = incremental.computeStructure(listWidth);
        const drafts = ctx.side?.drafts() || [];
        const sides = groupWorkSides([...getSessions(), ...drafts]);
        const sideOpen = (id:string) => !!sessionFilterText || (sideExpanded.get(id) ?? currentSession()?.id === id);
        if (sides.size) snapshot.key += JSON.stringify([...sides].map(([id,children]) =>
            [id,sideOpen(id),children.map(s=>[s.id,s.title,sessionEntryStatus(s,false)])]));
        const {children: orchChildren, childOf: orchChildOf} = buildOrchMaps(snapshot.ordered, getSessions());
        const profiles = workspaceMenuHost.workspaceProfiles?.() || [];
        if (profiles.length) {
            snapshot.key += JSON.stringify(profiles.map(p => [p.id, p.revision,
                isWorkspaceHidden(p.roots.find(r => r.id === p.major)?.path || '')]));
        }
        // 工作区分组的**位置**由「排序方式 + 自定义顺序表」决定，而结构键只记有会话的分组头：
        // 「有配置但没有会话」的空分组在键里不存在（空分组键 + 排序方式 + 顺序表拼在这里）。
        // 少了这一段，只移动空分组的拖动 / 切换排序方式会算出同一个键、命中快路径、DOM 不重建，
        // 落点在界面上不生效（排序方式却已切成自定义、顺序表已落盘），要等下一次无关重绘才冒出来。
        snapshot.key += JSON.stringify([
            effectiveSortMode(),
            getWorkspaceOrder(),
            emptyWorkspaceKeys(snapshot.ordered.filter((s: any) => !s.archived).map((s: any) => s.wsKey || ''), profileWorkspaceKeys(profiles)),
        ]);
        // 标签分区骨架（显隐 / 折叠 / chip 筛选 / 行集与分页 / tags 布局）并入结构键后缀：命中快路径时不重建
        const tagRowFlags = (s: any, section: 'canonical' | 'recent' | 'tags') => ({
            pinned: !!(s.pinned && !s.archivedAt && section === 'canonical'),
            schedCount: activeSchedCountFor(s),
            hasOrchBadges: hasOrchBadgesFor(s, orchChildren.has(s.id)),
            overLimit: sessionOverLimitOf(s),
        });
        const tagSectionQuery = {
            folded: !sessionFilterText && !!sectionFolds.get('tags'),
            matchesSearch: (s: any) => !sessionFilterText || sessionFilterHit(s, sessionFilterText) ||
                profileFor(sessionWorkspacePath(s))?.name.toLowerCase().includes(sessionFilterText.toLowerCase()) || false,
            activityOf: (s: any) => snapshot.activity.get(s.id) || 0,
            planTokenOf: (s: any) => tagBadgePlan(s.tags, listWidth, tagRowFlags(s, 'tags')).token,
        };
        snapshot.key += '\n' + tagsView.structureSuffix(tagSectionQuery);
        tagsView.syncBadgeColors(sessionListEl);
        if (incremental.refreshIfStructureUnchanged(snapshot)) return;

        const focusId = incremental.activeItemId();
        const scrollTop = sessionListEl.scrollTop;
        const current = currentSession();
        if (sessionsPending()) {
            sessionListEl.innerHTML = '';
            // 启动第一个几百毫秒：磁盘会话还在读，占位列表画出来只会闪一下再被替换
            const loading = document.createElement('div');
            loading.className = 'ai-session-empty';
            const text = document.createElement('div');
            text.textContent = '正在读取会话…';
            loading.appendChild(text);
            sessionListEl.appendChild(loading);
            return;
        }
        const ordered = snapshot.ordered;
        if (!ordered.length && !workspaceMenuHost.createWorkspace) {
            sessionListEl.innerHTML = '';
            // 空态收编 core/empty-state.js：统一 icon 圈 + 标题 + 弱化动作按钮
            sessionListEl.appendChild(renderEmptyState({
                icon: 'tray',
                title: '还没有会话',
                action: {label: '新建会话', onClick: () => { ensureOpen(); newSession(); }},
            }));
            return;
        }
        // 过滤（标题 / 会话 ID 子串）：命中集为空时给独立空态，不把「还没有会话」的
        // 新建按钮顶出来——会话明明在，只是不匹配。orchChildren 已在上方 computeStructure 后构建。
        const orchExpanded = (parent: any) => isOrchGroupExpanded(parent, orchChildren.get(parent.id) || [], (id: string) => orchestrationExpanded.get(id));
        const filtered = ordered.filter((session: any) => {
            // 聊天会话只在「聊天」段显示：会话段（工作区 / 置顶 / 最近 / 归档）一律不列。
            if (isChatSession(session)) return false;
            if (session.sideChatMode === 'work' && sides.has(session.sideOf)) return false;
            if (sessionFilterText && !sides.get(session.id)?.some(s=>sessionFilterHit(s,sessionFilterText)) &&
                !sessionFilterHit(session, sessionFilterText) &&
                !profileFor(sessionWorkspacePath(session))?.name.toLowerCase().includes(sessionFilterText.toLowerCase())) return false;
            if (sessionFilterText) return true;
            const parentId = orchChildOf.get(session.id);
            if (!parentId) return true;
            // 当前正在看的批次会话不能被折叠藏掉（用户点折叠后仍在对话区）。
            if (current && current.id === session.id) return true;
            const parent = getSessions().find((s: any) => s.id === parentId);
            return !parent || orchExpanded(parent);
        });
        if (!filtered.length && !workspaceMenuHost.createWorkspace) {
            sessionListEl.innerHTML = '';
            sessionListEl.appendChild(renderEmptyState(sessionFilterText
                ? {icon: 'search', title: '没有匹配的会话'}
                : {icon: 'tray', title: '没有进行中的会话'}));
            return;
        }

        // 支线徽标只在母会话仍存在时显示：母会话删除后回落为普通会话（元数据不追着清，
        // 「带回主对话」会给出明确提示）
        const liveIds = new Set(getSessions().map((item: any) => item.id));
        const pool = createSessionRowPool(sessionListEl, plainRows);
        // indent：分组层级缩进（px），由调用方按「这条挂在什么头下面」给出。
        // 写内联变量而不是类名：快路径 refreshItemStates 会整串重写 className，
        // 类名会被冲掉，内联 style 不会。
        const renderItem = (host: HTMLElement, session: any, archived: boolean, indent: number,
            section: 'canonical' | 'recent' | 'tags' = 'canonical') => {
            if (section !== 'canonical' && session.sideChatMode === 'work' && sides.has(session.sideOf)) return;
            const plain = section !== 'tags' && !session.pinned && !session.sideOf && !sides.has(session.id) &&
                !session.orchestration && !orchChildren.has(session.id) && !orchChildOf.has(session.id) &&
                !sessionOverLimitOf(session) && !normalizeSessionTags(session.tags).length &&
                !sessionScheduleTasksOf(getScheduleMod()?.tasksOf(session.id) || [], session.id).length;
            const existing = plain && pool.take(host, section, session.id);
            if (existing) {
                const classes = sessionItemClassList(session, snapshot.currentId, liveIds, false,
                    section, snapshot.hasCanonicalCurrent).join(' ');
                if (existing.className !== classes) existing.className = classes;
                if (existing.style.getPropertyValue('--ai-session-indent') !== indent + 'px')
                    existing.style.setProperty('--ai-session-indent', indent + 'px');
                const title = existing.querySelector<HTMLElement>('.ai-session-title')!;
                const label = String(session.title || '').trim() || '新会话';
                if (title.textContent !== label) title.textContent = label;
                if (existing.classList.contains('active')) title.setAttribute('aria-current', 'true');
                else title.removeAttribute('aria-current');
                const meta = existing.querySelector<HTMLElement>('.ai-session-meta')!;
                const text = sessionMetaText(messageCountOf(session), archived, aiFormatSessionTime(snapshot.activity.get(session.id) || 0));
                if (meta.textContent !== text) meta.textContent = text;
                incremental.refreshItemSide(existing, session, archived);
                return;
            }
            const item = document.createElement('div');
            if (plain) plainRows.add(item);
            // 类名单一来源：首次渲染与原地刷新共用 sessionItemClassList（高亮不会留在旧条目）。
            item.className = sessionItemClassList(session, snapshot.currentId, liveIds, orchChildOf.has(session.id),
                section, snapshot.hasCanonicalCurrent).join(' ');
            item.style.setProperty('--ai-session-indent', indent + 'px');
            item.dataset.aiSessionId = session.id;
            item.dataset.aiListSection = section;
            const main = document.createElement('div');
            main.className = 'ai-session-main';
            const titleRow = document.createElement('div');
            titleRow.className = 'ai-session-title-row';
            const title = Button({label: String(session.title || '').trim() || '新会话', appearance: 'plain', className: 'ai-session-title ai-session-open'});
            title.dataset.aiListFocus = 'open';
            if (item.classList.contains('active')) title.setAttribute('aria-current', 'true');
            titleRow.appendChild(title);
            if (session.pinned && !archived && section === 'canonical') {
                const pin = document.createElement('span');
                pin.className = 'ai-session-pin';
                pin.innerHTML = iconSvg('pin', 12);
                titleRow.appendChild(pin);
            }
            if (sideBadgeOn(session, liveIds)) {
                const badge = document.createElement('span');
                badge.className = 'ai-session-badge';
                badge.textContent = session.sideChatMode === 'work' ? '侧聊' : '支线';
                titleRow.appendChild(badge);
            }
            // 定时胶囊：绑定该会话且启用的定时任务（与头部定时胶囊同源口径）。
            // 图标走注册表（iconSvg），不内联 SVG；点击打开该会话的定时任务弹层。
            const schedMod = getScheduleMod();
            const schedTasks = schedMod ? sessionScheduleTasksOf(schedMod.tasksOf(session.id), session.id) : [];
            if (schedTasks.length) {
                const tip = sessionScheduleTip(schedTasks);
                const badge = Button({label: schedTasks.length > 1 ? '定时 ' + schedTasks.length : '定时', icon: 'clock', iconSize: 12, tip, appearance: 'plain', className: 'ai-session-badge sched'});
                badge.setAttribute('aria-label', tip.replace(/\n/g, '，'));
                badge.dataset.aiListFocus = 'schedule';
                // 点击走容器级事件委托（sessionListEl 的 click）：节点会被复用/重建，
                // 闭包不能捕获 session 实例（见 bindListEvents）。
                titleRow.appendChild(badge);
            }
            // 编排：父会话显示进度汇总（同时是折叠开关）；批次子项显示自己的批次状态。
            const isOrchParent = orchChildren.has(session.id);
            if (isOrchParent) {
                const summary = session._orchestrationSummary || {};
                const failed = Number(summary.failedWork || 0);
                const badge = document.createElement('span');
                badge.className = 'ai-session-badge orch' + (failed || summary.hasAttention ? ' attention' : '');
                const done = Number(summary.doneWork || 0);
                const total = Number(summary.totalWork || (orchChildren.get(session.id) || []).length);
                badge.textContent = total ? `编排 ${done}/${total}` : '编排';
                badge.dataset.tip = section === 'recent' ? '编排批次会话' : '编排批次会话（点击右侧箭头展开/收起）';
                titleRow.appendChild(badge);
                // 母会话直达编排看板：不占批次折叠箭头的语义，单独一个窗口图标。
                const childOrch = (orchChildren.get(session.id) || [])
                    .find((child: any) => child.orchestration && child.orchestration.id);
                const orchId = (session.orchestration && session.orchestration.id)
                    || (session._orchestrationSummary && session._orchestrationSummary.id)
                    || (childOrch && childOrch.orchestration && childOrch.orchestration.id) || '';
                if (openOrchestrationTab && orchId) {
                    const open = IconButton({icon: 'new-window', iconSize: 12, accessibleName: '打开编排看板', appearance: 'plain', className: 'ai-session-orch-open'});
                    open.dataset.aiListFocus = 'orch-open';
                    // 点击走事件委托（现查会话，不吃渲染时的闭包快照）。
                    titleRow.appendChild(open);
                }
                if (section !== 'recent') {
                    const expanded = orchExpanded(session);
                    const toggle = IconButton({icon: expanded ? 'chevron-up' : 'chevron-down', iconSize: 12,
                        accessibleName: expanded ? '收起编排批次' : '展开编排批次', tip: '展开/收起编排批次', appearance: 'plain', className: 'ai-session-orch-toggle'});
                    toggle.dataset.aiListFocus = 'orch-toggle';
                    toggle.setAttribute('aria-expanded', String(expanded));
                    // 点击走事件委托（同上）。
                    titleRow.appendChild(toggle);
                }
            }
            if (session.orchestration && (session.orchestration.role === 'work' || session.orchestration.role === 'review')) {
                const orc = session.orchestration || {};
                const st = session._orchestrationBatchStatus || {};
                const badge = document.createElement('span');
                badge.className = 'ai-session-badge orch-batch' + (
                    st.status === 'failed' || st.status === 'blocked' || st.status === 'awaiting_user' ? ' attention' : '');
                const labels = {
                    pending: '待派发', dispatched: '已广播', running: '执行中', verifying: '验收中',
                    reviewing: '审查中', done: '完成', failed: '失败', blocked: '卡住',
                    awaiting_user: '等用户', cancelled: '取消', skipped: '跳过',
                };
                badge.textContent = (orc.batchId || '批次') + (st.status ? ' · ' + ((labels as Record<string, any>)[st.status] || st.status) : '');
                titleRow.appendChild(badge);
            }
            // 超限会话：正文越过旧版 64 MB 上限（判定线，事故会话的物种）。
            // 胶囊帮用户把消息中心里「共 N 个会话读取失败」和 200 MB 级大家伙对上号；
            // 悬浮说明按两道线（64 MB / 256 MB）分级给动作指引。
            if (sessionOverLimitOf(session)) {
                const badge = document.createElement('span');
                badge.className = 'ai-session-badge over-limit';
                badge.textContent = '超限';
                badge.dataset.tip = sessionOverLimitTip(session);
                badge.setAttribute('role', 'img');
                badge.setAttribute('aria-label', badge.dataset.tip);
                titleRow.appendChild(badge);
            }
            const meta = document.createElement('div');
            meta.className = 'ai-session-meta';
            const origin = section === 'tags' ? tagsView.originOf(session) : '';
            if (origin) item.dataset.aiTagOrigin = origin;
            meta.textContent = (origin ? origin + ' · ' : '') + sessionMetaText(messageCountOf(session), archived, aiFormatSessionTime(snapshot.activity.get(session.id) || 0));
            const tagPlan = tagBadgePlan(session.tags, listWidth, tagRowFlags(session, section));
            const tagBadges = tagsView.buildItemBadges(tagPlan.layout, normalizeSessionTags(session.tags), !archived && !session.archivedAt);
            if (tagPlan.layout === 'inline' && tagBadges) titleRow.appendChild(tagBadges);
            if (tagPlan.layout === 'below' && tagBadges) main.append(titleRow, tagBadges, meta);
            else main.append(titleRow, meta);
            // 状态与操作分行，悬浮和键盘聚焦时仍可查看状态。
            const side = document.createElement('div');
            side.className = 'ai-session-side';
            const statusKind = sessionEntryStatus(session, archived);
            if (statusKind) {
                // 状态徽标与快路径共用同一构造（转环相位对齐 / tip / 无障碍名）。
                side.appendChild(incremental.buildStatusBadge(statusKind));
            }
            // 独立后台命令和无流的待处理项不提供停止生成。
            // streams 按会话隔离，停别人不需要先切过去——「静默跑着的轮次」必须有出口。
            // 点击走事件委托（闭包里不捕获 session 实例）。
            const more = IconButton({icon: 'more', accessibleName: '会话操作', appearance: 'plain', className: 'ai-session-more'});
            more.dataset.aiListFocus = 'more';
            more.setAttribute('aria-haspopup', 'true');
            side.appendChild(more);
            item.appendChild(main);
            const action = archived || session.archivedAt ? '' : stopAction(session.id);
            if (action) item.appendChild(incremental.buildStopButton(action));
            item.appendChild(side);
            // 条目点击 / 键盘 / 右键都由 sessionListEl 的委托统一处理（bindListEvents）：
            // 节点会在结构变化时被复用或重建，逐节点闭包会捕获废弃的 session 实例。
            host.appendChild(item);
            const children = section === 'canonical' && sides.get(session.id);
            if (!children) return;
            const bar = document.createElement('div');
            bar.className = 'ai-side-group';
            bar.style.paddingLeft = (indent + 16) + 'px';
            const expanded = sideOpen(session.id);
            const statuses = children.map(s => sessionEntryStatus(s, archived)).filter(Boolean);
            const toggle = Button({appearance:'plain',label:(expanded ? '▾ ' : '▸ ') + '侧聊 ' + children.length});
            toggle.setAttribute('aria-expanded',String(expanded));
            toggle.addEventListener('click', e => {
                e.stopPropagation();
                sideExpanded.set(session.id,!expanded);
                renderSessionList();
            });
            bar.append(toggle);
            for (const kind of new Set(statuses)) bar.append(incremental.buildStatusBadge(kind));
            if (!archived) {
                const add = Button({appearance:'plain', label:'＋', tip:'新建侧聊'});
                add.setAttribute('aria-label','新建侧聊');
                add.addEventListener('click', async e => {
                    e.stopPropagation();
                    if (currentSession()?.id !== session.id) await switchSession(session.id,'side-create');
                    const parent = currentSession();
                    if (parent && parent.id === session.id) openSideChat({session:parent});
                });
                bar.append(add);
            }
            host.append(bar);
            if (expanded) for (const child of children) {
                if (child._closed) {
                    const resume = Button({appearance:'plain',label:'草稿 · ' + child.title});
                    resume.style.paddingLeft = (indent + 28) + 'px';
                    resume.addEventListener('click',async e=>{
                        e.stopPropagation();
                        if (currentSession()?.id !== session.id) await switchSession(session.id,'side-draft');
                        ctx.side?.reopen(child.id);
                    });
                    host.append(resume);
                    continue;
                }
                if (!sessionFilterText || sessionFilterHit(child, sessionFilterText) || sessionFilterHit(session,sessionFilterText))
                    renderItem(host,child,!!child.archivedAt,indent+28);
            }
        };

        const buildWorkspaceGroups = (list: any, archived: boolean) => {
            const groups: any[] = [];
            const byKey = new Map();
            // 多工作区模式不置顶任何分组：窗口不属于某个工作区，「当前工作区」这个概念
            // 在这里没有意义。置顶会让用户一点会话就把某个仓库排到最前，和单工作区
            // 的语义混在一起。
            const currentKey = isMultiWorkspace() ? '' : aiWorkspaceKey(windowWorkspacePath());
            for (const session of list) {
                const path = sessionWorkspacePath(session);
                const key = aiWorkspaceKey(path) || '';
                let group = byKey.get(key);
                if (!group) {
                    group = {key, path, profile: profileFor(path), sessions: [], latest: 0, current: !!key && key === currentKey};
                    byKey.set(key, group);
                    groups.push(group);
                }
                group.sessions.push(session);
                group.latest = Math.max(group.latest, snapshot.activity.get(session.id) || 0);
            }
            if (!archived) {
                const filter = sessionFilterText.toLowerCase();
                for (const profile of profiles) {
                    const path = profile.roots.find(root => root.id === profile.major)?.path;
                    if (!path || isWorkspaceHidden(path)) continue;
                    const key = aiWorkspaceKey(path);
                    if (!key || byKey.has(key) || (filter && !profile.name.toLowerCase().includes(filter) &&
                        !path.toLowerCase().includes(filter))) continue;
                    byKey.set(key, true);
                    groups.push({key, path, profile, sessions: [], latest: 0, current: key === currentKey});
                }
            }
            // 排序方式由分区头排序图标决定（effectiveSortMode 现算缺省）：'name' 按路径名、
            // 'recent' 按最近活动倒序——这两种下当前工作区组恒优先；'custom' 按自定义顺序表
            // （按住组头拖动产生，当前组不强制首位）。未关联工作区恒置底（与排序方式无关）。
            // 缺省值：多工作区 name（固定序不跳位，避免「点 + 就置顶」）、单工作区 recent。
            const sortMode = effectiveSortMode();
            groups.sort((a: any, b: any) => compareWorkspaceGroups(a, b, sortMode, getWorkspaceOrder()));
            return groups;
        };

        // 「要不要画工作区分组头」的单一判据：多组、或唯一那组带路径（有归属）才画。
        // 缩进也吃这个判据（没头就平铺不缩），两处各写一份必然会漂。
        const groupHeadersShown = (groups: any[]) => groups.length > 1 || !!(groups[0] && groups[0].path);

        const renderWorkspaceGroups = (list: any, archived: boolean, collapsible: boolean, host: HTMLElement) => {
            const groups = buildWorkspaceGroups(list, archived);
            const showHeaders = groupHeadersShown(groups);
            const firstKey = groups.length ? groups[0].key : '';
            const groupEnv = {
                override: workspaceGroupOverrides,
                // 排序：多工作区不置顶任何分组（按名称固定序），这里传空是对的。
                currentKey: () => (isMultiWorkspace() ? '' : aiWorkspaceKey(windowWorkspacePath())),
                // 展开：跟**聚焦会话所在组**。多工作区下就是当前会话的工作区——不跟它的话，
                // 重启后会按名字序展开第一组，用户看到「当前会话那组收着、不相干的组开着」。
                focusedKey: () => focusedWorkspaceKey(),
                firstKey,
            };
            // 工作区总标题包括只有未关联会话的窗口；归档仍有独立标题。
            // 右侧三个图标（常显）：排序方式 / 全部展开·折叠切换 / 新建工作区（打开文件夹）。
            if (!archived) {
                lastGroupKeys = groups.map((g: AISessionGroup) => g.key);
                const {head, body} = renderSection(host, 'workspace', '工作区');
                host = body;
                const wsActions = document.createElement('span');
                wsActions.className = 'ai-session-workspace-head-actions';
                const makeHeadBtn = (icon: string, tip: string, onClick: (e: MouseEvent) => void) => {
                    const btn = IconButton({icon, accessibleName: tip, appearance: 'plain', className: 'ai-session-workspace-head-action', onClick});
                    btn.dataset.aiListFocus = icon === 'expand-all' || icon === 'collapse-all' ? 'workspace:expand-all' : 'workspace:' + icon;
                    return btn;
                };
                // 排序：点开菜单三选一（当前生效方式打勾，含缺省现算值）；选后落盘并重绘。
                // 「自定义顺序」也可以不经菜单直接进入：按住组头拖一下即切过去。
                // 宿主没给菜单能力（浮窗/测试）时不渲染这个按钮，避免死按钮。
                if (showContextMenu && showHeaders) {
                    const sortBtn = makeHeadBtn('sort', '排序方式', (e) => {
                        e.stopPropagation();
                        const rect = sortBtn.getBoundingClientRect();
                        const current = effectiveSortMode();
                        const modeItem = (mode: string, label: string) => ({
                            label, icon: 'sort', checked: current === mode,
                            action: () => {
                                workspaceSortMode = mode;
                                kvSet(SESSION_WORKSPACE_SORT_KEY, mode);
                                renderSessionList();
                            },
                        });
                        showContextMenu([
                            modeItem('name', '按名称'),
                            modeItem('recent', '按最近活动'),
                            modeItem('custom', '自定义顺序'),
                        ], rect.left, rect.bottom + 4, {anchor: sortBtn, focusFirst: true});
                    });
                    sortBtn.setAttribute('aria-haspopup', 'true');
                    wsActions.appendChild(sortBtn);
                }
                // 展开/收起：全部展开 ↔ 全部折叠切换；图标按真实展开态二选一
                //（任一组未展开 → 显示「展开全部」；全部已展开 → 显示「折叠全部」）。
                // 过滤时命中分组强制展开渲染，这时点它不会有可见变化、却会把 override 写脏
                //（清词后所有组突然全折叠）——过滤态直接禁用这个按钮。
                const allExpandedNow = groups.every((g: any) => workspaceGroupExpanded(g.key, g, groupEnv));
                const toggleBtn = makeHeadBtn(allExpandedNow ? 'collapse-all' : 'expand-all',
                    allExpandedNow ? '折叠全部工作区' : '展开全部工作区', (e) => {
                        e.stopPropagation();
                        if (sessionFilterText) return;
                        setAllGroupsExpanded(!allExpandedNow);
                    });
                if (sessionFilterText) {
                    toggleBtn.disabled = true;
                    toggleBtn.setAttribute('aria-disabled', 'true');
                }
                if (showHeaders && (!sectionFolds.get('workspace') || sessionFilterText)) wsActions.appendChild(toggleBtn);
                // 新建工作区：走既有「打开文件夹…」链（选目录即加入列表），与分组菜单同一入口。
                // 宿主没提供时不渲染，避免点了没反应的死按钮。
                const newWorkspace = workspaceMenuHost.createWorkspace || workspaceMenuHost.openFolder;
                if (newWorkspace) {
                    const newWsBtn = makeHeadBtn('plus', '新建工作区', (e) => {
                        e.stopPropagation();
                        newWorkspace();
                    });
                    wsActions.appendChild(newWsBtn);
                }
                if (wsActions.childElementCount) head.appendChild(wsActions);
                if (body.hidden) return;
            }
            // 可拖动排序的组头数：只有一组时拖了也没有落点，不必给拖拽标识。
            const draggableCount = archived ? 0 : groups.filter((g: any) => g.key).length;
            for (const group of groups) {
                if (showHeaders) {
                    // 过滤时命中分组一律展开渲染（对齐文件树「命中目录自动展开」），
                    // 否则收起的非当前工作区会吞掉匹配的会话。
                    const expanded = !!sessionFilterText || workspaceGroupExpanded(group.key, group, groupEnv);
                    const collapsed = collapsible && !expanded;
                    const head = document.createElement('div');
                    head.className = 'ai-session-group-head' + (group.current ? ' current' : '') + (collapsed ? '' : ' expanded');
                    // 按住组头上下拖即排序。拖拽内核只收带 id 的项：未关联工作区（空 key，恒置底）
                    // 与归档区（跟随活动区顺序）都不写 id，天然不可拖。
                    if (draggableCount >= 2 && group.key) head.dataset.dragId = group.key;
                    const label = group.profile?.name || (group.path ? aiWorkspaceName(group.path) : '未关联工作区') || '工作区';
                    const key = 'workspace:' + JSON.stringify([archived, group.key]);
                    // 折叠箭头已移除：展开 / 收起靠分组图标两态显示
                    //（工作区 folder ↔ open-folder；未关联工作区 circle ↔ circle-dot）
                    const icon = document.createElement('span');
                    icon.className = 'ai-session-group-icon';
                    const groupIcon = !group.path
                        ? (collapsed ? 'circle' : 'circle-dot')
                        : (collapsed ? 'folder' : 'open-folder');
                    icon.innerHTML = iconSvg(group.profile?.icon || groupIcon, 14) || iconSvg(groupIcon, 14);
                    if (group.profile) {
                        head.title = group.path;
                        const tint = workspaceProfileColorToken(group.profile.color);
                        if (tint) icon.style.color = tint;
                    }
                    const name = document.createElement('span');
                    name.className = 'ai-session-group-name';
                    name.textContent = label;
                    // 分组头右侧不再显示会话数：悬浮时才出现「新建会话 / 会话操作」两个图标。
                    const actions = document.createElement('span');
                    actions.className = 'ai-session-group-actions';
                    const add = IconButton({icon: 'plus', iconSize: 12, accessibleName: '新建会话', appearance: 'plain', className: 'ai-session-group-action'});
                    add.dataset.aiListFocus = key + ':add';
                    add.addEventListener('click', (e) => {
                        e.stopPropagation();
                        workspaceGroupOverrides.set(group.key, true);
                        ensureOpen();
                        newSessionInWorkspace(group);
                        renderSessionList();
                    });
                    const menu = IconButton({icon: 'more', iconSize: 12, accessibleName: '工作区操作', appearance: 'plain', className: 'ai-session-group-action'});
                    menu.dataset.aiListFocus = key + ':menu';
                    menu.setAttribute('aria-haspopup', 'true');
                    menu.addEventListener('click', (e) => {
                        e.stopPropagation();
                        const rect = menu.getBoundingClientRect();
                        showWorkspaceMenu(group, rect.left, rect.bottom + 4, menu);
                    });
                    actions.append(add, menu);
                    if (collapsible) {
                        const toggle = Button({label, appearance: 'plain', className: 'ai-session-header-toggle'});
                        toggle.replaceChildren(icon, name);
                        toggle.dataset.aiListFocus = key;
                        toggle.setAttribute('aria-expanded', String(!collapsed));
                        toggle.addEventListener('click', (e) => {
                            // 双击的第二击不切折叠：执行「切工作区 + 新会话」（兜底 dblclick 因重建丢失）。
                            if (e.detail > 1) {
                                e.stopPropagation();
                                openNewSessionForWorkspace(group);
                                return;
                            }
                            workspaceGroupOverrides.set(group.key, !workspaceGroupExpanded(group.key, group, groupEnv));
                            renderSessionList();
                        });
                        head.append(toggle, actions);
                        head.addEventListener('click', e => {
                            if (e.target !== head) return;
                            if (e.detail > 1) {
                                e.stopPropagation();
                                openNewSessionForWorkspace(group);
                                return;
                            }
                            toggle.click();
                        });
                        // 双击组头：阻止冒泡后直接切到该工作区并进入新会话页（不打开最近会话）。
                        head.addEventListener('dblclick', (e) => {
                            e.stopPropagation();
                            e.preventDefault();
                            const target = e.target as Element | null;
                            if (target && typeof target.closest === 'function' && target.closest('.ai-session-group-actions')) return;
                            openNewSessionForWorkspace(group);
                        });
                    } else {
                        head.append(icon, name, actions);
                    }
                    bindHeaderMenu(head, menu, (x, y, anchor) => showWorkspaceMenu(group, x, y, anchor));
                    host.appendChild(head);
                    if (collapsed) continue;
                }
                // 工作区内按自定义分组二次归类。只有出现 ≥2 个桶（即用户真的分了组）才显示
                // 子分组头；否则维持原来的一层列表，不给所有会话凭空加一级。
                const subgroups = buildWorkspaceSubgroups(group.sessions);
                const showSubHeaders = subgroups.length > 1;
                // 子分组可能出现在唯一的未关联工作区中，即使没有工作区头（direct 子分组头顶到组名文字列）
                // 条目仍走子分组列——对齐所属分组头的文字起点。
                const itemIndent = showSubHeaders ? SESSION_INDENT_SUBGROUP
                    : showHeaders ? SESSION_INDENT_GROUP : SESSION_INDENT_SECTION;
                const renderBucket = (sub: any, pageKey: any) => {
                    const bucketList = sub.sessions;
                    // 分页只数「顶层会话」：编排批次是父会话的子项，展开/收起不能挤掉
                    // 工作区里其他顶层会话，否则同一组的可见列表会随折叠状态变化。
                    const topLevel = bucketList.filter((session: any) => !orchChildOf.has(session.id));
                    const topIndex = new Map(topLevel.map((session: any, i: any) => [session.id, i]));
                    // 过滤时分页失效：命中集本来就小，再藏一批反而像丢结果。
                    let visibleTop = sessionFilterText
                        ? topLevel.length
                        : Math.min(workspaceGroupVisibleCounts.get(pageKey) || AI_SESSION_GROUP_PAGE, topLevel.length);
                    // 当前会话即使排在分页之外也保持可见：若当前是批次子项，保留其父行。
                    if (current) {
                        const topId = orchChildOf.get(current.id) || current.id;
                        const activeIndex = topIndex.get(topId) as number | undefined;
                        if (activeIndex != null && activeIndex >= visibleTop) visibleTop = Math.min(topLevel.length, activeIndex + 1);
                    }
                    let shownTop = 0;
                    for (const session of bucketList) {
                        if (orchChildOf.has(session.id)) {
                            const parentId = orchChildOf.get(session.id);
                            const parentIndex = topIndex.get(parentId);
                            // 父行还不在当前页时，子项也不渲染；没有父行（过滤/异常）时保留子项，
                            // 避免当前会话凭空消失。
                            if (parentIndex != null && parentIndex >= visibleTop) continue;
                            renderItem(host, session, archived, itemIndent);
                            continue;
                        }
                        if (shownTop >= visibleTop) break;
                        renderItem(host, session, archived, itemIndent);
                        shownTop += 1;
                    }
                    if (visibleTop < topLevel.length) {
                        const remaining = topLevel.length - visibleTop;
                        const moreTip = '还有 ' + remaining + ' 条会话，点击再显示 ' + Math.min(AI_SESSION_GROUP_PAGE, remaining) + ' 条';
                        const more = IconButton({icon: 'more', accessibleName: moreTip, appearance: 'plain', className: 'ai-session-group-more'});
                        more.dataset.aiListFocus = 'page:' + pageKey;
                        more.addEventListener('click', () => {
                            workspaceGroupVisibleCounts.set(pageKey, Math.min(topLevel.length, visibleTop + AI_SESSION_GROUP_PAGE));
                            renderSessionList();
                        });
                        host.appendChild(more);
                    }
                };
                if (showSubHeaders) {
                    for (const sub of subgroups) {
                        const pageKey = subgroupPageKey(archived, group.key, sub.name);
                        // 过滤时命中分组一律展开（对齐工作区分组 / 文件树行为），否则收起的桶会吞掉匹配会话
                        const folded = !sessionFilterText && subgroupFolded(pageKey, {folded: subgroupFoldedKeys});
                        const subHead = document.createElement('div');
                        subHead.className = 'ai-session-subgroup-head' + (folded ? '' : ' expanded')
                            + (sub.name ? '' : ' ungrouped') + (showHeaders ? '' : ' direct');
                        const label = sub.name || '未分组';
                        const chev = document.createElement('span');
                        chev.className = 'ai-session-subgroup-chev';
                        chev.innerHTML = iconSvg('chevron-right', 12);
                        const subIcon = document.createElement('span');
                        subIcon.className = 'ai-session-subgroup-icon';
                        subIcon.innerHTML = iconSvg(sub.name ? 'tag' : 'circle', 12);
                        const subName = document.createElement('span');
                        subName.className = 'ai-session-subgroup-name';
                        subName.textContent = sub.name || '未分组';
                        const subCount = document.createElement('span');
                        subCount.className = 'ai-session-subgroup-count';
                        subCount.textContent = String(sub.sessions.length);
                        // 分组头「⋯」：重命名 / 新建 / 解散（悬浮才显形，对齐工作区分组头）
                        const more = IconButton({icon: 'more', iconSize: 12, accessibleName: '分组操作：' + label, tip: '分组操作', appearance: 'plain', className: 'ai-session-subgroup-action'});
                        more.dataset.aiListFocus = 'subgroup-menu:' + pageKey;
                        more.setAttribute('aria-haspopup', 'true');
                        more.addEventListener('click', (e) => {
                            e.stopPropagation();
                            const rect = more.getBoundingClientRect();
                            showSubgroupMenu(group, sub, archived, rect.left, rect.bottom + 4, more);
                        });
                        const actions = document.createElement('span');
                        actions.className = 'ai-session-subgroup-actions';
                        actions.appendChild(more);
                        const toggle = Button({label, appearance: 'plain', className: 'ai-session-header-toggle'});
                        toggle.replaceChildren(chev, subIcon, subName, subCount);
                        toggle.dataset.aiListFocus = 'subgroup:' + pageKey;
                        toggle.setAttribute('aria-expanded', String(!folded));
                        toggle.addEventListener('click', () => {
                            if (subgroupFolded(pageKey, {folded: subgroupFoldedKeys})) subgroupFoldedKeys.delete(pageKey);
                            else subgroupFoldedKeys.add(pageKey);
                            renderSessionList();
                        });
                        subHead.append(toggle, actions);
                        subHead.addEventListener('click', e => { if (e.target === subHead) toggle.click(); });
                        bindHeaderMenu(subHead, more, (x, y, anchor) => showSubgroupMenu(group, sub, archived, x, y, anchor));
                        host.appendChild(subHead);
                        if (!folded) renderBucket(sub, pageKey);
                    }
                } else {
                    renderBucket(subgroups[0] || {sessions: []}, subgroupPageKey(archived, group.key, ''));
                }
            }
        };

        const activeList = filtered.filter((session: any) => !session.archivedAt);
        const archivedList = filtered.filter((session: any) => session.archivedAt);
        // 置顶会话固定在列表最上方（不受工作区分组与时间排序影响）
        const pinnedList = activeList.filter((session: any) => session.pinned);
        const restActive = activeList.filter((session: any) => !session.pinned);
        if (pinnedList.length) {
            const {body} = renderSection(pool.stage, 'pinned', '置顶');
            if (!body.hidden) for (const session of pinnedList) renderItem(body, session, false, SESSION_INDENT_SECTION);
        }
        if (workspaceMenuHost.createWorkspace) {
            renderWorkspaceGroups(restActive, false, true, pool.stage);
            if (!filtered.length && sessionFilterText && !profiles.some(p => {
                const path = p.roots.find(r => r.id === p.major)?.path || '';
                return !isWorkspaceHidden(path) && (p.name.toLowerCase().includes(sessionFilterText.toLowerCase()) ||
                    path.toLowerCase().includes(sessionFilterText.toLowerCase()));
            })) {
                pool.stage.appendChild(renderEmptyState({icon: 'search', title: '没有匹配的会话或工作区'}));
            }
        } else if (!restActive.length) {
            // 过滤时这个空态让位：命中只在置顶 / 归档区时它就是一句噪音
            if (!sessionFilterText && !pinnedList.length) {
                const empty = document.createElement('div');
                empty.className = 'ai-session-archive-empty';
                empty.textContent = '没有进行中的会话';
                pool.stage.appendChild(empty);
            }
        } else {
            renderWorkspaceGroups(restActive, false, true, pool.stage);
        }
        // 「标签 ›」：位于工作区之下、最近之上；无未归档带标签会话时内部直接不渲染（含分区头）。
        tagsView.renderTagSection({
            container: pool.stage,
            openSection: () => renderSection(pool.stage, 'tags', '标签'),
            renderRow: (host, s) => renderItem(host, s, false, SESSION_INDENT_SECTION, 'tags'),
            query: tagSectionQuery,
        });
        // 最近是到原会话的快捷入口：骨架和这棵 DOM 共用同一份分页结果。
        if (!sessionFilterText) {
            const {body} = renderSection(pool.stage, 'recent', '最近');
            for (const node of snapshot.nodes) {
                if (node.kind === 'recentItem') {
                    const session = snapshot.byId.get(node.id);
                    if (session) renderItem(body, session, false, SESSION_INDENT_SECTION, 'recent');
                } else if (node.kind === 'recentEmpty') {
                    const hint = document.createElement('div');
                    hint.className = 'ai-session-archive-empty';
                    hint.textContent = '还没有运行过的会话';
                    body.appendChild(hint);
                } else if (node.kind === 'pageMore' && node.pageKey === RECENT_PAGE_KEY) {
                    const more = IconButton({icon: 'more', accessibleName: '显示更多最近会话', appearance: 'plain',
                        className: 'ai-session-group-more', onClick: () => {
                            workspaceGroupVisibleCounts.set(RECENT_PAGE_KEY,
                                (workspaceGroupVisibleCounts.get(RECENT_PAGE_KEY) || AI_SESSION_GROUP_PAGE) + AI_SESSION_GROUP_PAGE);
                            renderSessionList();
                        }});
                    more.dataset.aiListFocus = 'page:' + RECENT_PAGE_KEY;
                    body.appendChild(more);
                }
            }
        }
        if (archivedList.length) {
            const {body} = renderSection(pool.stage, 'archive', '已归档 ' + archivedList.length);
            if (!body.hidden) renderWorkspaceGroups(archivedList, true, false, body);
        }
        pool.commit();
        // 原容器仍在，位于顶部时无需写回 0，避免在正文切换前强制结算布局。
        if (scrollTop) sessionListEl.scrollTop = scrollTop;
        incremental.restoreItemFocus(focusId);
    }

    // 聊天段（mode=chat）：与「会话」段同源刷新，独立容器与独立折叠状态；容器缺失（浮窗/测试）时跳过。
    function renderChatSection(listWidth = sessionListEl?.clientWidth || 0) {
        if (!chatSectionHost) return;
        if (sessionsPending()) { chatSectionHost.innerHTML = ''; return; }
        const current = currentSession();
        const chats = (getSessions() || []).filter((s: any) => isChatSession(s));
        const active = chats.filter((s: any) => !s.archivedAt).sort((a: any, b: any) =>
            (Number(!!b.pinned) - Number(!!a.pinned)) || (sessionActivityTs(b) - sessionActivityTs(a)));
        const archivedChats = chats.filter((s: any) => !!s.archivedAt)
            .sort((a: any, b: any) => sessionActivityTs(b) - sessionActivityTs(a));
        const width = chatSectionHost.clientWidth || listWidth;
        if (incremental.refreshChats(chatSectionHost, active, archivedChats, {
            folded: chatSectionFolded, expanded: chatArchivedOpen, width,
        })) return;
        const scrollTop = chatSectionHost.scrollTop;
        chatSectionHost.innerHTML = '';
        const region = document.createElement('section');
        region.className = 'ai-session-section';
        region.dataset.aiSessionSection = 'chats';
        const head = document.createElement('div');
        head.className = 'ai-session-section-head';
        const body = document.createElement('div');
        body.className = 'ai-session-section-body';
        body.id = 'ai-chat-section-body';
        body.hidden = chatSectionFolded;
        const toggle = Button({label: '单聊', icon: 'chevron-right', iconSize: 12, appearance: 'plain',
            className: 'ai-session-section-toggle', onClick: () => {
                chatSectionFolded = !chatSectionFolded;
                kvSet(SESSION_SECTION_FOLD_PREFIX + 'chats', chatSectionFolded ? '1' : '0');
                renderChatSection();
            }});
        toggle.id = body.id + '-title';
        toggle.dataset.aiListFocus = 'section:chats';
        toggle.setAttribute('aria-expanded', String(!chatSectionFolded));
        toggle.setAttribute('aria-controls', body.id);
        region.setAttribute('aria-labelledby', toggle.id);
        head.appendChild(toggle);
        const actions = document.createElement('span');
        actions.className = 'ai-session-workspace-head-actions';
        const add = IconButton({icon: 'plus', iconSize: 12, accessibleName: '新建聊天',
            appearance: 'plain', className: 'ai-session-group-action'});
        add.dataset.aiListFocus = 'chats:new';
        add.addEventListener('click', (e) => { e.stopPropagation(); ensureOpen(); newChatSession(); });
        actions.appendChild(add);
        head.appendChild(actions);
        region.append(head, body);
        chatSectionHost.appendChild(region);
        if (!chatSectionFolded) {
            if (!active.length && !archivedChats.length) {
                body.appendChild(renderEmptyState({icon: 'tray', title: '还没有聊天',
                    action: {label: '新建聊天', onClick: () => { ensureOpen(); newChatSession(); }}}));
            }
            for (const session of active) renderChatItem(body, session, false, current, width);
            if (archivedChats.length) {
                const archToggle = Button({label: '已归档 ' + archivedChats.length,
                    icon: chatArchivedOpen ? 'chevron-down' : 'chevron-right', iconSize: 12, appearance: 'plain',
                    className: 'ai-session-section-toggle ai-chat-archive-toggle', onClick: () => {
                        chatArchivedOpen = !chatArchivedOpen;
                        renderChatSection();
                    }});
                archToggle.dataset.aiListFocus = 'section:chats-archive';
                archToggle.setAttribute('aria-expanded', String(chatArchivedOpen));
                body.appendChild(archToggle);
                if (chatArchivedOpen) for (const session of archivedChats) renderChatItem(body, session, true, current, width);
            }
        }
        chatSectionHost.scrollTop = scrollTop;
    }

    // 聊天条目：复用会话条目的样式类与事件委托协议（点击 / 右键 / 停止由容器级委托按 dataset.aiSessionId 处理）。
    function renderChatItem(host: HTMLElement, session: any, archived: boolean, current: any, width: number) {
        const item = document.createElement('div');
        item.className = 'ai-session-item' + (current && current.id === session.id ? ' active' : '') + (archived ? ' archived' : '');
        item.style.setProperty('--ai-session-indent', SESSION_INDENT_SECTION + 'px');
        item.dataset.aiSessionId = session.id;
        item.dataset.aiListSection = 'chat';
        const main = document.createElement('div');
        main.className = 'ai-session-main';
        const titleRow = document.createElement('div');
        titleRow.className = 'ai-session-title-row';
        const title = Button({label: String(session.title || '').trim() || '新会话', appearance: 'plain', className: 'ai-session-title ai-session-open'});
        title.dataset.aiListFocus = 'open';
        if (current && current.id === session.id) title.setAttribute('aria-current', 'true');
        titleRow.appendChild(title);
        if (session.pinned && !archived) {
            const pin = document.createElement('span');
            pin.className = 'ai-session-pin';
            pin.innerHTML = iconSvg('pin', 12);
            titleRow.appendChild(pin);
        }
        const meta = document.createElement('div');
        meta.className = 'ai-session-meta';
        meta.textContent = sessionMetaText(messageCountOf(session), archived, aiFormatSessionTime(sessionActivityTs(session) || 0));
        const chatTagPlan = tagBadgePlan(session.tags, width, {
            pinned: !!(session.pinned && !archived),
        });
        const chatTagBadges = tagsView.buildItemBadges(chatTagPlan.layout, normalizeSessionTags(session.tags), false);
        if (chatTagPlan.layout === 'inline' && chatTagBadges) titleRow.appendChild(chatTagBadges);
        if (chatTagPlan.layout === 'below' && chatTagBadges) main.append(titleRow, chatTagBadges, meta);
        else main.append(titleRow, meta);
        const side = document.createElement('div');
        side.className = 'ai-session-side';
        const statusKind = sessionEntryStatus(session, archived);
        if (statusKind) side.appendChild(incremental.buildStatusBadge(statusKind));
        const more = IconButton({icon: 'more', accessibleName: '会话操作', appearance: 'plain', className: 'ai-session-more'});
        more.dataset.aiListFocus = 'more';
        more.setAttribute('aria-haspopup', 'true');
        side.appendChild(more);
        item.appendChild(main);
        const action = archived || session.archivedAt ? '' : stopAction(session.id);
        if (action) item.appendChild(incremental.buildStopButton(action));
        item.appendChild(side);
        host.appendChild(item);
    }

    function showSessionMenu(session: any, x: any, y: any, anchor?: HTMLElement) {
        if (!showContextMenu) return;
        const actions = {
            new: () => { ensureOpen(); if (isChatSession(session)) newChatSession(); else newSession(); },
            newSide: async () => {
                ensureOpen();
                if (currentSession()?.id !== session.id || session._stub) await switchSession(session.id,'side-create');
                const owner = currentSession();
                const source = sessionById(session.id);
                if (owner && source && owner.id === (source.sideOf || source.id)) openSideChat({session:source});
            },
            togglePin: () => toggleSessionPin(session),
            rename: () => renameSession(session),
            setGroup: () => setSessionGroup(session),
            editTags: () => tagsView.openEditor(session, anchor || null),
            export: () => exportSession(session),
            diagnostics: () => showSessionDiagnostics(session),
            promote: () => promoteSideChat(session),
            clearMailbox: () => { clearMailbox(session.id); },
            // 显式重算标题：不受「随对话更新」开关 / 节流 / 名字钉住限制，失败给一次提示
            regenerateTitle: () => {
                if (!regenerateTitle) return;
                if (regenerateTitle(session) === false) listFlash('暂时无法重新生成标题（会话正忙或未配置模型）', true);
            },
            // 监控窗（辅助窗第一批）：只读镜像，不改会话归属
            monitor: () => {
                if (!backend.PopOutSession) return;
                backend.PopOutSession(session.id, 'session', sessionWorkspacePath(session) || '')
                    .catch((e: any) => listFlash('打开监控窗失败：' + (((e as Error)?.message) || e), true));
            },
            archive: () => archiveSession(session, !session.archivedAt),
            vacuumArchive: () => vacuumSessionArchive(session),
            copyId: () => { copyText(session.id, '会话ID'); },
            // 磁盘路径找 Go 侧解析（桶名 = 工作区短哈希，前端不复刻规则）；
            // 尚未落盘的会话把 session-gone 转成人话，不弹原始错误
            copyPath: async () => {
                let path = '';
                try {
                    path = await backend.AISessionPath(session.id) || '';
                } catch (e) {
                    const msg = String(((e as Error)?.message) || e);
                    listFlash(msg.includes('session-gone') ? '会话尚未落盘' : '取会话路径失败：' + msg, true);
                    return;
                }
                if (path) await copyText(path, '会话路径');
            },
            remove: () => deleteSession(session),
        };
        // act 是符号动作键：菜单结构由纯函数组装（可单测），这里只映射成真实闭包。
        // 子菜单（「更多」）里的项同样带 act，递归映射一遍，别只处理顶层。
        const resolveItem = (item: any): any => {
            if (!item) return item;
            if (Array.isArray(item.submenu)) return {...item, submenu: item.submenu.map(resolveItem)};
            const action = item.act ? (actions as Record<string, any>)[item.act] : undefined;
            return action ? {...item, action} : item;
        };
        const items = buildSessionMenuItems(session, {
            pendingNoticeCount,
            diskStorage: !!sessionUseDisk(),
            canMonitor: !!backend.PopOutSession,
            // 「瘦身归档」：整理绑定存在 + 该会话正文 ≥16 MB（stat 缓存在 _logStat；
            // 未载入的占位会话没有 stat，先载入再整理）
            canVacuumArchive: !!backend.AISessionVacuum && !!sessionUseDisk(),
            logSizeOf: (target: any) => Math.max(0, Number(target && target._logStat && target._logStat.size) || 0),
        }).map(resolveItem);
        showContextMenu(items, x, y, {anchor, focusFirst: true});
    }

    function showWorkspaceMenu(group: any, x: any, y: any, anchor?: HTMLElement) {
        if (!showContextMenu) return;
        const path = group && group.path ? group.path : '';
        const actions = {
            reveal: () => { if (path && workspaceMenuHost.reveal) workspaceMenuHost.reveal(path); },
            copyPath: async () => {
                if (path) await copyText(path, '工作区路径');
            },
            openNewWindow: () => { if (path && workspaceMenuHost.openNewWindow) workspaceMenuHost.openNewWindow(path); },
            newSession: () => {
                workspaceGroupOverrides.set(group.key, true);
                ensureOpen();
                newSessionInWorkspace(group);
                renderSessionList();
            },
            // 多工作区：把视图（树 / 面包屑 / git / 便签）切到这个仓库，不新建会话
            switchHere: () => {
                workspaceGroupOverrides.set(group.key, true);
                if (path && workspaceMenuHost.switchToWorkspace) workspaceMenuHost.switchToWorkspace(path);
                renderSessionList();
            },
            expandOne: () => { workspaceGroupOverrides.set(group.key, true); renderSessionList(); },
            collapseOne: () => { workspaceGroupOverrides.set(group.key, false); renderSessionList(); },
            expandAll: () => { setAllGroupsExpanded(true); },
            collapseAll: () => { setAllGroupsExpanded(false); },
            openFolder: () => { if (workspaceMenuHost.openFolder) workspaceMenuHost.openFolder(); },
            openRecent: (arg: any) => { if (arg && workspaceMenuHost.openFolderSmart) workspaceMenuHost.openFolderSmart(arg); },
            // 关闭 = 隐藏该工作区及其会话（单工作区下同时关掉文件夹，见宿主 closeWorkspace）
            close: () => { if (path && workspaceMenuHost.closeWorkspace) workspaceMenuHost.closeWorkspace(path); },
            unhide: () => { if (path && workspaceMenuHost.unhideWorkspace) workspaceMenuHost.unhideWorkspace(path); },
        };
        const baseName = typeof workspaceMenuHost.baseName === 'function'
            ? workspaceMenuHost.baseName
            : (p: any) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop();
        const recent = typeof workspaceMenuHost.recent === 'function' ? workspaceMenuHost.recent() : [];
        const expanded = workspaceGroupExpanded(group.key, group, {
            override: workspaceGroupOverrides,
            currentKey: () => (isMultiWorkspace() ? '' : aiWorkspaceKey(windowWorkspacePath())),
            focusedKey: () => focusedWorkspaceKey(),
            firstKey: lastGroupKeys.length ? lastGroupKeys[0] : '',
        });
        const items = buildWorkspaceMenuItems(group, {
            recent, baseName, expanded, multiRoot: !!isMultiWorkspace(),
            hidden: !!path && isWorkspaceHidden(path),
        })
            .map((item: any) => {
                if (item.submenu) {
                    return {
                        ...item,
                        submenu: item.submenu.map((sub: any) => ((actions as Record<string, any>)[sub.act]
                            ? {...sub, action: () => (actions as Record<string, any>)[sub.act](sub.arg)}
                            : sub)),
                    };
                }
                return (item.act && (actions as Record<string, any>)[item.act]) ? {...item, action: (actions as Record<string, any>)[item.act]} : item;
            });
        const profile = profileFor(path);
        // 普通文件夹（没有对应工作区配置）可直接补一份配置，转为工作区。
        if (!profile && path && workspaceMenuHost.promoteWorkspaceFolder) {
            items.push({label: '转为工作区', icon: 'folder', action: () => workspaceMenuHost.promoteWorkspaceFolder?.(path)});
        }
        if (profile && workspaceMenuHost.editWorkspaceProfile) {
            items.push({label: '编辑工作区', icon: 'code', action: () => workspaceMenuHost.editWorkspaceProfile?.(profile)});
        }
        const inspectRepo = workspaceRepoOwnershipMenuItem(profile, workspaceMenuHost, anchor);
        if (inspectRepo) items.push(inspectRepo);
        if (profile && workspaceMenuHost.removeWorkspaceProfile) {
            items.push({label: '移除工作区配置', icon: 'close', action: () => workspaceMenuHost.removeWorkspaceProfile?.(profile)});
        }
        showContextMenu(items, x, y, {anchor, focusFirst: true});
    }

    function showSubgroupMenu(group: any, sub: any, archived: any, x: any, y: any, anchor?: HTMLElement) {
        if (!showContextMenu) return;
        const name = sub && sub.name ? String(sub.name) : '';
        // 重命名/解散必须带 archived 维度：同名分组可同时存在于归档区与进行中区，
        // 宿主侧据此只操作当前分区的会话，避免从归档桶误伤进行中的会话。
        const actions = {
            rename: () => renameSessionGroup(name, group, archived),
            newSession: () => newSessionInGroup(name, group),
            dissolve: () => dissolveSessionGroup(name, group, archived),
        };
        const items = buildSubgroupMenuItems(sub, {archived, groupKey: group && group.key})
            .map((item: any) => (item.act && (actions as Record<string, any>)[item.act]) ? {...item, action: (actions as Record<string, any>)[item.act]} : item);
        showContextMenu(items, x, y, {anchor, focusFirst: true});
    }
    // 聊天段顶部的快捷创建入口：与「会话」段 #ai-session-action-new 对称，
    // 避免切到「聊天」后只剩分区头一个 12px 小 +，找不到明确的「新建聊天」按钮。
    function bindChatActions() {
        const host = document.getElementById('ai-chat-actions');
        if (!host || host.dataset.bound) return;
        host.dataset.bound = '1';
        const create = Button({label: '新建聊天', icon: 'plus', iconSize: 13, appearance: 'plain',
            className: 'ai-session-action-btn',
            tip: '创建一条不绑定工作区的聊天'});
        create.id = 'ai-chat-action-new';
        create.dataset.aiListFocus = 'chats:new-top';
        create.addEventListener('click', () => { ensureOpen(); newChatSession(); });
        host.appendChild(create);
    }
    // 事件委托只挂一次（节点会被重建/复用，逐节点监听会捕获废弃的会话实例）。
    // 切到聊天时会话容器隐藏，拖拽不再改变它的宽度。两个容器各自只在可见宽度变化时重算标签。
    function observeTagWidth(host: HTMLElement | null, refresh: () => void) {
        if (!host || typeof ResizeObserver !== 'function') return;
        let lastWidth = host.clientWidth;
        const observer = new ResizeObserver(() => {
            const width = host.clientWidth;
            if (Math.abs(width - lastWidth) < 2) return;
            lastWidth = width;
            // 延后到下一帧，避免在尺寸通知里同步改写被观察容器的高度。
            if (width) requestAnimationFrame(refresh);
        });
        observer.observe(host);
    }
    observeTagWidth(sessionListEl, renderSessionList);
    observeTagWidth(chatSectionHost, () => renderChatSection());
    bindListEvents(sessionListEl);
    // 聊天段容器缺失（浮窗 / 测试夹具）时跳过：否则无参数回落会把同一会话列表绑两次（一次点击切两次）。
    if (chatSectionHost) bindListEvents(chatSectionHost);
    bindChatActions();
    workspaceMenuHost.onWorkspaceProfilesChanged?.(renderSessionList);
    return {
        renderProfileSelect,
        sessionActivity,
        setSessionUnread,
        renderSessionList,
        showSessionMenu,
        showWorkspaceMenu,
        clearSessionUnread,
        refreshBadge,
        expandWorkspaceGroup,
        revealSession,
        toggleSessionFilter,
        tagsView,
    };
}
