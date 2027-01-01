// ai-compact-flow.ts：上下文压缩的生命周期编排（S7 自 ai-panel.js 闭包迁出）。
//
// 迁出的是「发起 → 等写盘 → 拿租约 / 重读 → 发请求 → 收尾结算」这条链，不是压缩内核：
//   - 内核（cutoff / summary / messages 裁剪 / 转录组装）在 ai/chat/ai-compact.ts；
//   - 独占槽（全局单例，一次只允许一个压缩）在 ai/session/ai-compact-run.ts；
//   - 准备世代的令牌与取消表在 ai/session/ai-session-inflight.ts。
// 本模块把它们串起来，并持有「按会话的压缩准备闸」——原闭包里的 compactStartingSessionId。
//
// 三条约定（都是搬之前就写在注释里的硬约束，搬完继续有效）：
//   ① 生命周期只有一个出口 settleCompact：成功 / 空摘要 / ai-error / reject / 同步异常 / 取消
//      必须全走到它，否则租约不释放，其他窗口永久 session-busy。
//   ② 本模块只写自己的 startingSessionId，不写宿主状态；宿主读它走
//      compactPreparationSessionId() / compactStartingOf()。
//   ③ deps 全部按箭头透传接线：宿主不少依赖（flushMessageQueue / flushAgentNotices /
//      updateComposerTakeover）在原文件 16k 行之后才初始化，构造期做值快照会撞 TDZ。
import {createLogger} from '../../core/logger.ts';
import {createCompactSelection} from './ai-compact-selection.ts';
import {createCompactCooldown, createCompactWatchdog} from './ai-compact-timing.ts';
import {setCompactIntent} from './ai-compact-intent.ts';
import {compactToolBoundary, hasCompactHistory} from '../chat/ai-compact-plan.ts';
import {compactLimitsFor, createCompactQuota, meetsCompactGain, roundRetainBudget} from '../chat/ai-compact-budget.ts';
import {compactRetainBudget, applyCompactToSession} from '../chat/ai-compact.ts';
import {compactSummaryFloor,prepareCheckpoint,saveCheckpointArchive,invalidSummary,raisedSummaryMaxTokens,finishCheckpoint,releasesContext,SUMMARY_TRUNCATED} from '../chat/ai-compact-checkpoint.ts';
import {compactRun as compactSlot, setCompactRun} from './ai-compact-run.ts';
import {AI_COMPACT_SYSTEM_PROMPT, aiTextOf} from '../core/ai-constants.ts';
import {outputReserveOf, resolveSessionModelRef, sessionContextWindow} from './ai-session-model-ref.ts';

import {trackAuxRequest} from '../usage/ai-aux-usage.ts';

// 压缩对 UI 的影响（R6）：压缩是后台动作，用户能感知的只有「转圈 / 消息区重建 / 计数」三件事。
// 与 turn 的两个事件表独立——这里的 streaming-ui 带 on 参数（压缩起止各一次）。
export type CompactUiEvent =
    | {type: 'messages-dirty'; sessionId:string; keepScroll?: boolean}
    | {type: 'streaming-ui'; sessionId:string; on: boolean}
    | {type: 'send-state-dirty'; sessionId:string}
    | {type: 'context-count-dirty'; sessionId:string}
    | {type: 'composer-takeover-dirty'; sessionId:string};
import {compactPreparationAborts, isCompactPreparationCurrent, isSessionReloading, nextCompactPreparationSeq} from './ai-session-inflight.ts';
import {nextCompactId} from '../core/ai-seq.ts';
import {sendChatWithPrivacy} from '../security/ai-privacy-gateway.ts';
import {helperErrorReporter, type HelperErrorNotify} from '../notify/ai-helper-error.ts';

// 准备闸的按会话读法在宿主有 15 处调用点（忙判定、会话列表登记、发送门禁），所以除了
// 整体 getter 还给一个按会话的判定——语义与登记时的 `compactStartingSessionId === id` 一致。

// 槽位读取统一走 any 包装：原代码是「判空后立刻再取一次」的写法（`compactRun() && compactRun().id`），
// 直接拿到 `CompactRun | null` 会让每条这样的判断都变成 TS 报错，而改成局部快照会改变语义
//（槽可能在两次读之间被清掉）。这里只是把类型放宽，读的仍是同一个槽。
const compactRun = (): any => compactSlot();

// 压缩准备闸：目标会话的 id（'' = 没有准备中的压缩）。原先是 ai-panel.js 闭包里的
// compactStartingSessionId，S7 随生命周期一起迁出。
//
// 放在模块作用域而不是工厂内部：宿主的「会话忙不忙」探针在 createAIPanel 很靠前的位置
// （约 976 行）就持有这个读函数，放进工厂会让那些读取点在构造期撞 TDZ。单例假设与
// ai-session-list-state.ts 相同——一个 JS 上下文只有一个面板。
let startingSessionId = '';

// ===== 压缩准备状态（compactPreparationSessionId / compactStartingOf / cancel / isCurrent / clear） =====
/** 正有会话在准备压缩时返回它的 id（宿主忙判定 / 会话列表登记用）。 */
export function compactPreparationSessionId(): string {
    return startingSessionId;
}

/** 该会话是否卡在「压缩准备」阶段（oneShot 还没挂上）。 */
export function compactStartingOf(sessionId: any): boolean {
    return !!sessionId && sessionId === startingSessionId;
}

// —— 同域端口（R6）：压缩是后台动作，借的都是「租约 / 落盘 / 通知 / 队列」这几件事 ——
export type CompactLeasePort = {
    releaseNow: (sessionId: any) => any;
    releaseTurn: (sessionId: any, onReleased?: any) => any;

    ownerLabel: () => string;
};

export type CompactStorePort = {
    ready: () => boolean;
    whenIdle: (sessionId: any) => Promise<any>;
    persist: (session: any) => Promise<any>;
    sameLogStat: (known: any, next: any) => boolean;
    reload: (session: any) => Promise<any>;
    commit: (session: any, count: number | any[], summary: any, valid: () => boolean, publish: () => void) => Promise<unknown>;

};

export type CompactNoticesPort = {
    notifyFailure?: HelperErrorNotify;
    visible:(id:string)=>boolean;
    note: (id:string,text: string, isError?: boolean, ttlMs?: number, kind?: string, retry?: () => boolean) => any;
    retry: (sessionId: string, instruction: string) => boolean;
    clearNoteKind: (kind: string,id:string) => void;
    flash: (text: string, isError?: boolean) => any;
    desktop: (opts: any) => any;
};

export type CompactQueuePort = {
    waiting?: (id: string) => boolean;
    paused?: (id: string) => boolean;
    flush: (sessionId: any) => any;
    notices: (sessionId: any) => any;
    allNotices: (opts: any) => any;
};

export type CompactPersistPort = {
    sessions: () => any;
    logSave: (session: any) => any;
    archived: (session: any, moved: any) => any;
};

export type CompactSessionsPort = {
    wakePending?: () => void;
    current: () => any;
    byId: (id: any) => any;
};

export type CompactStreamsPort = {
    get: (sessionId: any) => any;
};

export type CompactRequestCfgPort = {
    forProfile: (profile: any, entry: any) => any;
    currentTokens: (session: any) => any;
    measure?: (session: any) => number;
    /** 辅助任务模型（设置 → AI → 辅助任务模型）目标；null / 缺省 = 用会话模型。 */
    helperTarget?: () => any;
};

export type AICompactFlowDeps = {
    getConfig: () => any;
    backend: any;
    ui: {notify: (event: CompactUiEvent) => void};  // D UI 出口（5 个渲染回调收成一个）
    lease: CompactLeasePort;
    store: CompactStorePort;
    notices: CompactNoticesPort;
    queue: CompactQueuePort;
    persist: CompactPersistPort;
    sessions: CompactSessionsPort;
    streams: CompactStreamsPort;
    requestCfg: CompactRequestCfgPort;

    notifySideChatHosts: (sessionId: any) => any;
    isOpen: () => any;
};

// ===== 压缩流程工厂（createAICompactFlow：准备结算 / 恢复通知） =====
function selectCandidate(allowMinimalTail: boolean, retain: number, plan: (keep: number, cap: number) => ReturnType<typeof prepareCheckpoint>,
    projection: {byRounds?: boolean; accept: (cut: number) => boolean; verify: (summary: any, cut: number) => boolean; after?: number}, target: number) {
    let best: ReturnType<typeof prepareCheckpoint>['ready'] = null;
    let lowest = Infinity;
    const seen = new Set<number>();
    let error = '';
    for (const ratio of allowMinimalTail ? [1, .5, .15, 0] : [1, .5, .15]) {
        const keep = Math.max(1, Math.floor(retain * ratio));
        const result = plan(keep, Infinity);
        if (!result.ready) {
            error ||= result.error;
            continue;
        }
        const cut = result.ready.plan.cutoff;
        if (seen.has(cut)) continue;
        seen.add(cut);
        if (!projection.accept(cut)) continue;
        if (ratio === 0 && !projection.byRounds && !releasesContext(result.ready, finishCheckpoint(result.ready, '摘要', {}))) continue;
        // 超长归档先试中间档，避免压到比验收下限还小。软预算不限制截断后的纠正请求。
        const minimum = compactSummaryFloor(result.ready.plan.archivedTokens);
        const steps = minimum > 1 ? [4096, 2048, Math.ceil(minimum / .75)] : [512];
        for (const cap of [result.ready.maxTokens, ...steps.filter(n => n < result.ready.maxTokens)]) {
            const p = cap === result.ready.maxTokens ? result.ready : plan(keep, cap).ready;
            if (!p) continue;
            p.maxTokensCap = result.ready.maxTokensCap;
            const proposal = finishCheckpoint(p, '摘'.repeat(p.maxTokens), {});
            if (proposal.continuity?.unsafe) {
                error='未决操作过多，无法安全保留核对信息，原记录未变更。';
                continue;
            }
            if (projection.verify(proposal, cut)) {
                const after = projection.after || 0;
                if (target <= 0 || after <= target) return {ready: p, error: ''};
                if (after < lowest) {
                    best = p;
                    lowest = after;
                }
            }
        }
    }
    if (best && projection.accept(best.plan.cutoff)) return {ready: best, error: ''};
    return {ready: null, error: seen.size ? '保留工具组、附件、计划和摘要后无法安全压缩，未调用模型。' : error};
}

export function createAICompactFlow(deps: AICompactFlowDeps) {
    const reserve = createCompactQuota();
    const cooldown = createCompactCooldown();
    const log = createLogger('ai.compact');
    const lastAutoSkip = new WeakMap<object, string>();

    // 切换会话时选中项和正文可能暂时不同步。异步回调落笔前同时核对两者。
    function notifyCompact(sessionId: string, text: string, isError = false, ttlMs?: number, retryFocus?: string): void {
        if (!sessionId || !deps.notices.visible(sessionId)) {
            if (isError) log.warn('后台压缩失败', text);
            return;
        }
        if (retryFocus === undefined) {
            // 短提示共用一个位置，不能挤占流式正文，也不能覆盖带重试按钮的超时提示。
            return deps.notices.note(sessionId,text, isError, ttlMs, ttlMs ? 'compact-info' : undefined);
        }
        deps.notices.note(sessionId,text, false, undefined, 'compact-timeout', () => {
            const target = deps.sessions.byId(sessionId);
            if (!target || !deps.notices.visible(sessionId) || compactRun() || compactPreparationSessionId() ||
                target.pendingCompact || target.archivedAt) return false;
            return deps.notices.retry(sessionId, retryFocus);
        });
    }
    const pausedPreparations = new Set<number>();
    function cancelCompactPreparation(sessionId: any): boolean {
        if (startingSessionId !== sessionId) return false;
        startingSessionId = '';
        nextCompactPreparationSeq();
        const abort = compactPreparationAborts().get(sessionId);
        compactPreparationAborts().delete(sessionId);
        if (abort) abort();
        else settleCompactPreparation(sessionId);
        return true;
    }

    function isCurrentCompactPreparation(sessionId: any, token: any): boolean {
        return startingSessionId === sessionId && isCompactPreparationCurrent(token);
    }

    // 起止时同步正文状态行，字符进度由定时器刷新。绘制失败不能打断租约释放。
    function refreshCompactBar(sessionId: string): void {
        try {
            if (deps.notices.visible(sessionId)) {
                deps.ui.notify({sessionId:sessionId,type: 'messages-dirty', keepScroll: true});
            }
            deps.notifySideChatHosts(sessionId);
        } catch (error) {
            log.warn('压缩状态行刷新失败', error);
        }
    }

    // 压缩生命周期收口：成功 / 空摘要 / ai-error / reject / 同步异常 / 取消都必须走到这里。
    // clearCompactRuntime 只清运行态；租约释放与信箱恢复由 settleCompact 统一完成。
    function clearCompactRuntime(current: any): void {
        if (!current) return;
        if (compactRun() && compactRun().id === current.id) setCompactRun(null);
        if (startingSessionId === current.sessionId) startingSessionId = '';
        deps.ui.notify({sessionId:current.sessionId,type: 'streaming-ui', on: !!deps.streams.get(current.sessionId)});
        refreshCompactBar(current.sessionId);
        deps.ui.notify({sessionId:current.sessionId,type: 'send-state-dirty'});
    }

    function resumeAgentNoticesAfterCompact(sessionId: any): void {
        // 其他会话没有压缩租约，可立即恢复；压缩目标若仍在释放租约，由信箱状态机重试。
        deps.queue.allNotices({excludeId: sessionId});
        deps.queue.notices(sessionId);
    }

    function settleCompact(current: any, options?: any): void {
        if (!current || current.committing || current.settled) return;
        current.settled = true;
        const stream = current.boundary?.stream;
        const before = current.trigger?.estimate || 0;
        const after = current.projection?.after || 0;
        const result = {
            status: current.published ? 'committed' : current.outcome || 'failed',
            sessionId: current.sessionId, attempt: current.id, turn: stream?.baseRound, step: stream?.roundNo,
            checkpointId: current.checkpointId, stage: current.stage, causes: current.trigger?.causes,
            window: current.trigger?.windowSize, limits: current.limits, before, after,
            cut: current.planned?.plan.cutoff, archived: current.published ? current.planned.plan.cutoff : 0,
            released: current.published ? before - after : 0, elapsedMs: Date.now() - current.startedAt,
            requests: current.attempts, auxiliaryTokens: current.auxiliaryTokens,
            continuity: current.continuityStats,
            timeoutReason: current.timeoutReason, generatedChars: current.buffer?.length || 0,
        };
        current.result = result;
        if (stream) stream.compactResult = result;
        log.debug('作业结算', result);
        current.quota?.settle(!!current.completed);
        current.watchdog?.stop();
        if (current.stage === 'timeout') cooldown.timeout(current.sessionId);
        else if (current.completed) cooldown.success(current.sessionId);
        const opts = options || {};
        if (!opts.alreadyCleared) clearCompactRuntime(current);
        if (current.boundary) {
            if (deps.sessions.wakePending) queueMicrotask(deps.sessions.wakePending);
            current.boundary.done(!!current.completed);
            return;
        }
        // 其他会话没有压缩租约，可立即恢复；压缩目标必须等租约真正释放后再冲队列与信箱，
        // 否则排队消息连续撞两次旧租约后可能永久留在队列。
        deps.queue.allNotices({excludeId: current.sessionId});
        const resumeTarget = () => {
            if (deps.sessions.wakePending) deps.sessions.wakePending();
            if (current.completed && current.onReleased) {
                current.onReleased();
                return;
            }
            if (current.stage === 'commit' || current.stayPaused || deps.queue.paused?.(current.sessionId) ||
                compactRun()?.sessionId === current.sessionId || compactStartingOf(current.sessionId)) return;
            const queued = deps.queue.waiting?.(current.sessionId);
            deps.queue.flush(current.sessionId);
            if (!queued) deps.queue.notices(current.sessionId);
        };
        if (!opts.deferRelease && current.leaseHeld) {
            current.leaseHeld = false;
            deps.lease.releaseTurn(current.sessionId, resumeTarget);
        } else {
            resumeTarget();
        }
    }

    // oneShot 尚未挂上时的准备阶段失败：没有租约可释放，但仍必须解除按会话阻塞并恢复信箱。
    function settleCompactPreparation(sessionId: any, token?: any): void {
        // 旧准备流程的迟到收尾不能清掉同会话新一轮准备；已取消（无 active id）则仍需恢复队列。
        const paused = token != null && pausedPreparations.delete(token);
        if (token != null && startingSessionId === sessionId && !isCurrentCompactPreparation(sessionId, token)) return;
        if (startingSessionId === sessionId) {
            startingSessionId = '';
            nextCompactPreparationSeq();
        }
        compactPreparationAborts().delete(sessionId);
        if (deps.sessions.wakePending) queueMicrotask(deps.sessions.wakePending);
        if (paused || deps.queue.paused?.(sessionId)) return;
        const queued = deps.queue.waiting?.(sessionId);
        deps.queue.flush(sessionId);
        if (!queued) resumeAgentNoticesAfterCompact(sessionId);
    }

// ===== 压缩启动与收尾（startCompact / finishCompact / cancelOneShot） =====
    // options.auto = true：自动压缩。进度只由所属会话的状态行显示。
    function startCompact(options?: any): boolean {
        const startedAt = Date.now();
        const auto = !!(options && options.auto);
        const session = (options && options.session) || deps.sessions.current();
        const notify = (text: string, isError = false) => {
            // 仅保留支线标签页主动发起 /compact 时要求的即时反馈。
            if (!auto && options?.flashNotify) deps.notices.flash(text, isError);
            else notifyCompact(session?.id, text, isError, isError ? undefined : 4000);
        };
        // 生成门禁按「目标会话」判断：别的会话在生成不拦本会话压缩（每会话一条独立流、
        // 租约按 sessionId 隔离）。oneShot 是全局单例，压缩任务本身只能一个，保持全局拦。
        const boundary = options?.boundary;
        const skip = (reason: string) => {
            // 同一工具回合仍逐次预检，附件补齐或历史增长后可立即压缩。只合并连续相同的诊断。
            if (auto && boundary?.stream && !options.force) {
                if (lastAutoSkip.get(boundary.stream) === reason) return false;
                lastAutoSkip.set(boundary.stream, reason);
            }
            log.debug('跳过压缩', {sessionId: session?.id, roundId: boundary?.stream?.roundId, reason, auto,
                liveAgents: session?.messages?.filter((m: any) => m.agent?.state === 'running').length});
            return false;
        };
        if (boundary && (!session || !boundary.valid() || deps.streams.get(session.id) !== boundary.stream)) return skip('轮次已变化');
        if (session && !boundary && deps.streams.get(session.id)) {
            if (!auto) notify('请先停止当前生成，再压缩上下文。', true);
            return skip('会话生成中');
        }
        if (compactRun()) {
            if (!auto) notify('已有压缩任务在进行中。', true);
            return skip('已有压缩任务');
        }
        const profile = resolveSessionModelRef(session, deps.getConfig()).profile;
        if (!session || !profile) {
            if (!auto) notify('请先配置 AI 并创建会话。', true);
            return skip('缺少会话或模型配置');
        }
        // 不占准备闸、租约或请求额度。强制超窗路径收到 false 后由运行器安全暂停。
        if (auto && cooldown.blocked(session.id)) return skip('超时冷却中');
        if (isSessionReloading(session.id)) {
            if (!auto) notify('正在读取会话变更，稍后再压缩。', true);
            return skip('会话重载中');
        }
        if (session.archivedAt) {
            if (!auto) notify('该会话已归档，请先取消归档再压缩。', true);
            return skip('会话已归档');
        }
        if (!auto && session.scope === 'read') {
            notify('read 档不能压缩本会话历史。', true);
            return false;
        }
        if (!hasCompactHistory(session)) {
            if (!auto) notify('消息太少，无需压缩。');
            return skip('历史消息不足');
        }
        if (!deps.backend.AISendChat) {
            notify('当前版本不支持压缩。', true);
            return false;
        }
        const id = nextCompactId(session);
        // Codex 风格压缩焦点指令：/compact 保住补丁库方案 —— 摘要器按指令决定取舍
        const instruction = aiTextOf(options && options.instruction).slice(0, 500);
        // 记下触发快照：压缩会砍掉几十上百条消息，事后必须能回答「凭什么压的」。
        const triggerWindow = boundary?.stream?.compactWindow ?? sessionContextWindow(session, deps.getConfig());
        const limits = boundary?.stream?.compactLimits || compactLimitsFor(session, deps.getConfig(), triggerWindow);
        const triggerThreshold = limits.soft / triggerWindow;
        const scope = session.scope;
        const targetKey = () => {
            const config = deps.getConfig();
            const {profile, entry} = resolveSessionModelRef(session, config);
            return JSON.stringify([profile?.id, entry?.id, entry?.model, entry?.outputWindow,
                sessionContextWindow(session, config), session.workspace, session.planMode]);
        };
        const plannedFor = targetKey();
        const validJob = () => session.scope === scope && !session.archivedAt && targetKey() === plannedFor &&
            (!options?.validate || options.validate()) && (!boundary || boundary.valid());
        const triggerEstimate = boundary?.before ?? (deps.requestCfg.measure ? 0 : deps.requestCfg.currentTokens(session).tokens);
        const triggerEntry = resolveSessionModelRef(session, deps.getConfig()).entry;
        // 辅助任务模型（设置 → AI → 辅助任务模型）：摘要请求改用它；未设 / 失效时用会话模型。
        // 保留预算仍按会话模型算——压缩后的上下文要装回主对话，不能按辅助模型的窗口裁。
        const helperTarget = typeof deps.requestCfg.helperTarget === 'function' ? deps.requestCfg.helperTarget() : null;
        const useHelper = !!(helperTarget && helperTarget.account && helperTarget.entry);
        const summaryAccount = useHelper ? helperTarget.account : profile;
        const summaryEntry = useHelper ? helperTarget.entry : triggerEntry;
        // 摘要请求自己的窗口：辅助模型条目声明了上下文窗口就按它算截断预算，
        // 否则沿用会话窗口。弱模型窗口更小的话，不按它会直接超窗让压缩死在自己身上。
        const summaryWindow = useHelper && Number(helperTarget.entry.contextWindow) > 0
            ? Number(helperTarget.entry.contextWindow) : triggerWindow;
        // 超窗兜底（对齐 codex 的 token-budget 思路）：摘要请求本身发不出去，压缩这条路就死在
        // 自己身上。所以不再一律拒绝——把喂给摘要器的转录按窗口比例截断，保证它一定发得出去。
        // 截断只影响「摘要能看到多少」，归档原文与保留下来的消息都不动，用户可在归档里翻全文。
        if (startingSessionId) {
            if (!auto) notify('正在准备压缩…', true);
            return false;
        }
        const preparationToken = nextCompactPreparationSeq();
        startingSessionId = session.id;
        if (options?.stayPaused) pausedPreparations.add(preparationToken);
        let preparationLeaseHeld = false;
        const releasePreparationLease = () => {
            if (!preparationLeaseHeld) return Promise.resolve(true);
            preparationLeaseHeld = false;
            return deps.lease.releaseNow(session.id);
        };
        const abortPreparation = () => {
            if (boundary) {
                startingSessionId = '';
                compactPreparationAborts().delete(session.id);
                boundary.done(false);
                return Promise.resolve();
            }
            return releasePreparationLease().then(() => {
                settleCompactPreparation(session.id, preparationToken);
            });
        };
        compactPreparationAborts().set(session.id, abortPreparation);
        const begin = () => {
            if (!isCurrentCompactPreparation(session.id, preparationToken)) {
                abortPreparation();
                return;
            }
            if (deps.sessions.byId(session.id) !== session) {
                abortPreparation();
                return;
            }
            const cfg = deps.requestCfg.forProfile(summaryAccount, summaryEntry);
            const normalBudget = compactRetainBudget(triggerWindow, outputReserveOf(session, deps.getConfig()));
            const measure = deps.requestCfg.measure;
            const selection = createCompactSelection(session);
            if (!selection || (!boundary && compactToolBoundary(session.messages) < 0)) {
                const reason = '工具组未配对或操作尚未确认结束，已保留原记录。';
                skip(reason);
                if (!auto) notify(reason);
                abortPreparation();
                return;
            }
            const {source, end, retained} = selection;
            const retainBudget = boundary?.byRounds ? roundRetainBudget(source.messages, normalBudget) : normalBudget;
            const projected = (cut: number) => options?.pinnedAt
                ? [...options.pinnedAt(end(cut)), ...retained(cut)] : retained(cut);
            // 被发送门禁拦下的输入只预留体积，不把草稿、排队消息或附件交给摘要模型。
            const reserveInput = boundary ? 0 : Math.max(0, Number(options?.pendingTokens) || 0);
            const before = boundary?.before ?? (measure ? measure({...session, messages: projected(0)}) + reserveInput : triggerEstimate);
            const projection = {
                byRounds: boundary?.byRounds,
                accept: (cut: number) => boundary ? boundary.accept(end(cut)) : !source.messages.slice(0, cut).some((m: any) =>
                    m.status === 'running' || m.status === 'streaming' || m.agent?.state === 'running'),
                after: 0,
                verify(summary: any, cut: number) {
                    if (boundary) {
                        const ok = boundary.verify(summary, end(cut), retained(cut));
                        this.after = boundary.after;
                        return ok;
                    }
                    if (!measure) return true;
                    const after = measure({...session, summary, messages: projected(cut)}) + reserveInput;
                    this.after = after;
                    return meetsCompactGain(before, after, triggerWindow, limits.hard, auto && !options?.overBudget);
                },
            };
            const allowMinimalTail = boundary?.byRounds || !auto || before >= limits.hard || !!options?.overBudget || !!options?.force;
            const result = selectCandidate(allowMinimalTail, retainBudget, (keep, cap) =>
                prepareCheckpoint(source, keep, summaryWindow, Number(summaryEntry?.outputWindow),
                    AI_COMPACT_SYSTEM_PROMPT, instruction, Math.min(Number(cfg.maxTokens) || Infinity, cap)), projection, limits.target);
            if (!result.ready) {
                const reason = boundary?.rejection || result.error;
                skip(reason);
                abortPreparation();
                // 自动预检跳过只记诊断。超限暂停由运行器显示，主动压缩仍反馈原因。
                if (!auto) notify(reason);
                return;
            }
            const planned = result.ready;
            selection.bind(planned);
            if (limits.hard <= 0) {
                abortPreparation();
                notify('最大输出预留超过可用窗口，请先调整模型设置。');
                return;
            }
            if (!validJob()) {
                skip('准备期间会话或模型已变化');
                abortPreparation();
                return;
            }
            const paid = auto || options?.byAI || options?.force;
            const quota = paid ? reserve(session.id) : null;
            if (paid && !quota) {
                skip('自动压缩额度已用尽');
                abortPreparation();
                if (!auto) notify('该会话一分钟内已尝试两次压缩，已暂停自动请求。');
                return;
            }
            if (boundary?.stream) lastAutoSkip.delete(boundary.stream);
            // 租约所有权转交 oneShot；后续失败由 settleCompact 统一释放。
            preparationLeaseHeld = false;
            pausedPreparations.delete(preparationToken);
            compactPreparationAborts().delete(session.id);
            startingSessionId = '';
            setCompactRun({
                id, kind: 'compact', sessionId: session.id, buffer: '', startedAt, auto, limits, attempts: [], auxiliaryTokens: 0, stage: 'generate',
                quota, projection, selection, validJob, onPublish: options?.onPublish, onReleased: options?.onReleased, stayPaused: !!options?.stayPaused, boundary, leaseHeld: !boundary, planned, retainBudget, retried:false, accepted:options?.onAccepted,
                reportError: helperErrorReporter(deps.notices.notifyFailure, 'summary', session.id, helperTarget),
                trigger: {
                    // byAI：模型自己请求的压缩（compact_session），与 auto / manual 区分开留痕
                    kind: (options && options.byAI) ? 'ai' : (auto ? 'auto' : 'manual'),
                    causes: [...new Set([...(options?.intent?.causes || []), options?.byAI ? 'ai' : auto ? 'auto' : 'manual',
                        ...(boundary?.byRounds ? ['round-limit'] : []), ...(options?.force ? ['overflow'] : []), ...(deps.getConfig().autoCompact && before >= limits.soft ? ['threshold'] : [])])],
                    intentId: options?.intent?.intentId, version: options?.intent?.version,
                    force: !!(options && options.force),
                    windowSize: triggerWindow,
                    threshold: triggerThreshold,
                    estimate: before,
                    profileName: profile.name || '',
                    model: triggerEntry && triggerEntry.model ? triggerEntry.model : '',
                    instruction: instruction || '',
                },
            });
            try {
            deps.ui.notify({sessionId:session.id,type: 'streaming-ui', on: true});
            refreshCompactBar(session.id);
            deps.ui.notify({sessionId:session.id,type: 'send-state-dirty'});
            const job = compactRun();
            deps.notices.clearNoteKind('compact-timeout',session.id);
            job.watchdog = createCompactWatchdog(reason => {
                if (compactRun() !== job || job.committing) return;
                job.timeoutReason = reason;
                job.stage = 'timeout';
                cancelOneShot();
            });
            const requestConfig = {...cfg,maxTokens:planned.maxTokens};
            if (planned.transcript.truncated) notify('归档段较长：摘要输入已截断，当前用户原话优先保留。');
            const send = (reason='', truncated=false) => {
                if (!job.watchdog.begin()) return;
                job.stage = reason ? 'correct' : 'generate';
                const attemptId=job.id;
                job.attempts.push(attemptId);
                const tail = reason ? '\n请重新完整生成摘要：'+reason : '';
                // 被输出上限截断：对同一份输入放大一次上限再试（仍受配置/模型输出窗口/窗口余量约束）。
                if (truncated) requestConfig.maxTokens = raisedSummaryMaxTokens(planned, tail);
                job.usedMaxTokens = requestConfig.maxTokens;
                const base = truncated && reason
                    ? planned.messages[1].content.replace(/本次摘要上限约 \d+ tokens/, '本次摘要上限约 ' + requestConfig.maxTokens + ' tokens')
                    : (planned.messages[1] && planned.messages[1].content) || '';
                const messages=reason ? [...planned.messages.slice(0,1),{...planned.messages[1],
                    content:base+tail}] : planned.messages;
                const failure=(e:unknown)=>{
                    if(compactRun()!==job || job.id!==attemptId)return;
                    failCompact(attemptId, e instanceof Error ? e.message : String(e));
                };
                trackAuxRequest({
                    id: attemptId, sessionId: session.id, kind: 'compact',
                    model: requestConfig.model || '',
                    modelAccount: (summaryAccount && summaryAccount.name) || '',
                    accountId: (summaryAccount && summaryAccount.id) || '',
                    provider: (summaryAccount && summaryAccount.provider) || '',
                });
                try {Promise.resolve(sendChatWithPrivacy(deps.backend,attemptId,requestConfig,messages,[],deps.getConfig().retryMax,{session,source:'compact'})).catch(failure);}
                catch(e){failure(e);}
            };
            job.resend=send;
            const launch=()=>{
                if(compactRun()!==job) return;
                if(deps.sessions.byId(session.id)!==session || !validJob() || !planned.valid(session)){
                    settleCompact(job);notify('待归档的历史已经改变，本次压缩已取消。');return;
                }
                if (paid) options?.onDispatched?.();
                send();
            };
            launch();
            } catch (e) {
                // 起压缩前半段抛错：oneShot 已挂上但请求没发出去，统一释放租约并恢复信箱。
                const failed = compactRun();
                settleCompact(failed);
                try { notify('压缩未开始：' + (((e as any) && (e as any).message) || e), true); } catch (err) {}
            }
        };
        const startLease = () => {
            if (!isCurrentCompactPreparation(session.id, preparationToken)) return;
            if (!deps.store.ready() || !deps.backend.AISessionLeaseAcquire) {
                begin();
                return;
            }
            let leaseAcquired = false;
            Promise.resolve(deps.backend.AISessionLeaseAcquire(session.id, 'compact', deps.lease.ownerLabel(), 0)).then((lease) => {
                if (!isCurrentCompactPreparation(session.id, preparationToken)) {
                    if (lease && lease.acquired) deps.lease.releaseNow(session.id);
                    return;
                }
                if (!lease || !lease.acquired) {
                    if (lease?.busy && options?.intent && !session.pendingCompact) {
                        setCompactIntent(session, {...options.intent, waitingForSlot: false});
                        deps.persist.sessions();
                    }
                    settleCompactPreparation(session.id, preparationToken);
                    notify(lease && lease.busy
                        ? '该会话正在另一窗口运行，稍后再压缩。'
                        : '无法获取会话写权，压缩未开始。', true);
                    return;
                }
                leaseAcquired = true;
                preparationLeaseHeld = true;
                const stat = lease.stat || null;
                const known = session._logStat || null;
                if (stat && !stat.exists && session._logCreated) {
                    notify('该会话已被删除，压缩未开始。', true);
                    return releasePreparationLease().then(() => {
                        leaseAcquired = false;
                        settleCompactPreparation(session.id, preparationToken);
                    });
                }
                if (!session._logCreated && (!stat || !stat.exists)) {
                    session._logStat = stat;
                    begin();
                    return;
                }
                if (known && deps.store.sameLogStat(known, stat)) {
                    session._logStat = stat;
                    begin();
                    return;
                }
                if (options?.validate) {
                    notify('日志版本已改变，本次恢复已取消。', true);
                    return abortPreparation();
                }
                // 与回合同一交接协议：另一个窗口写过 -> 先整份重读再压缩。
                return deps.store.reload(session).then((ok: any) => {
                    if (!isCurrentCompactPreparation(session.id, preparationToken) || deps.sessions.byId(session.id) !== session) {
                        abortPreparation();
                        return;
                    }
                    if (!ok) throw new Error('会话重读失败');
                    session._logStat = stat;
                    if (deps.notices.visible(session.id)) deps.ui.notify({sessionId:session.id,type: 'messages-dirty', keepScroll: true});
                    begin();
                });
            }).catch((e) => {
                if (!isCurrentCompactPreparation(session.id, preparationToken)) {
                    if (preparationLeaseHeld) abortPreparation();
                    return;
                }
                if (preparationLeaseHeld && (!compactRun() || compactRun().id !== id)) {
                    leaseAcquired = false;
                    abortPreparation();
                } else {
                    settleCompactPreparation(session.id, preparationToken);
                }
                notify('压缩未开始：' + (((e as any) && (e as any).message) || e), true);
            });
        };
        if (boundary) {
            try { begin(); }
            catch (error) {
                abortPreparation();
                notify('压缩准备失败：' + String(error), true);
            }
            return true;
        }
        // 同进程上一轮的终态写盘可能还在队列里：先等排空再拿锁/重读。
        const idle = (deps.store.ready())
            ? deps.store.whenIdle(session.id)
            : Promise.resolve({ok: true});
        Promise.resolve(idle).then((res) => {
            if (!isCurrentCompactPreparation(session.id, preparationToken)) return;
            if (!res || res.ok !== false) {
                startLease();
                return;
            }
            // 上一次写盘失败：给一次重试机会，仍失败才拒绝压缩。
            return Promise.resolve(deps.store.persist(session))
                .then(() => deps.store.whenIdle(session.id))
                .then((retry) => {
                    if (!isCurrentCompactPreparation(session.id, preparationToken)) return;
                    if (retry && retry.ok === false) {
                        settleCompactPreparation(session.id, preparationToken);
                        notify('上一次保存失败，暂不能压缩：' + (retry.error || '未知错误'), true);
                        return;
                    }
                    startLease();
                });
        }).catch(() => {
            if (!isCurrentCompactPreparation(session.id, preparationToken)) return;
            settleCompactPreparation(session.id, preparationToken);
            notify('压缩未开始：等待会话写盘失败', true);
        });
        return true;
    }

    async function finishCompact(payload?: any) {
        const current = compactRun();
        if (!current || current.committing || current.kind !== 'compact' || (payload?.id && payload.id!==current.id)) return;
        if (!current.watchdog.received()) return;
        const session = deps.sessions.byId(current.sessionId);
        const notify = (text: string, error = false, ttlMs?: number) =>
            notifyCompact(current.sessionId, text, error, ttlMs);
        if(!session || !current.validJob() || !current.planned?.valid(session)) {
            current.outcome = 'expired';
            settleCompact(current);notify('待归档的历史已经改变，已丢弃过期摘要；原记录未变更。',true);return;
        }
        if (!current.archiveChecked && !current.saving) current.auxiliaryTokens += Number(payload?.usage?.totalTokens) || 0;
        current.stage = 'validate';
        const raw=String(current.buffer||'').trim();
        const invalid=invalidSummary(raw,{...payload,sawTool:current.sawTool},current.planned);
        if ((raw || payload?.id) && invalid && !current.retried && (!current.quota || current.quota.correction())) {
            current.retried=true;current.sawTool=false;current.buffer='';current.id += '-retry';
            current.resend(invalid, invalid === SUMMARY_TRUNCATED || invalid === '大段归档的摘要过短');return;
        }
        const hard=invalid && (!['缺「未完成与下一步」小节','摘要五个必需小节不完整','大段归档的摘要过短'].includes(invalid));
        if(raw && !hard && deps.store.ready() && deps.backend.AIArtifactWrite && !current.archiveChecked) {
            if(current.saving)return;current.saving=true;
            void saveCheckpointArchive(current.planned,(sid,key,body)=>deps.backend.AIArtifactWrite(sid,key,body)).finally(()=>{
                if(compactRun()!==current)return;
                current.saving=false;current.archiveChecked=true;finishCompact(payload);
            });return;
        }
        const canDegrade=!current.planned.includesSource && !current.boundary && !current.onReleased && !!(current.planned.archiveKey && !current.planned.archiveTruncated);
        if(raw && invalid && (hard || !canDegrade)) {
            settleCompact(current);notify('摘要校验失败：'+invalid+'。原摘要与原文未变更。',true);return;
        }
        current.watchdog.stop();
        current.committing = true;
        try {
            if (!session) return;
            const viewed = deps.notices.visible(session.id);
            const text = String(current.buffer || '').trim();
            if (!text) {
                if (viewed) notify('压缩失败：模型没有返回摘要。', true);
                else deps.notices.desktop({kind: 'error', title: '自动压缩失败', body: (session.title || '会话') + ' · 模型没有返回摘要', sessionId: session.id});
                return;
            }
            const planned=current.planned,cutoff=planned.plan.cutoff;
            const archived=planned.session.messages.slice(0,cutoff);
            const sparse = current.selection.end(cutoff) !== cutoff;
            const summary=finishCheckpoint(planned,text,current.trigger,!!invalid);
            if (summary.continuity) current.continuityStats = {
                version:summary.continuity.v, kept:summary.continuity.rows.length, omitted:summary.continuity.omitted,
            };
            if(!current.boundary?.byRounds && !releasesContext(planned,summary,sessionContextWindow(session,deps.getConfig()))){notify('压缩无法减少实际注入量，原记录未变更。',true);return;}
            if (!current.projection.verify(summary, cutoff)) {
                notify('压缩后仍超限或无法节省上下文，原文未变更。');
                return;
            }
            // 明细只留档（会话 JSONL 的 summary.trigger + 对话日志 Markdown），界面与模型上下文不展示这些数字。
            Object.assign(current.trigger, {after: current.projection.after, auxiliaryTokens: current.auxiliaryTokens,
                requests: current.attempts.length, retained: current.selection.retained(cutoff).filter((m: any) => m.status !== 'streaming').length,
                archived: cutoff, elapsedMs: Date.now() - current.startedAt, limits: current.limits,
                maxTokens: Number(current.usedMaxTokens) || planned.maxTokens, retainBudget: current.retainBudget,
                ...(invalid ? {degraded: true} : {})});
            const publish = () => {
                if (sparse) session.messages = archived.concat(current.selection.retained(cutoff));
                applyCompactToSession(session, summary, cutoff);
                deps.persist.archived(session, archived);
                current.checkpointId = (summary as any).checkpointId;
                current.published = true;
                current.onPublish?.(archived);
            };
            if (deps.store.ready()) {
                current.stage = 'commit';
                await deps.store.commit(session, sparse ? archived : cutoff, summary,
                    () => deps.sessions.byId(session.id) === session && current.validJob() && planned.valid(session), publish);
            } else {
                publish();
            }
            if (current.auto && typeof current.accepted==='function' && current.trigger.windowSize>0 && Number(deps.requestCfg.currentTokens(session)?.tokens)>=current.trigger.windowSize*current.trigger.threshold) current.accepted();
            current.stage = 'published';
            current.completed = true;
            deps.persist.sessions();
            deps.persist.logSave(session);
            if (deps.notices.visible(session.id)) {
                deps.ui.notify({sessionId:session.id,type: 'context-count-dirty'});
                deps.ui.notify({sessionId:session.id,type: 'composer-takeover-dirty'});
            }
        } catch (e) {
            if ((e as any)?.pendingCompactCommit) current.outcome = 'unconfirmed';
            const message = (current.published ? '归档已保存，后续同步失败：' : '压缩收尾失败：') + (((e as any) && (e as any).message) || e);
            if (current.boundary) current.boundary.stream.compactStorageFailure = message;
            notify(message, true);
        } finally {
            current.committing = false;
            settleCompact(current);
        }
        if (current.completed) notify('已压缩上下文。', false, 3000);
    }

    function showTimeout(current: any, reason: string) {
        // 硬上限暂停保留既有「压缩后继续」凭据，不能改走普通手动压缩。
        const focus = current.trigger.force || current.stayPaused || current.onReleased ? undefined : current.trigger.instruction;
        notifyCompact(current.sessionId, '压缩超时（' + reason + '），原记录未变更。', false, undefined, focus);
    }

    function failCompact(id: string, message: string): void {
        const job = compactRun();
        if (!job || job.id !== id || job.saving || job.committing) return;
        // 后端可配置比摘要计时器更短的空闲限制。仅匹配 aitransport 的明确终态。
        const timeout = /^AI (?:响应超时|流式响应停滞)（((?:\d+ 秒)?无(?:数据|有效输出))）$/.exec(message);
        if (timeout) {
            job.stage = 'timeout';
            job.timeoutReason = 'transport';
        }
        settleCompact(job);
        job.reportError?.(message);
        if (timeout) showTimeout(job, timeout[1]);
        else notifyCompact(job.sessionId, (job.auto ? '自动压缩失败：' : '压缩失败：') + message, true);
    }

    function cancelOneShot(): void {
        const current = compactRun();
        if (current?.committing) return;
        if (!current) {
            const viewing = deps.sessions.current();
            if (viewing) cancelCompactPreparation(viewing.id);
            return;
        }
        try {
            if (deps.backend.AIStop) deps.backend.AIStop(current.id);
        } catch (e) {}
        current.outcome = current.stage === 'timeout' ? 'failed' : 'cancelled';
        settleCompact(current);
        if (current.stage !== 'timeout') return notifyCompact(current.sessionId, '已取消压缩。');
        const reason = current.timeoutReason === 'idle' ? '连续 90 秒无新输出' :
            current.timeoutReason === 'total' ? '已达到 10 分钟上限' : '等待首个响应超过 120 秒';
        current.reportError?.('压缩请求超时');
        showTimeout(current, reason);
    }

    return {
        startCompact,
        failCompact,
        finishCompact,
        cancelOneShot,
        notifyCompact,
        cancelCompactPreparation,
        settleCompact,
    };
}
