// ai-takeover.js：输入区接管卡宿主（工具审批 / 系统接管 / 计划批准 + 分发器与计数徽标折叠）。
// 从 ai-panel.js 拆出（structure-cleanup 阶段 3）；phase3 A2 再拆同域兄弟模块 ai-patch-card.js /
// ai-ask-cards.js（ctx 同源直传、宿主符号经 extras 注入），函数体逐字搬移。
// classifyVerdictRows/askNavAction 纯函数留守（ai-takeover.test.ts）；
// approvalTakeoverKey/Collapsed、dismissedPlanApproval、stickBottom 经访问器读写（核心域他处亦写）。
import {iconSvg} from '../../core/icons.ts';
import {createSwitch, createCheckbox} from '../../core/ui/form-controls.ts';
import {createMarkerButton} from '../../core/ui/public.ts';
import {humanSizeBytes} from '../tools/ai-file-tools.ts';
import {AI_WRITE_SCOPES, AI_DELETE_BULK_WARN, AI_DELETE_SIZE_ASK} from '../core/ai-constants.ts';
import {createSessionBusyProbe} from '../session/ai-session-scope.ts';
import type {TakeoverEntry} from '../core/ai-system-takeover.ts';
import {isWebApproval} from '../security/ai-permissions.ts';
import {collectCommandFamilies, commandFamilySignature, mergePlanGrantItems, deletionHintFor} from '../security/ai-command-rules.ts';
import {planDigest, planPreviewSlice, PLAN_PREVIEW_CHARS} from '../core/ai-plan-file.ts';
import {worktreeRelPath, worktreeStatNode} from '../tools/ai-worktree.ts';
import {createAIAskCards} from './ai-ask-cards.ts';
import {createAIPatchCard} from './ai-patch-card.ts';
import {pendingPlanOf, planApprovalKey} from './ai-plan-approval.ts';
import {createAIActionApprovalCard} from '../security/ai-action-approval-card.ts';
// 纯函数改 import（依赖倒置 R1）。
import {lastAssistantIndex} from '../panel/pure-metrics.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {AIFlash, SessionLike} from '../core/ai-contract-types.ts';

// 审批卡判定区的行描述（纯函数，ai-takeover.test.ts 覆盖）：
// info = {engine: '线性'|'语义'|插件短名, score, threshold, aiReason}。
// 端侧引擎行只在 engine 有值时输出（分数按危险度着色：≥0.7 红，否则黄）；
// AI 复核行只在 aiReason 非空时输出。旧会话没有结构化字段时调用方回退拼接文案。
export function manualClassifierNotice(approval: any): string {
    if (!approval?.manualRequired) return '';
    const reason = String(approval.classifyNote || '无法完整判定').trim();
    return '端侧未评分：' + reason + '。请人工确认，授权仅限本次。';
}

// 计划批准卡「批准后本会话允许的命令」折叠区的展开决策（纯函数，ai-plan-grant.test.ts 覆盖）：
// 换计划（key 变化）默认折叠，存在危险命令时展开提醒；同一计划内授权范围签名变化自动展开，
// 否则保留用户手动展开/收起的选择（整卡收起再展开、局部重绘都不弹开用户已收起的面板）。
export function planGrantExpanded(
    prev: {key: string; scopeSig: string; expanded: boolean} | null,
    next: {key: string; scopeSig: string; hasDanger: boolean},
): boolean {
    if (!prev || prev.key !== next.key) return !!next.hasDanger;
    if (prev.scopeSig !== next.scopeSig) return true;
    return prev.expanded;
}

export function classifyVerdictRows(info: any) {
    const rows: any[] = [];
    if (info?.engine && (info.score == null || typeof info.score !== 'number' || !Number.isFinite(info.score))) {
        rows.push({chip: '端侧·' + String(info.engine), reason: '未评分'});
    } else if (info && info.engine) {
        const score = Math.min(1, Math.max(0, Number(info.score) || 0));
        const threshold = Math.max(0, Number(info.threshold) || 0);
        rows.push({
            chip: '端侧·' + String(info.engine),
            score,
            threshold,
            hot: score >= 0.7,
        });
    }
    const aiReason = info && info.aiReason ? String(info.aiReason) : '';
    if (aiReason) rows.push({chip: 'AI 复核', reason: aiReason});
    return rows;
}

// ask 接管卡的键盘导航决策（纯函数，ai-takeover.test.ts 覆盖）。
// 左右 = 在多个问题间前后切换（仅多题、且焦点不在输入框时；输入框里的左右要留给光标）；
// 上下 = 在当前题的「选项 + 自己输入」之间移动焦点，回车/空格由原生 button 触发选中。
// 返回 null 表示不拦截，交还浏览器默认行为。
// ctx = {multi, questionCount, idx, focusIndex, itemCount, inInput}
export function askNavAction(key: any, ctx: any) {
    if (!ctx) return null;
    if (key === 'ArrowLeft' || key === 'ArrowRight') {
        if (!ctx.multi || ctx.inInput) return null;
        const next = ctx.idx + (key === 'ArrowLeft' ? -1 : 1);
        return next >= 0 && next < ctx.questionCount ? {type: 'question', idx: next} : null;
    }
    if (key === 'ArrowDown' || key === 'ArrowUp') {
        const count = Math.max(0, Number(ctx.itemCount) || 0);
        if (!count) return null;
        const cur = ctx.focusIndex;
        // 无有效焦点时，方向键都落到第一项（而不是跳过它）。
        if (!Number.isInteger(cur) || cur < 0) return {type: 'focus', index: 0};
        const index = key === 'ArrowDown' ? Math.min(count - 1, cur + 1) : Math.max(0, cur - 1);
        return {type: 'focus', index};
    }
    return null;
}

// 判定区 DOM：行描述 → 来源 chip / 风险条（蓝刻度=阈值）/ 分数阈值 / 转人工箭头 / AI 复核理由
function buildClassifyVerdict(info: any) {
    const box = document.createElement('div');
    box.className = 'ai-classify';
    for (const row of classifyVerdictRows(info)) {
        const line = document.createElement('div');
        line.className = 'ai-classify-row';
        const chip = document.createElement('span');
        chip.className = 'ai-classify-chip ' + (row.reason ? 'remote' : 'local');
        chip.textContent = row.chip;
        line.appendChild(chip);
        if (row.reason) {
            const why = document.createElement('span');
            why.className = 'ai-classify-why';
            why.textContent = row.reason;
            line.appendChild(why);
        } else {
            const meter = document.createElement('span');
            meter.className = 'ai-classify-meter';
            const fill = document.createElement('i');
            fill.className = 'fill' + (row.hot ? '' : ' mid');
            fill.style.width = Math.round(row.score * 100) + '%';
            const tick = document.createElement('i');
            tick.className = 'tick';
            tick.style.left = Math.min(100, Math.round(row.threshold * 100)) + '%';
            meter.append(fill, tick);
            const num = document.createElement('span');
            num.className = 'ai-classify-num';
            const score = document.createElement('b');
            score.className = row.hot ? 'hot' : 'mid';
            score.textContent = row.score.toFixed(2);
            num.appendChild(score);
            num.append(' ≥ 阈值 ' + row.threshold.toFixed(2));
            const arrow = document.createElement('span');
            arrow.className = 'ai-classify-arrow';
            arrow.append('→ ');
            const hard = document.createElement('b');
            hard.textContent = '转人工';
            arrow.appendChild(hard);
            line.append(meter, num, arrow);
        }
        box.appendChild(line);
    }
    return box;
}

/**
 * 系统接管宿主的一个引用（`core/ai-system-takeover.ts` 的返回值）。
 *
 * 源头返回的不是具名类型（`TakeoverEntry` 是那个模块的私有 interface），所以这里按
 * **本模块实际用到的三个口**写结构接口，而不是 import 一个不存在的导出。
 */
type AISystemTakeoverHostRef = {
    /** 距结算还剩几秒（无 deadline 时 0）。 */
    // 同 TurnSystemTakeoverHostRef.request：实参要求 TakeoverEntry，写 unknown 会让实现无法赋值。
    remainingSec: (entry: TakeoverEntry | null) => number;
    /** 仍待结算的接管项；已结算 / 不存在时 null。 */
    get: (key: unknown) => unknown;
    /** 结算：返回是否真的结算了（重复结算返回 false）。kind / reason 与实现同签名（都要传）。 */
    settle: (key: unknown, value: unknown, kind: string, reason: unknown) => boolean;
};

/**
 * 宿主审批表的一个引用（实参是 `{set, get}` 适配器，**不是**真 Map ——
 * 宿主持的是 `pendingRegistry`，本模块只借这两个口）。
 */
type AIPendingApprovalTableRef = {
    set: (key: string, entry: unknown) => void;
    /** 本模块只读 `approval.continue` 一个字段（编排卡「继续规划」）。 */
    get: (key: string) => {approval?: {continue?: boolean}} | null | undefined;
};

/**
 * 接管区要渲染的一条待办（审批 / 提问 / 环境变量 / 系统接管共用的外壳）。
 *
 * 四类 entry 的真实形状分散在各自的注册表里（`pendingRegistry` / 窗口提问服务 / 系统接管宿主），
 * 本模块作为「派发 + 外壳」只读这两个字段，其余字段由各渲染函数内部按历史 `any` 收窄
 * ——卡片体是逐字段读写的老代码，不在 deps 契约这一轮的范围内。
 */
export type AITakeoverEntry = {
    /** 卡片的稳定标识（系统接管 / 提问直接用它做 takeoverKey）。 */
    key?: string;
    /** 对应的工具消息（审批 / 环境变量要读 toolCallId）。 */
    toolMessage?: {toolCallId?: string} | null;
};

/** 编排计划 / 控制审批的记录（`orchestration/orchestration-ui.ts` 构造，宿主按 toolCallId 存）。 */
type AIOrchestrationApprovalRecord = {
    title?: string;
    subtitle?: string;
    pendingText?: string;
    mode?: string;
    mount: (
        body: HTMLElement,
        foot: HTMLElement,
        api: {finish: (approved: boolean) => void; continue?: () => void},
    ) => void;
};

/**
 * createAITakeover 的依赖。
 *
 * 值类型按**本模块内实际的 `ctx.xxx` 用法**写（依赖倒置第 1 步起的形式是「一律 any」，
 * deps 契约类型化 S5 把它收窄到真实签名）。三条口径：
 * - 跨模块概念的字段用 S0 的横切类型（`el` → `AIDomRefs`、`flash` → `AIFlash`、
 *   `currentSession` → `SessionLike`）；
 * - 本模块只读一两个属性的对象（待审批表 / 系统接管宿主）写**最小结构接口**，
 *   不写 `Record<string, any>`，也不照抄源头模块的整张私有类型；
 * - 参数确实是宿主的任意内建对象（审批 entry / 工具消息 / diff 记录）时写 `unknown`，
 *   由消费处自己收窄——`any` 会让拼错字段名一路静默到运行时。
 */
export type AITakeoverDeps = {
    /** 宿主界面重绘出口（D 类：散回调收成 1 个契约，见 core/ai-ui-port.ts）。 */
    ui: AIUiPort;
    /** 折叠态箭头 SVG 字面量（直接赋 `innerHTML`）。 */
    AI_CHEVRON_SVG: string;
    /** 计划卡「执行计划」：落盘 →（可选）建隔离区 → 起执行轮。 */
    acceptPlan: (session: SessionLike, grants: unknown[], opts?: {inWorktree?: boolean}) => unknown;
    /** 会话 id → 压缩中的 oneShot（null = 没在压缩）；只喂忙探针。 */
    compactOf: (sessionId: unknown) => unknown;
    /** 异步提问卡右上角「×」：让出接管区，问题仍待答（提问卡经原样 ctx 读它）。 */
    closeAsk: (entry: unknown) => unknown;
    /** 某会话正占着接管区的非阻塞提问（到达即弹出、「×」收起后为 null）；省略 = 面板当前会话。 */
    currentOpenAsyncAskEntry: (sessionId?: string) => AITakeoverEntry | null;
    /** 某会话当前待审批项；`sessionId` 省略 = 面板当前会话。 */
    currentPendingApprovalEntry: (sessionId?: string) => AITakeoverEntry | null;
    /** 某会话当前待回答的提问（窗口提问服务的视图）；省略 = 面板当前会话。 */
    currentPendingAskEntry: (sessionId?: string) => AITakeoverEntry | null;
    /** 某会话当前待填的环境变量创建项；省略 = 面板当前会话。 */
    currentPendingEnvEntry: (sessionId?: string) => AITakeoverEntry | null;
    /** 会话 → 权限档 id（`'read'` / `'edit'` / …，写档判据见 `AI_WRITE_SCOPES`）。 */
    currentScopeOf: (session: unknown) => string;
    /** 面板当前会话；无窗口 / 无当前会话时为 null。 */
    currentSession: () => SessionLike | null;
    /** 某会话当前待确认的系统接管项。 */
    currentSystemTakeoverEntry: (sessionId?: string) => AITakeoverEntry | null;
    /**
     * 审批决定。`approved=false` 是拒绝；`remember` 是本次授权粒度（命令类给
     * 'session' / 'project' / 'always' / ''，写类给 `{exact, family, projectFamily}`）；
     * `extra` 目前只有删除的 `{permanent}`。
     */
    decideApproval: (
        toolMessage: unknown,
        approved: boolean,
        remember?: string | {exact?: boolean; family?: boolean; projectFamily?: boolean},
        extra?: {permanent?: boolean},
    ) => unknown;
    /** 未提交草稿（B21 起归窗口提问服务，提问卡经它读活引用）。 */
    draftOf: (entry: unknown) => unknown[];
    el: AIDomRefs;
    flash: AIFlash;
    getApprovalTakeoverCollapsed: () => boolean;
    /** 当前接管卡的 key（换卡时据此复位收起态）。 */
    getApprovalTakeoverKey: () => string;
    /** 被「继续规划」忽略掉的计划 key（同一条计划不再弹卡）。 */
    getDismissedPlanApproval: () => string;
    /** 编排计划审批记录（toolCallId → record）；没有则 null。 */
    getOrchestrationApproval: (toolMessage: unknown) => AIOrchestrationApprovalRecord | null;
    getStickBottom: () => boolean;
    /** 计划卡「查看完整计划」：已批准开真文件，未批准开虚拟只读预览。 */
    openPlan: (session: SessionLike) => void;
    pendingApprovals: AIPendingApprovalTableRef;
    /** 浮层重定位（接管卡高度变化后要重算锚点）。 */
    positionOverlays: () => void;
    /** 项目级命令授权规则文件路径；空串 = 没有项目规则文件。 */
    projectRulesPath: () => string;
    /** 当前会话是否有项目作用域（与规则文件路径无关：数据目录未确认时作用域仍在）。 */
    hasProjectScope: () => boolean;
    scrollToBottom: (smooth?: boolean) => void;
    setApprovalTakeoverCollapsed: (collapsed: boolean) => void;
    setApprovalTakeoverKey: (key: string) => void;
    setDismissedPlanApproval: (key: string) => void;
    /** 切权限档（计划批准后回落到写档）。 */
    setScope: (scope: string, session?: any) => void;
    /** 会话 id → 在跑的流（null = 空闲）；只喂忙探针。 */
    streamOf: (sessionId: unknown) => unknown;
    systemTakeoverHost: AISystemTakeoverHostRef;
    /** 工具名 → 卡头「动词 + 图标名」（图标名必须在 core/icons 注册过）。 */
    toolMeta: (name: unknown, approval?: unknown) => {verb: string; icon: string};

    /**
     * 透传位：宿主把整个面板 ctx 原样传进来，其中 14 个键**不属于本模块的契约**。
     *
     * ## 为什么这一轮删不掉（实测的三条约束）
     * 兄弟模块需要的键其实是**可枚举的 8 个**：
     *   - 补丁卡（`ai-patch-card.ts`）：`notifyWaiting` / `openPath` / `persistSessions`
     *   - 提问卡（`ai-ask-cards.ts`）：`askCountdownText` / `decideEnvCreation` /
     *     `skipAsk` / `submitAskAnswers` / `toggleAskPause`
     * 把它们提到上面显式声明是最自然的做法，但撞三条：
     * ① `test/core/deps-shape.test.ts` 对本文件的键数基线是 **31**，显式列出立刻 39 > 31 变红，
     *    而本切片被要求不动 `BASELINES`（棘轮只能由主线在收口时上调）。
     * ② 主线正在把 `ai-panel` 迁成 `.ts`，那个调用点一共传 31 + 14 个键；删掉索引签名后多出的
     *    14 个会触发 excess-property 报错，等于把迁移卡在半路。
     * ③ 剩下 6 个是宿主历史上多传的**死键**（本模块与三个兄弟都不读）：
     *    `renderMarkdown` / `renderDiffInto` / `renderMessageQueue` / `refreshToolWrap` /
     *    `renderSessionList` / `lastAssistantIndex`——它们该由主线从注入点直接删掉，不是在这里收养。
     *
     * 结论：① 解决前保留索引签名。但**值类型从 `any` 收窄到 `unknown`**——多余键照样放行
     * （调用点一行不用改），而本文件里任何「读一个没声明的键再当对象/函数用」都会当场报错，
     * 而不是静默拿到 `any` 一路跑到运行时。8 个真键在上面的 `AISiblingHostActions` 里逐条写死了形状。
     */
    [extra: string]: unknown;
};

/**
 * 同域兄弟模块（`createAIPatchCard` / `createAIAskCards`）经 `{...ctx}` 从宿主 ctx 里读到的
 * 宿主动作。**本模块自己不读这 8 个键**，只是原样转手；两处 `{...ctx}` 调用点保留 `as any`
 * ——运行时就是那只 ctx 对象（改成 spread 会让构造期 mock 的 Proxy ctx 整只丢键）。
 *
 * 写在这里是把「透传哪些键」从索引签名背后搬到明面：日后主线把它们提进 `AITakeoverDeps`
 * 时照着抄即可。
 */
type AISiblingHostActions = {
    /** 补丁卡：审批在等人时响一次的提醒（宿主 markWaitingOnUser）。 */
    notifyWaiting: (session: SessionLike, approval: unknown, title: string, body: string) => void;
    /** 补丁卡：打开 diff 里的文件（真路径）或虚拟预览。 */
    openPath: (path: string) => unknown;
    /** 补丁卡：会话落盘。 */
    persistSessions: () => unknown;
    /** 提问卡：倒计时文案（无 deadline 时返回空串）。 */
    askCountdownText: (entry: unknown) => string;
    /** 提问卡：env_create 的确认/取消（用户填完值后落到工具结果）。 */
    decideEnvCreation: (toolMessage: unknown, approved: unknown, values?: unknown) => unknown;
    /** 提问卡：跳过提问（记为 skipped，模型看得到「用户跳过」）。 */
    skipAsk: (entry: unknown) => unknown;
    /** 提问卡：提交答案；返回 false 只可能来自「一题都没答」。 */
    submitAskAnswers: (entry: unknown, answers: unknown) => unknown;
    /** 提问卡：倒计时暂停 / 继续。 */
    toggleAskPause: (entry: unknown) => unknown;
};

export function createAITakeover(ctx: AITakeoverDeps) {
    const el = ctx.el;
    const flash = ctx.flash;
    const compactOf = ctx.compactOf;
    const currentSession = ctx.currentSession;
    const currentScopeOf = ctx.currentScopeOf;
    const decideApproval = ctx.decideApproval;
    const pendingApprovals = ctx.pendingApprovals;
    // 补丁卡只借「登记一条」这个写口，不拿整张审批表（收编）：
    // 表是宿主审批通道（写 / 命令 / 动作 / worktree / 编排共用），本模块只用 .get 查一条。
    const registerPendingApproval = (key: any, entry: any) => { pendingApprovals.set(key, entry); };
    const currentPendingApprovalEntry = ctx.currentPendingApprovalEntry;
    const currentPendingAskEntry = ctx.currentPendingAskEntry;
    // 异步提问的查询口：旧装配 / 测试桩可能没接，分发器按 typeof 判过再调。
    const currentOpenAsyncAskEntry = ctx.currentOpenAsyncAskEntry as
        ((sessionId?: string) => AITakeoverEntry | null) | undefined;
    const currentPendingEnvEntry = ctx.currentPendingEnvEntry;
    const currentSystemTakeoverEntry = ctx.currentSystemTakeoverEntry;
    const systemTakeoverHost = ctx.systemTakeoverHost;
    const projectRulesPath = ctx.projectRulesPath;
    const hasProjectScope = ctx.hasProjectScope;
    const scrollToBottom = ctx.scrollToBottom;
    const setScope = ctx.setScope;
    const streamOf = ctx.streamOf;
    // 会话「忙」判定与面板同源（ai-session-scope.js 的探针），供「回退到此轮」等入口共用。
    const isSessionBusy = createSessionBusyProbe({streamOf, compactOf});
    const positionOverlays = ctx.positionOverlays;
    const AI_CHEVRON_SVG = ctx.AI_CHEVRON_SVG;
    const getApprovalTakeoverKey = ctx.getApprovalTakeoverKey;
    const setApprovalTakeoverKey = ctx.setApprovalTakeoverKey;
    const getApprovalTakeoverCollapsed = ctx.getApprovalTakeoverCollapsed;
    const setApprovalTakeoverCollapsed = ctx.setApprovalTakeoverCollapsed;
    const getDismissedPlanApproval = ctx.getDismissedPlanApproval;
    const setDismissedPlanApproval = ctx.setDismissedPlanApproval;
    const getStickBottom = ctx.getStickBottom;
    const toolMeta = ctx.toolMeta;
    const acceptPlan = ctx.acceptPlan;
    // 计划卡「查看完整计划」（ai-panel 注入）：已批准开 .cadt/plan/ 的真文件，未批准开虚拟只读预览
    const openPlan = typeof ctx.openPlan === 'function' ? ctx.openPlan : null;

    // 补丁卡与提问卡（phase3 A2 拆出的同域兄弟模块）：ctx 同源直传，宿主侧符号经 extras 注入；
    // 分发器 updateComposerTakeover 在下方定义，extras 里用惰性箭头延迟解析。
    // 留守侧调用点（renderApprovalTakeover 的 patch 分支、分发器、返回面）经同名惰性别名零改动。
    // 两类 ctx 断言（而不是 `as any`）：断言目标把兄弟模块自己的 deps 与它从宿主 ctx 里取的
    // 8 个宿主动作（`AISiblingHostActions`）都写明了，未来兄弟加键时这两个目标先红。
    // 提问卡**原样收 ctx**（不 spread）：构造期 mock 用的是只有 `get` 陷阱的 Proxy，spread 会
    // 把整只 ctx 收成空对象，缺 draftOf 直接抛错。补丁卡原本就是 spread + 补登记口，保持不变。
    // 审批登记口单独补：patch-card 不再持有审批表（收编），只借这一个写口。
    const patchCards = createAIPatchCard(
        {...ctx, registerPending: registerPendingApproval} as unknown as Parameters<typeof createAIPatchCard>[0] & AISiblingHostActions,
        {updateComposerTakeover: (...args: any[]) => updateComposerTakeover(...args)},
    );
    const askCards = createAIAskCards(ctx as unknown as Parameters<typeof createAIAskCards>[0] & AISiblingHostActions, {
        askNavAction,
        // 提问卡折叠/展开走宿主分发器（与审批卡同口径：重定位浮层 + stickBottom 跟随）
        updateComposerTakeover: (...args: any[]) => updateComposerTakeover(...args),
    });
    const actionApprovalCard = createAIActionApprovalCard(ctx, {
        updateComposerTakeover: (...args: any[]) => updateComposerTakeover(...args),
    });
    const renderActionTakeover: typeof actionApprovalCard.renderActionTakeover = (...args) => actionApprovalCard.renderActionTakeover(...args);
    // 编排计划审批：卡片主体由 orchestration 域注入（record.mount），这里只提供
    // 与 submit_plan 同款的接管外壳、折叠细条与结算通道。
    const getOrchestrationApproval = typeof ctx.getOrchestrationApproval === 'function'
        ? ctx.getOrchestrationApproval
        : () => null;
    let orchestrationTakeoverKey = '';
    let orchestrationTakeoverCollapsed = false;
    const requestPatchApproval = (...args: any[]) => patchCards.requestPatchApproval(...args);
    const renderPatchTakeover = (...args: any[]) => patchCards.renderPatchTakeover(...args);
    const renderPatchApprovalBody = (...args: any[]) => patchCards.renderPatchApprovalBody(...args);
    const askTakeoverKey: typeof askCards.askTakeoverKey = (...args) => askCards.askTakeoverKey(...args);
    const renderEnvAskTakeover: typeof askCards.renderEnvAskTakeover = (...args) => askCards.renderEnvAskTakeover(...args);
    const renderAskTakeover: typeof askCards.renderAskTakeover = (...args) => askCards.renderAskTakeover(...args);

    function renderApprovalTakeover(entry: any) {
        if (entry && entry.approval && entry.approval.kind === 'orchestration') {
            renderOrchestrationTakeover(entry);
            return;
        }
        if (entry && entry.approval && entry.approval.kind === 'patch') {
            renderPatchTakeover(entry);
            return;
        }
        if (entry && entry.approval && entry.approval.kind === 'worktree') {
            renderWorktreeTakeover(entry);
            return;
        }
        if (entry && entry.approval && entry.approval.kind === 'action') {
            renderActionTakeover(entry);
            return;
        }
        const toolMessage = entry.toolMessage;
        const approval = entry.approval;
        const isCommand = approval.kind === 'command';
        const isRead = approval.kind === 'read';
        const isDelete = approval.kind === 'delete';
        const commandFamily = isCommand ? commandFamilySignature(approval.command) : null;
        const takeoverKey = 'approval:' + (toolMessage.toolCallId || '');
        el.takeover.dataset.takeoverKey = takeoverKey;
        if (getApprovalTakeoverKey() !== takeoverKey) {
            setApprovalTakeoverKey(takeoverKey);
            setApprovalTakeoverCollapsed(false);
        }
        el.takeover.textContent = '';
        if (getApprovalTakeoverCollapsed()) {
            // 收起态：单行细条，保持「有待审批」的可见性，点击恢复
            const bar = document.createElement('button');
            bar.type = 'button';
            bar.className = 'ai-takeover-bar';
            const barIcon = document.createElement('span');
            barIcon.className = 'ai-takeover-icon';
            barIcon.innerHTML = iconSvg('diff', 14);
            const barText = document.createElement('span');
            barText.className = 'ai-takeover-bar-text';
            barText.textContent = isCommand
                ? '命令待审批'
                : (isRead ? '读取待审批 · ' : (isDelete ? '删除待审批 · ' : '更改待审批 · ')) + (approval.relPath || approval.path || '');
            const barStat = document.createElement('span');
            barStat.className = 'ai-approval-stat';
            if (!isCommand && !isRead && !isDelete) {
                const add = document.createElement('span');
                add.className = 'add';
                add.textContent = '+' + (approval.added || 0);
                const del = document.createElement('span');
                del.className = 'del';
                del.textContent = '−' + (approval.removed || 0);
                barStat.append(add, del);
            }
            const chev = document.createElement('span');
            chev.className = 'ai-takeover-collapse';
            chev.innerHTML = AI_CHEVRON_SVG;
            bar.append(barIcon, barText, barStat, chev);
            bar.addEventListener('click', () => {
                setApprovalTakeoverCollapsed(false);
                updateComposerTakeover(true);
            });
            el.takeover.appendChild(bar);
            return;
        }
        const card = document.createElement('div');
        card.className = 'ai-takeover-card ai-approval-takeover' + (isCommand ? ' command' : '');
        // 头部：动作词 + 图标 + 路径 + diff 统计 + 收起按钮
        const head = document.createElement('div');
        head.className = 'ai-takeover-head';
        const meta = toolMeta(toolMessage.name, approval);
        const icon = document.createElement('span');
        icon.className = 'ai-takeover-icon';
        icon.innerHTML = iconSvg(meta.icon, 14);
        const verb = document.createElement('span');
        verb.className = 'ai-takeover-title';
        verb.textContent = meta.verb;
        head.append(icon, verb);
        if (isCommand) {
            const cwd = document.createElement('span');
            cwd.className = 'ai-command-cwd';
            // 显式指定 shell 时前置标出（bash / pwsh 的语言规则完全不同，审批的人要看得见）
            cwd.textContent = (approval.shell ? approval.shell + ' · ' : '') + (approval.cwd || '终端命令');
            head.appendChild(cwd);
        } else {
            const path = document.createElement('span');
            path.className = 'ai-takeover-path';
            path.textContent = approval.relPath || approval.path || '';
            head.appendChild(path);
            if (!isRead && !isDelete) {
                const stat = document.createElement('span');
                stat.className = 'ai-approval-stat';
                const add = document.createElement('span');
                add.className = 'add';
                add.textContent = '+' + (approval.added || 0);
                const del = document.createElement('span');
                del.className = 'del';
                del.textContent = '−' + (approval.removed || 0);
                stat.append(add, del);
                if (approval.newFile) {
                    const tag = document.createElement('span');
                    tag.className = 'ai-approval-tag';
                    tag.textContent = '新文件';
                    stat.appendChild(tag);
                }
                head.appendChild(stat);
            }
        }
        // 临时收起：折叠整卡为细条，方便继续查看上方消息；审批本身不受影响
        const collapse = document.createElement('button');
        collapse.type = 'button';
        collapse.className = 'ai-takeover-collapse';
        collapse.innerHTML = AI_CHEVRON_SVG;
        collapse.setAttribute('aria-label', '收起审批卡');
        collapse.addEventListener('click', () => {
            setApprovalTakeoverCollapsed(true);
            updateComposerTakeover(true);
        });
        head.appendChild(collapse);
        // 正文：diff / 命令内容占满剩余高度并内部滚动
        const body = document.createElement('div');
        body.className = 'ai-takeover-body ai-approval-takeover-body';
        if (approval.dirty) {
            const warn = document.createElement('div');
            warn.className = 'ai-approval-warn';
            warn.textContent = '该文件在编辑器中存在未保存修改；应用后不会自动重载，请手动重新加载。';
            body.appendChild(warn);
        }
        if (isCommand) {
            if (approval.danger) {
                const danger = document.createElement('div');
                danger.className = 'ai-approval-danger';
                danger.textContent = '高风险操作：' + (approval.danger.label || approval.danger.ruleId) +
                    '。该命令只执行这一次，不会写入任何长期授权。';
                body.appendChild(danger);
            }
            const line = document.createElement('pre');
            line.className = 'ai-command-line ai-command-line-fill';
            line.textContent = approval.command || '';
            body.appendChild(line);
            if (approval.manualRequired && !approval.danger) {
                const message = document.createElement('div');
                message.className = 'ai-approval-more';
                message.textContent = manualClassifierNotice(approval);
                body.appendChild(message);
            } else if (approval.classifyInfo && !(approval.danger || approval.singleUse)) {
                // 结构化判定区：端侧引擎行 + AI 复核行，取代拼接文案；
                // 旧会话恢复的审批对象没有该字段，走下方 classifyNote 纯文本回退
                body.appendChild(buildClassifyVerdict(approval.classifyInfo));
            } else {
                const note = document.createElement('div');
                note.className = 'ai-approval-more';
                const noteText = isWebApproval(approval)
                    ? '将向该地址发起网络请求；域名规则可在 .cadt/permissions.json 的 Web(...) 中预先配置。'
                    : (approval.danger || approval.singleUse
                        ? '命令将在工作目录中执行；危险命令不提供「本会话 / 本项目允许」。'
                        : (approval.classifyNote
                            ? (approval.askSource === 'local-classifier'
                                ? '端侧分类器转人工：' + approval.classifyNote
                                : '分类器建议人工确认：' + approval.classifyNote)
                            : (commandFamily
                                ? '命令将在工作目录中执行；同类命令授权可保存到本会话或本项目，且不含管道、重定向或命令串联。'
                                : '命令将在工作目录中执行；授权仅本次对话。')));
                // 删除类命令追加工具引导（不改判定，deletionHintFor 只是文案）
                note.textContent = noteText + deletionHintFor(approval.command);
                body.appendChild(note);
            }
        } else if (isRead) {
            // 读审批：无 diff，展示完整真实路径（用户要知道自己批准的是什么）与记住粒度。
            const line = document.createElement('pre');
            line.className = 'ai-command-line ai-command-line-fill';
            line.textContent = approval.path || '';
            body.appendChild(line);
            const note = document.createElement('div');
            note.className = 'ai-approval-more';
            note.textContent = approval.isDir
                ? '该目录在工作区外。批准后可免询问搜索与读取该目录树' +
                    '（也可不勾选，仅本次放行）；应用数据目录不受此影响，始终拒绝。'
                : '该文件在工作区外。批准目录后，该目录下的文件可免询问读取' +
                    '（也可不勾选，仅本次放行）；应用数据目录不受此影响，始终拒绝读取。';
            body.appendChild(note);
        } else if (isDelete) {
            // 删除审批：无 diff。逐条清单（多条全列，上限 AI_DELETE_PATHS_LIMIT 可控）+
            // 影响面 + 回收站说明；展开总量超 AI_DELETE_BULK_WARN 或枚举截断时加红块警告
            // （对齐危险命令卡的 ai-approval-danger）。兼容旧会话恢复的单条 approval 形态。
            const deleteScale = (impact: any) => {
                if (!impact) return '条目';
                if (impact.isDir) {
                    return impact.truncated
                        ? '目录 · 超过 ' + (impact.entries || 400) + ' 项（枚举已截断，忽略目录不计入）'
                        : '目录 · ' + (impact.entries || 0) + ' 项（忽略目录不计入）';
                }
                return impact.size ? '文件 · ' + humanSizeBytes(impact.size) : '文件';
            };
            const list = Array.isArray(approval.entries) && approval.entries.length ? approval.entries : null;
            if (list && list.length > 1) {
                for (const item of list) {
                    const row = document.createElement('div');
                    row.className = 'ai-approval-more';
                    row.textContent = '· ' + item.relPath + '（' + deleteScale(item.impact) + '）';
                    body.appendChild(row);
                }
            } else {
                const line = document.createElement('pre');
                line.className = 'ai-command-line ai-command-line-fill';
                line.textContent = approval.path || '';
                body.appendChild(line);
                const meta = document.createElement('div');
                meta.className = 'ai-approval-more';
                meta.textContent = '删除目标：' + deleteScale(list && list[0] ? list[0].impact : approval.impact) + '。';
                body.appendChild(meta);
            }
            const summary = document.createElement('div');
            summary.className = 'ai-approval-more';
            summary.textContent = approval.permanent
                ? '将彻底删除，不进回收站、不可恢复；批准仅对本次生效（删除不提供记住）。'
                : '将全部移入系统回收站，可在回收站还原；批准仅对本次生效（删除不提供记住）。';
            body.appendChild(summary);
            const summaryImpact = approval.impact || {};
            if ((summaryImpact.totalEntries || 0) > AI_DELETE_BULK_WARN || !!summaryImpact.anyTruncated) {
                const bulk = document.createElement('div');
                bulk.className = 'ai-approval-danger';
                bulk.textContent = '批量删除：本次展开超过 ' + AI_DELETE_BULK_WARN + ' 个条目' +
                    (summaryImpact.anyTruncated ? '（枚举已截断，实际可能更多）' : '') + '，请确认影响范围。';
                body.appendChild(bulk);
            }
            if (approval.permanent) {
                // 模型请求彻底删除（permanent=true，非 full 档已被强制转人工到这张卡）
                const perm = document.createElement('div');
                perm.className = 'ai-approval-danger';
                perm.textContent = '永久删除：模型请求跳过回收站，此操作不可恢复；请确认这些条目确实不需要保留。';
                body.appendChild(perm);
            }
            if (approval.outOfWorkspace) {
                const note = document.createElement('div');
                note.className = 'ai-approval-more';
                note.textContent = '清单中有条目在工作区外；应用数据目录不受此影响，始终拒绝删除。';
                body.appendChild(note);
            }
        } else if (approval.diff && approval.diff.length) {
            if (approval.outOfWorkspace) {
                // 写审批的工作区外提示（写工具放行越界路径）：diff 上方一句话
                // 说清批准范围——记住只对这一个文件生效，不像读授权那样记目录树。
                const note = document.createElement('div');
                note.className = 'ai-approval-more';
                note.textContent = '该文件在工作区外。批准仅对这一个文件生效' +
                    '（可勾选记住，免下次再问）；应用数据目录始终拒绝写入。';
                body.appendChild(note);
            }
            ctx.ui.renderDiffInto(body, approval);
            if (approval.truncated) {
                const more = document.createElement('div');
                more.className = 'ai-approval-more';
                more.textContent = '…（diff 预览已截断）';
                body.appendChild(more);
            }
        } else {
            const empty = document.createElement('div');
            empty.className = 'ai-approval-more';
            empty.textContent = '（无内容变化）';
            body.appendChild(empty);
        }
        // 底部操作条：勾选框 + 固定按钮
        const foot = document.createElement('div');
        foot.className = 'ai-takeover-foot ai-approval-takeover-foot';
        const options = document.createElement('div');
        options.className = 'ai-approval-remember';
        let alwaysBox: any = null;
        let sessionBox: any = null;
        let familyBox: any = null;
        let projectFamilyBox: any = null;
        let projectFileBox: any = null;
        let permanentBox: any = null;
        if (!isCommand && !isDelete) {
            // 写审批记「此文件」（精确路径），读审批记「此目录」（父目录树）——复用同一组勾选框。
            // 删除不提供记住（授权写 ≠ 授权删）：勾选框整段跳过，decideApproval 的 delete 分支兜底。
            const noun = isRead ? '此目录' : '此文件';
            const sessionLabel = document.createElement('label');
            sessionBox = document.createElement('input');
            sessionBox.type = 'checkbox';
            sessionLabel.append(sessionBox, document.createTextNode(' 本会话允许' + noun));
            const alwaysLabel = document.createElement('label');
            alwaysBox = document.createElement('input');
            alwaysBox.type = 'checkbox';
            alwaysLabel.append(alwaysBox, document.createTextNode(' 总是允许' + noun));
            options.append(sessionLabel, alwaysLabel);
            if (hasProjectScope()) {
                const projectLabel = document.createElement('label');
                projectFileBox = document.createElement('input');
                projectFileBox.type = 'checkbox';
                projectFileBox.dataset.aiWriteRemember = 'project';
                projectLabel.append(projectFileBox, document.createTextNode(' 本项目允许' + noun));
                options.appendChild(projectLabel);
            }
            foot.appendChild(options);
        } else if (isDelete) {
            // 彻底删除（不进回收站）由人在卡上勾选、默认不勾——不可逆决策不交给模型参数
            // 独自决定；大文件给提示（auto 档超 AI_DELETE_SIZE_ASK 的清单本来就会弹卡到这里）。
            const permanent = createCheckbox({label: ' 彻底删除（不进回收站，不可恢复）'});
            permanent.control.dataset.aiDeletePermanent = '1';
            permanentBox = permanent.control;
            options.appendChild(permanent.element);
            if ((approval.impact && (approval.impact.totalSize || 0)) >= AI_DELETE_SIZE_ASK) {
                const hint = document.createElement('span');
                hint.className = 'ai-approval-more';
                hint.textContent = '大文件建议勾选彻底删除，以免占用回收站空间。';
                options.appendChild(hint);
            }
            foot.appendChild(options);
        } else if (!approval.danger && !approval.singleUse) {
            const exactLabel = document.createElement('label');
            sessionBox = document.createElement('input');
            sessionBox.type = 'checkbox';
            sessionBox.dataset.aiCommandRemember = 'exact';
            exactLabel.append(sessionBox, document.createTextNode(isWebApproval(approval) ? ' 本会话允许该网址' : ' 本会话允许相同命令'));
            options.appendChild(exactLabel);
            if (commandFamily) {
                const familyLabel = document.createElement('label');
                familyBox = document.createElement('input');
                familyBox.type = 'checkbox';
                familyBox.dataset.aiCommandRemember = 'family';
                familyLabel.append(familyBox, document.createTextNode(' 本会话允许同类命令（' + commandFamily.signature + '）'));
                options.appendChild(familyLabel);
                if (hasProjectScope()) {
                    const projectLabel = document.createElement('label');
                    projectFamilyBox = document.createElement('input');
                    projectFamilyBox.type = 'checkbox';
                    projectFamilyBox.dataset.aiCommandRemember = 'projectFamily';
                    projectLabel.append(projectFamilyBox, document.createTextNode(' 本项目允许同类命令'));
                    options.appendChild(projectLabel);
                }
            }
            foot.appendChild(options);
        }
        const actions = document.createElement('div');
        actions.className = 'ai-approval-actions';
        const readRemember = () => {
            if (!isCommand) {
                return alwaysBox && alwaysBox.checked
                    ? 'always'
                    : (projectFileBox && projectFileBox.checked
                        ? 'project'
                        : (sessionBox && sessionBox.checked ? 'session' : ''));
            }
            if (approval.danger || approval.singleUse) return {};
            return {
                exact: !!(sessionBox && sessionBox.checked),
                family: !!(familyBox && familyBox.checked),
                projectFamily: !!(projectFamilyBox && projectFamilyBox.checked),
            };
        };
        // 删除卡的「彻底删除」勾选（extra.permanent → decideApproval → applyDelete 选绑定）
        const readPermanent = () => !!(permanentBox && permanentBox.checked);
        const deny = document.createElement('button');
        deny.type = 'button';
        deny.className = 'dlg-btn';
        deny.textContent = isRead ? '拒绝' : '放弃';
        deny.addEventListener('click', () => decideApproval(toolMessage, false, readRemember(), {permanent: readPermanent()}));
        const apply = document.createElement('button');
        apply.type = 'button';
        apply.className = 'dlg-btn primary';
        apply.textContent = isCommand ? '执行' : (isRead ? '允许' : (isDelete ? '删除' : '应用'));
        apply.addEventListener('click', () => decideApproval(toolMessage, true, readRemember(), {permanent: readPermanent()}));
        actions.append(deny, apply);
        foot.appendChild(actions);
        card.append(head, body, foot);
        el.takeover.appendChild(card);
    }

    // 隔离工作区动作审批（AI 主动 create / discard）：接管 composer 的简洁审批卡。
    // 与写/命令审批共用 pendingApprovals 通道；全档必弹（含完全权限）。用户手点的
    // 「隔离」开关仍走居中确认弹窗（那是用户自己发起的动作）。
    function renderWorktreeTakeover(entry: any) {
        const toolMessage = entry.toolMessage;
        const approval = entry.approval;
        const discard = approval.action === 'discard';
        const takeoverKey = 'approval:' + (toolMessage.toolCallId || '');
        el.takeover.dataset.takeoverKey = takeoverKey;
        if (getApprovalTakeoverKey() !== takeoverKey) {
            setApprovalTakeoverKey(takeoverKey);
            setApprovalTakeoverCollapsed(false);
        }
        el.takeover.textContent = '';
        const titleText = discard ? '丢弃隔离工作区' : '创建隔离工作区';
        if (getApprovalTakeoverCollapsed()) {
            const bar = document.createElement('button');
            bar.type = 'button';
            bar.className = 'ai-takeover-bar';
            const barIcon = document.createElement('span');
            barIcon.className = 'ai-takeover-icon';
            barIcon.innerHTML = iconSvg(discard ? 'trash' : 'folder', 14);
            const barText = document.createElement('span');
            barText.className = 'ai-takeover-bar-text';
            barText.textContent = '隔离工作区待审批 · ' + titleText + (approval.name ? ' ' + approval.name : '');
            const chev = document.createElement('span');
            chev.className = 'ai-takeover-collapse';
            chev.innerHTML = AI_CHEVRON_SVG;
            bar.append(barIcon, barText, chev);
            bar.addEventListener('click', () => {
                setApprovalTakeoverCollapsed(false);
                updateComposerTakeover(true);
            });
            el.takeover.appendChild(bar);
            return;
        }
        const card = document.createElement('div');
        card.className = 'ai-takeover-card ai-approval-takeover ai-worktree-takeover';
        const head = document.createElement('div');
        head.className = 'ai-takeover-head';
        const icon = document.createElement('span');
        icon.className = 'ai-takeover-icon';
        icon.innerHTML = iconSvg(discard ? 'trash' : 'folder', 14);
        const title = document.createElement('span');
        title.className = 'ai-takeover-title';
        title.textContent = titleText;
        const collapse = document.createElement('button');
        collapse.type = 'button';
        collapse.className = 'ai-takeover-collapse';
        collapse.innerHTML = AI_CHEVRON_SVG;
        collapse.setAttribute('aria-label', '收起隔离工作区审批卡');
        collapse.addEventListener('click', () => {
            setApprovalTakeoverCollapsed(true);
            updateComposerTakeover(true);
        });
        head.append(icon, title, collapse);

        const body = document.createElement('div');
        body.className = 'ai-takeover-body';
        // 结构化明细（对齐补丁卡清单的观感）：键值行 + 强调色提示条，替代纯文字墙
        const detail = document.createElement('div');
        detail.className = 'ai-worktree-detail';
        const addRow = (key: any, value: any, mono: any = true) => {
            const row = document.createElement('div');
            row.className = 'ai-worktree-row';
            const keyEl = document.createElement('span');
            keyEl.className = 'ai-worktree-key';
            keyEl.textContent = key;
            const valEl = document.createElement('span');
            valEl.className = 'ai-worktree-val' + (mono ? '' : ' plain');
            if (value instanceof Node) valEl.appendChild(value);
            else valEl.textContent = value;
            row.append(keyEl, valEl);
            detail.appendChild(row);
        };
        const addNote = (iconName: any, message: any, danger: any = false) => {
            const note = document.createElement('div');
            note.className = 'ai-worktree-note' + (danger ? ' danger' : '');
            const noteIcon = document.createElement('span');
            noteIcon.className = 'ai-worktree-note-icon';
            noteIcon.innerHTML = iconSvg(iconName, 12);
            const noteText = document.createElement('span');
            noteText.textContent = message;
            note.append(noteIcon, noteText);
            body.appendChild(note);
        };
        if (discard) {
            // 原因放第一行：用户先要知道「为什么收尾」，再看后果
            if (approval.reason) addRow('原因', approval.reason, false);
            addRow('位置', approval.relPath || approval.name || '');
            if (approval.provider === 'snapshot') addRow('方式', '目录快照');
            else addRow('分支', approval.branch || '隔离分支');
            if (approval.stat) addRow('改动', worktreeStatNode(approval.stat));
            addRow('影响', approval.provider === 'snapshot' ? '整体移入 .cadt/isolation-archive/' : 'worktree 与分支一并删除；未导出的改动会丢失');
            body.appendChild(detail);
            if (approval.provider === 'snapshot') addNote('info', '只归档，不删除副本；主目录文件不变。');
            else addNote('warn', '删除不可恢复；主根不受影响。', true);
        } else {
            // 原因放第一行：这是 AI 主动发起，用户最先要判断的是「该不该隔离」
            if (approval.reason) addRow('原因', approval.reason, false);
            // slug 由后端按「用途名-会话尾号」派生：这里按同一规则预测出真实路径给人看
            // （同名冲突时 Go 会顺延 -2/-3，实际名以工具结果为准）
            if (approval.provider === 'snapshot') {
                addRow('方式', '目录快照 · 无需 Git');
                addRow('位置', '.cadt/worktree/ 下的独立副本');
                addRow('内容', '当前普通文件；不含内部目录、常见敏感文件和依赖目录', false);
            } else if (approval.slug) {
                addRow('位置', worktreeRelPath(approval.slug) + '/');
                addRow('分支', 'cadt/wt/' + approval.slug);
            } else {
                addRow('去向', '主根 .cadt/worktree/ 下的独立检出副本', false);
            }
            if (approval.label) addRow('用途', approval.label, false);
            if (approval.carry) addRow('带入', '主根当前未提交改动 → 快照基准', false);
            body.appendChild(detail);
            addNote('info', '主目录文件不变；完成后由你审批回灌。拒绝不会自动切换到主目录执行任务。');
        }

        const foot = document.createElement('div');
        foot.className = 'ai-takeover-foot ai-approval-takeover-foot';
        const hint = document.createElement('span');
        hint.className = 'ai-takeover-hint';
        hint.textContent = '由 AI 发起 · 批准后才执行';
        const actions = document.createElement('div');
        actions.className = 'ai-approval-actions';
        const deny = document.createElement('button');
        deny.type = 'button';
        deny.className = 'dlg-btn';
        deny.textContent = discard ? '保留' : '取消';
        deny.addEventListener('click', () => decideApproval(toolMessage, false));
        const apply = document.createElement('button');
        apply.type = 'button';
        apply.className = 'dlg-btn ' + (discard ? 'danger' : 'primary');
        apply.textContent = discard ? '丢弃隔离区' : '创建隔离区';
        apply.addEventListener('click', () => decideApproval(toolMessage, true));
        actions.append(deny, apply);
        foot.append(hint, actions);
        card.append(head, body, foot);
        el.takeover.appendChild(card);
    }

    // 编排计划审批：复用 composer 接管卡，正文由 orchestration 域的编辑器挂载；
    // 折叠只影响显示，审批/提交状态仍在编辑器内，收起再展开不会丢失已填内容。
    function renderOrchestrationTakeover(entry: any) {
        const toolMessage = entry.toolMessage;
        const record = getOrchestrationApproval(toolMessage);
        const takeoverKey = 'approval:' + (toolMessage.toolCallId || '');
        el.takeover.dataset.takeoverKey = takeoverKey;
        el.takeover.textContent = '';
        if (orchestrationTakeoverKey !== takeoverKey) {
            orchestrationTakeoverKey = takeoverKey;
            orchestrationTakeoverCollapsed = false;
        }
        if (!record) {
            const card = document.createElement('div');
            card.className = 'ai-takeover-card ai-orchestration-takeover';
            const body = document.createElement('div');
            body.className = 'ai-takeover-body';
            body.textContent = '编排计划审批状态已丢失，请重新发起（orchestration_plan）。';
            card.appendChild(body);
            el.takeover.appendChild(card);
            return;
        }
        if (orchestrationTakeoverCollapsed) {
            const bar = document.createElement('button');
            bar.type = 'button';
            bar.className = 'ai-takeover-bar';
            const barIcon = document.createElement('span');
            barIcon.className = 'ai-takeover-icon';
            barIcon.innerHTML = iconSvg('branch', 14);
            const barText = document.createElement('span');
            barText.className = 'ai-takeover-bar-text';
            barText.textContent = (record.pendingText || '编排计划待批准') + (record.subtitle ? ' · ' + record.subtitle : '');
            const chev = document.createElement('span');
            chev.className = 'ai-takeover-collapse';
            chev.innerHTML = AI_CHEVRON_SVG;
            bar.append(barIcon, barText, chev);
            bar.addEventListener('click', () => {
                orchestrationTakeoverCollapsed = false;
                updateComposerTakeover(true);
            });
            el.takeover.appendChild(bar);
            return;
        }
        const card = document.createElement('div');
        card.className = 'ai-takeover-card ai-orchestration-takeover';
        const head = document.createElement('div');
        head.className = 'ai-takeover-head';
        const icon = document.createElement('span');
        icon.className = 'ai-takeover-icon';
        icon.innerHTML = iconSvg('branch', 14);
        const title = document.createElement('span');
        title.className = 'ai-takeover-title';
        title.textContent = record.title || '编排计划审批';
        const collapse = document.createElement('button');
        collapse.type = 'button';
        collapse.className = 'ai-takeover-collapse';
        collapse.innerHTML = AI_CHEVRON_SVG;
        collapse.setAttribute('aria-label', '收起编排计划审批卡');
        collapse.addEventListener('click', () => {
            orchestrationTakeoverCollapsed = true;
            updateComposerTakeover(true);
        });
        head.append(icon, title, collapse);
        const body = document.createElement('div');
        body.className = 'ai-takeover-body ai-orchestration-takeover-body';
        const foot = document.createElement('div');
        foot.className = 'ai-takeover-foot ai-orchestration-takeover-foot';
        record.mount(body, foot, {
            finish: (approved) => decideApproval(toolMessage, approved),
            // 与 submit_plan 的「继续规划」同义：不是拒绝，而是把计划退回给母会话修订。
            continue: () => {
                if (entry.approval) entry.approval.continue = true;
                decideApproval(toolMessage, false);
            },
        });
        card.append(head, body, foot);
        el.takeover.appendChild(card);
    }

    // 计划审批卡的可见性 = 「本会话空闲」+ 纯判定（判定本体在 ai-plan-approval.ts，
    // 依赖倒置 R1 抽出：回合执行器收尾也要用它，不该为此依赖整块接管域）。
    function planApprovalMessage(session: any) {
        if (!session || isSessionBusy(session.id)) return null;
        return pendingPlanOf(session);
    }

    // 计划审批卡临时收起状态（仅显示层，不影响审批）：换一条计划（key 变化）自动复位展开。
    // 与审批卡 / 提问卡同口径——收起后仍可从细条恢复，「执行计划 / 继续规划」不受影响。
    // 宿主不需要读写它，故存在本工厂闭包内（createAITakeover 只在面板初始化时创建一次）。
    let planTakeoverKey = '';
    let planTakeoverCollapsed = false;
    // 计划预授权清单的折叠与勾选状态：按 planApprovalKey 记忆，同一条计划重绘不丢勾选、不强制弹开折叠。
    let planGrantView: {key: string; scopeSig: string; expanded: boolean} | null = null;
    const planGrantChecked = new Map<string, boolean>();

    // ---- 系统接管（通用；系统发起、模型不可见） ----
    const systemCountdownTimers = new Map();

    function stopSystemCountdown(key: any) {
        const item = systemCountdownTimers.get(key);
        if (!item) return;
        clearInterval(item.timer);
        systemCountdownTimers.delete(key);
    }

    function systemRemainingText(entry: any) {
        const sec = systemTakeoverHost ? systemTakeoverHost.remainingSec(entry) : 0;
        return sec > 0 ? '剩余 ' + sec + ' 秒' : '';
    }

    function bindSystemCountdown(entry: any, node: any) {
        stopSystemCountdown(entry.key);
        if (!entry.deadline) return;
        const tick = () => {
            const live = systemTakeoverHost.get(entry.key);
            if (!live || node.isConnected === false && !node.parentElement) {
                stopSystemCountdown(entry.key);
                return;
            }
            node.textContent = systemRemainingText(live);
        };
        const timer = setInterval(tick, 1000);
        systemCountdownTimers.set(entry.key, {timer, node});
        tick();
    }

    // 通用外壳：标题 + 倒计时 + 说明 + 底部动作。body 只吃纯数据，专属渲染由调用方
    // 以 detail / meta 文本提供，避免系统接管模块反向依赖各业务 DOM。
    function renderSystemTakeover(entry: any) {
        const spec = entry.spec || {};
        const actions = Array.isArray(spec.actions) ? spec.actions : [];
        el.takeover.dataset.takeoverKey = 'system:' + entry.key;
        el.takeover.textContent = '';
        const card = document.createElement('div');
        card.className = 'ai-takeover-card ai-system-takeover';
        const head = document.createElement('div');
        head.className = 'ai-takeover-head';
        const icon = document.createElement('span');
        icon.className = 'ai-takeover-icon';
        icon.innerHTML = iconSvg('shield', 14);
        const title = document.createElement('span');
        title.className = 'ai-takeover-title';
        title.textContent = spec.title || '需要确认';
        head.append(icon, title);
        if (entry.deadline) {
            const countdown = document.createElement('span');
            countdown.className = 'ai-ask-countdown';
            bindSystemCountdown(entry, countdown);
            countdown.textContent = systemRemainingText(entry);
            head.appendChild(countdown);
        }
        const body = document.createElement('div');
        body.className = 'ai-takeover-body';
        const block = document.createElement('div');
        block.className = 'ai-ask-form-q single';
        if (spec.detail) {
            const q = document.createElement('div');
            q.className = 'ai-ask-question';
            q.textContent = spec.detail;
            block.appendChild(q);
        }
        if (spec.meta) {
            const meta = document.createElement('div');
            meta.className = 'ai-ask-detail';
            meta.textContent = spec.meta;
            block.appendChild(meta);
        }
        body.appendChild(block);
        const foot = document.createElement('div');
        foot.className = 'ai-takeover-foot';
        const hint = document.createElement('span');
        hint.className = 'ai-takeover-hint';
        hint.textContent = spec.hint || '';
        foot.appendChild(hint);
        for (const action of actions) {
            const button = document.createElement('button');
            button.type = 'button';
            // tone 显式声明色调：primary（主题蓝）/ danger（危险填充）；未给 tone 时沿用
            // default 作主按钮的旧语义。danger 独占，避免 primary + danger 两个类叠着抢样式。
            const toneClass = action.tone === 'danger'
                ? ' danger'
                : (action.tone === 'primary' || action.default ? ' primary' : '');
            button.className = 'dlg-btn' + toneClass;
            button.textContent = action.label || String(action.value);
            button.addEventListener('click', () => {
                systemTakeoverHost.settle(entry.key, action.value, 'user', undefined);
            });
            foot.appendChild(button);
        }
        card.append(head, body, foot);
        el.takeover.appendChild(card);
    }

    function renderPlanTakeover(session: any, plan: any) {
        const key = planApprovalKey(session, plan);
        el.takeover.dataset.takeoverKey = 'plan:' + key;
        el.takeover.textContent = '';
        if (planTakeoverKey !== key) {
            planTakeoverKey = key;
            planTakeoverCollapsed = false;
        }
        // 收起态：单行细条，保留「计划等待批准」的可见性与计划标题，点击恢复完整卡
        if (planTakeoverCollapsed) {
            const bar = document.createElement('button');
            bar.type = 'button';
            bar.className = 'ai-takeover-bar';
            const barIcon = document.createElement('span');
            barIcon.className = 'ai-plan-takeover-icon';
            barIcon.innerHTML = iconSvg('plan', 16);
            const barText = document.createElement('span');
            barText.className = 'ai-takeover-bar-text';
            const digest = planDigest(String(plan.markdown || '').trim());
            barText.textContent = '计划等待批准' + (digest.title ? ' · ' + digest.title : '');
            const chev = document.createElement('span');
            chev.className = 'ai-takeover-collapse';
            chev.innerHTML = AI_CHEVRON_SVG;
            bar.append(barIcon, barText, chev);
            bar.addEventListener('click', () => {
                planTakeoverCollapsed = false;
                updateComposerTakeover(true);
            });
            el.takeover.appendChild(bar);
            return;
        }
        const card = document.createElement('div');
        card.className = 'ai-takeover-card ai-plan-takeover';
        const head = document.createElement('div');
        head.className = 'ai-takeover-head';
        const icon = document.createElement('span');
        icon.className = 'ai-plan-takeover-icon';
        icon.innerHTML = iconSvg('plan', 16);
        const title = document.createElement('span');
        title.className = 'ai-takeover-title';
        title.textContent = '计划等待批准';
        const mode = document.createElement('span');
        mode.className = 'ai-takeover-mode';
        mode.textContent = '计划模式';
        head.append(icon, title, mode);
        // 临时收起：折叠整卡为细条，方便继续查看上方消息；审批本身不受影响
        const collapse = document.createElement('button');
        collapse.type = 'button';
        collapse.className = 'ai-takeover-collapse';
        collapse.innerHTML = AI_CHEVRON_SVG;
        collapse.setAttribute('aria-label', '收起计划审批卡');
        collapse.addEventListener('click', () => {
            planTakeoverCollapsed = true;
            updateComposerTakeover(true);
        });
        head.appendChild(collapse);
        const body = document.createElement('div');
        body.className = 'ai-takeover-body';
        const preview = document.createElement('div');
        preview.className = 'ai-plan-preview ai-md';
        // plan 是 session.activePlan（pending）；审批卡只在待批准状态出现，不需要「已落盘」分支
        const text = String(plan.markdown || '').trim();
        const digest = planDigest(text);
        // 未批准不落盘：预览只给截断片段——planPreviewSlice 只在行边界 + 围栏外切（结构化
        // 计划格式不伤），走共享渲染链（markdown-it → DOMPurify → hljs），原始 HTML 不执行。
        // 「查看完整计划」放预览区**外面**（固定可见，不跟着内容滚走），点击打开虚拟只读预览（不写盘）。
        const slice = planPreviewSlice(text, PLAN_PREVIEW_CHARS);
        // 关掉可视化卡片：审批卡预览没有挂载点（enhanceWidgets 只对消息正文与计划文档标签调用），
        // 围栏留下的占位会一直卡在「正在生成可视化…」。mermaid 改走普通占位再交 renderMermaidBlocks
        // 画静态 SVG，其余可视化围栏按普通高亮代码块显示。
        preview.innerHTML = ctx.ui.renderMarkdown(slice.text + (slice.truncated ? '\n\n…' : ''), {widgets: false});
        if (preview.querySelector('.md-mermaid') && typeof ctx.ui.renderMermaidBlocks === 'function') {
            // 忽略原因：渲染失败静默（writing-ui 内部已按块兜底，把该块标成 md-mermaid-error）
            Promise.resolve(ctx.ui.renderMermaidBlocks(preview)).catch(() => {});
        }
        const openFull = document.createElement('button');
        openFull.type = 'button';
        openFull.className = 'dlg-btn ai-plan-file-open';
        openFull.textContent = '查看完整计划';
        openFull.addEventListener('click', () => {
            if (openPlan) openPlan(session);
        });
        const openFullRow = document.createElement('div');
        openFullRow.className = 'ai-plan-file-row';
        const note = document.createElement('span');
        note.className = 'ai-plan-file-note';
        note.textContent = digest.lines + ' 行 · ' + digest.chars + ' 字 · 尚未保存成文件，批准后写入 .cadt/plan/';
        openFullRow.append(note, openFull);
        body.appendChild(preview);
        body.appendChild(openFullRow);
        // 批准时可一并授权的命令清单：AI 申报（submit_plan commands，权威、带 purpose）在前，
        // 正文扫描出的同类签名（collectCommandFamilies）兜底。危险命令只展示不预授权——
        // 执行期仍逐次单次确认（dangerous 短路在会话规则之前，安全不变式不动）。
        const grantItems = mergePlanGrantItems(plan.declaredCommands, collectCommandFamilies(text));
        const selectedGrants = new Map();
        if (grantItems.length && AI_WRITE_SCOPES.includes(currentScopeOf(session))) {
            // 勾选记忆只在同一条计划内有效：换计划必须恢复默认全选，避免旧计划取消项在新计划里静默漏授权。
            if (!planGrantView || planGrantView.key !== key) planGrantChecked.clear();
            const scopeSig = grantItems.map((item: any) => (item.dangerous ? 'D:' : '') +
                item.mode + ':' + (item.mode === 'family' ? item.signature : item.command)).join('|');
            const expanded = planGrantExpanded(planGrantView, {key, scopeSig, hasDanger: grantItems.some((item: any) => item.dangerous)});
            planGrantView = {key, scopeSig, expanded};
            const grant = document.createElement('div');
            grant.className = 'ai-plan-grant';
            // 默认折叠成单行标题：左箭头 + 标题，右侧实时「已选 N 项」，点击整行展开/收起
            const toggle = createMarkerButton({className: 'ai-plan-grant-toggle', accessibleName: '批准后本会话允许的命令'});
            toggle.setAttribute('aria-expanded', String(expanded));
            const grantChev = document.createElement('span');
            grantChev.className = 'ai-plan-grant-chevron';
            grantChev.innerHTML = iconSvg(expanded ? 'chevron-down' : 'chevron-right', 12);
            const grantTitle = document.createElement('span');
            grantTitle.className = 'ai-plan-grant-title';
            grantTitle.textContent = '批准后本会话允许的命令';
            const grantCount = document.createElement('span');
            grantCount.className = 'ai-plan-grant-count';
            const syncGrantCount = () => {
                grantCount.textContent = '已选 ' + selectedGrants.size + ' 项';
            };
            toggle.append(grantChev, grantTitle, grantCount);

            const grantBody = document.createElement('div');
            grantBody.className = 'ai-plan-grant-body';
            grantBody.hidden = !expanded;
            toggle.addEventListener('click', () => {
                const nextExpanded = grantBody.hidden;
                grantBody.hidden = !nextExpanded;
                toggle.setAttribute('aria-expanded', String(nextExpanded));
                grantChev.innerHTML = iconSvg(nextExpanded ? 'chevron-down' : 'chevron-right', 12);
                if (planGrantView && planGrantView.key === key) planGrantView = {...planGrantView, expanded: nextExpanded};
                positionOverlays();
            });

            let withheldCount = 0;
            for (const item of grantItems) {
                const grantable = !item.dangerous && (item.mode === 'family' || item.mode === 'exact');
                const shown = item.mode === 'family' ? item.signature : item.command;
                if (!grantable) withheldCount += 1;
                let label: HTMLElement;
                if (grantable) {
                    const grantKey = item.mode + ':' + shown;
                    const initiallyChecked = planGrantChecked.has(grantKey) ? !!planGrantChecked.get(grantKey) : true;
                    const cb = createCheckbox({
                        checked: initiallyChecked,
                        onChange: () => {
                            if (cb.control.checked) selectedGrants.set(grantKey, item);
                            else selectedGrants.delete(grantKey);
                            planGrantChecked.set(grantKey, cb.control.checked);
                            syncGrantCount();
                        },
                    });
                    const box = cb.control;
                    label = cb.element;
                    label.className = 'ai-plan-grant-item';
                    if (box.checked) selectedGrants.set(grantKey, item);
                    const code = document.createElement('code');
                    code.textContent = shown;
                    if (item.mode === 'exact') {
                        // 精确匹配存的是完整命令，可能超宽：CSS 截断 + tooltip 补全文。
                        code.classList.add('ai-plan-grant-cmd');
                        code.dataset.tip = item.command;
                    }
                    label.appendChild(code);
                } else {
                    label = document.createElement('label');
                    label.className = 'ai-plan-grant-item ai-plan-grant-item-off' +
                        (item.dangerous ? ' ai-plan-grant-item-danger' : '');
                    const code = document.createElement('code');
                    code.textContent = shown;
                    const why = document.createElement('span');
                    why.className = 'ai-plan-grant-why';
                    why.textContent = item.dangerous
                        ? (item.dangerLabel || '危险命令') + '，执行时仍需单次确认'
                        : (item.reason || '不做预授权');
                    label.append(code, why);
                }
                if (item.purpose) {
                    const purpose = document.createElement('span');
                    purpose.className = 'ai-plan-grant-purpose';
                    purpose.textContent = item.purpose;
                    label.appendChild(purpose);
                }
                grantBody.appendChild(label);
            }
            const grantHint = document.createElement('div');
            grantHint.className = 'ai-approval-more';
            grantHint.textContent = '只对同工作目录、不含管道 / 重定向 / 命令串联的简单命令生效。' +
                (withheldCount ? '灰项不预授权：危险命令执行时仍逐次确认。' : '');
            grantBody.appendChild(grantHint);
            syncGrantCount();
            grant.append(toggle, grantBody);
            body.appendChild(grant);
        }
        const foot = document.createElement('div');
        foot.className = 'ai-takeover-foot';
        const readOnly = currentScopeOf(session) === 'read';
        // 「在隔离区中执行」开关（默认关）：取代原先左下角的静态提示「批准后开始执行」。
        // 勾选后点「执行计划」会先建一个隔离 git worktree，再让 AI 在隔离区里执行——
        // 批准卡本身就是一次明确确认，创建隔离区不再弹第二次确认框。只读档不能隔离开发，禁用并说明原因。
        const wtRow = document.createElement('div');
        wtRow.className = 'ai-plan-worktree-row';
        const wtText = document.createElement('span');
        wtText.className = 'ai-plan-worktree-label';
        wtText.textContent = '在隔离区中执行';
        const wtSwitch = createSwitch({checked: false});
        // 说明文案挂在开关左侧的 ⓘ 上，不再让整个开关都变 tooltip 锚点（误触面积太大）。
        const wtInfo = document.createElement('span');
        wtInfo.className = 'ai-plan-worktree-info';
        wtInfo.innerHTML = iconSvg('info', 12);
        wtInfo.setAttribute('aria-label', '隔离区执行说明');
        wtInfo.dataset.tip = '开启后先创建一个隔离 git worktree，计划的所有改动只落在隔离区，完成后经补丁审阅回灌主根';
        wtInfo.dataset.tipDelay = '0';
        if (readOnly) {
            wtSwitch.control.disabled = true;
            wtRow.dataset.tip = '只读访问档不能隔离开发：先切换到「每次询问」或更高权限';
        }
        wtRow.append(wtText, wtInfo, wtSwitch.element);
        if (readOnly) {
            const permission = document.createElement('button');
            permission.type = 'button';
            permission.className = 'dlg-btn';
            permission.textContent = '切换到每次询问';
            permission.addEventListener('click', () => {
                setScope('edit', session);
                updateComposerTakeover(true);
                ctx.ui.renderMessageQueue();
            });
            foot.appendChild(permission);
        }
        const continueBtn = document.createElement('button');
        continueBtn.type = 'button';
        continueBtn.className = 'dlg-btn';
        continueBtn.textContent = '继续规划';
        continueBtn.addEventListener('click', () => {
            setDismissedPlanApproval(key);
            updateComposerTakeover(true);
            ctx.ui.renderMessageQueue();
            if (el.input) el.input.focus();
            flash('已按你的意见继续规划');
        });
        const accept = document.createElement('button');
        accept.type = 'button';
        accept.className = 'dlg-btn primary';
        accept.textContent = '执行计划';
        accept.addEventListener('click', () => acceptPlan(session, Array.from(selectedGrants.values()), {
            inWorktree: wtSwitch.control.checked,
        }));
        foot.append(wtRow, continueBtn, accept);
        card.append(head, body, foot);
        el.takeover.appendChild(card);
    }

    // takeoverHost / sessionOverride：内容区支线对话标签页的接管区（宿主不是面板）。
    // 面板调用保持无参，行为不变；外部宿主时不碰 composer 类名与浮层定位。
    function updateComposerTakeover(force?: any, sessionOverride?: any, takeoverHost?: any) {
        const host = takeoverHost || el.takeover;
        if (!host) return;
        if (!takeoverHost && !el.composer) return;
        const sessionId = sessionOverride ? sessionOverride.id : '';
        // 系统接管优先：守卫发生在流式思考中，与模型可见的 ask / 审批天然互斥。
        const systemEntry = currentSystemTakeoverEntry(sessionId);
        const ask = systemEntry ? null : currentPendingAskEntry(sessionId);
        const env = (systemEntry || ask) ? null : currentPendingEnvEntry(sessionId);
        const approvalEntry = (systemEntry || ask || env) ? null : currentPendingApprovalEntry(sessionId);
        const session = sessionOverride || currentSession();
        const plan = (systemEntry || ask || env || approvalEntry) ? null : planApprovalMessage(session);
        const planKey = plan ? planApprovalKey(session, plan) : '';
        // 非阻塞提问优先级最低：模型还在干活，审批 / 环境变量 / 计划卡任一在场都得先让路，
        // 结束后它自己回来（记录上的 open 标记不变）。
        const planActive = !!plan && getDismissedPlanApproval() !== planKey;
        const asyncAsk = (systemEntry || ask || env || approvalEntry || planActive) ? null
            : (typeof currentOpenAsyncAskEntry === 'function' ? currentOpenAsyncAskEntry(sessionId) : null);
        if (!systemEntry) {
            for (const [key, item] of systemCountdownTimers) {
                if (item.node.isConnected === false || host.contains?.(item.node)) stopSystemCountdown(key);
            }
        }
        let key = '';
        if (systemEntry) key = 'system:' + systemEntry.key;
        else if (ask) key = 'ask:' + askTakeoverKey(ask);
        else if (env) key = 'env:' + ((env.toolMessage && env.toolMessage.toolCallId) || '');
        else if (approvalEntry) key = 'approval:' + ((approvalEntry.toolMessage && approvalEntry.toolMessage.toolCallId) || '');
        else if (planActive) key = 'plan:' + planKey;
        else if (asyncAsk) key = 'ask-async:' + askTakeoverKey(asyncAsk);
        if (!force && key && host.dataset.takeoverKey === key) return;
        if (!key) {
            host.dataset.takeoverKey = '';
            host.classList.add('hidden');
            host.textContent = '';
            if (!takeoverHost && el.composer) el.composer.classList.remove('ai-takeover-active');
            if (!takeoverHost) positionOverlays();
            return;
        }
        host.dataset.takeoverKey = key;
        host.classList.remove('hidden');
        if (!takeoverHost && el.composer) el.composer.classList.add('ai-takeover-active');
        // 三个渲染函数都写 el.takeover：外部宿主时临时换引用，try/finally 复位
        const prevTakeover = el.takeover;
        if (takeoverHost) el.takeover = host;
        try {
            if (systemEntry) renderSystemTakeover(systemEntry);
            else if (ask) renderAskTakeover(ask);
            else if (env) renderEnvAskTakeover(env);
            else if (approvalEntry) renderApprovalTakeover(approvalEntry);
            else if (planActive) renderPlanTakeover(session, plan);
            else if (asyncAsk) renderAskTakeover(asyncAsk);
        } finally {
            if (takeoverHost) el.takeover = prevTakeover;
        }
        if (takeoverHost) return;
        positionOverlays();
        if (getStickBottom()) scrollToBottom(false);
    }
    return {
        requestPatchApproval,
        planApprovalMessage,
        planApprovalKey,
        renderPatchTakeover,
        renderPatchApprovalBody,
        renderApprovalTakeover,
        renderAskTakeover,
        renderPlanTakeover,
        updateComposerTakeover,
    };
}
