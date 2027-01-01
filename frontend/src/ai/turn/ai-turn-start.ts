// ai-turn-start.ts：一次「起轮」的编排（TE4 自 ai-panel.js 闭包迁出）。
//
// 它是回合引擎里最重的一段：校验 → 懒加载 → 门禁 → 等写盘 → 抢写权 → 交接重读 →
// 生命周期钩子 → 落用户消息与占位 → 注册流 → 发第一轮请求。
//
// 两条最容易翻车的线，搬移后仍然写在同一处：
//   ① 取消令牌：每个 await 之后必须复查（startingTurnTokens.get(id) !== token 或调用方取消）。
//      丢了这一条，后台信箱取消掉的轮会在落消息之后才开始跑。
//   ② sessions 数组可能被整体替换：进函数时、每个 await 之后都按 id 重新解析到当前对象；
//      解析不到按「会话已删除」处理。到手前不写 messages。
//
// 写宿主状态只有两处，都走 deps：清 pendingEdit（原地编辑态）、起轮令牌表。
import {
    AI_CHAT_INPUT_LIMIT, AI_DEFAULT_SYSTEM_PROMPT, AI_SCOPES,
    aiEstimateImageTokens, aiEstimateTokens, aiEstimateVideoTokens, aiNormalizeImage, aiNormalizeVideo,
    aiScopeOf, aiTextOf,
} from '../core/ai-constants.ts';
import {modelVideoInputEnabled} from '../core/ai-config-model.ts';
import {clearCompactPause, readCompactPause} from '../chat/ai-compact-pause.ts';
import {compactLimitsFor} from '../chat/ai-compact-budget.ts';
import {resolveSessionModelRef, sessionContextWindow} from '../session/ai-session-model-ref.ts';
import {estimateApiMessagesContext} from '../chat/ai-token-estimate.ts';
import {projectComposerMessage} from '../chat/composer-projection.ts';
import {checkRequestBudget} from '../tools/ai-image-policy.ts';
import {workSideAllowed} from '../session/side-work.ts';
import {canStartTurn, isDiscussionSideChat, isNoWorkspaceSession} from '../session/ai-session-scope.ts';
import type {BridgeModelAnswer} from '../agent/ai-bridge-mailbox.ts';
import {emptyTurnContext, sameTurnAuthorityStamp, type TurnAuthorityStamp, type TurnContextSnapshot} from '../core/ai-turn-context.ts';
import {bindObjectTurn} from '../chat/composer-object-access.ts';
import {normalizeComposerLayout} from '../chat/composer-message.ts';
import {attachTurnUserPrivacyInfo} from '../security/ai-privacy-gateway.ts';

// 起轮对 UI 的全部影响（R5-2）：模块报事件，宿主分派到具体渲染。
// 与回合执行器的 RoundUiEvent 是两个独立清单——两边的 messages-dirty 语义不同
// （这里 keepScroll 可缺省，收尾时按 preserveScroll 分支），强行合并会把差异藏进参数。
// 守卫：test/ai/turn/turn-start-ui-events.test.ts 对账两边。
export type TurnStartUiEvent =
    | {type: 'messages-dirty'; sessionId:string; keepScroll?: boolean}
    | {type: 'todos-dirty'; sessionId:string}
    | {type: 'session-list-dirty'}
    | {type: 'streaming-ui'; sessionId:string}
    | {type: 'stick-bottom'; sessionId:string}
    | {type: 'overlays-position'; sessionId:string}
    | {type: 'context-count-dirty'; sessionId:string}
    | {type: 'context-banner-dirty'; sessionId:string};

// —— 同域读口合成端口（R5-3）——
// 判断标准与 R4b 相同：它们回答同一个问题，平铺成多个键不增加信息量。

// 租约：能不能起、谁占着、怎么放。四条状态读写都属「回合互斥」这一件事。
export type TurnStartLeasePort = {
    busy: (sessionId: any, opts?: any) => boolean;
    ownerLabel: () => string;
    releaseNow: (sessionId: any) => Promise<any>;
    releaseTurn: (sessionId: any) => any;
};

// 磁盘会话存取：可用性、等空闲、读写、日志戳比对、懒加载。宿主的 sessionStore 对象 + 三个判定口。
export type TurnStartStorePort = {
    ready: () => boolean;
    whenIdle: (sessionId: any) => Promise<any>;
    persist: (session: any) => Promise<any>;
    sameLogStat: (known: any, next: any) => boolean;
    reload: (session: any) => Promise<any>;
    reloading: (sessionId: any) => boolean;
    ensureLoaded: (session: any) => Promise<any>;
};

// 应用生命周期：能否冷启动 AI、标记已启动、派发生命周期事件。
export type TurnStartLifecyclePort = {
    aiStart: any;
    markStarted: (sessionId: any) => any;
    run: (name: string, payload: any) => any;
};

// 流表：注册这一轮的流 + 读某会话的流（Map 本体留宿主）。
export type TurnStartStreamsPort = {
    get: (sessionId: any) => any;
    attach: (init: any) => any;
};

// —— 剩下的兄弟域契约（R5-4）：按「模块借来做什么」分组，不按宿主里叫什么分组 ——

// 会话登记表：查表 / 是否还在载入 / 起轮令牌 / 清未读。
export type TurnStartSessionsPort = {
    byId: (id: any) => any;
    pending: () => boolean;
    turnToken: (sessionId: any) => any;
    clearUnread: (session: any) => void;
};

// 会话作用域：可用工具集与其体积（同一件事的两面）。
export type TurnStartScopePort = {
    tools: (...args: any[]) => any;
    toolsTokens: (session: any) => any;
};

// 请求组装 + 实测 usage 锚点（侧信道对，必须同源）。
export type TurnStartBuildPort = {
    messages: (session: any, endIndex: any, systemText: any) => any[];
    anchor: () => any;
};

// 把这一轮的输入变成对话历史里的条目：用户消息 / 占位 assistant / 通知折叠 /
// 模型切换注记 / 改动快照 / 标题派生。都属「这一轮留下什么记录」。
export type TurnStartMessageKitPort = {
    newAssistant: (profile: any, entry: any) => any;
    normalizeApp: (app: any) => any;
    snapshotAttachments: (texts: any) => any;
    foldNotices: (session: any) => void;
    modelSwitchNote: (session: any, profile: any, entry: any, autonomous: boolean) => boolean;
    changesSnapshot: (session: any) => any;
    titleFromText: (session: any, text: string) => void;
    autoTitle: (session: any) => void;
};

// 落盘：会话快照 + 会话日志入队。
export type TurnStartPersistPort = {
    sessions: () => any;
    logSave: (session: any) => any;
};

// 给用户的提示：全局 flash 与按会话的提示条。
export type TurnStartNoticesPort = {
    flash: (text: string, isError?: boolean) => any;
    note: (sessionId: string, text: string, isError?: boolean) => any;
};

export type TurnStartWorkspacePort = {
    windowPath: () => string;
    multi: () => boolean;
};

// 原地编辑态：读当前编辑位置 / 清掉它。
export type TurnStartEditStatePort = {
    pending: () => any;
    clear: () => void;
};

// 请求配置：按账号+条目组装、把选择 pin 到会话、图片限额。
// 账号分组轮换（rotation 方案 §3.5，可选方法，缺省时行为与改动前一致）：
// resolveModelRef = 组感知的会话解析（跟随组的会话解析轮换运行时当前成员）；
// followingId = 会话跟随的组 id（'' = 不跟随），随流记录供发送失败时换成员。
export type TurnStartRequestCfgPort = {
    forProfile: (profile: any, entry: any, session?: any) => any;
    pinModel: (session: any, profile: any, entry: any) => void;
    imageLimits: () => any;
    resolveModelRef?: (session: any, config: any) => {profile: any; entry: any; pinned: boolean; fallback: boolean};
    followingId?: (session: any) => string;
};

// 提示词域：系统提示词组装 / 本轮动态块 / 记住 bundle 供设置页回显 / 预热认知缓存。
export type TurnStartPromptPort = {
    assemble: (session: any, attachments: any[]) => Promise<any>;
    /** 宿主显式 opt-in；未提供时完全沿用原组包。 */
    experiment?: {
        stamp: (session: unknown) => TurnAuthorityStamp;
        capture: (session: unknown, attachments: unknown[], light?: string) => TurnContextSnapshot;
        assembleFrozen: (session: unknown, frozen: TurnContextSnapshot, isCurrent: () => boolean) => Promise<{text: string; meta: unknown}>;
        detach: (run: unknown) => void;
    };
    turnBundle: (session: any, attachments: any[], light?: string) => any;
    lightWindows?: (session: any) => Promise<string>;
    remember: (sessionId: any, bundle: any) => void;
    prefetch: (session: any) => any;
    /**
     * 上一轮记住的系统提示词正文（缺省回落兜底提示词）。**同步、不碰后端**——预检估算用它，
     * 不要为了估算再调一次 assemble（那条链会读 AGENTS.md / 记忆 / 技能索引 / 环境变量）。
     */
    cachedText: (sessionId: any) => string;
};

// 「用户在不在看、看的是哪个会话」——同一个判断的两半。
export type TurnStartViewPort = {
    visible:(id:string)=>boolean;
};

export type AITurnStartDeps = {
    getConfig: () => any;
    backend: any;
    lease: TurnStartLeasePort;
    store: TurnStartStorePort;
    lifecycle: TurnStartLifecyclePort;
    streams: TurnStartStreamsPort;
    sessions: TurnStartSessionsPort;
    scope: TurnStartScopePort;
    build: TurnStartBuildPort;
    messageKit: TurnStartMessageKitPort;
    persist: TurnStartPersistPort;
    notices: TurnStartNoticesPort;
    workspace: TurnStartWorkspacePort;
    editState: TurnStartEditStatePort;
    requestCfg: TurnStartRequestCfgPort;
    prompt: TurnStartPromptPort;
    view: TurnStartViewPort;
    // —— 会话解析与懒加载 ——
    // —— 门禁 / 租约 ——
    // —— 作用域 / 模型 ——
    // —— 请求组装 ——
    // —— 生命周期钩子 ——
    // —— 落消息 / 渲染 ——
    ui: {notify: (event: TurnStartUiEvent) => void};  // D UI 出口（渲染回调收成一个）
    // —— 流与模块句柄 ——
    startRound: (...args: any[]) => any;
};

// ===== 起轮主体（createAITurnStart / startSessionTurnInner：起轮门禁 → 编排 → 回合执行器） =====
export function createAITurnStart(deps: AITurnStartDeps) {
    async function startSessionTurnInner(session: any, text: any, options: any, turnToken: any) {
        const opts = options || {};
        const bridgeAnswer: BridgeModelAnswer | undefined = opts.bridgeAnswer;
        // 后台信箱可取消尚未写入消息的起轮；请求真正发出后不撤回，边界由写消息前的检查保证。
        const isCancelled = () => {
            if (!workSideAllowed(session, id => deps.sessions.byId(id))) return true;
            if (deps.sessions.turnToken(session && session.id) !== turnToken) return true;
            return typeof opts.isCancelled === 'function' && !!opts.isCancelled();
        };
        const cancelledResult = () => ({ok: false, reason: 'cancelled'});
        // 磁盘重读（applyLoadedSessions）会**整体替换** sessions 数组：调用方拿进来的可能是
        // 已被淘汰的旧对象（消息写进没人渲染的副本 = 界面看着像丢了，虽然可能已落盘）。
        // 进函数就用 id 重新解析到当前对象；解析不到说明会话已被删，按删除处理。
        if (session && session.id) {
            const live = deps.sessions.byId(session.id);
            if (!live) return {ok: false, reason: 'session_deleted'};
            session = live;
        }
        if (isCancelled()) return cancelledResult();
        let value = String(text == null ? '' : text).trim();
        const source = opts.attachments || {};
        const imageAttachments = (source.images || []).map(aiNormalizeImage).filter(Boolean);
        const videoAttachments = (source.videos || []).map(aiNormalizeVideo).filter(Boolean);
        const textAttachments = (source.texts || []).slice();
        const layout=normalizeComposerLayout(opts.composerLayout);
        if(textAttachments.some((a:any)=>a?.kind==='missing-media') || (layout && (
            imageAttachments.length!==(source.images||[]).length || imageAttachments.some((img:any)=>!img.data) ||
            layout.resources?.some(r=>r.kind==='image' && !imageAttachments[r.mediaIndex!]?.data)))) {
            return {ok:false,reason:'images_too_large',message:'图片未恢复，请重新附加'};
        }
        if (!value && !imageAttachments.length && !videoAttachments.length && !textAttachments.length) return {ok: false, reason: 'empty'};
        // 请求预算最后一道前端兜底（对齐 dsh：Host 强制前先自检一遍）：
        // 图片编码后单张/合计超限就不发起请求，避免整轮被 Go 校验拒收后用户白等一次往返。
        // 张数也在这里查：编辑重发 / 支线重发 / 队列冲刷都不经过 composer 的入口校验。
        const limitsNow = deps.requestCfg.imageLimits();
        if (imageAttachments.length > limitsNow.maxImagesPerMessage) {
            return {
                ok: false,
                reason: 'images_too_large',
                message: '每条消息最多附加 ' + limitsNow.maxImagesPerMessage + ' 张图片',
            };
        }
        const imageBudget = checkRequestBudget(limitsNow, imageAttachments);
        if (!imageBudget.ok) return {ok: false, reason: 'images_too_large', message: imageBudget.reason};
        // 纯文本附件 + 空输入：给一个极短占位，避免向 API 发送空 content（Anthropic 不接受空文本块）
        if (!value && textAttachments.length) value = '（已附加引用/文件，见 <attachments>）';
        if (value.length > AI_CHAT_INPUT_LIMIT) return {ok: false, reason: 'too_long'};
        if (!session) return {ok: false, reason: 'no_session'};
        // 首次读盘未完成时 session 是占位对象：消息落上去会被读盘结果整份替换掉（等于丢消息）。
        if (deps.sessions.pending()) return {ok: false, reason: 'sessions_pending'};
        // 懒加载会话：正文还没读上来（后台唤醒 / 投递到没点开过的会话会走到这里）。
        // 必须在任何 messages 写入之前补完，否则这一轮会落到空数组上、写盘又只写 meta，等于丢消息。
        if (session._stub) {
            const ok = await deps.store.ensureLoaded(session);
            if (!ok || session._stub) return {ok: false, reason: 'load_failed'};
        }
        if (isCancelled()) return cancelledResult();
        // 正文读取失败 / 忙 / 归档：这三条与 UI 发送门禁、原地编辑保存、队列冲刷共用同一个
        // 判定（ai-session-scope.js 的 canStartTurn）。改造前四处各缺一截——原地编辑保存漏
        // _loadError，用户会先被问「将丢弃之后的 N 条对话」，点确定后才被告知发不出去。
        {
            const gate = canStartTurn(session, {busy: deps.lease.busy(session.id, {includeCompactStarting: true})});
            if (!gate.ok) return gate;
        }
        // 会话沙盒不绑工作区：这里曾把空 workspace 的会话回填成当前工作区——发第一条
        // 消息就会走到这，等于把会话收进工作区分组。
        // 多工作区下**不**做这个回填：windowWorkspacePath 此时为空，回落值会取「活动文件所在目录」——
        // 那个文件完全可能属于别的仓库，于是无关会话被悄悄绑到错误工作区（工具根也随之跑偏）。
        // 无根会话本身就是合法状态（见 noWorkspace / 会话沙盒），要绑由新建流程补 viewRoot。
        if (!session.workspace && !deps.workspace.multi() && !isNoWorkspaceSession(session)) {
            const current = deps.workspace.windowPath();
            if (current) session.workspace = current;
        }
        // fallback=true：会话绑定的账号/条目已失效，profile/entry 只供本次请求，不许写回
        // 跟随账号分组的会话：解析轮换运行时当前粘住的成员（组感知解析在宿主闭包里，
        // 拿得到运行时状态）；不跟随 / 未注入方法时走纯函数原口径。
        const modelRef = deps.requestCfg.resolveModelRef
            ? deps.requestCfg.resolveModelRef(session, deps.getConfig())
            : resolveSessionModelRef(session, deps.getConfig());
        const {profile, entry} = modelRef;
        if (!profile) return {ok: false, reason: 'no_profile'};
        if (!deps.backend.AISendChat) return {ok: false, reason: 'no_backend'};
        // 视频只有 OpenAI 兼容 chat completions 有公认内容段：用与 read_video 下发/执行
        // 同一判定（协议 + 模态位），杜绝对用户附件放行、对工具附件拦截的双口径。
        // Go 传输层对 Anthropic / Responses 遇 videos 也会报错，这里是前端双保险。
        if (videoAttachments.length && !modelVideoInputEnabled(profile, entry)) {
            return {ok: false, reason: 'video_protocol'};
        }

        // 重发 / 编辑态的截断只在 UI 路径生效：注入路径恒传 truncateAt=null 且
        // allowPendingEdit=false，否则用户正在编辑的那条会被后台唤醒顺手砍掉（§4.4 唤醒防护）。
        let cut = opts.truncateAt == null ? null : opts.truncateAt;
        if (cut == null && opts.allowPendingEdit && deps.editState.pending() && deps.editState.pending().index != null &&
            (!deps.editState.pending().sessionId || deps.editState.pending().sessionId === session.id)) cut = deps.editState.pending().index;
        // 租约交接可能整份重读 messages，数字下标会漂移；保存稳定锚点，重读后重新定位。
        let cutAnchor = null;
        if (cut != null && cut > 0) {
            const anchorMessage = session.messages[cut - 1];
            if (anchorMessage) {
                cutAnchor = {
                    mid: anchorMessage._mid || '',
                    turnStartedAt: Number(anchorMessage.turnStartedAt) || 0,
                    role: anchorMessage.role || '',
                    content: String(anchorMessage.content || ''),
                };
            }
        }
        // 原地编辑 / 重发会把这条用户消息整条重建：来源标记要跟着走（改字不改变「从哪个会话来的」）。
        // 必须在下面的 slice 之前取——截断之后被替换的那条就不在数组里了。
        let inheritedCross = null;
        if (cut != null && cut >= 0) {
            const replaced = session.messages[cut];
            if (replaced && replaced.role === 'user' && replaced.crossSession) inheritedCross = replaced.crossSession;
        }
        const windowSize = sessionContextWindow(session, deps.getConfig());
        if (!bridgeAnswer) try {
            // 预算预检**不在这里完整组装系统提示词**：那是一条昂贵的 IPC 链（AGENTS.md / 记忆 /
            // 技能索引 / 环境变量 / worktree），每条消息跑一遍会把「回车到清空输入区」拖慢几百毫秒。
            // 改用上一轮记住的提示词正文（promptSvc 缓存，缺省回落兜底提示词）+ 本轮动态块估算，
            // 两者都同步、不碰后端；真到上限附近时才在下面的兜底组装里精确核算。
            const previewMessages = deps.build.messages(session, cut != null && cut >= 0 ? cut : null,
                deps.prompt.cachedText(session.id));
            // 上下文占用用实测 usage 锚点 + 增量估算（与提醒条、auto-compact 同口径）
            const preview = estimateApiMessagesContext(previewMessages, deps.build.anchor());
            const turnBlock = deps.prompt.turnBundle(session, textAttachments).text;
            const content=turnBlock?turnBlock+'\n\n'+value:value;
            let previewTokens = preview.tokens + aiEstimateTokens(projectComposerMessage({role:'user',content,
                images:imageAttachments,attachments:textAttachments,composerLayout:layout}));
            for (const item of imageAttachments) previewTokens += aiEstimateImageTokens(item);
            for (const item of videoAttachments) previewTokens += aiEstimateVideoTokens();
            // 附件与引用清单已包含在投影正文中，不单独重复累加。
            if (!preview.measured) previewTokens += deps.scope.toolsTokens(session);
            // 分支式侧聊的首轮可能已超窗。交给 round-runner 组装完整请求后压缩，
            // 它在发送前仍会执行硬上限校验，无法压缩时不会发出超窗请求。
            const compactInherited = session.sideChatMode === 'work' && deps.getConfig().autoCompact &&
                session.messages.some((m:any)=>m.sideInherited);
            if (!compactInherited && windowSize > 0 && previewTokens >= compactLimitsFor(session, deps.getConfig(), windowSize).hard) {
                deps.ui.notify({type: 'context-banner-dirty', sessionId:session.id});
                return {ok: false, reason: 'over_budget', tokens: previewTokens, windowSize};
            }
        } catch (e) {}
        if (isCancelled()) return cancelledResult();
        // 预检的 assembleSystemContext 是异步点：两次极快连发可能都通过了上面的忙检查（此时
        // 双方都还没注册流），各自起轮后后者顶掉前者的流注册，落败方在下方守卫处退出——
        // 它的 assistant 占位没人收尾，永远停在流式「…」。真正落消息前再查一次忙，
        // 把这个窗口关死；队列冲刷对 busy 会自动重新入队，不会丢消息。
        if (deps.lease.busy(session.id, {includeCompactStarting: true})) return {ok: false, reason: 'busy'};

        // 下面每个 await（whenIdle / 回合租约 / 交接重读 / 生命周期钩子）都是「sessions 被
        // 整体替换」的窗口。第一道防线是 startingTurns：applyLoadedSessions 见到起轮中的
        // 会话会保留内存对象，替换不会发生；这里按 id 再解析一次作为第二道防线（覆盖
        // 「进函数到登记生效之间」以及未来新增的替换路径）。
        {
            const live = deps.sessions.byId(session.id);
            if (!live) return {ok: false, reason: 'session_deleted'};
            session = live;
        }

        // 同进程上一轮的终态写盘可能还在队列里：先等它排空再拿 stat/重读。
        // 否则会把上一轮尚未落盘的消息从内存里重读掉，随后队列按新内存写盘。
        if (deps.store.ready()) {
            let idle = await deps.store.whenIdle(session.id);
            if (isCancelled()) return cancelledResult();
            if (idle && idle.ok === false) {
                // 上一次写盘失败：给一次重试机会（磁盘瞬时错误/占用），仍失败才拒绝起轮。
                try { await deps.store.persist(session); } catch (e) {}
                idle = await deps.store.whenIdle(session.id);
                if (isCancelled()) return cancelledResult();
                if (idle && idle.ok === false) {
                    return {ok: false, reason: 'save_failed', error: idle.error};
                }
            }
        }

        // 多实例：拿到回合租约才能继续。锁后先做交接检查——另一个窗口在上次回合后
        // 写过日志时，内存里的 _mids 已过期，retry/edit 的 truncate 会截掉对方消息。
        let leaseHeld = false;
        let writeStamp = '';
        const abortIfCancelled = async () => {
            if (!isCancelled()) return null;
            if (leaseHeld) {
                leaseHeld = false;
                await deps.lease.releaseNow(session.id);
            }
            return cancelledResult();
        };
        if (deps.backend.AISessionLeaseAcquire && deps.store.ready()) {
            let lease = null;
            try {
                lease = await deps.backend.AISessionLeaseAcquire(session.id, 'turn', deps.lease.ownerLabel(), 0);
            } catch (e) {
                return {ok: false, reason: 'lease_failed', error: ((e as any) && (e as any).message) || String(e)};
            }
            if (!lease || !lease.acquired) {
                return {
                    ok: false,
                    reason: lease && lease.busy ? 'other_window' : 'lease_failed',
                    owner: lease && lease.owner,
                };
            }
            leaseHeld = true;
            writeStamp = lease.writeStamp || '';
            const cancelledAfterLease = await abortIfCancelled();
            if (cancelledAfterLease) return cancelledAfterLease;
            const leaseStat = lease.stat || null;
            const known = session._logStat || null;
            if (leaseStat && !leaseStat.exists && session._logCreated) {
                await deps.lease.releaseNow(session.id);
                return {ok: false, reason: 'session_deleted'};
            }
            const isNew = !session._logCreated && (!leaseStat || !leaseStat.exists);
            if (!isNew && (!known || !deps.store.sameLogStat(known, leaseStat))) {
                if (opts.compactProof) {
                    await deps.lease.releaseNow(session.id);
                    return {ok: false, reason: 'context_changed'};
                }
                try {
                    const ok = await deps.store.reload(session);
                    if (!ok) throw new Error('会话重读失败');
                } catch (e) {
                    await deps.lease.releaseNow(session.id);
                    return {ok: false, reason: 'stale_reload', error: ((e as any) && (e as any).message) || String(e)};
                }
                const cancelledAfterReload = await abortIfCancelled();
                if (cancelledAfterReload) return cancelledAfterReload;
                if (cutAnchor) {
                    const anchorIndex = session.messages.findIndex((message: any) => {
                        if (!message) return false;
                        if (cutAnchor.mid) return message._mid === cutAnchor.mid;
                        return message.role === cutAnchor.role &&
                            (Number(message.turnStartedAt) || 0) === cutAnchor.turnStartedAt &&
                            String(message.content || '') === cutAnchor.content;
                    });
                    if (anchorIndex < 0) {
                        await deps.lease.releaseNow(session.id);
                        leaseHeld = false;
                        return {ok: false, reason: 'stale_anchor'};
                    }
                    cut = anchorIndex + 1;
                }
                if (deps.view.visible(session.id)) deps.ui.notify({type: 'messages-dirty', sessionId:session.id, keepScroll: true});
            }
            if (leaseStat) session._logStat = leaseStat;
        }
        const cancelledBeforeHooks = await abortIfCancelled();
        if (cancelledBeforeHooks) return cancelledBeforeHooks;

        // whenIdle / 租约获取两个 await 把“最终忙检查”到落用户消息之间拉开了窗口：
        // 双发或压缩准备期撞车时，释放刚拿到的租约并返回 busy（队列会重新入队）。
        if (deps.lease.busy(session.id, {includeCompactStarting: true}) || deps.store.reloading(session.id)) {
            if (leaseHeld) {
                leaseHeld = false;
                await deps.lease.releaseNow(session.id);
            }
            return {ok: false, reason: 'busy'};
        }

        const experiment = bridgeAnswer ? undefined : deps.prompt.experiment;
        // 包含 lease/token 所有权与 live session 对象；不从用户内容或当前选中面板构造授权。
        const stamp = () => {
            try { return experiment?.stamp(session) ?? null; }
            catch { return null; } // 权限来源不可验证时不继续发送本轮的冻结素材
        };
        const initialStamp = experiment ? stamp() : null;
        const staleContext = () => !!experiment && (initialStamp === null ||
            deps.sessions.byId(session.id) !== session || !sameTurnAuthorityStamp(stamp(), initialStamp));
        const abortUnwritten = async () => {
            if (isCancelled()) return abortIfCancelled();
            if (!staleContext()) return null;
            if (leaseHeld) {
                leaseHeld = false;
                await deps.lease.releaseNow(session.id);
            }
            return {ok: false, reason: 'context_changed'};
        };
        const shouldPrefetch = () => !isNoWorkspaceSession(session) && !isDiscussionSideChat(session);

        // AI 会话开始的预指令（shell/lifecycle-hooks.js，方案 docs/finished-plans/workspace-lifecycle-hooks.md）：
        // 「空会话第一轮」起轮前先跑工作区的 ai-session-start 条目——「开始前」语义要求起轮等待
        // 命令完成（每条自带超时上限，默认 30s 上限 600s）；失败不阻塞起轮，结果进消息中心。
        // 窗口生命周期内每会话只触发一次；恢复的历史会话（messages 非空）不触发；
        // 子代理回合不走 startSessionTurn，不受影响。
        if (!bridgeAnswer && deps.lifecycle.aiStart && session.messages.length === 0 && deps.lifecycle.markStarted(session.id)) {
            try {
                // 阻塞期状态栏反馈：控制器只在确有启用的 session-start 条目要跑时才回调——
                // 默认 30s / 多条叠加时用户极易以为卡住而重复发送（审查 P2-2）；
                // 没有钩子时闪这句纯属假反馈，一律不提示
                await deps.lifecycle.aiStart(session.workspace, () => {
                    deps.notices.flash('正在执行该会话的生命周期钩子，完成后再发送…');
                });
            } catch (e) {} // 尽力而为路径：钩子失败不阻塞起轮（控制器内部已兜错，这里双保险）
        }
        const cancelledAfterSessionHook = await (experiment ? abortUnwritten() : abortIfCancelled());
        if (cancelledAfterSessionHook) return cancelledAfterSessionHook;
        // UserPromptSubmit：每一轮起轮前阻塞执行（与 session-start 的区别是每轮都触发，
        // 不只空会话第一轮）；订阅通知唤醒的空会话也走这里，与「提交用户输入」语义一致。
        if (!bridgeAnswer) await deps.lifecycle.run('user-prompt-submit', {session, blocking: true});
        if (experiment) {
            const aborted = await abortUnwritten();
            if (aborted) return aborted;
        }
        // 仅真实前台起轮读取本主窗最新元数据。后台唤醒、跨会话投递、预算预览不窥探窗口。
        // 预取在改写消息之前，等完再做取消检查，避免租约交接/停止后仍落盘。
        let light = '';
        if (!bridgeAnswer && !opts.app && !opts.crossSession && !inheritedCross && !isNoWorkspaceSession(session)
            && !isDiscussionSideChat(session) && deps.prompt.lightWindows && !isCancelled()) {
            try { light = await deps.prompt.lightWindows(session); }
            catch { light = ''; } // 轻量窗不可用，不丢主窗上下文
        }
        const cancelledBeforeWrite = await (experiment ? abortUnwritten() : abortIfCancelled());
        if (cancelledBeforeWrite) return cancelledBeforeWrite;
        // 认知预取只按工作区读取，不消费消息史；先等完再修改 edit/cut，取消不能吞掉草稿或旧历史。
        let captureReady = true;
        if (experiment && shouldPrefetch()) {
            try { await deps.prompt.prefetch(session); }
            catch { captureReady = false; }
            const aborted = await abortUnwritten();
            if (aborted) return aborted;
        }

        if (opts.compactProof && readCompactPause(session) !== opts.compactProof) {
            if (leaseHeld) await deps.lease.releaseNow(session.id);
            return {ok: false, reason: 'context_changed'};
        }
        // 持续目标仅在写用户消息前激活：前面的任何失败 / 取消都不改动旧目标。
        if (typeof opts.prepareGoal === 'function' && !opts.prepareGoal(session)) {
            if (leaseHeld) await deps.lease.releaseNow(session.id);
            return {ok: false, reason: 'cancelled'};
        }
        clearCompactPause(session);
        let frozenTurn: TurnContextSnapshot | undefined;
        let run = null;
        try {
        if (cut != null && cut >= 0) session.messages = session.messages.slice(0, cut);
        if (opts.allowPendingEdit) deps.editState.clear();
        // 上一次切换的模型从这条消息开始生效：先把切换记录落到本条消息之前。
        // app 注入 = 后台唤醒轮（计时器 / 终端退出 / 信箱投递），这类轮次没有用户按发送，
        // 宿主会在 pending 漏记时按上一轮实际模型补留痕（跨轮自主换模型不能静默）。
        deps.messageKit.modelSwitchNote(session, profile, entry, !!opts.app);

        const turnStartedAt = Date.now();
        // 上一轮清单已全部完成：新轮开工即收走（dsh 的 turn/start 语义）——
        // 不指望 AI 清理，旧清单也不跨轮挂在底部
        if (Array.isArray(session.todos) && session.todos.length && session.todos.every((t: any) => t.status === 'completed')) {
            session.todos = [];
            deps.persist.sessions();
            if (deps.view.visible(session.id)) deps.ui.notify({type: 'todos-dirty', sessionId:session.id});
        }
        // 每轮环境块随用户消息落盘（不再进系统提示词）：历史字节保持追加式，服务商前缀缓存可
        // 整段命中；块在起轮时冻结一份（与旧 baseSystemPrompt 快照同等新鲜度）。生成失败不阻塞起轮。
        let turnBlock = '';
        if (!bridgeAnswer) try {
            // 认知索引 overview 预取（本地文件读，≈1–2ms）：bundle 只同步消费缓存、不自己调
            // 后端（§5.3 注入落点约束）。未启用时零开销；失败按无索引处理（内部吞错）。
            // 会话沙盒不注入认知索引，也就不必预取。
            if (experiment) {
                frozenTurn = captureReady ? experiment.capture(session, textAttachments, light) : emptyTurnContext();
                turnBlock = frozenTurn.text;
            } else {
                if (shouldPrefetch()) await deps.prompt.prefetch(session);
                turnBlock = deps.prompt.turnBundle(session, textAttachments, light).text;
            }
        } catch (e) {
            // 尽力而为路径：环境块生成失败时按无块发送，下一轮会重建
        }
        if (experiment && !frozenTurn) frozenTurn = emptyTurnContext();
        // 跨会话来源标记（ai_new_session 从另一个会话发来的消息）：随消息落 JSONL、可还原标签，
        // 不进 buildApiMessages；渲染层只认这两个字符串字段，缺来源 id 的非法值不挂。
        const crossRaw = opts.crossSession || inheritedCross;
        const crossSource = crossRaw && typeof crossRaw === 'object' && crossRaw.fromSessionId ? {
            fromSessionId: String(crossRaw.fromSessionId),
            fromSessionTitle: String(crossRaw.fromSessionTitle || ''),
            ...(crossRaw.privacyOrigin === true ? {privacyOrigin: true} : {}),
        } : null;
        const turnProfileCfg = deps.requestCfg.forProfile(profile, entry, session);
        const privacyAttachOpts = {session, profileCfg: turnProfileCfg, privacyRawValues: opts.privacyRawValues, config: deps.getConfig()};
        const userMessage: any = {
            role: 'user',
            content: turnBlock ? turnBlock + '\n\n' + value : value,
            images: imageAttachments,
            videos: videoAttachments,
            ts: turnStartedAt,
            turnStartedAt,
            ...(crossSource ? {crossSession: crossSource} : {}),
        };
        // 实验路径的最后一个 await 在修改编辑/历史之前；采样到落消息中间不再让出执行权。
        if (!experiment) {
            const cancelledBeforeMessage = await abortIfCancelled();
            if (cancelledBeforeMessage) return cancelledBeforeMessage;
        }
        // 原地编辑的附件快照：文本类附件随消息落 JSONL，重开应用后仍能还原成 chip
        //（媒体与引用由既有字段 / content 前缀承载，这里不重复存）。
        const inlineAttachments = deps.messageKit.snapshotAttachments(textAttachments);
        if (inlineAttachments.length) userMessage.attachments = inlineAttachments;
        if(layout) userMessage.composerLayout=layout;
        // privacyInfo 在 push 前挂好（含在 JSONL 首写与指纹内），正文原文绝不改写。
        const activeExempt = attachTurnUserPrivacyInfo(userMessage, privacyAttachOpts);
        if (opts.app && typeof opts.app === 'object') {
            userMessage.app = deps.messageKit.normalizeApp(opts.app);
        }
        session.messages.push(userMessage);
        // 消费点 3（§4.14.4）：起轮前把信箱里的待投通知一并带上——覆盖「通知刚挂上、用户同时
        // 手动发了一条」的滞留竞态。顺序固定为「用户消息 → notices → 系统提醒」。
        if (!bridgeAnswer) deps.messageKit.foldNotices(session);
        deps.messageKit.titleFromText(session, value || '图片对话');
        // 标题生成与主对话流并行（别家四家一致）：用户消息一落盘就发起，不等第一轮回复完成
        //（标题只用首条用户消息，提前触发不损失信息）。
        if (!bridgeAnswer) deps.messageKit.autoTitle(session);
        // 用户在这个会话里说话了：之前后台结束留下的未读标记立刻作废。
        deps.sessions.clearUnread(session);
        deps.ui.notify({type: 'session-list-dirty'});
        // 这条消息用哪个模型，就把它固定成该会话自己的选择（其他会话不受影响）。
        // 回落值（会话绑定的账号/条目已失效）不 pin：那会把一次「读不到」永久改写成窗口当前
        // 账号（事故：会话的 OpenCode 账号被静默换成 Deepseek，且无任何留痕）。
        if (!modelRef.fallback) deps.requestCfg.pinModel(session, profile, entry);
        deps.persist.logSave(session);
        const scope = aiScopeOf(session);
        // 权限档缺失时 currentScopeOf 兜底 read（安全），但只在会话本来就有合法档位时才写回：
        // 否则一次读侧残缺就会把 full 永久降成 read（当时的工具集也随之只剩只读）。
        if (AI_SCOPES.includes(session.scope)) session.scope = scope;
        const assistant = deps.messageKit.newAssistant(profile, entry);
        assistant.planMode = !!session.planMode;
        session.messages.push(assistant);
        session.round = (Number(session.round) || 0) + 1;
        const baseRound = session.round;

        run = deps.streams.attach({
            sessionId: session.id,
            baseRound,
            roundNo: 0,
            compactPinned: opts.compactProof?.pins,
            roundId: session.id + '#' + baseRound + '-0',
            assistant,
            startedAt: turnStartedAt,
            // 本轮改动记录的起点：收尾时据此切出「本轮」写过的文件。
            changesMark: deps.messageKit.changesSnapshot(session),
            thinkStartedAt: 0,
            roundStartedAt: 0,
            firstTokenAt: 0,
            renderTimer: 0,
            finished: false,
            stopped: false,
            toolCalls: new Map(),
            goalStop: false,
            continuousGoalRun: session._continuousGoalRun,
            continuousGoalWake: !!(opts.app && opts.app.kind === 'continuous-goal'),
            continuousGoalOnlyTool: false,
            tools: bridgeAnswer ? [] : deps.scope.tools(scope, !!session.planMode, session),
            bridgeAnswer,
            profileCfg: turnProfileCfg,
            privacyExemptValues: activeExempt,
            // 本轮实际使用的模型条目（对象引用即 config.profiles 里的那条）：
            // 服务端给出 max_tokens 上界时用它精确回写输出窗口，不靠模型名反查。
            modelEntry: entry,
            // 账号分组轮换：本轮跟随的组（'' = 固定成员 / 无组）。发送失败时回合执行器
            // 据此换成员重发（profileCfg.accountId = 本轮实际成员）。
            accountGroupId: deps.requestCfg.followingId ? String(deps.requestCfg.followingId(session) || '') : '',
            systemPrompt: AI_DEFAULT_SYSTEM_PROMPT,
            baseSystemPrompt: AI_DEFAULT_SYSTEM_PROMPT,
            scope,
            plan: !!session.planMode,
            leaseHeld,
        });
        if(layout?.entities?.length && !bridgeAnswer) bindObjectTurn(run,userMessage);
        // 只绑定原流对象，不进入展开副本、诊断快照或序列化结果。
        if (writeStamp) Object.defineProperty(run, 'writeStamp', {value: writeStamp, configurable: true});
        } catch (e) {
            // 起轮前半段抛错：把还没挂到 stream 上的租约还回去，避免泄漏到进程退出。
            if (run && run.leaseHeld) run.leaseHeld = false;
            if (leaseHeld) {
                leaseHeld = false;
                await deps.lease.releaseNow(session.id);
            }
            throw e;
        }
        // 只渲染「用户正在看的会话」：后台注入不改用户视图、不强开面板，
        // 完成经会话列表未读标记提示（§4.13.2）。
        const viewed = deps.view.visible(session.id);
        if (viewed) {
            if (opts.preserveScroll) {
                // 后台唤醒（通知冲刷 / 排队消息轮末发送）：用户可能正上翻阅读，不抢滚动位置——
                // 贴底态照常跟随（stickBottom 为 true 时 keepScroll 渲染仍会贴底），上翻态保持原位，
                // 底下靠滚动按钮提示有新内容。
                deps.ui.notify({type: 'messages-dirty', sessionId:session.id, keepScroll: true});
            } else {
                deps.ui.notify({type: 'stick-bottom', sessionId:session.id});
                deps.ui.notify({type: 'messages-dirty', sessionId:session.id});
            }
            deps.ui.notify({type: 'streaming-ui', sessionId:session.id});
            deps.ui.notify({type: 'overlays-position', sessionId:session.id});
        }
        // 会话列表立刻出现「生成中」标记（按会话独立显示，其他会话的流不受影响）
        deps.ui.notify({type: 'session-list-dirty'});
        // 回合在飞标记随这次 meta 落盘：进程被外部强杀时来不及走收尾，标记残留在
        // meta.json，下次读盘据此挂「回合中断」横幅。finishStream（含用户停止的
        // 1.2s 兜底）会清掉它——只有「没走收尾的死亡」才留痕。
        session.turnInFlight = true;
        // 用户没点横幅的「继续」而是直接发新消息：中断横幅一并收掉
        session._interruptNotice = false;
        // 先把用户消息与占位 assistant 落盘：即使流事件丢失、应用崩溃或磁盘重读打断，
        // 会话也不会只剩一个空壳（定时任务/后台注入尤其明显）。
        deps.persist.sessions();
        // UI 侧同点动作（清输入框、收起斜杠菜单）：由 submitText 传入，内核不碰 DOM 输入区。
        // 输入区提交已在起轮前同步清空正文与附件，这里通常只剩「非输入区来源」的清空与草稿作废。
        if (typeof opts.onStarted === 'function') opts.onStarted();

        let bundle: {text: string; meta: unknown} = {text: AI_DEFAULT_SYSTEM_PROMPT, meta: null};
        const attachmentList = textAttachments.slice();
        if (!bridgeAnswer) try {
            bundle = experiment && frozenTurn
                ? await experiment.assembleFrozen(session, frozenTurn, () => !isCancelled() && !staleContext() &&
                    deps.streams.get(session.id) === run && !run.stopped)
                : await deps.prompt.assemble(session, attachmentList);
        } catch (e) {
            deps.notices.note(session.id, '上下文注入失败：' + (((e as any) && (e as any).message) || e), true);
        }
        if (experiment && (isCancelled() || staleContext() || deps.streams.get(session.id) !== run || run.stopped)) {
            // 此处用户消息已落盘，只停止原占位。不跑成功收尾（自动队列/压缩/预测），
            // 不让当前 run 被顶替或已注销后的迟到组包释放继任者按 sessionId 持有的租约。
            if (!run.finished) {
                run.finished = true;
                run.stopped = true;
                if (run.renderTimer) clearTimeout(run.renderTimer);
                run.renderTimer = 0;
                if (run.assistant.status === 'streaming') run.assistant.status = 'stopped';
                if (deps.streams.get(session.id) === run) {
                    experiment.detach(run);
                    if (deps.sessions.byId(session.id) === session) {
                        session.turnInFlight = false;
                        deps.persist.sessions();
                    }
                    if (run.leaseHeld) {
                        run.leaseHeld = false;
                        deps.lease.releaseTurn(session.id);
                    }
                    deps.ui.notify({type: 'session-list-dirty'});
                    if (!isCancelled() && staleContext() && deps.sessions.byId(session.id) === session) {
                        deps.notices.note(session.id, '本轮未发送：工作区、权限或注入设置已变化。', true);
                    }
                    if (deps.view.visible(session.id)) {
                        deps.ui.notify({type: 'messages-dirty', sessionId:session.id});
                        deps.ui.notify({type: 'streaming-ui', sessionId:session.id});
                    }
                }
            }
            return {ok: true, run, ended: true};
        }
        if (!bridgeAnswer) deps.prompt.remember(session.id, bundle);
        if (viewed) deps.ui.notify({type: 'context-count-dirty', sessionId:session.id});
        if (deps.streams.get(session.id) !== run || run.stopped) {
            // 兜底不变量：被顶替 / 已停止的轮，占位 assistant 不能留在 'streaming'——
            // 否则消息区的「…」永远转下去（忙复查在位时这条只是保险）。
            if (run.assistant.status === 'streaming') {
                run.assistant.status = 'stopped';
                deps.persist.sessions();
                if (deps.view.visible(session.id)) deps.ui.notify({type: 'messages-dirty', sessionId:session.id});
            }
            if (run.leaseHeld) {
                run.leaseHeld = false;
                deps.lease.releaseTurn(session.id);
            }
            return {ok: true, run, ended: true};
        }
        if ('promptForTools' in bundle) Object.assign(run, {promptForTools: bundle.promptForTools});
        run.baseSystemPrompt = bundle.text;
        run.systemPrompt = bundle.text;
        deps.startRound(run);
        return {ok: true, run};
    }

    return {startSessionTurnInner};
}
