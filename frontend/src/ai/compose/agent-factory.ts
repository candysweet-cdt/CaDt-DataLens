// agent-factory.ts：agent 域的组合工厂（组合工厂改造 B6）。
//
// 承接「子代理运行时 + 会话信箱」这组的装配：`createAISubagents`（全库最长的一个调用点，
// 原来是 109 行字面量）与 `createAIAgentNotices`（原 29 行）。`ai-panel.js` 只剩一次调用带
// 一份分组端口，端口按宿主能力分成六个对象（session / inbox / spawn / tree / hud / tools）。
//
// ## 为什么这两个模块进同一个工厂
// 子代理到终态要经信箱投递结算通知（`getNotices`），信箱又要按子代理运行态决定投递路由，两者共用同一批会话与信箱能力
// （currentSession / sessionById / streamOf / compactOf / inboxWaiters / persistSessions / getSessions / flash）。
// 拆成两个工厂会让这 8 个键各付一遍，还多一条横跨两家的 `getNotices` 接线——「一个域一个工厂」在这里不是审美，是省 8 个键。
//
// ## 三条与宿主的约定（写在这里免得下次当成 bug「修」掉）
//   ① **构造点跟着子代理走**：信箱原本在它之前 370 行构造，两个模块共用一份端口后必须合成一次调用，于是信箱随之挪到
//      子代理的位置。那 370 行里对 noticesMod 的引用全是惰性箭头（`deliverAgentNotice` 一族 / sessionSend 的 `listSessions` /
//      `agentToolHandler`），推后构造不触发 TDZ；反过来把子代理提前则会撞上「构造在它之后的 host 单例」。
//   ② **端口里不传数据快照**：可变宿主状态（`pendingEdit` / 配置对象 / 会话存储）一律经 getter 箭头读活值——`pendingEdit`
//      是 `let`，快照会让「编辑态」判定永远停在构造那一刻。
//   ③ **工厂之间不 import**：本域要别域能力时由主文件经端口传进来（`enhanceAnswerBody` / `toolMeta` 就是主文件对
//      toolCardsMod 做的惰性转发，不是本文件 import 的）。
//
// ## 四个小适配体也在本文件（不在主文件里逐行写）
// 审计事件、运行态快照、两车道快照、插件工具面这四段原来都是主文件里的内联箭头（共 ~22 行），本质是「把宿主能力拼成模块
// 要的形状」，属装配而不是 domain 逻辑——留在主文件只会让每次调用点搬家都要重写一遍。纯函数直接用 import
// （`mergeAgentRun` / `toolArgsErrorText`），与模块内既有的 import 方向一致（compose → 域模块 / 纯函数）。
//
// ## 两类「键名与模块类型不一致」的现状（本批只搬装配，未改任何运行时行为）
//   · **不再传 9 个模块从未读过的键**：renderMarkdown / renderSessionList / renderChipsPopExtra / refreshToolWrap /
//     outputReserveOf / estimateApiMessagesTokens / estimateApiMessagesContext（外加 notices 侧重复的
//     renderMessages / renderSessionList）。实测 `grep -c 'ctx.<键>'` 全为 0——模块读的是 `ctx.ui.*` 或直接 import 纯函数，
//     这些键是历史上重复注入的残留（类型面本来就没有它们，传了也到不了模块手里）。
//     **openAgentTeamTab 不在此列**：子代理模块自己不读它，但 ai-subagents 把 ctx 的这个键交给 createAIHeadHud，
//     HUD 弹层「智能体团队 → 查看详情」靠它开内容区标签页。判定「死键」只 grep 本模块的 `ctx.<键>` 会漏掉这类
//     经本模块透传给兄弟工厂的键——曾因此把它当残留删掉，入口随之消失。
//   · session / stream / toolMessage / agentDepth 属于每次工具调用的上下文，不进工厂依赖。
import {createAIAgentNotices} from '../agent/ai-agent-notices.ts';
import type {AIAgentNoticesDeps} from '../agent/ai-agent-notices.ts';
import {createAISubagents} from '../agent/ai-subagents.ts';
import type {AISubagentsDeps} from '../agent/ai-subagents.ts';
import {mergeAgentRun} from '../agent/ai-agent-resume.ts';
import {commitAgentHistory} from '../agent/agent-history.ts';
import {toolArgsErrorText} from '../panel/pure-format.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
import type {SessionLike} from '../session/ai-session-normalize.ts';

export type AgentPorts = {
    /** 面板骨架：DOM 引用表与面板根节点（详情视图 / 头部 HUD 直接用引用，不复制）。 */
    el: any;
    panel: any;
    /** Wails 绑定面（子代理起轮、后台作业、审计落盘的出口）。 */
    backend: any;
    /** 宿主界面重绘出口（D 类端口：两个模块共用同一个实例）。 */
    ui: AIUiPort;
    /** 用户可见提示（失败 / 降级）。 */
    flash: (text: string, error?: boolean) => void;
    /** 会话状态与持久化：谁是当前会话、按 id 查、流与压缩态、落盘、排队车道。 */
    session: {
        currentSession: () => any;
        sessionById: (id: string) => any;
        persistSessions: () => void;
        isOpen: () => boolean;
        streamOf: (id: string) => any;
        compactOf: (id: string) => any;
        useDisk?:()=>boolean;
        /** 未读标记写口（真源 ai-session-list 的 setSessionUnread(session, kind)）。 */
        setSessionUnread: (session: SessionLike, kind: string) => void;
        /** 会话间投递的选址列表（按工作区过滤）。 */
        getSessions: () => any[];
        /** 消息原地编辑态（`let`，必须经 getter 读活值）。 */
        getPendingEdit: () => any;
        ensureSessionLoaded: (session: any) => any;
        /** 消息队列里某会话的待发送项（等待原语据此算「两条车道」快照）。 */
        queueItemsOf: (sessionId: string) => any[];
        /** 会话存储（审计事件追加入口；未初始化时为 null）。 */
        auditStore: () => any;
    };
    /** 会话信箱：什么时候能后台起轮、唤醒谁、投递失败怎么提示。 */
    inbox: {
        /** 收件箱等待原语（入队即唤醒挂在该代理上的 wait_agent）。 */
        inboxWaiters: any;
        /** 后台自动起轮的唯一门禁：流 / 压缩 / 压缩准备 / 资源重读 / 起轮占位同源。 */
        canAutoStartTurn: (sessionId: string) => any;
        startSessionTurn: (session: any, text: string, options: any) => any;
        notifyDesktop: (...args: any[]) => any;
        /** 诊断日志（busy 退回队列这类预期等待只留痕，不弹系统通知）。 */
        logFrontend: (...args: any[]) => any;
        /** 上下文超阈时触发一次自动压缩，压缩收口后再恢复信箱。 */
        onOverBudget: (session: any, tokens?: number) => any;
        /** 工作区归一化键（会话对象取其工作区路径，字符串直接归一化）。 */
        workspaceKeyOf: (value: any) => string;
        /** 信箱增减 → 头部「信箱」胶囊角标刷新。 */
        onChanged: () => void;
    };
    /** 派单：授权卡、隔离区根、详情视图出口、模型档与工具执行。 */
    spawn: {
        getScopeRoot: () => string;
        requestActionApproval: (session: any, toolMessage: any, info: any) => any;
        /** 子代理详情开内容区标签页（悬浮窗里为 null，调用方退回面板内覆盖层）。 */
        openAgentTab: ((spec: any) => any) | null;
        /** 团队详情标签页入口：ai-subagents 不自己读，转交给 createAIHeadHud（悬浮窗里为 null，入口不渲染）。 */
        openAgentTeamTab: ((spec: {sessionId: string; title: string}) => unknown) | null;
        isFloatWindow: () => boolean;
        configForProfile: (...args: any[]) => any;
        subAgentConfigFor: (...args: any[]) => any;
        subAgentModelTarget: (...args: any[]) => any;
        subAgentModelPick: (...args: any[]) => any;
        catalog?: import('../core/ai-config-model.ts').CatalogLookupSource;
        subAgentModelChoices: (session?: any) => import('../core/ai-config-model.ts').SubAgentModelChoice[];
        openTermTab: ((...args: any[]) => any) | null;
        /** 可见浏览器标签页入口（HUD「终端」弹层里点后台浏览器行用；悬浮窗里为 null）。 */
        openBrowserTab: ((url: string) => unknown) | null;
        /** 把会话绑定的浏览器标签页切到内容区（悬浮窗里为 null）。 */
        activateBrowserTab: ((tabId: string) => unknown) | null;
        /** 关闭会话绑定的浏览器标签页（悬浮窗里为 null）。 */
        closeBrowserTab: ((tabId: string) => unknown) | null;
        /** 撤销会话的浏览器后台授权（宿主落盘）。 */
        revokeBrowserGrant: ((sessionId: string) => Promise<unknown> | unknown) | null;
        /** HUD 关闭标签页后清会话绑定（避免对失效 id 反复查状态）。 */
        forgetBrowserTab: ((sessionId: string) => Promise<unknown> | unknown) | null;
        executeTool: (...args: any[]) => any;
        flushToolImages: (...args: any[]) => any;
        buildApiMessages: (...args: any[]) => any;
        newAssistantMessage: (...args: any[]) => any;
    };
    /** 代理树：气片菜单、操作留痕、只读能力判定。 */
    tree: {
        entryOf: (...args: any[]) => any;
        profileOf: (...args: any[]) => any;
        videoCapableOf: (...args: any[]) => any;
        logActivity: (...args: any[]) => any;
        getChipsPopKind: () => any;
        setChipsPopKind: (value: any) => void;
        notifyFailure: (...args: any[]) => any;
    };
    /** 头部 HUD 与后台作业：上下文预算、作业卡刷新、正文增强链。 */
    hud: {
        conversation: NonNullable<AISubagentsDeps['conversation']>;
        getConfig: () => any;
        contextWindowOf: (...args: any[]) => any;
        getBuildAnchor: () => any;
    };
    /** 工具与模型侧：延时原语、认知索引与插件工具面。 */
    tools: {
        aiDelay: (...args: any[]) => any;
        cognitionOn: () => boolean;
        /** 插件工具模块（未安装插件时为 null）。 */
        pluginTools: () => any;
        /** 插件工具的三层授权快照（用户勾选面）。 */
        pluginToolAuth: () => any;
    };
};

export type AgentDomain = {
    notices: ReturnType<typeof createAIAgentNotices>;
    subagents: ReturnType<typeof createAISubagents>;
};

export function createAgentDomain(ports: AgentPorts): AgentDomain {
    const {session, inbox, spawn, tree, hud, tools} = ports;

    // 子代理生命周期写审计事件（S6 切片）：与回合事件共用同一条追加通道，尽力而为。
    function auditEvent(sessionId: string, event: any): void {
        const store = session.auditStore();
        if (!store || !sessionId || !event) return;
        const target = session.sessionById(sessionId);
        if (!target || target._logCreated !== true) return;
        try { store.appendAuditEvent(sessionId, event).catch(() => {}); } catch (e) {} // 审计写失败不阻塞生命周期
    }

    // 运行态快照按根会话归集，独立于执行历史。嵌套子代理的
    // parentSessionId 是上层子代理的会话 id，所以优先 rootSessionId——否则删根会话时快照
    // 清不掉，且重启后找不到归属。
    function saveAgentRun(snapshot: any): void {
        if (!snapshot) return;
        const owner = session.sessionById(snapshot.rootSessionId) || session.sessionById(snapshot.parentSessionId);
        if (!owner) return;
        if (snapshot.historySaved) commitAgentHistory(owner,snapshot);
        else {
            owner.agentRuns = mergeAgentRun(owner.agentRuns, snapshot);
            delete owner._agentRunsCleared;
        }
        session.persistSessions();
    }

    // wait_agent 的两条车道快照 {queue, steer}：只有插话（steer）算「待消费输入」——
    // 排队不打扰等待（本轮结束后由 flushMessageQueue 送达，唤醒也读不到内容），
    // queue 只供超时文案提示「输入框有排队消息」。
    function queueLanesOf(sessionId: string): {queue: boolean; steer: boolean} {
        const list = session.queueItemsOf(sessionId) || [];
        return {
            queue: list.some((item: any) => item.delivery !== 'steer'),
            steer: list.some((item: any) => item.delivery === 'steer'),
        };
    }

    // 插件工具：只有快照 tools.pluginTools=true 的 preset 才会被问到。这里沿用主代理同一份三层授权（用户勾过的天然继承），
    // 档位由**快照的只读性**决定——子代理的权限由 preset 定死，不看父会话档：只读快照只放 readOnly 工具，可写快照走非只读档。
    // 计划模式恒 false（子代理没有计划模式）。
    function pluginToolDefsForSubagent(sub: any): any[] {
        const mod = tools.pluginTools();
        if (!mod) return [];
        const caps = sub && sub.capabilities;
        if (!(caps && caps.tools && caps.tools.pluginTools === true)) return [];
        const readOnlyFace = !!(caps.fs && caps.fs.mode === 'read-only');
        return mod.authorizedPluginToolDefs(tools.pluginToolAuth(), readOnlyFace ? 'read' : 'edit', false);
    }

    // 会话信箱（会话 messaging §4.4）：三态投递（忙→排队 / 压缩中→排队 / 空闲→起轮唤醒）
    // 都在模块内部，宿主只保留消费点。构造排在子代理之前——下面的 `getNotices` 指向它。
    const noticesDeps: AIAgentNoticesDeps = {
        ui: ports.ui,
        inboxWaiters: inbox.inboxWaiters,
        sessionById: session.sessionById,
        streamOf: session.streamOf,
        compactOf: session.compactOf,
        canAutoStartTurn: inbox.canAutoStartTurn,
        startSessionTurn: inbox.startSessionTurn,
        currentSession: session.currentSession,
        isOpen: session.isOpen,
        setSessionUnread: session.setSessionUnread,
        notifyDesktop: inbox.notifyDesktop,
        flash: ports.flash,
        logFrontend: inbox.logFrontend,
        persistSessions: session.persistSessions,
        getPendingEdit: session.getPendingEdit,
        onOverBudget: inbox.onOverBudget,
        getSessions: session.getSessions,
        workspaceKeyOf: inbox.workspaceKeyOf,
        onChanged: inbox.onChanged,
    };
    const notices = createAIAgentNotices(noticesDeps);

    // This is a local, revocable persistence capability, not a new Wails binding. Disk policy
    // belongs at the I/O boundary: volatile sessions never receive the checkpoint writer.
    const subBackend=Object.create(ports.backend || null,{
        writeScopedCompactArchive:{get:()=>session.useDisk?.() && ports.backend?.AIArtifactWrite
            ? (sid:string,key:string,body:string)=>ports.backend.AIArtifactWrite(sid,key,body) : undefined},
    });
    const subagentsDeps: AISubagentsDeps = {
        ui: ports.ui,
        el: ports.el,
        panel: ports.panel,
        backend: subBackend,
        inboxWaiters: inbox.inboxWaiters,
        flash: ports.flash,
        notifyFailure: tree.notifyFailure,
        openTermTab: spawn.openTermTab,
        openBrowserTab: spawn.openBrowserTab,
        activateBrowserTab: spawn.activateBrowserTab,
        closeBrowserTab: spawn.closeBrowserTab,
        revokeBrowserGrant: spawn.revokeBrowserGrant,
        forgetBrowserTab: spawn.forgetBrowserTab,
        getScopeRoot: spawn.getScopeRoot,
        requestActionApproval: spawn.requestActionApproval,
        cognitionOn: tools.cognitionOn,
        pluginToolDefsForSubagent,
        openAgentTab: spawn.openAgentTab,
        openAgentTeamTab: spawn.openAgentTeamTab,
        isFloatWindow: spawn.isFloatWindow,
        conversation:hud.conversation,
        currentSession: session.currentSession,
        persistSessions: session.persistSessions,
        sessionById: session.sessionById,
        auditEvent,
        trackAgentHistory: (root,write)=>session.auditStore()?.trackAgentHistory?.(root,write),
        saveAgentRun,
        queueLanesOf,
        ensureSessionLoaded: session.ensureSessionLoaded,
        entryOf: tree.entryOf,
        profileOf: tree.profileOf,
        videoCapableOf: tree.videoCapableOf,
        configForProfile: spawn.configForProfile,
        subAgentConfigFor: spawn.subAgentConfigFor,
        subAgentModelTarget: spawn.subAgentModelTarget,
        subAgentModelPick: spawn.subAgentModelPick,
        subAgentModelChoices: spawn.subAgentModelChoices, catalog: spawn.catalog,
        executeTool: spawn.executeTool,
        flushToolImages: spawn.flushToolImages,
        buildApiMessages: spawn.buildApiMessages,
        aiDelay: tools.aiDelay,
        toolArgsErrorText,
        newAssistantMessage: spawn.newAssistantMessage,
        getSessions: session.getSessions,
        logActivity: tree.logActivity,
        getChipsPopKind: tree.getChipsPopKind,
        setChipsPopKind: tree.setChipsPopKind,
        getConfig: hud.getConfig,
        contextWindowOf: hud.contextWindowOf,
        getBuildAnchor: hud.getBuildAnchor,
        // 结算通知走会话信箱（同一次构造里先建 notices，此处是闭包活引用，无 TDZ）。
        getNotices: () => notices,
    };
    const subagents = createAISubagents(subagentsDeps);

    return {notices, subagents};
}
