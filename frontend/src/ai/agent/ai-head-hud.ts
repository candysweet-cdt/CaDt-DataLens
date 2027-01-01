// ai-head-hud.js：AI 面板头部 HUD（会话标题自适应 + 智能体团队 / 后台终端 chips 角标与弹层）。
// 从 ai-subagents.js 拆出（frontend-split-phase3 A4b，同域兄弟模块）；ctx 与宿主同源，
// 运行态注册表（const Map 活引用）与运行时动作 / 详情视图入口经 extras 注入。函数体逐字搬移。
// 构造期即绑定 chip 点击 / 面板点击关弹层 / 标题行 ResizeObserver（时机与拆分前一致）。
import {iconSvg} from '../../core/icons.ts';
import {createButton} from '../../core/ui/public.ts';
import {el as domEl} from '../../core/dom.ts';
import {sandboxModeLabel} from '../security/ai-sandbox-grant.ts';
import {bindAgentObjectSource} from '../chat/composer-persistent-objects.ts';
import {bindBrowserObjectSource, bindJobObjectSource} from '../chat/composer-runtime-objects.ts';
import {buildAgentTree, flattenAgentTree} from './ai-agent-tree.ts';
import {agentLevelText, makeAdvisorTeamNode} from '../group/ai-team-model.ts';
import type {AIFlash} from '../core/ai-contract-types.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {SessionLike} from '../session/ai-session-normalize.ts';

/**
 * 后台作业条目（真源是 agent/ai-bg-jobs.ts 的 index 表；HUD 只读这几个键）。
 */
type BgJobEntry = {
    rootSessionId?: string;
    session?: {id?: string; title?: string; workspace?: string; rootSessionId?: string; parentSessionId?: string};
    message?: {role?: string; name?: string; ts?: number; bgLog?: string;
        bg?: {state?: string; code?: number | null; jobId?: string; instance?: string}};
    command?: string;
    cwd?: string;
    startedAt?: number;
};

/**
 * spawn_agent 持久化元数据（toolCallId → meta）。形状随历史版本演进、键集合不收敛，
 * 用索引签名兜底；HUD 只读 toolCallId / rootSessionId / parentSessionId 等展示键。
 */
type AgentRegistryMeta = Record<string, any>;

/**
 * 后台隐藏式浏览器的运行态（Go 侧 BrowserHiddenStatus 的返回形）。
 * live=false 表示没有可用实例；reading=正在执行一次读取；ready=实例已创建完成。
 */
export type HiddenBrowserStatus = {
    live?: boolean;
    reading?: boolean;
    ready?: boolean;
    url?: string;
    title?: string;
    ageMs?: number;
    idleMs?: number;
};

/**
 * 会话可见浏览器标签页的运行态（Go 侧 BrowserState 的返回形）。
 * place：attached=挂在前台内容区 / stowed=后台离屏渲染 / detached=隐藏。
 */
export type AIBrowserStatus = {
    id?: string;
    pageEpoch?: string;
    url?: string;
    title?: string;
    loading?: boolean;
    place?: string;
    visible?: boolean;
};

// 子代理 HUD 条目的双维度判重器：key（agent-*）与 toolCallId（模型 call.id）任一命中即视为同一条。为什么两个维度：
// 正常数据两者都有；历史会话的 spawn_agent meta 被旧版 normalizeMessage 剥掉了 agent.key，兜底源只能回退到 toolCallId
// ——若只按 key 去重就会与运行期 Map 的 agent-* 判为不同、同一个已完成子代理显示两次（5 → 10）。两个维度都登记，
// 新数据与历史数据都能去重。纯函数，无 DOM / Wails 依赖，供 listAgentsForHud 与回归测试共用。
export function makeHudDeduper() {
    const keys = new Set();
    const calls = new Set();
    return function seen(key?: any, callId?: any) {
        if ((key && keys.has(key)) || (callId && calls.has(callId))) return true;
        if (key) keys.add(key);
        if (callId) calls.add(callId);
        return false;
    };
}

/**
 * createAIHeadHud 的依赖（S2 契约收口：any → 具体形状）。
 */
export type AIHeadHudDeps = {
    /** 宿主界面重绘出口（D 类：散回调收成 1 个契约，见 core/ai-ui-port.ts）。 */
    ui: AIUiPort;
    /** spawn_agent 持久化元数据（toolCallId → meta；本运行期，含已结束）。 */
    agentRegistry: Map<string, AgentRegistryMeta>;
    /** 后台作业条目（查询方法；B25 起 HUD 不再持有作业表 Map）。 */
    bgJobEntries: () => BgJobEntry[];
    /** 面板当前会话（无会话时为 null）。 */
    currentSession: () => SessionLike | null;
    /** 面板 DOM 引用表。 */
    el: AIDomRefs;
    /** 用户可见提示：第二参 true 表示错误态（红色）。 */
    flash: AIFlash;
    /** 头部弹层当前种类（'' = 关闭，'agents' / 'terms'）。 */
    getChipsPopKind: () => string;
    getSessions: () => SessionLike[];
    /** 团队详情标签页的打开入口（悬浮窗不提供内容区，宿主注入 null，「查看详情」入口不渲染）。 */
    openAgentTeamTab?: ((spec: {sessionId: string; title: string}) => unknown) | null;
    /** 后台终端标签页入口（悬浮窗为 null，调用方提示降级）。 */
    openTermTab?: ((spec: {jobId?: string; command?: string; cwd?: string; state?: string}) => unknown) | null;
    /** 后台隐藏式浏览器的运行态查询（Go 侧 BrowserHiddenStatus；旧宿主 / 悬浮窗缺省 null）。 */
    hiddenBrowserStatus?: ((sessionId: string) => Promise<HiddenBrowserStatus> | HiddenBrowserStatus) | null;
    /** 停止 / 释放后台隐藏式浏览器（Go 侧 BrowserHiddenStop）。 */
    hiddenBrowserStop?: ((sessionId: string) => Promise<unknown>) | null;
    /** 在内容区可见浏览器标签页打开地址（悬浮窗没有内容区时宿主注入 null）。 */
    openBrowserUrl?: ((url: string) => unknown) | null;
    /** 会话绑定的可见浏览器标签页状态查询（Go 侧 BrowserState）。 */
    browserState?: ((tabId: string) => Promise<AIBrowserStatus> | AIBrowserStatus) | null;
    /** 把内容区切到该浏览器标签页；没有 doc 的后台实例由宿主挂成可见标签页（悬浮窗为 null）。 */
    activateBrowserTab?: ((tabId: string, info?: {url?: string; title?: string; aiSessionId?: string; aiSessionTitle?: string}) => unknown) | null;
    /** 关闭该浏览器标签页（接管标签由宿主侧守卫拒绝；前端按 adopted 不渲染按钮）。 */
    closeBrowserTab?: ((tabId: string) => unknown) | null;
    /** 撤销本会话的「后台浏览器全部操作」授权（宿主落盘）。 */
    revokeBrowserGrant?: ((sessionId: string) => Promise<unknown> | unknown) | null;
    /** 标签页已被 HUD 关闭：清掉会话里的 browserTabId，避免后续反复查询已失效 id。 */
    forgetBrowserTab?: ((sessionId: string) => Promise<unknown> | unknown) | null;
    panel: HTMLElement;
    /** 后台作业对账（弹层打开时补齐错过的 cmd-exit）。 */
    reconcileBgJobs: () => Promise<unknown>;
    /**
     * 停止一条后台作业（Go 侧 AICommandStop；宿主注入 bgJobs.stop 这个唯一写口）。
     * 缺省 null 时弹层行里不渲染停止按钮（旧宿主 / 悬浮窗不至于报错）。
     */
    stopBgJob?: ((jobId: string) => Promise<unknown> | unknown) | null;
    sessionById: (id: string) => SessionLike | null;
    /** 头部弹层种类写口（'' 表示收起）。 */
    setChipsPopKind: (kind: string) => void;
};

export function createAIHeadHud(ctx: AIHeadHudDeps, extras?: any) {
    const el = ctx.el;
    const panel = ctx.panel;
    const flash = ctx.flash;
    const currentSession = ctx.currentSession;
    const sessionById = ctx.sessionById;
    const getSessions = ctx.getSessions;
    const bgJobEntries = ctx.bgJobEntries;
    const agentRegistry = ctx.agentRegistry;
    const openTermTab = ctx.openTermTab;
    const hiddenBrowserStatus = typeof ctx.hiddenBrowserStatus === 'function' ? ctx.hiddenBrowserStatus : null;
    const hiddenBrowserStop = typeof ctx.hiddenBrowserStop === 'function' ? ctx.hiddenBrowserStop : null;
    const openBrowserUrl = typeof ctx.openBrowserUrl === 'function' ? ctx.openBrowserUrl : null;
    const browserState = typeof ctx.browserState === 'function' ? ctx.browserState : null;
    const activateBrowserTab = typeof ctx.activateBrowserTab === 'function' ? ctx.activateBrowserTab : null;
    const closeBrowserTab = typeof ctx.closeBrowserTab === 'function' ? ctx.closeBrowserTab : null;
    const revokeBrowserGrant = typeof ctx.revokeBrowserGrant === 'function' ? ctx.revokeBrowserGrant : null;
    const forgetBrowserTab = typeof ctx.forgetBrowserTab === 'function' ? ctx.forgetBrowserTab : null;
    const reconcileBgJobs = ctx.reconcileBgJobs;
    const stopBgJob = typeof ctx.stopBgJob === 'function' ? ctx.stopBgJob : null;
    const getChipsPopKind = ctx.getChipsPopKind;
    const setChipsPopKind = ctx.setChipsPopKind;
    // 运行态注册表（宿主构造块里的 const Map，稳定活引用）
    const subAgents = extras.subAgents;
    const subAgentRecords = extras.subAgentRecords;
    // 运行时动作与详情视图入口（宿主后定义，惰性箭头延迟解析）
    const unseenInboxCount = extras.unseenInboxCount;
    const openAgentView = extras.openAgentView;
    // 团队详情标签页的打开入口（悬浮窗不提供内容区，面板会注入 null）
    const openAgentTeamTab = ctx.openAgentTeamTab;

    let hudReady = false;             // HUD 块执行完才置真，之前的 ctx.ui.renderSessionList 调用跳过
    const AGENT_STATE_LABEL: Record<string, any> = {running: '运行中', done: '已完成', error: '失败', stopped: '已停止', interrupted: '已中断'};

    // ---- 后台浏览器（hidden_browser_read）在「终端」弹层里的运行态 ----
    // 真源在 Go（BrowserHiddenStatus）：读取中 / 空闲保留 / 已回收都以后端为准。
    // 前端只做两件事：读取起止时主动催一次查询；存活期间按节奏跟踪，回收后自动停。
    // 空闲实例会保留约 2 分钟（hiddenIdleTimeout），回收循环每 30 秒巡一次。
    const HIDDEN_IDLE_LIMIT_MS = 2 * 60 * 1000;
    let hiddenStatus: HiddenBrowserStatus | null = null;
    let hiddenStatusOwner = '';        // 缓存归属的会话：切会话立即作废
    let hiddenStatusSeq = 0;           // 丢弃过期的异步结果
    let hiddenStatusTimer: ReturnType<typeof setTimeout> | 0 = 0;
    let hiddenReadActive = 0;          // 在途读取计数（bundle 起止通知）
    let termsPopRefreshTimer: ReturnType<typeof setTimeout> | 0 = 0;
    // 智能体团队弹层的折叠态：按 agent.key 记，弹层重渲染（开关 / 切 chip / 实时刷新）后保留。
    const agentCollapsed = new Set();
    const agentRowKey = (agent?: any) => (agent && (agent.key || agent.toolCallId || agent.subId)) || '';
    // 树形缩进最多到第 4 层（80px）：弹层只有 320px 宽，再深会把名称列挤成 0 并撑出横向滚动条。
    // 更深的层级靠副标题里的「第 N 层」补足深度信息。
    const AGENT_TREE_MAX_INDENT = 4;

    // ---- 头部 HUD：会话标题 + 智能体团队 / 后台终端入口 ----
    // 标题显示当前会话标题（自动标题/改名/切换经 ctx.ui.renderSessionList 统一走 updateHeadHud）；
    // 两个 chip 是常驻入口：智能体团队（子代理状态）与后台终端（background_command 作业）。

    function sessionTitleOf(sessionId?: any) {
        const session = sessionById(sessionId);
        return session ? (session.title || '新会话') : '';
    }

    function sessionTitleById(id?: any) {
        const session = getSessions().find((s?: any) => s.id === id);
        return session ? (session.title || '新会话') : '';
    }

    function updateHeadIdentity() {
        if (!el.headTitle) return;
        const session = currentSession();
        const title = session ? String(session.title || '').trim() : '';
        el.headTitle.textContent = title || 'AI 助手';
        el.headTitleEdit?.classList.toggle('hidden', !session || ('_stub' in session && !!session._stub));
    }

    function bgJobStateOf(entry?: any) {
        const bg = entry && entry.message && entry.message.bg;
        return (bg && bg.state) || 'unknown';
    }

    // 头部两个入口与 dsh 一致：只展示「当前会话」的后台任务 / 子代理。
    // 子代理的会话对象带 rootSessionId，因此子代理里启动的后台命令归到根会话名下。
    function rootSessionIdOf(session?: any) {
        if (!session) return '';
        // 侧聊的继承历史不授予主会话任务树的管理权。
        if(session.sideOf && !session.parentSessionId) return session.id || '';
        return session.rootSessionId || session.parentSessionId || session.id || '';
    }

    function hudSessionId() {
        const session = currentSession();
        return session ? session.id : '';
    }

    function bgEntryOwnerId(entry?: any) {
        if (!entry) return '';
        return entry.rootSessionId || rootSessionIdOf(entry.session);
    }

    function isBgEntryOfHud(entry?: any) {
        const id = hudSessionId();
        return !!id && bgEntryOwnerId(entry) === id;
    }

    function hudBgEntries() {
        return bgJobEntries().filter(isBgEntryOfHud);
    }

    // 某个会话是否还有正在跑的后台命令（会话列表的运行中标记用）
    function sessionHasLiveBgJob(sessionId?: any) {
        if (!sessionId) return false;
        for (const entry of bgJobEntries()) {
            if (bgEntryOwnerId(entry) !== sessionId) continue;
            if (bgJobStateOf(entry) === 'running') return true;
        }
        return false;
    }

    function runningBgCount() {
        let n = 0;
        for (const entry of hudBgEntries()) {
            if (bgJobStateOf(entry) === 'running') n++;
        }
        return n;
    }

    // ownerOverride：团队详情标签页按「打开时的会话」取数（用户切走后它仍显示原会话的团队）
    function listAgentsForHud(ownerOverride?: any, recentOnly=false) {
        const out: any[] = [];
        const seen = makeHudDeduper();
        const ownerId = String(ownerOverride || '') || hudSessionId();
        const belongs = (owner?: any) => !ownerId || (!owner && !ownerOverride) || owner === ownerId;
        for (const sub of subAgents.values()) {
            if (seen(sub.key, sub.toolCallId)) continue;
            if (!belongs(sub.rootSessionId || sub.parentSessionId)) continue;
            out.push({toolCallId: sub.toolCallId || sub.key, key: sub.key, subId: sub.id, parentSessionId: sub.parentSessionId,
                rootSessionId: sub.rootSessionId, name: sub.name, task: sub.task, rounds: sub.flow?.roundNo,
                // 状态读活对象（收尾时 sub.state 已置终态、尚未摘表的那一小段不能报成运行中）
                depth: sub.depth, state: sub.state || 'running', startedAt: sub.startedAt,
                mode: sub.mode || 'blocking', continuable: true,
                sandboxMode: sub.sandboxMode || '',
                inboxCount: unseenInboxCount(sub),
                compacting: !!sub.compacting,
                sessionTitle: sessionTitleOf(sub.parentSessionId)});
        }
        for (const [key, meta] of agentRegistry) {
            if (seen(key, meta.toolCallId)) continue;
            if (!belongs(meta.rootSessionId || meta.parentSessionId)) continue;
            out.push({...meta, toolCallId: meta.toolCallId || key, key, sessionTitle: sessionTitleOf(meta.parentSessionId)});
        }
        // 终态记录兜底：records 里还活引用着的条目比 registry / 持久化 meta 更新（含续轮后的轮次与摘要）
        for (const rec of subAgentRecords.values()) {
            if (seen(rec.key, rec.toolCallId)) continue;
            if (!belongs(rec.rootSessionId || rec.parentSessionId)) continue;
            out.push({
                toolCallId: rec.toolCallId || rec.key, key: rec.key, subId: rec.id,
                rootSessionId: rec.rootSessionId, parentSessionId: rec.parentSessionId, name: rec.name,
                task: rec.task, depth: rec.depth, state: rec.state, startedAt: rec.startedAt,
                rounds: rec.rounds, ms: rec.ms, tokens: rec.tokens, summary: rec.summary,
                mode: rec.mode, continuable: rec.continuable,
                sandboxMode: rec.sandboxMode || '',
                sessionTitle: sessionTitleOf(rec.parentSessionId),
            });
        }
        // 重启后兜底：该会话持久化的 spawn_agent meta（转录已不在内存）。
        // 指定 ownerOverride 时只查它自己的会话，找不到就不兜底（不能拿当前会话的记录串台）。
        const session = ownerOverride && ownerId ? sessionById(ownerId) : currentSession();
        // 根对话压缩后派单卡可能已归档，仍能从执行记录目录进入每一层子代理。
        const history=(session as any)?._agentHistory || [];
        for (const info of recentOnly?history.slice(-256):history) {
            if (!belongs(info.rootSessionId) || seen(info.key,info.toolCallId)) continue;
            out.push({...info,subId:info.id,historical:true,continuable:false,sessionTitle:session?.title || '',
                state:info.state==='running' ? 'interrupted' : info.state});
        }
        if (session) {
            const model = session.advisorModelRef ? extras.advisorModel?.(session) : '';
            const advisor = makeAdvisorTeamNode(session, model || '');
            if (advisor) out.push(advisor);
        }
        if (Array.isArray(session?.messages)) {
            for (const m of recentOnly?session.messages.slice(-256):session.messages) {
                if (m.role !== 'tool' || m.name !== 'spawn_agent' || !m.agent) continue;
                // 新数据 agent.key 有值；历史数据缺 key，回退到 m.toolCallId（与运行期 Map 的 toolCallId 同源）
                const key = m.agent.key || '';
                const callId = m.toolCallId || '';
                if (seen(key || callId, callId)) continue;
                out.push({toolCallId: callId || key, key: key || callId,
                    // 身份字段：新数据由 normalizeMessage 保留；历史会话（agent.key 已被剥）仍可能缺，
                    // 补 subId/parentSessionId/startedAt 让兜底条目能参与父子挂靠与排序。
                    subId: m.agent.id || '', parentSessionId: m.agent.artifactDir || '',
                    historical: true, sideInherited: m.sideInherited,
                    startedAt: m.agent.startedAt || 0,
                    depth: m.agent.depth || 1, name: m.agent.name || '子代理',
                    task: m.agent.task || '', state: m.agent.state || 'done', summary: m.agent.summary || '',
                    rounds: m.agent.rounds || 0, ms: m.agent.ms || 0, tokens: m.agent.tokens || 0,
                    sandboxMode: m.agent.sandboxMode || '',
                    sessionTitle: session.title || ''});
            }
        }
        return out;
    }

    function setChipCount(chip?: any, total?: any, running?: any) {
        if (!chip) return;
        const countEl = chip.querySelector('.ai-chip-count');
        if (countEl) {
            if (total > 0) {
                countEl.textContent = running > 0 ? String(running) : String(total);
                countEl.classList.remove('hidden');
            } else {
                countEl.classList.add('hidden');
            }
        }
        chip.classList.toggle('ai-chip-live', running > 0);
    }

    // 后台作业 / 子代理状态变化：刷新头部角标，并让「会话列表的运行中标记」跟上。
    function notifyBackgroundActivity() {
        refreshHeadChips();
        ctx.ui.renderSessionList();
    }

    // ---- 后台浏览器状态跟踪 ----

    function scheduleHiddenStatus(delay: number) {
        if (hiddenStatusTimer) return;
        // Node 侧测试里保持循环存活会把 --test 进程拖住；浏览器环境没有 unref，按存在性调用。
        const timer: any = setTimeout(() => {
            hiddenStatusTimer = 0;
            fetchHiddenStatus();
        }, delay);
        if (timer && typeof timer.unref === 'function') timer.unref();
        hiddenStatusTimer = timer;
    }

    // 查询本会话的后台浏览器状态。结果回来时按序号与当前会话双重校验，
    // 丢弃切会话前发出的过期结果；有实例就继续跟踪（读取中 1s / 空闲 5s），没有就停。
    function fetchHiddenStatus() {
        const sessionId = hudSessionId();
        if (!sessionId || !hiddenBrowserStatus) {
            hiddenStatus = null;
            hiddenStatusOwner = sessionId;
            refreshHeadChips();
            return;
        }
        const seq = ++hiddenStatusSeq;
        let pending;
        try {
            pending = hiddenBrowserStatus(sessionId);
        } catch (error) {
            pending = Promise.reject(error);
        }
        Promise.resolve(pending).then((res: any) => {
            if (seq !== hiddenStatusSeq || sessionId !== hudSessionId()) return;
            hiddenStatus = res && res.live ? res : null;
            hiddenStatusOwner = sessionId;
            refreshHeadChips();
            if (hiddenStatus) {
                const reading = !!hiddenStatus.reading || hiddenReadActive > 0;
                scheduleHiddenStatus(reading ? 1000 : 5000);
            } else if (hiddenReadActive > 0) {
                // 读取刚起步、实例还没登记上：稍后再查，直到它出现或读取结束
                scheduleHiddenStatus(700);
            }
        }).catch(() => {
            if (seq !== hiddenStatusSeq) return;
            // 查询失败保留旧缓存（避免行闪没），存活期间稍后重试
            if (hiddenStatus || hiddenReadActive > 0) scheduleHiddenStatus(5000);
        });
    }

    // hidden_browser_read 执行体的起止通知：读取开始 / 结束都催一次查询。
    // 起止之间保持较密的轮询（实例创建、排队等名额都在这个窗口里）。
    function noteHiddenBrowserActivity(phase?: any) {
        if (phase === 'start') hiddenReadActive++;
        else hiddenReadActive = Math.max(0, hiddenReadActive - 1);
        fetchHiddenStatus();
    }

    // 当前会话的后台浏览器状态（缓存归属不符时视为没有）
    function hiddenForHud() {
        return hiddenStatusOwner === hudSessionId() ? hiddenStatus : null;
    }

    function hiddenBrowserStateText(st?: HiddenBrowserStatus | null) {
        if (!st) return '';
        if (st.reading) return st.ready === false ? '启动中' : '读取中';
        return '空闲';
    }

    function hiddenBrowserSubText(st?: HiddenBrowserStatus | null) {
        if (!st) return '';
        const url = String(st.url || '');
        const title = String(st.title || '');
        if (!url) return st.reading ? '正在准备后台浏览器…' : '';
        const base = title ? title + ' · ' + url : url;
        if (st.reading || !st.ready) return base;
        const idleMs = Number(st.idleMs);
        const idleSec = Number.isFinite(idleMs) ? Math.max(0, Math.floor(idleMs / 1000)) : 0;
        const remainSec = Number.isFinite(idleMs) ? Math.max(0, Math.ceil((HIDDEN_IDLE_LIMIT_MS - idleMs) / 1000)) : 0;
        return base + ' · 已闲置 ' + idleSec + 's（约 ' + remainSec + 's 后自动回收）';
    }

    // ---- 会话可见浏览器（browser_* 工具操作的常驻标签页）在「终端」弹层里的运行态 ----
    // 与隐藏读取实例是两套东西：这里是会话自己的标签页（可能有登录态、可被用户查看），
    // Go 侧创建后即离屏渲染，所以「后台运行 / 你正在查看」由 BrowserState.place 判定。
    let aiBrowserStatus: AIBrowserStatus | null = null;
    let aiBrowserStatusTab = '';       // 缓存归属的标签页 id：会话切换 / 标签重建立即作废
    let aiBrowserStatusSeq = 0;        // 丢弃过期的异步结果
    let aiBrowserStatusTimer: ReturnType<typeof setTimeout> | 0 = 0;
    let aiBrowserLastFetchAt = 0;

    function aiBrowserTabIdNow() {
        const session = currentSession();
        return session ? String(session.browserTabId || '') : '';
    }

    function scheduleAIBrowserStatus(delay: number) {
        if (aiBrowserStatusTimer) return;
        const timer: any = setTimeout(() => {
            aiBrowserStatusTimer = 0;
            fetchAIBrowserStatus();
        }, delay);
        if (timer && typeof timer.unref === 'function') timer.unref();
        aiBrowserStatusTimer = timer;
    }

    function fetchAIBrowserStatus() {
        const tabId = aiBrowserTabIdNow();
        const sessionId = hudSessionId();
        if (!tabId || !browserState) {
            aiBrowserStatus = null;
            aiBrowserStatusTab = '';
            aiBrowserStatusSeq++;
            return;
        }
        if (tabId !== aiBrowserStatusTab) {
            aiBrowserStatus = null;
            aiBrowserStatusTab = tabId;
        }
        aiBrowserLastFetchAt = Date.now();
        const seq = ++aiBrowserStatusSeq;
        let pending;
        try {
            pending = browserState(tabId);
        } catch (error) {
            pending = Promise.reject(error);
        }
        Promise.resolve(pending).then((st: any) => {
            if (seq !== aiBrowserStatusSeq || sessionId !== hudSessionId() || tabId !== aiBrowserTabIdNow()) return;
            aiBrowserStatus = st && st.id ? st : null;
            if (!aiBrowserStatus) aiBrowserStatusTab = '';
            refreshHeadChips();
            // 存活期间按 5s 跟踪（导航状态 / 是否被用户切到前台）；关闭后自动停
            if (aiBrowserStatus) scheduleAIBrowserStatus(5000);
        }).catch(() => {
            if (seq !== aiBrowserStatusSeq) return;
            // 标签页可能已被用户关闭：保留 statusTab = 这个失效 id，停止 maybeFetch 的 3s 重试
            // （显式打开「终端」弹层仍会查一次；AI 下次重建标签会换成新 id 再开始跟踪）。
            aiBrowserStatus = null;
            refreshHeadChips();
        });
    }

    // 节流补查：会话刷新时若发现标签页 id 变了（AI 新建 / 关闭后重建），最多 3s 查一次
    function maybeFetchAIBrowserStatus() {
        const tabId = aiBrowserTabIdNow();
        if (!tabId || tabId === aiBrowserStatusTab) return;
        if (Date.now() - aiBrowserLastFetchAt < 3000) return;
        fetchAIBrowserStatus();
    }

    function aiBrowserForHud() {
        const tabId = aiBrowserTabIdNow();
        return tabId && aiBrowserStatusTab === tabId ? aiBrowserStatus : null;
    }

    // 实例「活着」的判定：后台离屏渲染的 WebView2 一直在跑，与已退出的后台命令不是同一种状态
    // （后者才是终态，所以不能拿「有没有 loading」当运行中）。place=detached 只是控件被隐藏，
    // 实例仍能被 AI 直接使用，同样算运行中。
    function aiBrowserLive(st?: AIBrowserStatus | null) {
        return !!(st && st.id);
    }

    function aiBrowserStateText(st?: AIBrowserStatus | null) {
        if (!st) return '';
        if (st.place === 'attached' && st.visible !== false) return '正在查看';
        if (st.place === 'stowed') return '后台运行';
        return '已隐藏';
    }

    function aiBrowserSubText(st?: AIBrowserStatus | null) {
        if (!st) return '';
        const title = String(st.title || '');
        const url = String(st.url || '');
        if (!title && !url) return '（空白页）';
        return title ? title + ' · ' + url : url;
    }

    function aiBrowserGranted() {
        const session = currentSession();
        return !!(session && session.browserTabAdopted !== true && session.browserBackgroundGrant === true);
    }

    function closeAiBrowserTab() {
        const tabId = aiBrowserTabIdNow();
        if (!tabId || !closeBrowserTab) {
            flash('当前宿主不支持关闭浏览器标签页', true);
            return;
        }
        const session = currentSession();
        if (session && session.browserTabAdopted) {
            flash('这是你手动打开并交给 AI 的标签页，请手动关闭', true);
            return;
        }
        Promise.resolve(closeBrowserTab(tabId)).then((res: any) => {
            // 会话自建的实例：关标签页 = 退回后台（实例保留、browserTabId 不动），
            // 行继续显示「后台运行」，AI 下一次操作仍打在同一个实例上。
            if (res && res.stowed) {
                aiBrowserStatus = null;
                aiBrowserStatusTab = '';
                aiBrowserStatusSeq++;
                fetchAIBrowserStatus();
                refreshHeadChips();
                flash('已关闭标签页，浏览器退回后台继续运行');
                return;
            }
            // 宿主关闭标签页后清掉会话绑定：否则 updateHeadHud 会拿失效 id 反复查 BrowserState
            if (forgetBrowserTab && session && session.id) {
                try { Promise.resolve(forgetBrowserTab(String(session.id))).catch(() => {}); } catch (e) { /* 落盘尽力而为 */ }
            }
            // 乐观清行：Go 侧销毁完成后会话里的 browserTabId 才会被下一次工具调用清掉
            aiBrowserStatus = null;
            aiBrowserStatusTab = '';
            aiBrowserStatusSeq++;
            refreshHeadChips();
            flash('已关闭浏览器标签页');
        }).catch((error: any) => {
            flash('关闭浏览器标签页失败：' + ((error && error.message) || String(error)), true);
        });
    }

    function revokeAiBrowserGrant() {
        const session = currentSession();
        if (!session || !revokeBrowserGrant) {
            flash('当前宿主不支持撤销浏览器授权', true);
            return;
        }
        Promise.resolve(revokeBrowserGrant(String(session.id || ''))).then(() => {
            flash('已撤销本会话的浏览器后台授权，后续操作恢复逐次询问');
            refreshHeadChips();
            scheduleTermsPopRefresh();
        }).catch((error: any) => {
            flash('撤销浏览器授权失败：' + ((error && error.message) || String(error)), true);
        });
    }


    function stopHiddenBrowser() {
        const sessionId = hudSessionId();
        if (!sessionId || !hiddenBrowserStop) {
            flash('当前宿主不支持停止后台浏览器', true);
            return;
        }
        const wasReading = !!(hiddenStatus && hiddenStatus.reading);
        // 乐观清掉这一行：Go 侧取消 / 回收完成后再查询对齐（避免按钮点了没反应）。
        // 序号自增丢弃在途查询——否则它晚一步回来会把刚清掉的行又画上去。
        hiddenStatus = null;
        hiddenStatusOwner = sessionId;
        hiddenStatusSeq++;
        refreshHeadChips();
        Promise.resolve(hiddenBrowserStop(sessionId)).then(() => {
            flash(wasReading ? '已停止后台浏览器读取' : '已释放后台浏览器');
            const timer: any = setTimeout(() => {
                if (hudSessionId() === sessionId) fetchHiddenStatus();
            }, 700);
            if (timer && typeof timer.unref === 'function') timer.unref();
        }).catch((error: any) => {
            flash('停止后台浏览器失败：' + ((error && error.message) || String(error)), true);
            fetchHiddenStatus();
        });
    }

    // 弹层开着时的实时刷新：只重建内容，保留滚动位置与当前焦点（按 data-row-key 找回）。
    // 与 agents 弹层同一思路：节流 150ms，连续状态变化合并成一次。
    function scheduleTermsPopRefresh() {
        if (termsPopRefreshTimer) return;
        const timer: any = setTimeout(() => {
            termsPopRefreshTimer = 0;
            if (getChipsPopKind() !== 'terms' || !el.chipsPop) return;
            const scrollTop = el.chipsPop.scrollTop;
            const active = document.activeElement as HTMLElement | null;
            const focusKey = active && el.chipsPop.contains(active) ? (active.dataset.rowKey || '') : '';
            renderChipsPop('terms');
            el.chipsPop.scrollTop = scrollTop;
            if (focusKey) {
                const next = el.chipsPop.querySelector('[data-row-key="' + focusKey.replace(/["\\]/g, '') + '"]');
                if (next) (next as HTMLElement).focus({preventScroll: true});
            }
        }, 150);
        if (timer && typeof timer.unref === 'function') timer.unref();
        termsPopRefreshTimer = timer;
    }

    // 弹层开着时的实时刷新：状态变化只重绘弹层内容，不丢折叠态 / 滚动位置 / 键盘焦点。
    // 节流 120ms，连续事件（多代理同时跑到轮边界）合并成一次重建。
    let agentsPopRefreshTimer: ReturnType<typeof setTimeout> | 0 = 0;
    function scheduleAgentsPopRefresh() {
        if (agentsPopRefreshTimer) return;
        agentsPopRefreshTimer = setTimeout(() => {
            agentsPopRefreshTimer = 0;
            if (getChipsPopKind() !== 'agents' || !el.chipsPop) return;
            const scrollTop = el.chipsPop.scrollTop;
            const active = document.activeElement;
            const focusKey = active && el.chipsPop.contains(active) ? ((active as HTMLElement).dataset.agentKey || '') : '';
            renderChipsPop('agents');
            el.chipsPop.scrollTop = scrollTop;
            if (focusKey) {
                const next = el.chipsPop.querySelector<HTMLElement>('[data-agent-key="' + focusKey + '"]');
                if (next) next.focus({preventScroll: true});
            }
        }, 120);
    }

    // 头部角标与摘要分区共用的同一份业务统计（不从胶囊 DOM 反推，避免清零残留旧数字）。
    // 标签页固定归属。子代理只看自己派出的后代，不能看到同一根会话的兄弟任务。
    function summaryAgents(session?: any) {
        if (session === undefined) return listAgentsForHud();
        if (!session?.id) return [];
        const agents = listAgentsForHud(session.parentSessionId ? session.rootSessionId || session.parentSessionId : session.id);
        if (!session.parentSessionId) return agents;
        const parents = new Set([session.id]);
        const descendants = new Set();
        for (const parent of parents) {
            for (const agent of agents) {
                if (agent.parentSessionId !== parent || agent.subId === session.id) continue;
                descendants.add(agent);
                if (agent.subId) parents.add(agent.subId);
            }
        }
        return agents.filter(agent => descendants.has(agent));
    }

    function summaryJobs(session?: any) {
        if (session === undefined) return hudBgEntries();
        if (!session?.id) return [];
        return bgJobEntries().filter(entry => session.parentSessionId
            ? entry.session?.id === session.id : bgEntryOwnerId(entry) === session.id);
    }

    function hudSummaryStats(session?: any) {
        const agents = summaryAgents(session);
        const advisor = agents.find(a => a.advisor)?.advisor;
        const runningAgents = agents.filter((a?: any) => a.state === 'running').length;
        const jobs = summaryJobs(session);
        const local = session === undefined || session?.id === hudSessionId();
        const hidden = local && hiddenForHud();
        const aiBrowser = local ? aiBrowserForHud() : null;
        return {
            agentsTotal: agents.length,
            agentsRunning: runningAgents,
            agentsDone: agents.filter(a => a.state === 'done' && !a.advisor).length,
            ...(advisor && {advisor: {label: advisor.label, count: advisor.count}}),
            termsTotal: jobs.length + (hidden ? 1 : 0) + (aiBrowser ? 1 : 0),
            // 会话浏览器实例活着本身就是「运行中」（离屏渲染的 WebView2 一直在跑）；
            // 隐藏读取仍是读取中才算。
            termsRunning: jobs.filter(job => bgJobStateOf(job) === 'running').length + (hidden && hidden.reading ? 1 : 0) + (aiBrowserLive(aiBrowser) ? 1 : 0),
        };
    }

    function refreshHeadChips() {
        const stats = hudSummaryStats();
        setChipCount(el.chipAgents, stats.agentsTotal, stats.agentsRunning);
        setChipCount(el.chipTerms, stats.termsTotal, stats.termsRunning);
        // 弹层开着时把新状态同步进去（关闭 / 切到后台终端时不做事）
        if (getChipsPopKind() === 'agents') scheduleAgentsPopRefresh();
        if (getChipsPopKind() === 'terms') scheduleTermsPopRefresh();
        // 摘要通知在原浮层判断之外分发：即使旧浮层没开，摘要已展开分区也要原位刷新。
        if (typeof ctx.ui.onSummaryInvalidate === 'function') ctx.ui.onSummaryInvalidate('hud');
        // 团队详情标签页同样跟随状态变化（未打开时只是空遍历）
        if (typeof extras.onAgentsChanged === 'function') extras.onAgentsChanged();
    }

    // 摘要「后台终端」展开前与原弹层同一套准备：后台隐藏浏览器状态 + 会话浏览器状态 + 后台作业对账。
    async function prepareSummaryTerms(session?: any): Promise<boolean> {
        if (session === undefined || session?.id === hudSessionId()) {
            fetchHiddenStatus();
            fetchAIBrowserStatus();
        }
        try {
            const result: any = await reconcileBgJobs();
            return !result || result.ok !== false;
        } catch (e) {
            // 对账失败不阻断已有缓存渲染，返回 false 让摘要显示「点击重试」入口
            return false;
        }
    }

    function updateHeadHud() {
        if (!hudReady) return;
        updateHeadIdentity();
        // 切会话：作废上一个会话的后台浏览器缓存，立即查新会话（丢弃在途的旧结果）
        const sessionId = hudSessionId();
        if (sessionId !== hiddenStatusOwner) {
            hiddenStatusOwner = sessionId;
            hiddenStatus = null;
            hiddenStatusSeq++;
            aiBrowserStatus = null;
            aiBrowserStatusTab = '';
            aiBrowserStatusSeq++;
            fetchHiddenStatus();
            fetchAIBrowserStatus();
        }
        // AI 新建 / 关闭后重建标签页时 browserTabId 会变：节流补查一次（不等下一轮工具事件）
        maybeFetchAIBrowserStatus();
        refreshHeadChips();
    }

    function hideChipsPop() {
        setChipsPopKind('');
        if (el.chipsPop) el.chipsPop.classList.add('hidden');
    }

    function positionChipsPop(chip?: any) {
        if (!el.chipsPop || !chip) return;
        const panelRect = panel.getBoundingClientRect();
        const chipRect = chip.getBoundingClientRect();
        if (!panelRect.height || !panelRect.width) return;
        // 先显示再量宽：挂在 chip 下方左对齐，超出面板右缘时往回收
        const width = el.chipsPop.offsetWidth || 320;
        el.chipsPop.style.top = (chipRect.bottom - panelRect.top + 6) + 'px';
        let left = chipRect.left - panelRect.left;
        if (left + width > panelRect.width - 8) left = Math.max(8, panelRect.width - width - 8);
        el.chipsPop.style.right = 'auto';
        el.chipsPop.style.left = Math.max(8, left) + 'px';
    }

    function agentStateBadge(state?: any, label?: string) {
        const span = document.createElement('span');
        span.className = 'ai-agent-badge ai-agent-' + (state === 'idle' ? 'stopped' : AGENT_STATE_LABEL[state] ? state : 'done');
        span.textContent = label || AGENT_STATE_LABEL[state] || '已结束';
        return span;
    }

    // 沙箱档位胶囊：只写档位本身。未知值走中性色原样回显，不猜。
    const SANDBOX_TONE: Record<string, any> = {'read-only': 'read-only', 'workspace-write': 'workspace-write', 'danger-full-access': 'danger-full-access'};

    function agentSandboxBadge(mode?: any) {
        const span = document.createElement('span');
        const tone = SANDBOX_TONE[mode];
        span.className = 'ai-agent-badge ai-sandbox-badge' + (tone ? ' ai-sandbox-' + tone : '');
        span.textContent = sandboxModeLabel(mode);
        return span;
    }

    // 后台作业状态图标：退出码区分成功 / 失败；「已停止」用实心方块（stop，与输入区停止按钮
    // 同字形）——|| 读起来像「暂停、可以继续」，而后台作业停下就是结束了，不会再跑。
    // notfound 是「查不到这个作业了」（应用重启后快照丢失），用中性 ⓘ 而不是任何终态图标。
    function agentStatusIcon(state?: any, code?: any) {
        if (state === 'running') return iconSvg('refresh', 12);
        if (state === 'exited') return Number(code) ? iconSvg('close', 12) : iconSvg('check', 12);
        if (state === 'stopped') return iconSvg('stop', 12);
        if (state === 'notfound') return iconSvg('info', 12);
        return iconSvg('warn', 12);
    }

    function bgJobFirstLine(command?: any) {
        const line = String(command || '').split('\n', 1)[0].replace(/\s+/g, ' ').trim();
        if (!line) return '（空命令）';
        return line.length > 60 ? line.slice(0, 60) + '…' : line;
    }

    function taskSnippet(task?: any) {
        const line = String(task || '').replace(/\s+/g, ' ').trim();
        return line.length > 76 ? line.slice(0, 76) + '…' : line;
    }

    function openBgTermInContent(entry?: any) {
        if (!openTermTab) {
            flash('当前宿主不支持内容区标签页', true);
            return;
        }
        const bg = (entry.message && entry.message.bg) || {};
        openTermTab({
            jobId: bg.jobId,
            command: entry.command,
            cwd: entry.cwd,
            state: bgJobStateOf(entry),
        });
    }

    // 弹层行内停止：不打开标签页也能掐掉后台命令。真源是 Go 的 AICommandStop——
    // 宿主注入的 stopBgJob 即 bgJobs.stop（设游标 + 回写卡片状态），状态回写经
    // notifyBackgroundActivity → refreshHeadChips → 弹层重绘，按钮随之消失，所以成功不另提示。
    function stopBgTermJob(jobId: string) {
        Promise.resolve()
            .then(() => stopBgJob!(jobId))
            .catch((error: any) => {
                flash('停止后台命令失败：' + ((error && error.message) || String(error)), true);
            });
    }

    function appendCompactAgent(button: HTMLElement, item: ReturnType<typeof flattenAgentTree>[number]) {
        const agent: any = item.agent;
        button.appendChild(agentStateBadge(agent.state, agent.advisor?.label));
        if (agent.compacting) button.appendChild(domEl('span', 'ai-agent-badge ai-agent-waiting', '压缩中'));
        const main = domEl('span', 'ai-chips-main');
        const sub = domEl('span', 'ai-chips-sub');
        const appendBit = (part: string | HTMLElement, noSep = false) => {
            if (!part) return;
            if (!noSep && sub.childNodes.length) sub.appendChild(document.createTextNode(' · '));
            sub.appendChild(typeof part === 'string' ? document.createTextNode(part) : part);
        };
        // 父代理不在列表或层级超过缩进封顶时才补层号。
        if (agent.depth >= 1 && (item.level === 0 || item.level > AGENT_TREE_MAX_INDENT)) appendBit(agentLevelText(agent.depth));
        if (item.collapsed && item.descendantCount > 0) appendBit(item.descendantCount + ' 个下级');
        if (agent.sandboxMode) appendBit(agentSandboxBadge(agent.sandboxMode));
        appendBit(taskSnippet(agent.task), !!agent.sandboxMode);
        if (agent.sessionTitle) appendBit('@ ' + agent.sessionTitle);
        main.append(domEl('span', 'ai-chips-name', agent.name || '子代理'), sub);
        button.appendChild(main);
    }

    // 摘要中的成员使用三行布局；标题栏弹层仍用紧凑的单行副标题。
    function appendSummaryAgent(button: HTMLElement, agent: AgentRegistryMeta, folded: number) {
        const avatar = domEl('span', 'ai-sum-avatar');
        avatar.innerHTML = iconSvg(agent.advisor ? 'compass' : 'agent-bot', 16);
        const name = domEl('span', 'ai-chips-name', agent.name || '子代理');
        const task = domEl('span', 'ai-sum-agent-task', taskSnippet(agent.task));
        task.dataset.tip = String(agent.task || '');
        const details = [agent.depth >= 1 && agentLevelText(agent.depth), !agent.advisor && sandboxModeLabel(agent.sandboxMode),
            folded && folded + ' 个下级', agent.compacting && '压缩中'].filter(Boolean);
        const meta = domEl('span', 'ai-chips-sub', details.join(' · '));
        const state = agentStateBadge(agent.state, agent.advisor?.label);
        const symbol = domEl('span');
        symbol.innerHTML = iconSvg(agent.state === 'done' ? 'circle-check' : agent.state === 'running' || agent.state === 'idle' ? 'clock'
            : agent.state === 'error' ? 'circle-x' : 'stop', 14);
        const status = domEl('span', 'ai-sum-agent-state');
        status.append(symbol, state);
        const line = domEl('span', 'ai-sum-agent-line');
        line.append(name, status);
        const main = domEl('span', 'ai-chips-main');
        main.append(line, task, meta);
        button.append(avatar, main);
    }

    function renderChipsPop(kind?: any, opts?: { host?: HTMLElement; showTitle?: boolean; onNavigate?: () => void; session?: any; collapsed?: Set<string> }) {
        const scope = opts?.session;
        const local = scope === undefined || scope?.id === hudSessionId();
        const collapsed = opts?.collapsed || agentCollapsed;
        const target = (opts && opts.host) || el.chipsPop;
        if (!target) return;
        const showTitle = !opts || opts.showTitle !== false;
        const navigateAway = () => {
            if (opts && typeof opts.onNavigate === 'function') opts.onNavigate();
            else hideChipsPop();
        };
        target.textContent = '';
        // 其它域的弹层内容（如计时器）：经 ctx 注入的钩子接管，返回 true 表示已渲染
        if (typeof ctx.ui.renderChipsPopExtra === 'function' && ctx.ui.renderChipsPopExtra(kind, target, opts)) return;
        // 团队详情：内容区标签页（悬浮窗无内容区，入口不渲染）。摘要模式移到正文独立动作行，保留入口。
        const openTeam = () => {
            const session = scope === undefined ? currentSession() : scope;
            if (!session?.id) return;
            navigateAway();
            openAgentTeamTab?.({sessionId: session.id, title: session.title || ''});
        };
        const buildDetailBtn = () => {
            const detail = createButton({label: showTitle ? '查看详情' : '查看团队详情', appearance: 'plain', className: 'ai-chips-pop-action'});
            if (!showTitle) {
                const arrow = domEl('span');
                arrow.innerHTML = iconSvg('arrow-up-right', 14);
                detail.appendChild(arrow);
                detail.dataset.rowKey = 'team-detail';
            }
            detail.addEventListener('click', openTeam);
            return detail;
        };
        if (showTitle) {
            const title = document.createElement('div');
            title.className = 'ai-chips-pop-title';
            const titleText = document.createElement('span');
            titleText.textContent = kind === 'agents' ? '智能体团队' : '后台终端';
            title.appendChild(titleText);
            if (kind === 'agents' && typeof openAgentTeamTab === 'function') title.appendChild(buildDetailBtn());
            target.appendChild(title);
        }
        let rows = 0;
        if (kind === 'agents') {
            // 树形展示嵌套关系：父子靠 parentSessionId ↔ subId 还原（纯函数见 ai-agent-tree.js）。
            // 折叠态挂闭包 Set；renderChipsPop 全量重建，展开行序由 flattenAgentTree 给出。
            const sourceOwner = scope === undefined ? currentSession() : scope;
            const treeRows = flattenAgentTree(buildAgentTree(summaryAgents(scope)), (key?: any) => collapsed.has(key));
            // 已消失的代理不留折叠键，避免 Set 长期膨胀
            const liveKeys = new Set();
            for (const item of treeRows) liveKeys.add(agentRowKey(item.agent));
            for (const key of [...collapsed]) if (!liveKeys.has(key)) collapsed.delete(key);
            // 列表里没有可折叠父行（全是第 1 层子代理）时不预留箭头列：
            // 否则整份列表会右移 20px，左边空出一条没有意义的槽
            const hasTree = treeRows.some((item?: any) => item.childCount > 0);
            for (const item of treeRows) {
                const agent: any = item.agent;
                const key = agentRowKey(agent);
                rows++;
                // 行容器不是按钮：折叠箭头与「打开详情」主按钮各是一个 button（按钮不能嵌套按钮）
                const row = document.createElement('div');
                row.className = 'ai-chips-row ai-agent-tree-row';
                bindAgentObjectSource(row, sourceOwner, agent);
                // 缩进封顶：更深的层级不再往右推，靠副标题的「第 N 层」补深度
                row.style.setProperty('--ai-lv', hasTree ? String(Math.min(item.level, AGENT_TREE_MAX_INDENT)) : '0');
                if (hasTree && item.level > 0) row.dataset.nested = '1';
                if (hasTree) {
                    if (item.childCount > 0) {
                        const toggle = document.createElement('button');
                        toggle.type = 'button';
                        toggle.className = 'ai-chips-toggle' + (item.collapsed ? '' : ' open');
                        toggle.dataset.agentKey = key;
                        toggle.setAttribute('aria-expanded', String(!item.collapsed));
                        toggle.innerHTML = iconSvg('chevron-right', 12);
                        toggle.addEventListener('click', () => {
                            if (collapsed.has(key)) collapsed.delete(key);
                            else collapsed.add(key);
                            renderChipsPop(kind, opts);
                            // 重建后焦点回到同一个折叠箭头，键盘操作不丢位
                            const next = target.querySelector<HTMLButtonElement>('.ai-chips-toggle[data-agent-key="' + key + '"]');
                            if (next) next.focus({preventScroll: true});
                        });
                        row.appendChild(toggle);
                    } else {
                        // 叶子行用等宽占位，和父行名称列对齐
                        const spacer = document.createElement('span');
                        spacer.className = 'ai-chips-toggle-spacer';
                        row.appendChild(spacer);
                    }
                }
                const mainBtn = document.createElement('button');
                mainBtn.type = 'button';
                mainBtn.className = 'ai-chips-row-main';
                // 实时刷新重建后按这个键找回焦点
                mainBtn.dataset.agentKey = key;
                if (showTitle) appendCompactAgent(mainBtn, item);
                else appendSummaryAgent(mainBtn, agent, item.collapsed ? item.descendantCount : 0);
                // 收件箱有未消费消息 / 等待主代理回答：橙色徽标放在文字右侧、展开箭头左侧
                if (agent.inboxCount > 0) {
                    const wait = document.createElement('span');
                    wait.className = 'ai-agent-badge ai-agent-waiting';
                    wait.textContent = '待处理 ' + agent.inboxCount;
                    mainBtn.appendChild(wait);
                }
                const go = document.createElement('span');
                go.className = 'ai-chips-go';
                go.innerHTML = iconSvg('chevron-right', 12);
                mainBtn.appendChild(go);
                mainBtn.addEventListener('click', () => {
                    navigateAway();
                    openAgentView({
                        toolCallId: agent.toolCallId,
                        subId: agent.subId || '',
                        name: agent.name || '子代理',
                        // 详情头部要在这个会话的正文里找 spawn_agent 记录：带上它，就能精确补
                        // 这一个会话（懒加载下别的会话可能只有 meta）
                        sessionId: agent.advisor ? agent.parentSessionId : scope === undefined ? hudSessionId() : rootSessionIdOf(scope),
                    });
                });
                row.appendChild(mainBtn);
                target.appendChild(row);
            }
            if (!showTitle && rows && !scope?.parentSessionId && typeof openAgentTeamTab === 'function') {
                const bar = domEl('div', 'ai-sum-team-bar');
                bar.appendChild(buildDetailBtn());
                target.appendChild(bar);
            }
        } else {
            // 会话自己的可见浏览器标签页（browser_* 工具操作的常驻实例）：后台离屏渲染，
            // 行里显示「后台运行 / 你正在查看」与授权徽标；点击切到内容区查看，
            // 行尾按钮关闭标签页 / 撤销后台授权（接管标签不提供关闭与撤销）。
            const aiBrowser = local && aiBrowserForHud();
            const sessionNow = currentSession();
            if (aiBrowser) {
                rows++;
                const granted = aiBrowserGranted();
                const adopted = !!(sessionNow && sessionNow.browserTabAdopted);
                const row = document.createElement('div');
                row.className = 'ai-chips-row ai-chips-browser-row';
                const mainBtn = document.createElement('button');
                mainBtn.type = 'button';
                mainBtn.className = 'ai-chips-row-main';
                mainBtn.dataset.rowKey = 'ai-browser';
                bindBrowserObjectSource(mainBtn, sessionNow, aiBrowser);
                const icon = document.createElement('span');
                // 行图标即运行态：实例活着就是 accent（与后台命令 running 同一语义），
                // 导航中再让它转起来；查不到实例（行本身不渲染）才回到中性灰。
                icon.className = 'ai-chips-status ' + (aiBrowser.loading ? 'ai-status-running' : 'ai-status-browser');
                icon.innerHTML = iconSvg('browser', 12);
                mainBtn.appendChild(icon);
                const main = document.createElement('span');
                main.className = 'ai-chips-main';
                const name = document.createElement('span');
                name.className = 'ai-chips-name';
                name.textContent = 'AI 浏览器 · ' + aiBrowserStateText(aiBrowser) + (granted ? ' · 已授权' : '');
                const sub = document.createElement('span');
                sub.className = 'ai-chips-sub';
                sub.textContent = aiBrowserSubText(aiBrowser);
                main.append(name, sub);
                mainBtn.appendChild(main);
                mainBtn.dataset.tip = adopted
                    ? '这是你交给 AI 的浏览器标签页 · 点击切到该标签页'
                    : '点击在标签页中打开查看（后台实例不会自动出现标签页）';
                const go = document.createElement('span');
                go.className = 'ai-chips-go';
                go.innerHTML = iconSvg('chevron-right', 12);
                mainBtn.appendChild(go);
                mainBtn.addEventListener('click', () => {
                    const tabId = String(aiBrowser.id || '');
                    if (!tabId) return;
                    if (!activateBrowserTab) {
                        flash('当前宿主不支持切换到内容区标签页', true);
                        return;
                    }
                    navigateAway();
                    const sessionInfo: any = currentSession() || {};
                    Promise.resolve(activateBrowserTab(tabId, {
                        url: aiBrowser.url,
                        title: aiBrowser.title,
                        aiSessionId: String(sessionInfo.id || ''),
                        aiSessionTitle: String(sessionInfo.title || ''),
                    })).catch((error: any) => {
                        flash('切换浏览器标签页失败：' + ((error && error.message) || String(error)), true);
                    });
                });
                row.appendChild(mainBtn);
                if (granted && !adopted) {
                    const revoke = document.createElement('button');
                    revoke.type = 'button';
                    revoke.className = 'ai-chips-stop';
                    revoke.dataset.rowKey = 'ai-browser-revoke';
                    revoke.dataset.tip = '撤销本会话的浏览器后台授权（恢复逐次询问）';
                    revoke.setAttribute('aria-label', revoke.dataset.tip);
                    revoke.innerHTML = iconSvg('lock', 12);
                    revoke.addEventListener('click', (e?: any) => {
                        if (e) {
                            e.preventDefault();
                            e.stopPropagation();
                        }
                        revokeAiBrowserGrant();
                    });
                    row.appendChild(revoke);
                }
                if (!adopted) {
                    const close = document.createElement('button');
                    close.type = 'button';
                    close.className = 'ai-chips-stop';
                    close.dataset.rowKey = 'ai-browser-close';
                    close.dataset.tip = '关闭标签页（浏览器退回后台继续运行，AI 仍可用）';
                    close.setAttribute('aria-label', close.dataset.tip);
                    close.innerHTML = iconSvg('close', 12);
                    close.addEventListener('click', (e?: any) => {
                        if (e) {
                            e.preventDefault();
                            e.stopPropagation();
                        }
                        closeAiBrowserTab();
                    });
                    row.appendChild(close);
                }
                target.appendChild(row);
            }
            // 后台浏览器（hidden_browser_read）：读取中显示进度与停止入口；读完后空闲保留
            // 期间显示「空闲 + 自动回收时间」，用户可点行在可见标签页打开、或行内释放实例。
            const hidden = local && hiddenForHud();
            if (hidden) {
                rows++;
                const row = document.createElement('div');
                row.className = 'ai-chips-row ai-chips-browser-row';
                const mainBtn = document.createElement('button');
                mainBtn.type = 'button';
                mainBtn.className = 'ai-chips-row-main';
                mainBtn.dataset.rowKey = 'hidden-browser';
                const icon = document.createElement('span');
                icon.className = 'ai-chips-status ' + (hidden.reading ? 'ai-status-browser' : 'ai-status-idle');
                icon.innerHTML = iconSvg('browser', 12);
                mainBtn.appendChild(icon);
                const main = document.createElement('span');
                main.className = 'ai-chips-main';
                const name = document.createElement('span');
                name.className = 'ai-chips-name';
                name.textContent = '后台浏览器 · ' + hiddenBrowserStateText(hidden);
                const sub = document.createElement('span');
                sub.className = 'ai-chips-sub';
                sub.textContent = hiddenBrowserSubText(hidden);
                main.append(name, sub);
                mainBtn.appendChild(main);
                if (hidden.url) {
                    mainBtn.dataset.tip = '在浏览器标签页中打开 ' + hidden.url;
                    const go = document.createElement('span');
                    go.className = 'ai-chips-go';
                    go.innerHTML = iconSvg('chevron-right', 12);
                    mainBtn.appendChild(go);
                } else {
                    mainBtn.dataset.tip = '后台浏览器正在准备';
                }
                mainBtn.addEventListener('click', () => {
                    if (!hidden.url) {
                        flash('后台浏览器还没有可打开的地址', true);
                        return;
                    }
                    if (!openBrowserUrl) {
                        flash('当前宿主不支持内容区标签页', true);
                        return;
                    }
                    navigateAway();
                    try {
                        openBrowserUrl(hidden.url);
                    } catch (error: any) {
                        flash('打开地址失败：' + ((error && error.message) || String(error)), true);
                    }
                });
                row.appendChild(mainBtn);
                const stop = document.createElement('button');
                stop.type = 'button';
                stop.className = 'ai-chips-stop';
                stop.dataset.rowKey = 'hidden-browser-stop';
                stop.dataset.tip = hidden.reading ? '停止本次读取' : '释放后台浏览器';
                stop.setAttribute('aria-label', stop.dataset.tip);
                stop.innerHTML = iconSvg('stop', 12);
                stop.addEventListener('click', (e?: any) => {
                    if (e) {
                        e.preventDefault();
                        e.stopPropagation();
                    }
                    stopHiddenBrowser();
                });
                row.appendChild(stop);
                target.appendChild(row);
            }
            const jobs = summaryJobs(scope).sort((a?: any, b?: any) => (b.startedAt || 0) - (a.startedAt || 0));
            for (const entry of jobs) {
                rows++;
                const state = bgJobStateOf(entry);
                const code = (entry.message && entry.message.bg && entry.message.bg.code);
                // 非 0 退出是失败（不是「跑完了」）：图标与颜色都要与成功区分开
                const failedExit = state === 'exited' && Number(code) !== 0;
                // 行是 div 而不是 button：运行中要在「›」左侧放停止按钮，按钮不能嵌套按钮。
                // 主按钮（打开标签页）与行本身都响应点击，点空白 / 箭头同样能进去。
                const row = document.createElement('div');
                row.className = 'ai-chips-row ai-chips-job-row';
                const jobId = String((entry.message && entry.message.bg && entry.message.bg.jobId) || '');
                const mainBtn = document.createElement('button');
                mainBtn.type = 'button';
                mainBtn.className = 'ai-chips-row-main';
                // 实时刷新重建后按这个键找回焦点
                if (jobId) mainBtn.dataset.rowKey = 'job:' + jobId;
                bindJobObjectSource(mainBtn, sessionById(bgEntryOwnerId(entry)), entry);
                const icon = document.createElement('span');
                icon.className = 'ai-chips-status ai-status-' + (failedExit ? 'failed' : state);
                icon.innerHTML = agentStatusIcon(state, code);
                mainBtn.appendChild(icon);
                const main = document.createElement('span');
                main.className = 'ai-chips-main';
                main.textContent = bgJobFirstLine(entry.command);
                mainBtn.appendChild(main);
                row.appendChild(mainBtn);
                // 停止入口：只有运行中才有，平时不显形（hover / 键盘聚焦才出现，见 .ai-chips-job-stop）
                if (jobId && state === 'running' && stopBgJob) {
                    const stop = document.createElement('button');
                    stop.type = 'button';
                    stop.className = 'ai-chips-stop ai-chips-job-stop';
                    stop.dataset.rowKey = 'job-stop:' + jobId;
                    stop.dataset.tip = '停止这条后台命令';
                    stop.setAttribute('aria-label', stop.dataset.tip);
                    stop.innerHTML = iconSvg('stop', 12);
                    stop.addEventListener('click', (e?: any) => {
                        if (e) {
                            e.preventDefault();
                            e.stopPropagation();
                        }
                        stopBgTermJob(jobId);
                    });
                    row.appendChild(stop);
                }
                const go = document.createElement('span');
                go.className = 'ai-chips-go';
                go.innerHTML = iconSvg('chevron-right', 12);
                row.appendChild(go);
                row.addEventListener('click', () => {
                    navigateAway();
                    openBgTermInContent(entry);
                });
                target.appendChild(row);
            }
        }
        if (!rows) {
            const empty = document.createElement('div');
            empty.className = 'ai-chips-empty';
            empty.textContent = kind === 'agents'
                ? '暂无共享任务'
                : '暂无后台命令';
            target.appendChild(empty);
        }
    }

    function toggleChipsPop(kind?: any, chip?: any) {
        // 摘要实际打开时与原胶囊浮层互斥：外部请求同类浮层转为展开并定位摘要分区。
        if (kind && typeof ctx.ui.openSummarySection === 'function' && ctx.ui.openSummarySection(kind)) return;
        if (!el.chipsPop) return;
        if (getChipsPopKind() === kind) {
            hideChipsPop();
            return;
        }
        setChipsPopKind(kind);
        // 打开「终端」弹层时查一次后台浏览器状态（角标可能是几秒前的缓存）
        if (kind === 'terms') {
            fetchHiddenStatus();
            fetchAIBrowserStatus();
        }
        renderChipsPop(kind);
        el.chipsPop.classList.remove('hidden');
        positionChipsPop(chip);
        // 弹层打开时对账后台作业状态：错过的 cmd-exit 不会重放，避免永久显示运行中
        if (kind === 'terms') {
            reconcileBgJobs().then(() => {
                if (getChipsPopKind() !== 'terms') return;
                renderChipsPop('terms');
                positionChipsPop(chip);
            }).catch(() => {});
        }
    }

    if (el.chipAgents) {
        const iconEl = el.chipAgents.querySelector('.ai-chip-icon');
        if (iconEl) iconEl.innerHTML = iconSvg('agents', 14);
        el.chipAgents.addEventListener('click', () => toggleChipsPop('agents', el.chipAgents));
    }
    if (el.chipTerms) {
        const iconEl = el.chipTerms.querySelector('.ai-chip-icon');
        if (iconEl) iconEl.innerHTML = iconSvg('terminal', 14);
        el.chipTerms.addEventListener('click', () => toggleChipsPop('terms', el.chipTerms));
    }
    // 点面板其他位置关闭 chips 弹层。chips pop 挂在面板内（.ai-popover 档），不进全局弹层栈，
    // 也无 Esc 语义（历史行为即如此：只靠外点与再次点击收起）。
    panel.addEventListener('mousedown', (e?: any) => {
        if (!getChipsPopKind()) return;
        if (e.target.closest && (e.target.closest('#ai-chips-pop') || e.target.closest('.ai-chip'))) return;
        hideChipsPop();
    });
    // 标题行宽度自适应：不够宽时只显示 icon（保留角标）
    const headTitleRow = panel.querySelector('.ai-head-title-row');
    if (headTitleRow && typeof ResizeObserver === 'function') {
        const headRO = new ResizeObserver(() => {
            const width = headTitleRow.clientWidth;
            headTitleRow.classList.toggle('ai-head-compact', width < 420);
            // 中等宽度先把「变更 N」徽标收起：它是这一排里最宽、且可折行的元素，
            // 挤到 420–560 区间时会折成「变 / 更 N」两行（用户实测）。改动汇总在消息流
            // 轮尾卡片里仍可见，故此处先收起它，Git / 搜索留到 .ai-head-compact 档再收。
            headTitleRow.classList.toggle('ai-head-tight', width < 560);
        });
        headRO.observe(headTitleRow);
    }
    // 面板在原闭包体位次（init 之后）调用：置 HUD 就绪并刷一次头部
    function initHud() {
        hudReady = true;
        updateHeadHud();
    }

    return {
        sessionTitleOf, sessionTitleById, updateHeadIdentity,
        bgJobStateOf, rootSessionIdOf, hudSessionId, bgEntryOwnerId, isBgEntryOfHud, hudBgEntries,
        sessionHasLiveBgJob, runningBgCount, listAgentsForHud, setChipCount,
        notifyBackgroundActivity, refreshHeadChips, updateHeadHud,
        noteHiddenBrowserActivity, fetchHiddenStatus, fetchAIBrowserStatus,
        hideChipsPop, positionChipsPop, agentStateBadge, agentStatusIcon, bgJobFirstLine, taskSnippet,
        openBgTermInContent, renderChipsPop, toggleChipsPop, hudSummaryStats, prepareSummaryTerms,
        initHud,
    };
}
