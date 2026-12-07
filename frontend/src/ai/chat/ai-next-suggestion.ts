// ai-next-suggestion.ts：预测下一句（主动推荐）的协调器。
//
// 方案：docs/finished-plans/ai-next-suggestion.md。本模块只做「一次预测」的生命周期：
// 来源快照 → 轮末检查点 → 一次受约束的请求 → 清洗 → 输入框预览 → Tab 采纳。
// 请求构造与最终约束在 Go（internal/aitransport/predict.go）：前端不拼 tool_choice /
// 预算 / 缓存策略，只声明 predictNext 并复用来源的账号、端点与工具定义。
//
// 四条不变量（事故都是从这里跑的）：
//  ① 身份独立：请求 ID 用 ai-predict- 前缀，不带会话 id——AIStop(会话 id) 按前缀取消，
//     带上会把预测和主对话一起误杀；各窗口只认自己登记的完整 ID，其余静默吞掉。
//  ② 同轮一次：同一 sessionId+roundId 最多发起一次，重复完成事件不再发。
//  ③ 代次失效：任何输入 / 会话 / 面板 / 模型 / 压缩 / 排队变化都 bump 代次并取消在途；
//     发布与采纳前都重读状态与代次，迟到的 done 无法复活旧建议。
//  ④ 只给候选：发布只是覆盖层文本，采纳后才写进 textarea；未采纳内容不进草稿、不落盘。
//  ⑤ 候选按会话存放、完成按会话查找：同一窗口里主对话与子代理的轮次会交错，
//     单一槽位会让别人的 remember 顶掉本会话的候选（表现为「迟到的完成事件」）。
//     轮末用户不在这会话、或会话还在压缩时，候选转存「挂起」，切回后补一次。
import type {AIAppConfig} from '../core/ai-contract-types.ts';

/** 覆盖层文本上限：一句祈使句，超过 80 字的输出直接丢弃（多半是模型答话而不是建议）。 */
export const AI_SUGGEST_MAX_CHARS = 80;
/** 建议有效期：到期立即隐藏，避免用户看到上一轮的建议再按 Tab（3 分钟，够离开再回来）。 */
export const AI_SUGGEST_TTL_MS = 180_000;
/**
 * 请求总期限：与 Go 侧 PredictTimeout 同口径，前端到点停止展示并按完整 ID 取消。
 * 2026-12-07 由 8 秒放宽到 20 秒：预测请求要把整段上下文（实测 166–528 条消息 + 91 个
 * 工具定义）重发一遍，第三方网关的首 token 就要 5–8 秒（当日唯一成功的一次 7.759s，
 * 另外三次在 8 秒整被掐断）。建议不阻塞任何主流程，晚到十几秒仍可采纳。
 */
export const AI_SUGGEST_TIMEOUT_MS = 20_000;
/*
 * 挂起窗口：轮末用户不在这个会话（或正在压缩）时不丢候选，转存到「挂起」表，
 * 等切回该会话 / 打开面板 / 压缩结束时补发一次。10 分钟足够离开再回来，再久就没意义了。
 */
export const AI_SUGGEST_PARK_TTL_MS = 600_000;
const PARK_TTL_MS = AI_SUGGEST_PARK_TTL_MS;
/** 挂起表容量：同一窗口通常只在一个会话里看，多出来的（子代理 / 并行会话）按插入序淘汰。 */
const PARK_LIMIT = 2;
/** 候选表容量：一个窗口可能同时有多个会话在跑（主对话 + 子代理），各留一份自己的来源快照。 */
const CANDIDATE_LIMIT = 4;
/** 请求 ID 前缀（与 aitransport.PredictIDPrefix 一致）。 */
export const AI_SUGGEST_ID_PREFIX = 'ai-predict-';
/** 输出预算：与 Go 侧 PredictMaxTokens 一致。 */
export const AI_SUGGEST_MAX_TOKENS = 96;
/** 缓冲上限：只够一句建议，多出来的内容没有采纳价值。 */
const BUFFER_LIMIT = 2000;
/** 同轮去重表的容量上限（只保留最近若干轮）。 */
const SENT_KEY_LIMIT = 32;
/**
 * 轮末「会话仍忙」的重试：队列冲刷、通知投递、压缩起跑通常几百毫秒内就结束。
 * 只对 busy 重试——输入框非空 / 切走会话 / 设置关闭都是用户意图，不该反复探头。
 */
const CHECKPOINT_RETRY_MS = 800;
const CHECKPOINT_RETRY_MAX = 3;
/**
 * 这些失效原因只清预览与在途，保留挂起的完成检查点（用户还会回到那个会话）：
 * 切会话 / 开合面板 / 打字 / 组字 / 压缩起跑 / 接管。其余原因（新一轮、设置保存、
 * 会话删除等）连同挂起一起清。
 */
const KEEP_PARKED = new Set(['switch-session', 'panel-toggle', 'input', 'composing', 'compact', 'takeover']);

/**
 * 预测指令：只要求依据刚收到的答复给一句中文祈使句。
 * 不复述问题、不解释、不输出 Markdown——覆盖层只有一行纯文本的位置。
 */
export const AI_SUGGEST_PROMPT = '根据上面这条回复，用一句中文祈使句写出用户接下来最可能想做的事。'
    + '只输出这一句话，不超过 40 字，不要引号、编号、解释或任何前后缀。';

export type AINextSuggestionSnapshot = {
    sessionId: string;
    roundId: string;
    messages: any[];
    tools: any[];
    profileCfg: any;
};

/** 来源身份签名：账号 / 条目 / 条目模型 / 端点的变化都会作废候选。 */
type SourceSignature = {accountId: string; entryId: string; entryModel: string; baseURL: string};

export type AINextSuggestionDeps = {
    /** 实时读 AI 配置（只看 suggestNext；config 会被整体替换，必须活引用）。 */
    getConfig: () => AIAppConfig;
    /** 发一轮聊天（真实现是 backend.AISendChat，第五参固定 0：预测不重试）。 */
    sendChat: (id: string, cfg: any, messages: any[], tools: any[], retryMax: number) => any;
    /** 按完整 ID 取消（AIStop）。 */
    cancelChat: (id: string) => any;
    /** 辅助任务模型（设置 → AI → 辅助任务模型）；null = 回退来源模型。 */
    helperModelTarget: () => {account: any; entry: any} | null;
    /** 按账号 + 条目组装请求配置（含插件每轮补丁）。 */
    configForProfile: (account: any, entry: any) => any;
    sessionById: (id: string) => any;
    currentSession: () => any;
    isOpen: () => boolean;
    /** 会话当前生效的模型引用（{account, entry}）。 */
    sourceModelRef: (session: any) => {account?: any; entry?: any; profile?: any} | null;
    /** 输入区状态：空、附件数、输入法组字中。 */
    inputState: () => {empty: boolean; attachments: number; composing: boolean};
    /**
     * 轮末空闲判定（宿主提供，读的都是宿主闭包里的活状态）：
     * 没有在途/准备中的回合、排队/插话、压缩、待处理 ask、工具/计划审批、
     * 待投递通知，且面板正查看该会话、会话未归档未拒载。
     */
    canSuggest: (sessionId: string, roundId: string) => boolean;
    /** 目标模型的上下文窗口（0 = 未知，跳过容量判断）。 */
    contextWindowOf: (target: {account: any; entry: any}) => number;
    /** 估算追加后请求的 token 数（宿主复用现有的消息 + 工具估算）。 */
    estimateTokens: (messages: any[], tools: any[]) => number;
    /** 覆盖层显示 / 清除（宿主负责 placeholder 与 DOM）。 */
    ui: {show: (text: string) => void; clear: () => void};
    /** 诊断日志（失败留痕；预测失败不打扰用户）。 */
    warn?: (text: string) => void;
    now?: () => number;
    schedule?: (fn: () => void, ms: number) => any;
    cancelTimer?: (id: any) => void;
};

// ===== 工厂与状态（createAINextSuggestion：记忆表 / 定时器 / 失效） =====
export function createAINextSuggestion(deps: AINextSuggestionDeps) {
    const warn = deps.warn || ((text: string) => console.warn(text));
    const now = deps.now || (() => Date.now());
    const schedule = deps.schedule || ((fn: () => void, ms: number) => setTimeout(fn, ms));
    const cancelTimer = deps.cancelTimer || ((id: any) => clearTimeout(id));

    // 来源快照：按会话各留一份——同一窗口里主对话与子代理 / 并行会话的轮次会交错，
    // 单一槽位会让后起的 remember 顶掉本会话刚提交的候选。
    const candidates = new Map<string, AINextSuggestionSnapshot & {source: SourceSignature}>();
    // 在途预测。
    let job: {
        id: string;
        sessionId: string;
        roundId: string;
        source: SourceSignature;
        buffer: string;
        gen: number;
        timer: any;
    } | null = null;
    // 当前展示的建议。
    let shown: {text: string; sessionId: string; roundId: string; gen: number; expiresAt: number; timer: any} | null = null;
    // 挂起的完成检查点：轮末用户不在这个会话 / 会话还在压缩时转存，回到空闲时补发一次。
    const parked = new Map<string, {snapshot: AINextSuggestionSnapshot & {source: SourceSignature}; meta: any; at: number}>();
    // 输入 / 会话 / 面板 / 模型的修订代次：任何失效动作都 +1。
    let gen = 0;
    // 已发起过的 sessionId+roundId：重复完成事件不再发请求。
    const sent = new Set<string>();
    // 轮末「会话仍忙」的重试登记（只对 busy 重试，任何失效动作都会取消它）。
    let pendingRetry: {timer: any} | null = null;

    function enabled() {
        const config = deps.getConfig() || ({} as AIAppConfig);
        return config.suggestNext !== false;
    }

    function sourceSignature(session: any): SourceSignature {
        const ref = deps.sourceModelRef(session) || {};
        const account = ref.account || ref.profile || {};
        const entry = ref.entry || {};
        return {
            accountId: String(account.id || ''),
            entryId: String(entry.id || ''),
            entryModel: String(entry.model || ''),
            baseURL: String(account.baseURL || ''),
        };
    }

    function sameSignature(a: SourceSignature, b: SourceSignature) {
        return a.accountId === b.accountId && a.entryId === b.entryId &&
            a.entryModel === b.entryModel && a.baseURL === b.baseURL;
    }

// ===== 候选生成与过滤（clone / blockReason / complete / canPublish） =====
    function cloneMessages(list: any[]) {
        return (Array.isArray(list) ? list : []).map((message: any) => {
            if (!message || typeof message !== 'object') return message;
            const out = {...message};
            if (Array.isArray(message.images)) out.images = message.images.map((item: any) => ({...item}));
            if (Array.isArray(message.videos)) out.videos = message.videos.map((item: any) => ({...item}));
            if (Array.isArray(message.toolCalls)) out.toolCalls = message.toolCalls.map((item: any) => ({...item}));
            return out;
        });
    }

    function cloneTools(list: any[]) {
        return (Array.isArray(list) ? list : []).map((tool: any) => (tool && typeof tool === 'object' ? {...tool} : tool));
    }

    function newId() {
        const cryptoApi = (globalThis as any).crypto;
        if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return AI_SUGGEST_ID_PREFIX + cryptoApi.randomUUID();
        return AI_SUGGEST_ID_PREFIX + now().toString(36) + '-' + Math.random().toString(36).slice(2);
    }

    function cancelTimerOf(handle: any) {
        if (handle) cancelTimer(handle);
    }

    /**
     * 诊断出口：每一种「没有建议」都要能在调试控制台看到一句话。
     * 之前整条链路静默（Go 白名单拒绝、来源不可复用、宿主忙），用户无法区分
     * 「功能没开」与「开了但每次都被丢」，只能得出「根本没生效」。
     * 走 warn（stderr），不进 stdout——测试路径上的纯文本会污染 node --test 的结果帧。
     */
    function skip(reason: string, detail?: string) {
        warn('[AI 预测] 跳过：' + reason + (detail ? '（' + detail + '）' : ''));
    }

    function clearShown() {
        if (!shown) return;
        cancelTimerOf(shown.timer);
        shown = null;
        // 忽略原因：覆盖层清理失败只影响展示，不能阻断建议生命周期。
        try { deps.ui.clear(); } catch (e) {}
    }

    function clearJob(cancel: boolean) {
        if (!job) return;
        const id = job.id;
        cancelTimerOf(job.timer);
        job = null;
        if (cancel) {
            // 忽略原因：取消失败只会让请求多跑一会儿，20 秒期限会兜住。
            try { deps.cancelChat(id); } catch (e) {}
        }
    }

    function clearPendingRetry() {
        if (!pendingRetry) return;
        cancelTimerOf(pendingRetry.timer);
        pendingRetry = null;
    }

    /** 只清一个会话的候选 / 挂起（未指定会话时清全部）。 */
    function dropCandidates(sessionId?: string) {
        if (sessionId) {
            candidates.delete(String(sessionId));
            parked.delete(String(sessionId));
            return;
        }
        candidates.clear();
        parked.clear();
    }

    /**
     * 任何会让预览 / 在途失效的变化都走这里：bump 代次、清预览、取消在途。
     *
     * 候选与挂起只在「来源本身作废」时清（新一轮 / 设置保存 / 会话删除）：`switch-session`
     * / `panel-toggle` / `compact` / 输入事件只清预览与在途——轮末的完成检查点要照常创建，
     * 用户不在该会话时还会挂起到切回 / 重开面板 / 压缩结束再补发（见 resume）。压缩尤其
     * 不能连候选一起清：自动压缩的定时器先于完成检查点起跑，清掉候选就永远补不回来。
     * 传 sessionId 时只作用于该会话：另一个会话（含子代理）的新一轮不该清掉本会话的候选。
     */
    function invalidate(reason?: string, sessionId?: string) {
        gen += 1;
        clearShown();
        clearJob(true);
        clearPendingRetry();
        if (sessionId) {
            dropCandidates(sessionId);
            return;
        }
        if (KEEP_PARKED.has(String(reason || ''))) return;
        dropCandidates();
    }

    /**
     * 主轮在 AISendChat 之前提交来源快照。只对设置开启且有实际请求的轮保留候选；
     * 同一会话的新一轮会覆盖自己上一轮的候选（别的会话的候选不动）。
     * 子代理会话（`parentSessionId`）不建候选：它们不会成为面板的当前会话，
     * 建了也只会白克隆一份消息历史、再挤掉主会话的槽位。
     */
    function remember(snapshot: AINextSuggestionSnapshot) {
        if (!snapshot || !snapshot.sessionId) return;
        const id = String(snapshot.sessionId);
        candidates.delete(id);
        if (!enabled()) return;
        if (!snapshot.roundId) return;
        const session = deps.sessionById(id);
        if (!session || session.parentSessionId) return;
        if (candidates.size >= CANDIDATE_LIMIT) {
            const oldest = candidates.keys().next().value;
            if (oldest !== undefined) candidates.delete(oldest);
        }
        candidates.set(id, {
            sessionId: id,
            roundId: String(snapshot.roundId),
            messages: cloneMessages(snapshot.messages),
            tools: cloneTools(snapshot.tools),
            profileCfg: {...(snapshot.profileCfg || {})},
            source: sourceSignature(session),
        });
    }

    /** 清洗模型输出：只留第一行，去引号 / 「建议」前缀，压空白；标签与 JSON 残片丢弃。 */
    function cleanSuggestion(raw: string) {
        let text = String(raw == null ? '' : raw).replace(/\r/g, '');
        const firstLine = text.split('\n').map((line) => line.trim()).find((line) => !!line) || '';
        text = firstLine
            .replace(/^[\s"'“”‘’「」『』]+/, '')
            .replace(/[\s"'“”‘’「」『』。]+$/, '')
            .replace(/^(?:建议(?:回复|回答|下一步)?|下一步|你可以|您可以|您可以回复)[：:]\s*/, '')
            .replace(/\s+/g, ' ')
            .trim();
        if (!text) return '';
        if (text.length > AI_SUGGEST_MAX_CHARS) return '';
        // 标签 / JSON 残片 / 代码围栏：覆盖层展示这些只会误导用户。
        if (/^[[{]/.test(text) || /<\/?[a-z][^>]*>/i.test(text) || /^```/.test(text)) return '';
        return text;
    }

    /** 发起前的来源与容量检查。返回 null 表示可以发，否则返回原因。 */
    function blockReason(snapshot: AINextSuggestionSnapshot & {source: SourceSignature}, assistant: any) {
        if (!enabled()) return 'disabled';
        if (!deps.isOpen()) return 'panel-closed';
        const session = deps.sessionById(snapshot.sessionId);
        if (!session) return 'session-gone';
        const viewing = deps.currentSession();
        if (!viewing || String(viewing.id) !== snapshot.sessionId) return 'not-viewing';
        if (!sameSignature(snapshot.source, sourceSignature(session))) return 'source-changed';
        // 输入区先判：它决定「要不要重试」——会话忙可以等 0.8s，用户已经在打字就不能探头。
        const input = deps.inputState();
        if (!input.empty || input.attachments > 0 || input.composing) return 'composer-busy';
        if (!deps.canSuggest(snapshot.sessionId, snapshot.roundId)) return 'busy';
        if (!String((assistant && assistant.content) || '').trim()) return 'empty-reply';
        return '';
    }

    /** blockReason 的代码 → 人话（诊断日志用）。 */
    const BLOCK_TEXT: {[key: string]: string} = {
        'disabled': '设置已关闭',
        'panel-closed': '面板未打开',
        'session-gone': '会话已不存在',
        'not-viewing': '当前查看的不是该会话',
        'source-changed': '来源模型 / 端点已变化',
        'busy': '会话仍在忙（队列 / 通知 / 压缩 / 审批）',
        'composer-busy': '输入框非空、正在组字或有附件',
        'empty-reply': '本轮回复为空',
    };

    /**
     * 主轮自然结束的检查点（由回合执行器在 finishStream 末尾调用）。
     * 只在「自然完成 + 来源可复用」时进入检查点；用户不在该会话 / 会话还在忙时挂起，
     * 等回到空闲再补一次（见 resume）。其余情况记一句跳过原因。
     */
    function complete(meta: any) {
        if (!meta) return;
        const sessionId = String(meta.sessionId || '');
        const snapshot = candidates.get(sessionId);
        if (!snapshot) {
            if (enabled()) skip('没有来源快照', '本轮未建立候选（后台会话 / 面板未查看 / 工具续轮）');
            return;
        }
        // 先比对再消费：finishStream 的 complete 是延后一 tick 的，期间同一会话可能已经
        // 开始新一轮并 remember 了新候选。旧轮的迟到 meta 不许把新候选清掉。
        if (String(meta.roundId || '') !== snapshot.roundId) {
            skip('迟到的完成事件与当前候选不匹配', 'meta=' + String(meta.roundId || '') + ' 候选=' + snapshot.roundId);
            return;
        }
        candidates.delete(sessionId);
        if (meta.stopped || meta.status !== 'done' || meta.finishReason !== 'stop') {
            skip('本轮不是自然结束', 'status=' + String(meta.status) + ' finish=' + String(meta.finishReason) + ' stopped=' + String(!!meta.stopped));
            return;
        }
        if (meta.naturalEnd !== true || meta.sourceReusable !== true) {
            skip('来源不可复用', 'naturalEnd=' + String(meta.naturalEnd === true) + ' sourceReusable=' + String(meta.sourceReusable === true));
            return;
        }
        runCheckpoint(snapshot, meta, 0, gen);
    }

    /**
     * 检查点判定 + 发送。轮末常有一小段「忙」窗口（队列冲刷 / 通知投递 / 压缩起跑），
     * 半秒后通常就空闲了：只对 busy 每 800ms 重试一次、最多 3 次；其余原因（输入框非空、
     * 设置关闭）是用户意图，立即放弃。任何失效都会 bump gen 并取消重试。
     *
     * 重试用完仍忙、或用户根本不在这个会话（切到别的会话 / 面板关着）时**挂起**而不是丢弃：
     * 这两个理由都会在用户切回会话、重新打开面板或压缩结束后消失（resume 会再判一次）。
     * 输入框非空 / 来源变化 / 会话被删是「这次真的不该给」，不挂起。
     */
    function runCheckpoint(snapshot: any, meta: any, attempt: number, at: number) {
        if (gen !== at) return;
        const key = snapshot.sessionId + '|' + snapshot.roundId;
        if (job) {
            skip('已有在途预测');
            return;
        }
        if (sent.has(key)) return;
        const reason = blockReason(snapshot, meta.assistant || {});
        if (reason) {
            if (reason === 'busy' && attempt < CHECKPOINT_RETRY_MAX) {
                clearPendingRetry();
                const rec: {timer: any} = {timer: 0};
                rec.timer = schedule(() => {
                    if (pendingRetry !== rec) return;
                    pendingRetry = null;
                    runCheckpoint(snapshot, meta, attempt + 1, at);
                }, CHECKPOINT_RETRY_MS);
                pendingRetry = rec;
                return;
            }
            if (reason === 'busy' || reason === 'not-viewing' || reason === 'panel-closed') {
                park(snapshot, meta);
                skip(BLOCK_TEXT[reason] || reason, reason + (attempt ? '，已重试 ' + attempt + ' 次' : '') + '，已挂起待补发');
                return;
            }
            skip(BLOCK_TEXT[reason] || reason, reason + (attempt ? '，已重试 ' + attempt + ' 次' : ''));
            return;
        }
        sendPrediction(snapshot, meta);
    }

    /** 挂起一个已完成、但当时不该发的检查点（同一会话只留最新一个；超容量按插入序淘汰）。 */
    function park(snapshot: any, meta: any) {
        const id = String(snapshot.sessionId);
        const prev = parked.get(id);
        if (prev && prev.snapshot === snapshot) return;
        // 子代理会话永远成不了面板的当前会话，挂起只是白占槽位（它们轮末最频繁）。
        const session = deps.sessionById(id);
        if (!session || session.parentSessionId) return;
        if (!prev && parked.size >= PARK_LIMIT) {
            const oldest = parked.keys().next().value;
            if (oldest !== undefined) parked.delete(oldest);
        }
        parked.set(id, {snapshot, meta, at: now()});
    }

    /**
     * 补发入口：宿主在「切回该会话 / 打开面板 / 压缩结束」时调用。
     * 只消费当前会话自己的挂起项，超过 PARK_TTL_MS 的直接丢掉（用户早就不在那个上下文里了）。
     */
    function resume() {
        if (!parked.size) return;
        const viewing = deps.currentSession();
        const id = viewing && viewing.id ? String(viewing.id) : '';
        if (!id || !deps.isOpen()) return;
        const record = parked.get(id);
        if (!record) return;
        if (now() - record.at > PARK_TTL_MS) {
            parked.delete(id);
            skip('挂起的检查点已过期', '离开 ' + Math.round((now() - record.at) / 1000) + 's');
            return;
        }
        parked.delete(id);
        runCheckpoint(record.snapshot, record.meta, 0, gen);
    }

    /** 组装并发出一次预测请求（判定已在 runCheckpoint 里通过）。 */
    function sendPrediction(snapshot: any, meta: any) {
        const assistant = meta.assistant || {};
        const key = snapshot.sessionId + '|' + snapshot.roundId;
        const session = deps.sessionById(snapshot.sessionId);
        const ref = deps.sourceModelRef(session) || {};
        const helper = deps.helperModelTarget();
        const target = helper && helper.account && helper.entry ? helper : {account: ref.account || ref.profile, entry: ref.entry};
        if (!target.account || !target.entry) {
            skip('没有可用的目标模型');
            return;
        }
        // 没有辅助模型时直接复用来源快照的 profileCfg：它就是要发的那份配置（含插件每轮
        // 补丁与请求头）。重新 configForProfile 会再跑一次插件 prepare，预测的 ExtraBody
        // 可能与来源实际发出的不是同一份，来源同源就只剩 Go 的最终约束兜底了。
        // 有辅助模型时才按辅助账号/条目重新解析。
        let cfg: any;
        try {
            cfg = helper && helper.account && helper.entry
                ? deps.configForProfile(helper.account, helper.entry)
                : {...snapshot.profileCfg};
            cfg = Object.assign(cfg, {predictNext: true, maxTokens: AI_SUGGEST_MAX_TOKENS});
        } catch (e: any) {
            skip('请求配置组装失败', (e && e.message) || String(e));
            return;
        }
        const messages = snapshot.messages
            .map((message: any) => ({...message}))
            .concat([
                {
                    role: 'assistant',
                    content: String(assistant.content || ''),
                    ...(assistant.reasoning ? {thinking: String(assistant.reasoning)} : {}),
                    ...(assistant.thinkingSignature ? {thinkingSignature: String(assistant.thinkingSignature)} : {}),
                },
                {role: 'user', content: AI_SUGGEST_PROMPT},
            ]);
        const windowSize = Number(deps.contextWindowOf(target));
        if (windowSize > 0) {
            const estimate = Number(deps.estimateTokens(messages, snapshot.tools)) + AI_SUGGEST_MAX_TOKENS;
            if (!Number.isFinite(estimate) || estimate > windowSize) {
                skip('上下文窗口不足', String(estimate) + '/' + String(windowSize));
                return;
            }
        }

        const id = newId();
        const at = gen;
        sent.add(key);
        while (sent.size > SENT_KEY_LIMIT) {
            const oldest = sent.values().next().value;
            if (oldest === undefined) break;
            sent.delete(oldest);
        }
        job = {
            id,
            sessionId: snapshot.sessionId,
            roundId: snapshot.roundId,
            source: snapshot.source,
            buffer: '',
            gen: at,
            timer: schedule(() => {
                if (!job || job.id !== id) return;
                warn('[AI 预测] 超时（' + (AI_SUGGEST_TIMEOUT_MS / 1000) + 's），已取消');
                clearJob(true);
            }, AI_SUGGEST_TIMEOUT_MS),
        };
        try {
            const result = deps.sendChat(id, cfg, messages, snapshot.tools, 0);
            if (result && typeof result.then === 'function') {
                result.then(() => {
                    // 绑定层登记流与 Promise 决议之间有窗口：用户在决议前打字/切会话会把
                    // job 清掉，此刻再补一次取消，避免 Go 侧孤儿请求占满 8 秒与预测名额。
                    if (job && job.id === id) return;
                    try { deps.cancelChat(id); } catch (e) { /* 忽略原因：请求已经结束，补取消失败无副作用。 */ }
                }).catch((e: any) => {
                    if (!job || job.id !== id) return;
                    // 绑定层拒绝（配置 / 消息 / 工具定义校验失败）或请求异常：清掉在途状态。
                    // Go 侧已按跳过原因留了日志，这里补一条前端侧记录。
                    warn('[AI 预测] 请求被拒绝：' + ((e && e.message) || String(e)));
                    clearJob(false);
                });
            }
        } catch (e: any) {
            clearJob(false);
            warn('[AI 预测] 请求异常：' + ((e && e.message) || e));
        }
    }

    /** 发布前的最终复核：返回空串 = 通过；否则给出原因（诊断日志）。 */
    function publishBlockReason(pending: any) {
        if (pending.gen !== gen) return 'generation-changed';
        if (!enabled()) return 'disabled';
        if (!deps.isOpen()) return 'panel-closed';
        const session = deps.currentSession();
        if (!session || !session.id) return 'no-session';
        // 预设在 A 会话发起，done 到达时用户可能已切到 B：不能把 A 的建议贴到 B。
        // （切会话的失效已挂在 setActiveSessionId，这里再按 sessionId 硬校验一次。）
        if (String(session.id) !== pending.sessionId) return 'session-changed';
        if (!sameSignature(pending.source, sourceSignature(session))) return 'source-changed';
        const input = deps.inputState();
        if (!input.empty || input.attachments > 0 || input.composing) return 'composer-busy';
        return '';
    }

// ===== 发布与流式事件（publish / handleStreamEvent / adopt / snapshot） =====
    function publish(pending: any) {
        const text = cleanSuggestion(pending.buffer);
        const roundId = String(pending.roundId || '');
        clearJob(false);
        if (!text) {
            skip('模型输出无法作为建议', '原始 ' + String((pending && pending.buffer) || '').length + ' 字（含标签 / JSON / 超长）');
            return;
        }
        const blocked = publishBlockReason(pending);
        if (blocked) {
            skip('发布前复核未通过', blocked);
            return;
        }
        const session = deps.currentSession();
        if (!session) return;
        if (!deps.canSuggest(String(session.id), roundId)) {
            skip('发布前会话已忙', 'busy');
            return;
        }
        gen += 1;
        const record: any = {
            text,
            sessionId: String(session.id),
            roundId,
            source: pending.source,
            gen,
            expiresAt: now() + AI_SUGGEST_TTL_MS,
            timer: 0,
        };
        record.timer = schedule(() => {
            if (shown !== record) return;
            clearShown();
        }, AI_SUGGEST_TTL_MS);
        shown = record;
        try {
            deps.ui.show(text);
        } catch (e) { /* 忽略原因：覆盖层写入失败不影响建议生命周期。 */ }
    }

    /**
     * 流式事件认领：命中本窗口的预测返回 true；别窗口的预测同样返回 true（静默吞掉，
     * 不能让它落进主对话的提示分支）；非预测事件返回 false。
     */
    function handleStreamEvent(name: string, payload: any) {
        const id = payload && payload.id;
        if (typeof id !== 'string' || !id.startsWith(AI_SUGGEST_ID_PREFIX)) return false;
        if (!job || job.id !== id) return true;
        switch (name) {
            case 'ai-chunk':
                if (payload.delta) job.buffer = (job.buffer + String(payload.delta)).slice(0, BUFFER_LIMIT);
                return true;
            case 'ai-think':
                return true;
            case 'ai-toolcall':
                // 服务端无视 tool_choice：整条建议不可信。
                warn('[AI 预测] 端点忽略了 tool_choice（返回工具调用），建议已丢弃');
                clearJob(true);
                return true;
            case 'ai-done':
                if (payload.naturalEnd !== true) {
                    skip('预测以非自然终态结束', 'finishReason=' + String(payload.finishReason || ''));
                    clearJob(false);
                    return true;
                }
                publish(job);
                return true;
            case 'ai-error':
                warn('[AI 预测] 失败：' + String((payload && payload.message) || '未知错误'));
                clearJob(false);
                return true;
            default:
                return true;
        }
    }

    /** Tab 采纳终检失败：记原因并清预览（失败时保留正常 Tab 导航）。 */
    function adoptFail(reason: string) {
        skip('Tab 采纳终检未通过', reason);
        clearShown();
        return null;
    }

    /** Tab 采纳：终检全部通过才返回文本；失败保留正常 Tab 导航。 */
    function adopt() {
        if (!shown) return null;
        const record: any = shown;
        if (record.gen !== gen || now() >= record.expiresAt) return adoptFail(record.gen !== gen ? 'generation-changed' : 'expired');
        if (!enabled() || !deps.isOpen()) return adoptFail(enabled() ? 'panel-closed' : 'disabled');
        const session = deps.currentSession();
        if (!session || String(session.id) !== record.sessionId) return adoptFail('session-changed');
        // 浮窗改配置只重读磁盘、不会触发面板保存；采纳前再核一次来源签名，
        // 防止模型/端点已经变了还把旧建议填进去。
        if (record.source && !sameSignature(record.source, sourceSignature(session))) return adoptFail('source-changed');
        const input = deps.inputState();
        if (!input.empty || input.attachments > 0 || input.composing) return adoptFail('composer-busy');
        if (!deps.canSuggest(record.sessionId, record.roundId)) return adoptFail('busy');
        const text = record.text;
        clearShown();
        return text;
    }

    /** 只读快照（测试与诊断用）。 */
    function snapshot() {
        return {
            hasCandidate: candidates.size > 0,
            inflight: !!job,
            showing: shown ? shown.text : '',
            generation: gen,
            sentKeys: sent.size,
            parked: parked.size,
        };
    }

    return {remember, complete, invalidate, resume, handleStreamEvent, adopt, snapshot};
}
