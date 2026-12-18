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
import {compactRetainBudget, compactThresholdOf, applyCompactToSession} from '../chat/ai-compact.ts';
import {prepareCheckpoint,saveCheckpointArchive,invalidSummary,finishCheckpoint,releasesContext} from '../chat/ai-compact-checkpoint.ts';
import {takeCompactLoopWarnSlot} from '../core/ai-throttle.ts';
import {compactRun as compactSlot, setCompactRun} from './ai-compact-run.ts';
import {AI_COMPACT_SYSTEM_PROMPT, aiTextOf} from '../core/ai-constants.ts';
import {outputReserveOf, resolveSessionModelRef, sessionContextWindow} from './ai-session-model-ref.ts';
import {isSameCompactTurn} from './ai-compact-retry.ts';

// 压缩对 UI 的影响（R6）：压缩是后台动作，用户能感知的只有「转圈 / 消息区重建 / 计数」三件事。
// 与 turn 的两个事件表独立——这里的 streaming-ui 带 on 参数（压缩起止各一次）。
export type CompactUiEvent =
    | {type: 'messages-dirty'; keepScroll?: boolean}
    | {type: 'streaming-ui'; on: boolean}
    | {type: 'send-state-dirty'}
    | {type: 'context-count-dirty'}
    | {type: 'composer-takeover-dirty'};
import {compactPreparationAborts, isCompactPreparationCurrent, isSessionReloading, nextCompactPreparationSeq} from './ai-session-inflight.ts';
import {nextCompactId} from '../core/ai-seq.ts';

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
    releaseFree: (sessionId: any, run: any, tries?: any) => any;  // whenSessionLeaseFree：等租约空出再跑（tries 限重试次数）
    ownerLabel: () => string;
};

export type CompactStorePort = {
    ready: () => boolean;
    whenIdle: (sessionId: any) => Promise<any>;
    persist: (session: any) => Promise<any>;
    sameLogStat: (known: any, next: any) => boolean;
    reload: (session: any) => Promise<any>;
    archive: (session: any, cutoff: any, summary: any) => any;
};

export type CompactNoticesPort = {
    note: (text: string, isError?: boolean) => any;
    flash: (text: string, isError?: boolean) => any;
    desktop: (opts: any) => any;
};

export type CompactQueuePort = {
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
    current: () => any;
    byId: (id: any) => any;
};

export type CompactStreamsPort = {
    get: (sessionId: any) => any;
};

export type CompactRequestCfgPort = {
    forProfile: (profile: any, entry: any) => any;
    currentTokens: (session: any) => any;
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
    regenerateLast: (...args: any[]) => any;
    notifySideChatHosts: (sessionId: any) => any;
    isOpen: () => any;
};

// ===== 压缩流程工厂（createAICompactFlow：准备结算 / 恢复通知） =====
export function createAICompactFlow(deps: AICompactFlowDeps) {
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

    // 压缩生命周期收口：成功 / 空摘要 / ai-error / reject / 同步异常 / 取消都必须走到这里。
    // clearCompactRuntime 只清运行态；租约释放与信箱恢复由 settleCompact 统一完成。
    function clearCompactRuntime(current: any): void {
        if (!current) return;
        if (compactRun() && compactRun().id === current.id) setCompactRun(null);
        if (startingSessionId === current.sessionId) startingSessionId = '';
        deps.ui.notify({type: 'streaming-ui', on: false});
        deps.ui.notify({type: 'send-state-dirty'});
    }

    function resumeAgentNoticesAfterCompact(sessionId: any): void {
        // 其他会话没有压缩租约，可立即恢复；压缩目标若仍在释放租约，由信箱状态机重试。
        deps.queue.allNotices({excludeId: sessionId});
        deps.queue.notices(sessionId);
    }

    function settleCompact(current: any, options?: any): void {
        if (!current) return;
        const opts = options || {};
        if (!opts.alreadyCleared) clearCompactRuntime(current);
        // 其他会话没有压缩租约，可立即恢复；压缩目标必须等租约真正释放后再冲队列与信箱，
        // 否则排队消息连续撞两次旧租约后可能永久留在队列。
        deps.queue.allNotices({excludeId: current.sessionId});
        const resumeTarget = () => {
            deps.queue.flush(current.sessionId);
            deps.queue.notices(current.sessionId);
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
        if (token != null && startingSessionId === sessionId && !isCurrentCompactPreparation(sessionId, token)) return;
        if (startingSessionId === sessionId) {
            startingSessionId = '';
            nextCompactPreparationSeq();
        }
        compactPreparationAborts().delete(sessionId);
        deps.queue.flush(sessionId);
        resumeAgentNoticesAfterCompact(sessionId);
    }

// ===== 压缩启动与收尾（startCompact / finishCompact / cancelOneShot） =====
    // options.auto = true：自动压缩。不弹窗打断、用状态栏提示，且不要求用户在当前会话。
    function startCompact(options?: any): boolean {
        const auto = !!(options && options.auto);
        // flashNotify：发起方不在面板里（支线标签页的 /compact），提示走全局 toast——
        // showNote 会写进面板消息区，与发起会话对不上。
        const notify = (text: any, isError?: any) => {
            if (auto || (options && options.flashNotify)) {
                try {
                    deps.notices.flash(text, isError);
                } catch (e) {}
            } else {
                deps.notices.note(text, isError);
            }
        };
        const session = (options && options.session) || deps.sessions.current();
        // 生成门禁按「目标会话」判断：别的会话在生成不拦本会话压缩（每会话一条独立流、
        // 租约按 sessionId 隔离）。oneShot 是全局单例，压缩任务本身只能一个，保持全局拦。
        // auto 路径的调用方（轮末 maybeAutoCompact / 溢出恢复 whenSessionLeaseFree）已各自
        // 保证目标会话无流，这里按会话判断不会让后台压缩与生成并发。
        if (session && deps.streams.get(session.id)) {
            if (!auto) notify('请先停止当前生成，再压缩上下文。', true);
            return false;
        }
        if (compactRun()) {
            if (!auto) notify('已有压缩任务在进行中。', true);
            return false;
        }
        const profile = resolveSessionModelRef(session, deps.getConfig()).profile;
        if (!session || !profile) {
            if (!auto) notify('请先配置 AI 并创建会话。', true);
            return false;
        }
        if (isSessionReloading(session.id)) {
            if (!auto) notify('正在读取会话变更，稍后再压缩。', true);
            return false;
        }
        if (session.archivedAt) {
            if (!auto) notify('该会话已归档，请先取消归档再压缩。', true);
            return false;
        }
        if (session.messages.length <= 6) {
            if (!auto) notify('消息太少（≤6 条），无需压缩。');
            return false;
        }
        if (!deps.backend.AISendChat) {
            notify('当前版本不支持压缩。', true);
            return false;
        }
        const id = nextCompactId(session);
        // Codex 风格压缩焦点指令：/compact 保住补丁库方案 —— 摘要器按指令决定取舍
        const instruction = aiTextOf(options && options.instruction).slice(0, 500);
        // 记下触发快照：压缩会砍掉几十上百条消息，事后必须能回答「凭什么压的」。
        const triggerWindow = sessionContextWindow(session, deps.getConfig());
        const triggerThreshold = compactThresholdOf(deps.getConfig());
        const triggerEstimate = deps.requestCfg.currentTokens(session).tokens;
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
        let preparationLeaseHeld = false;
        const releasePreparationLease = () => {
            if (!preparationLeaseHeld) return Promise.resolve(true);
            preparationLeaseHeld = false;
            return deps.lease.releaseNow(session.id);
        };
        const abortPreparation = () => releasePreparationLease().then(() => {
            settleCompactPreparation(session.id, preparationToken);
        });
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
            const retainBudget = compactRetainBudget(triggerWindow, outputReserveOf(session, deps.getConfig()));
            const result = prepareCheckpoint(session, retainBudget, summaryWindow, Number(summaryEntry?.outputWindow),
                AI_COMPACT_SYSTEM_PROMPT, instruction, Number(cfg.maxTokens));
            if (!result.ready) {
                abortPreparation();
                if (!auto || takeCompactLoopWarnSlot(Date.now())) notify(result.error);
                return;
            }
            const planned = result.ready;
            // 租约所有权转交 oneShot；后续失败由 settleCompact 统一释放。
            preparationLeaseHeld = false;
            compactPreparationAborts().delete(session.id);
            startingSessionId = '';
            setCompactRun({
                id, kind: 'compact', sessionId: session.id, buffer: '', startedAt: Date.now(), auto,
                leaseHeld: true, planned, retainBudget, retried:false, accepted:options?.onAccepted,
                // 溢出恢复：压缩成功后只重发原来溢出的那一轮，不能重发期间新增的用户消息。
                retryAfter: options && options.retryAfter
                    ? (typeof options.retryAfter === 'object' ? {...options.retryAfter} : {})
                    : null,
                trigger: {
                    // byAI：模型自己请求的压缩（compact_session），与 auto / manual 区分开留痕
                    kind: (options && options.byAI) ? 'ai' : (auto ? 'auto' : 'manual'),
                    force: !!(options && options.force),
                    windowSize: triggerWindow,
                    threshold: triggerThreshold,
                    estimate: triggerEstimate,
                    profileName: profile.name || '',
                    model: triggerEntry && triggerEntry.model ? triggerEntry.model : '',
                    instruction: instruction || '',
                },
            });
            try {
            notify(auto ? '上下文接近上限，正在自动压缩…' : '正在压缩上下文…');
            deps.ui.notify({type: 'streaming-ui', on: true});
            deps.ui.notify({type: 'send-state-dirty'});
            const job = compactRun();
            const requestConfig = {...cfg,maxTokens:planned.maxTokens};
            if (planned.transcript.truncated) notify('归档段较长：摘要输入已截断，当前用户原话优先保留。');
            const send = (reason='') => {
                const attemptId=job.id;
                const messages=reason ? [...planned.messages.slice(0,1),{...planned.messages[1],
                    content:planned.messages[1].content+'\n请重新完整生成摘要：'+reason}] : planned.messages;
                const failure=(e:unknown)=>{
                    if(compactRun()!==job || job.id!==attemptId)return;
                    settleCompact(job);notify((auto?'自动压缩失败：':'压缩失败：')+(e instanceof Error?e.message:String(e)),true);
                };
                try {Promise.resolve(deps.backend.AISendChat(attemptId,requestConfig,messages,[],deps.getConfig().retryMax)).catch(failure);}
                catch(e){failure(e);}
            };
            job.resend=send;
            const launch=()=>{
                if(compactRun()!==job) return;
                if(deps.sessions.byId(session.id)!==session || session.archivedAt || !planned.valid(session)){
                    settleCompact(job);notify('待归档的历史已经改变，本次压缩已取消。');return;
                }
                if(auto)options?.onDispatched?.();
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
                // 与回合同一交接协议：另一个窗口写过 -> 先整份重读再压缩。
                return deps.store.reload(session).then((ok: any) => {
                    if (!isCurrentCompactPreparation(session.id, preparationToken) || deps.sessions.byId(session.id) !== session) {
                        abortPreparation();
                        return;
                    }
                    if (!ok) throw new Error('会话重读失败');
                    session._logStat = stat;
                    if (deps.isOpen() && deps.sessions.current() === session) deps.ui.notify({type: 'messages-dirty', keepScroll: true});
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

    function finishCompact(payload?: any): void {
        const current = compactRun();
        if (!current || current.kind !== 'compact' || (payload?.id && payload.id!==current.id)) return;
        const session = deps.sessions.byId(current.sessionId);
        if(!session || session.archivedAt || !current.planned?.valid(session)) {
            settleCompact(current);deps.notices.flash('待归档的历史已经改变，已丢弃过期摘要；原记录未变更。',true);return;
        }
        const raw=String(current.buffer||'').trim();
        const invalid=invalidSummary(raw,{...payload,sawTool:current.sawTool},current.planned);
        if ((raw || payload?.id) && invalid && !current.retried) {
            current.retried=true;current.sawTool=false;current.buffer='';current.id += '-retry';
            current.resend(invalid);return;
        }
        const hard=invalid && (!['缺「未完成与下一步」小节','摘要五个必需小节不完整','大段归档的摘要过短'].includes(invalid));
        if(raw && !hard && deps.store.ready() && deps.backend.AIArtifactWrite && !current.archiveChecked) {
            if(current.saving)return;current.saving=true;
            void saveCheckpointArchive(current.planned,(sid,key,body)=>deps.backend.AIArtifactWrite(sid,key,body)).finally(()=>{
                if(compactRun()!==current)return;
                current.saving=false;current.archiveChecked=true;finishCompact(payload);
            });return;
        }
        const canDegrade=!!(current.planned.archiveKey && !current.planned.archiveTruncated);
        if(raw && invalid && (hard || !canDegrade)) {
            settleCompact(current);deps.notices.flash('摘要校验失败：'+invalid+'。原摘要与原文未变更。',true);return;
        }
        clearCompactRuntime(current);
        try {
            if (!session) return;
            const viewed = !!(deps.sessions.current() && deps.sessions.current().id === session.id);
            const text = String(current.buffer || '').trim();
            if (!text) {
                if (viewed) deps.notices.note('压缩失败：模型没有返回摘要。', true);
                else deps.notices.desktop({kind: 'error', title: '自动压缩失败', body: (session.title || '会话') + ' · 模型没有返回摘要', sessionId: session.id});
                return;
            }
            const planned=current.planned,cutoff=planned.plan.cutoff,retainBudget=current.retainBudget;
            const archived=session.messages.slice(0,cutoff);
            const summary=finishCheckpoint(planned,text,current.trigger,!!invalid);
            if(!releasesContext(planned,summary,sessionContextWindow(session,deps.getConfig()))){deps.notices.flash('压缩无法减少实际注入量，原记录未变更。',true);return;}
            if (deps.store.ready()) deps.store.archive(session, cutoff, summary);
            applyCompactToSession(session, summary, cutoff);
            if (current.auto && typeof current.accepted==='function' && current.trigger.windowSize>0 && Number(deps.requestCfg.currentTokens(session)?.tokens)>=current.trigger.windowSize*current.trigger.threshold) current.accepted();
            deps.persist.archived(session, archived);
            deps.persist.sessions();
            deps.persist.logSave(session);
            deps.notifySideChatHosts(session.id);
            if (deps.isOpen() && deps.sessions.current() === session) deps.ui.notify({type: 'messages-dirty', keepScroll: true});
            if (viewed) {
                deps.ui.notify({type: 'context-count-dirty'});
                deps.ui.notify({type: 'composer-takeover-dirty'});
                const used=Number(deps.requestCfg.currentTokens(session)?.tokens)||0;
                const over=current.trigger.windowSize>0 && used>=current.trigger.windowSize*current.trigger.threshold;
                deps.notices.note((over?'已归档但压缩未达标：':'已压缩上下文：')+'归档 '+archived.length+' 条，保留 '+session.messages.length+
                    ' 条（摘要上限 '+planned.maxTokens+' tokens；消息约 '+planned.plan.retainedTokens+' tokens，预算 '+retainBudget+'）；压后估算 '+used+' tokens。'+
                    (invalid?' 摘要已降级，前一份摘要及归档原文保留。':'')+
                    (!planned.archiveKey?' 独立归档副本不可用，可查本会话原始历史。':''));

            }
            if (current.retryAfter) {
                // 只重发原来溢出的那一轮；压缩期间用户又发了消息时，最新消息不能被顺带重发。
                deps.lease.releaseFree(session.id, () => {
                    if (session.archivedAt || deps.sessions.byId(session.id) !== session) return;
                    if (!isSameCompactTurn(session, current.retryAfter)) {deps.notices.flash('原用户轮已变化或归档，不会自动重发；可以继续对话。');return;}
                    deps.regenerateLast(session);
                }, 8);
            }
        } catch (e) {
            const message = '压缩收尾失败：' + (((e as any) && (e as any).message) || e);
            if (session && deps.sessions.current() === session) deps.notices.note(message, true);
            else deps.notices.flash(message, true);
        } finally {
            // 任何成功/失败/异常路径都必须释放租约，并恢复用户队列与信箱。
            settleCompact(current, {alreadyCleared: true});
        }
    }

    function cancelOneShot(): void {
        const current = compactRun();
        if (!current) {
            const viewing = deps.sessions.current();
            if (viewing) cancelCompactPreparation(viewing.id);
            return;
        }
        try {
            if (deps.backend.AIStop) deps.backend.AIStop(current.id);
        } catch (e) {}
        settleCompact(current);
        deps.notices.note('已取消压缩。');
    }

    return {
        startCompact,
        finishCompact,
        cancelOneShot,
        cancelCompactPreparation,
        settleCompact,
    };
}
