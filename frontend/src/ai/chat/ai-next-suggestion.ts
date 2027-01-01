// ai-next-suggestion.ts：预测下一句（主动推荐）的协调器。
//
// 方案：docs/finished-plans/ai-next-suggestion.md。本模块只做「一次预测」的生命周期：
// 来源快照 → 轮末检查点 → 一次受约束的请求 → 清洗 → 输入框预览 → Tab 采纳。
// 请求构造与最终约束在 Go（internal/aitransport/predict.go）：前端不拼 tool_choice /
// 预算 / 缓存策略，只声明 predictNext 并复用来源的账号或已配置的辅助模型，工具列表始终为空。
//
// 四条不变量（事故都是从这里跑的）：
//  ① 身份独立：请求 ID 用 ai-predict- 前缀，不带会话 id——AIStop(会话 id) 按前缀取消，
//     带上会把预测和主对话一起误杀；各窗口只认自己登记的完整 ID，其余静默吞掉。
//  ② 同轮一次：同一 sessionId+roundId 最多发起一次，重复完成事件不再发。
//  ③ 建议按会话常驻：生成后存进本会话的槽位，**保留到该会话开新一轮**（或设置关闭）。
//     切模型 / 换账号 / 换端点都**不作废**已有建议——它只是一句用户会说的话，与模型无关
//     （实测切换模型后建议消失是 bug）。Tab 采纳只是把文字写进输入框，记录仍在——用户删掉
//     那段文字建议会再出现。它不写草稿，只有主动评价才会将建议原句保存到本地统计库。
//  ④ 显示是纯函数：当前会话有建议 + 面板打开 + 输入框空（无附件、未组字）就显示，
//     否则隐藏但**不丢**——打字时藏起来，清空输入区又回来；切到别的会话看到的是它自己的，
//     切回来还是原来那条。后台会话也照常发请求：切过去就有，不必「正看着」才预测。
import {createPredictionReview} from './ai-prediction-review.ts';
import {captureSuggestionTurns, buildSuggestionContext} from './ai-suggestion-context.ts';
import {learnSuggestionBehavior, suggestionBehaviorHint} from '../../core/ai-settings/suggestion-behavior.ts';
import {learnSuggestionStyle, suggestionStyleHint} from '../../core/ai-settings/suggestion-style.ts';
import type {AIAppConfig} from '../core/ai-contract-types.ts';
import {catalogProjectionConsistentWithConfig, catalogProtocolOfProvider} from '../core/ai-config-model.ts';
import {trackAuxRequest} from '../usage/ai-aux-usage.ts';
import {helperErrorReporter, type HelperErrorNotify} from '../notify/ai-helper-error.ts';
import {applyOutboundPrivacy} from '../security/ai-privacy-gateway.ts';
import {readPrivacyOwner} from '../../core/ai-settings/privacy-policy.ts';

/** 覆盖层文本上限：一句祈使句，超过 80 字的输出直接丢弃（多半是模型答话而不是建议）。 */
export const AI_SUGGEST_MAX_CHARS = 80;
/**
 * 请求总期限：与 Go 侧 PredictTimeout 同口径，前端到点停止展示并按完整 ID 取消。
 */
export const AI_SUGGEST_TIMEOUT_MS = 20_000;
/** 请求 ID 前缀（与 aitransport.PredictIDPrefix 一致）。 */
export const AI_SUGGEST_ID_PREFIX = 'ai-predict-';
/**
 * 输出预算：与 Go 侧 PredictMaxTokens 一致。
 * 不按「一句话」的体量算——不少模型默认走思考链（实测 sensenova-6.8-flash 用 96 token 时
 * 思考就把预算吃光，finish_reason=length、正文为空）。建议正文仍由 cleanSuggestion 限 80 字。
 */
export const AI_SUGGEST_MAX_TOKENS = 512;
/** 缓冲上限：只够一句建议，多出来的内容没有采纳价值。 */
const BUFFER_LIMIT = 2000;
/** 同轮去重表的容量上限（只保留最近若干轮）。 */
const SENT_KEY_LIMIT = 32;
/** 候选表容量：一个窗口可能同时有多个会话在跑（主对话 + 并行会话），各留一份自己的来源快照。 */
const CANDIDATE_LIMIT = 4;

/**
 * 预测指令：要求「用户接下来会发的那句话」——用户口吻。
 *
 * 实测的坏输出两种，都是「模型在描述答案而不是给答案」：
 *  ① 助手结尾问「需要我按这个方案实现吗？」，模型把这句问用户的疑问句原样抄成建议；
 *  ② 模型写成旁白：「用户说「加吧」或「按这个方案实现」，这是在确认要添加联动功能」——
 *     它在解释这条建议是什么，而不是直接给出用户会发的那句话。
 * 所以指令要把「直接写那句话」讲死，并明确禁止旁白 / 解释 / 提到「用户」。
 * 但**用户自己的追问仍然允许**：「这个方案有什么风险？」「为什么不能直接改配置」也是用户会发的内容。
 */
export const AI_SUGGEST_PROMPT = '用用户自己的口吻预测下一条消息。沿用用户最近的语言、措辞和简短程度，结合最后回复和未完成的目标。'
    + '助手提问时直接回答，方案尚未选定可追问取舍，改动完成可要求验证。不要替用户授权删除、覆盖或发布。'
    + '任务已结束或没有明确下一步时只返回 <skip>。否则只写一句，中文不超过32字，其他语言不超过16词。'
    + '不要输出思考过程、旁白、编号、引号或解释，不要复述助手或用助手口吻提问。';

export type PredictionCatalogControl = {
    version: number;
    revision: number;
    protocol: string;
    model: string;
    effort: string;
    levels?: string[];
    off?: string;
    thinking?: boolean;
    budget?: boolean;
};

/** 预测来源/辅助目标的最小请求配置快照：只保留会被快照、校验或发送读取的普通 JSON 字段。 */
export type PredictionProfileConfig = {
    provider?: string;
    model?: string;
    baseURL?: string;
    apiKey?: string;
    temperature?: number;
    maxTokens?: number;
    predictNext?: boolean;
    thinking?: boolean;
    thinkingBudget?: number;
    reasoningEffort?: string;
    reasoningBody?: Record<string, unknown>;
    reasoningLevels?: string[];
    thinkingOff?: Record<string, unknown>;
    catalogControl?: PredictionCatalogControl | null;
    catalogOffRequested?: boolean;
    rpmLimit?: number;
    accountId?: string;
    idleTimeoutSec?: number;
    extraHeaders?: Record<string, unknown>;
    extraBody?: Record<string, unknown>;
    [key: string]: unknown;
};

export type AINextSuggestionSnapshot = {
    sessionId: string;
    roundId: string;
    messages: any[];
    tools: any[];
    profileCfg: PredictionProfileConfig;
};

/** 辅助任务模型目标三态：none = 未配置；ready = 已解析出账号+条目；unavailable = 已配置但失效。 */
export type HelperModelTargetState =
    | {state: 'none'}
    | {state: 'ready'; account: any; entry: any}
    | {state: 'unavailable'};

/**
 * 来源身份签名：只用于「记住来源 → 轮末检查点」之间的一致性判定（期间换了账号 / 端点 /
 * 模型 / 协议 / 平台就不发起新预测，免得拿旧快照的 profileCfg 发错地方）。**不作废已生成的建议**。
 */
type SourceSignature = {
    accountId: string;
    entryId: string;
    entryModel: string;
    baseURL: string;
    protocol: string;
    catalogPlatform: string;
};

export type AINextSuggestionDeps = {
    recordEffect?: (payload: string) => unknown;
    /** 实时读 AI 配置（config 会被整体替换，必须活引用）。 */
    getConfig: () => AIAppConfig;
    /** 发一轮聊天（真实现是 backend.AISendChat，第五参固定 0：预测不重试）。 */
    sendChat: (id: string, cfg: any, messages: any[], tools: any[], retryMax: number) => any;
    /** 按完整 ID 取消（AIStop）。 */
    cancelChat: (id: string) => any;
    /** 辅助任务模型（设置 → AI → 辅助任务模型）：三态目标；none = 跟随来源模型。 */
    helperModelTarget: () => HelperModelTargetState;
    /** 按账号 + 条目组装请求配置（含插件每轮补丁）。 */
    configForProfile: (account: any, entry: any) => any;
    sessionById: (id: string) => any;
    currentSession: () => any;
    isOpen: () => boolean;
    /** 会话当前生效的模型引用（{account, entry}）。 */
    sourceModelRef: (session: any) => {account?: any; entry?: any; profile?: any} | null;
    /** 输入区状态：空、附件数、输入法组字中（只影响**显示**，不影响请求）。 */
    inputState: () => {empty: boolean; attachments: number; composing: boolean};
    /**
     * 现在能不能为这个会话发一次预测（宿主提供，读的是活状态）：
     * 会话在、未归档；本会话没有在途/准备中的回合、没有压缩；没有子代理在跑
     * （有子代理 / 工具在途就先不抢网关）。后台会话照样可以发——不看面板与当前会话。
     */
    canSuggest: (sessionId: string, roundId: string) => boolean;
    /** 目标模型的上下文窗口（0 = 未知，跳过容量判断）。 */
    contextWindowOf: (target: {account: any; entry: any}) => number;
    /** 估算追加后请求的 token 数（宿主复用现有的消息 + 工具估算）。 */
    estimateTokens: (messages: any[], tools: any[]) => number;
    /** 覆盖层显示 / 清除（宿主负责 placeholder 与 DOM）。 */
    ui: {show: (text: string) => void; clear: () => void};
    /** 跳过与过滤仅留诊断；独立辅助模型请求报错另走通知。 */
    notifyFailure?: HelperErrorNotify;
    warn?: (text: string) => void;
    now?: () => number;
    timer?: {schedule: (fn: () => void, ms: number) => any; cancel: (id: any) => void};
};

// ===== 工厂与状态（按会话的来源快照 / 在途请求 / 已生成建议） =====
export function createAINextSuggestion(deps: AINextSuggestionDeps) {
    const warn = deps.warn || ((text: string) => console.warn(text));
    const now = deps.now || (() => Date.now());
    const schedule = deps.timer?.schedule || ((fn: () => void, ms: number) => setTimeout(fn, ms));
    const cancelTimer = deps.timer?.cancel || ((id: any) => clearTimeout(id));

    /** 来源快照：主轮发请求前提交，轮末检查点消费。按会话各留一份。 */
    const candidates = new Map<string, AINextSuggestionSnapshot & {source: SourceSignature}>();
    /** 在途预测：key 是会话 id（同一会话同时只有一个）。 */
    type PredictionJob = {
        id: string;
        sessionId: string;
        roundId: string;
        at: number;
        buffer: string;
        assistantText: string;
        sample: Omit<Parameters<typeof createPredictionReview>[0], 'ts'|'text'|'modelMs'|'truncated'>;
        cancelRequested: boolean;
        reportError?: (message: string) => void;
        timer: ReturnType<typeof setTimeout> | number;
    };
    const jobs = new Map<string, PredictionJob>();
    /**
     * 已生成的建议：key 是会话 id。**常驻**——不清 TTL，只由该会话开新一轮 / 设置关闭 /
     * 会话消失来作废（切模型 / 换账号 / 换端点不作废）。显示与否看 sync() 的那几条（面板、输入区）。
     */
    const records = new Map<string, {text: string; roundId: string; at: number; shown: boolean; adopted: boolean;
        active: boolean; elapsed: number; review: ReturnType<typeof createPredictionReview>}>();

    // 只传数值与事件名。异步写库失败不干扰建议和发送。
    function effect(at: number, suggestionEvent: string, modelMs = 0, savedChars = 0) {
        if (!deps.recordEffect) return;
        const failed = () => warn('[AI 预测] 效果统计写入失败');
        try {
            Promise.resolve(deps.recordEffect(JSON.stringify({ts: at, suggestionEvent, modelMs, savedChars})))
                .then(error => { if (error) failed(); }, failed);
        } catch { failed(); }
    }
    /** 已发起过的 sessionId+roundId：重复完成事件不再发请求。 */
    const sent = new Set<string>();

    // 每个会话独立计数。1 表示忽略一次，2、3 分别表示还要跳过两次、一次。
    const frequency = new Map<string, number>();
    function deferPrediction(id: string) {
        const stage = frequency.get(id) || 0;
        if (deps.getConfig()?.suggestAdaptive !== true || stage < 2) return false;
        if (stage === 2) frequency.set(id, 3);
        else frequency.delete(id);
        return true;
    }

    function enabled() {
        const config = deps.getConfig() || ({} as AIAppConfig);
        return config.suggestNext !== false;
    }

    /** 计划模式不进行下一句预测：轮末不请求，已生成 / 在途的建议也不展示、不可采纳。 */
    function planModeBlocked(session: any) {
        return !!(session && session.planMode === true);
    }

    function currentId() {
        const session = deps.currentSession();
        return session && session.id ? String(session.id) : '';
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
            protocol: catalogProtocolOfProvider(account.provider),
            catalogPlatform: String(account.catalogPlatform || ''),
        };
    }

    function sameSignature(a: SourceSignature, b: SourceSignature) {
        return a.accountId === b.accountId && a.entryId === b.entryId &&
            a.entryModel === b.entryModel && a.baseURL === b.baseURL &&
            a.protocol === b.protocol && a.catalogPlatform === b.catalogPlatform;
    }

// ===== 候选生成与过滤（clone / blockReason / complete） =====
    /** 复制普通 JSON 值（跳过函数/符号/原型包装与原型污染键）；非普通数据返回 undefined。 */
    function clonePlainJsonValue(value: unknown, depth = 0): unknown {
        if (value === null) return null;
        const kind = typeof value;
        if (kind === 'string' || kind === 'number' || kind === 'boolean') return value;
        if (kind !== 'object' || depth > 8) return undefined;
        if (Array.isArray(value)) {
            const out: unknown[] = [];
            for (const item of value) {
                const cloned = clonePlainJsonValue(item, depth + 1);
                if (cloned !== undefined) out.push(cloned);
            }
            return out;
        }
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) return undefined;
        const out: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
            if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
            const cloned = clonePlainJsonValue(item, depth + 1);
            if (cloned !== undefined) out[key] = cloned;
        }
        return out;
    }

    /**
     * 复制请求配置快照：catalogControl 与 levels 数组、请求头与补丁对象各成一份，
     * 后续插件 prepare / 来源调用方改原对象不会影响已记住的候选；只复制普通 JSON 数据。
     */
    function copyPredictionProfileConfig(raw: unknown): PredictionProfileConfig {
        const cloned = clonePlainJsonValue(raw, 0);
        return cloned && typeof cloned === 'object' && !Array.isArray(cloned)
            ? cloned as PredictionProfileConfig : {};
    }

    function predictionMessages(sessionId: string, history: ReturnType<typeof captureSuggestionTurns>, reply: string, windowSize: number) {
        if (!reply.trim() || !history.length) {
            skip('缺少用户文本或回复正文');
            return null;
        }
        const config = deps.getConfig();
        const behavior = config?.suggestBehavior === true && config.suggestBehaviorUse === true
            ? suggestionBehaviorHint(history.at(-1)!.user, reply) : '';
        const style = config?.suggestStyle === true ? suggestionStyleHint(sessionId, reply) : '';
        const budget = windowSize > 0 ? windowSize - AI_SUGGEST_MAX_TOKENS : 32768;
        const result = buildSuggestionContext(history, reply, AI_SUGGEST_PROMPT + behavior + style, budget, deps.estimateTokens);
        if (!result) skip('上下文窗口不足', String(windowSize));
        return result;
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

// ===== 显示层（sync / clearShown / adopt）：记录常驻，显示按需 =====
    /** 只取消该会话的在途预测（请求本身已经没有意义了）。 */
    function endJob(job: PredictionJob, cancel: boolean, outcome = cancel ? 'cancelled' : 'failed') {
        if (!job || jobs.get(job.sessionId) !== job) return;
        if (outcome) effect(job.at, outcome);
        cancelTimerOf(job.timer);
        if (jobs.get(job.sessionId) === job) jobs.delete(job.sessionId);
        if (cancel) {
            job.cancelRequested = true;
            // 忽略原因：取消失败只会让请求多跑一会儿，20 秒期限会兜住。
            try { deps.cancelChat(job.id); } catch (e) {}
        }
    }

    function predictionFailed(job: PredictionJob, message: string, cancel = false) {
        if (jobs.get(job.sessionId) !== job) return;
        endJob(job, cancel, 'failed');
        job.reportError?.(message);
    }

    type Projection = Pick<AINextSuggestionDeps,'currentSession'|'inputState'|'isOpen'|'ui'>;
    function createProjection(view:Projection, surface:'panel'|'side'='panel') {
        /** 当前已经渲染到覆盖层上的那条（只是视图态，与 records 分开）。 */
        let shown: {sessionId: string; text: string} | null = null;
        /** 清覆盖层。reason 只进诊断日志：建议「闪一下就没了」必须能查出是谁清的。 */
        function clearShown(reason?: string) {
            if (!shown) return;
            shown = null;
            // 忽略原因：覆盖层清理失败只影响展示，不能阻断建议生命周期。
            try { view.ui.clear(); } catch (e) {}
            if (reason && reason !== 'composer-busy') warn('[AI 预测] 预览已清除（' + reason + '）');
        }

        /**
         * **唯一**的显示入口：当前会话有常驻建议 + 面板打开 + 输入框空（无附件、未组字）
         * 就渲染，否则隐藏（记录保留）。切会话 / 开面板 / 打字 / 清空输入 / 发布后都调它。
         *
         * 不比对来源模型 / 账号 / 端点：切换模型只是换了下一位回答者，建议文本本身仍有效，
         * 记录保留到该会话开新一轮。
         */
        function sync() {
            const session = view.currentSession();
            const id = session && session.id ? String(session.id) : '';
            const record = id ? records.get(id) : null;
            if (!record || !enabled()) {
                clearShown(record ? 'disabled' : '');
                return;
            }
            if (planModeBlocked(session)) {
                clearShown('plan-mode');
                return;
            }
            if (!view.isOpen()) {
                clearShown('panel-closed');
                return;
            }
            const input = view.inputState();
            if (!input.empty || input.attachments > 0 || input.composing) {
                clearShown('composer-busy');
                return;
            }
            if (shown && shown.sessionId === id && shown.text === record.text) return;
            shown = {sessionId: id, text: record.text};
            try {
                view.ui.show(record.text);
                if (!record.shown) {
                    record.shown = true;
                    record.review.observe('shown');
                    effect(record.at, 'shown', record.elapsed);
                }
            } catch (e) { /* 忽略原因：覆盖层写入失败不影响建议生命周期。 */ }
        }

        /**
         * Tab 采纳：只有在覆盖层正显示着（= 当前会话 + 输入框空）时才成立，失败保留正常 Tab 导航。
         * 重复采纳仍只算一次，清空输入后可重新采纳。
         */
        function dismiss() {
            const id = String(view.currentSession()?.id || '');
            const record = records.get(id);
            if (!record || shown?.sessionId !== id || !view.isOpen()) return false;
            const input = view.inputState();
            if (!input.empty || input.attachments || input.composing) return false;
            records.delete(id);
            if (deps.getConfig()?.suggestAdaptive === true) {
                frequency.set(id, frequency.has(id) ? 2 : 1);
                if (frequency.size > CANDIDATE_LIMIT) frequency.delete(frequency.keys().next().value!);
            }
            if (enabled() && deps.getConfig()?.suggestStyle === true) {
                learnSuggestionStyle(id, '', '', {suggestion: record.text, points: -2});
            }
            record.review.observe(record.adopted ? 'abandoned' : 'dismissed');
            effect(record.at, 'dismissed');
            if (record.adopted) effect(record.at, 'abandoned');
            sync();
            return true;
        }

        // 在发送作废记录前捕获，只有直发成功才结算。限制比较长度，避免长粘贴触发大矩阵。
        function prepareSend(text: string) {
            const id = String(view.currentSession()?.id || '');
            const record = records.get(id);
            const sent = String(text || '').trim();
            const learning = () => enabled() && deps.getConfig()?.suggestStyle === true;
            const behaviorLearning = () => enabled() && deps.getConfig()?.suggestBehavior === true;
            const behavior = id && behaviorLearning();
            const track = id && learning();
            if (!track && !behavior && !record?.adopted && !record?.review.tracking) return;
            const history = (track || behavior) ? view.currentSession()?.messages : null;
            const last = Array.isArray(history) ? history.at(-1) : null;
            const reply = last?.role === 'assistant' && typeof last.content === 'string' ? last.content.slice(-500) : '';
            const direct = record?.text === sent;
            const overlap = record?.shown ? lcsLength(record.text, sent.slice(0, 512)) : 0;
            const shared = record?.active ? overlap : 0;
            const matches = record && shared >= Math.ceil(record.text.length / 2);
            const similarity = record ? overlap / Math.max(record.text.length, sent.length, 1) : 0;
            const points = !record?.shown ? 0 : !record.adopted ? (similarity >= 0.8 ? 1 : 0)
                : direct ? 3 : !record.active ? -2 : similarity >= 0.7 ? 2 : -1;
            return () => {
                if (behavior && behaviorLearning()) {
                    void learnSuggestionBehavior(reply, sent, !!(direct && record?.adopted));
                }
                if (track && learning()) {
                    const feedback = record && points ? {suggestion: record.text, points} : undefined;
                    learnSuggestionStyle(id, direct && record?.adopted ? '' : sent, reply, feedback);
                }
                if (record?.shown) record.review.observe(!record.adopted ? 'other' : !matches ? 'abandoned' : direct ? 'direct' : 'edited', sent.length, overlap);
                if (!record?.adopted) return;
                if (!matches) effect(record.at, 'abandoned');
                else effect(record.at, direct ? 'direct' : 'edited', 0, shared);
            };
        }

        function adopt() {
            const id = String(view.currentSession()?.id || '');
            if (!id || !shown || shown.sessionId !== id) return null;
            if (planModeBlocked(view.currentSession())) return null;
            const record = records.get(id);
            if (!record) { clearShown('adopt:no-record'); return null; }
            if (!enabled()) { clearShown('disabled'); return null; }
            const input = view.inputState();
            if (!input.empty || input.attachments > 0 || input.composing) return null;
            // **不消费记录**：Tab 只是把文字写进输入框（此后有字 → 覆盖层藏起来）。用户又删掉那段
            // 文字时 sync() 会把这条建议重新显示出来；只有本会话真的发出下一条消息（new-round /
            // send）才作废。这正是「建议常驻到开新轮」的口径。
            frequency.delete(id);
            if (!record.adopted) {
                record.review.observe('adopted');
                effect(record.at, 'adopted');
            }
            record.adopted = record.active = true;
            clearShown('adopted');
            return record.text;
        }

        function emptyFor(id: string) {
            return view.currentSession()?.id === id && view.isOpen() && view.inputState().empty;
        }
        function review() {
            const id = shown?.sessionId;
            if (!id) return;
            const record = records.get(id);
            if (!record?.shown) return;
            const current = () => shown?.sessionId === id && records.get(id) === record && view.isOpen()
                && view.currentSession()?.id === id && enabled() && !planModeBlocked(view.currentSession());
            return current() ? record.review.edit(surface,current) : undefined;
        }
        return {sync,adopt,dismiss,review,prepareSend,emptyFor,clearShown,get shown(){return shown;}};
    }
    const main = createProjection(deps);
    const views = new Set([main]);
    function sync() {
        for (const view of views) view.sync();
    }
    function mountView(id:string,ports:Projection) {
        const view=createProjection(ports,'side');
        views.add(view);
        view.sync();
        return {
            adopt:view.adopt, dismiss:view.dismiss, review:view.review, prepareSend:view.prepareSend,
            invalidate:(reason?:string)=>{ if (views.has(view)) invalidate(reason,id); },
            dispose:()=>{views.delete(view);view.clearShown();},
        };
    }

// ===== 候选与请求（remember / complete / sendPrediction / publish） =====
    /**
     * 主轮在 AISendChat 之前提交来源快照。只对设置开启且有实际请求的轮保留候选；
     * 同一会话的新一轮会覆盖自己上一轮的候选（别的会话的候选不动）。
     * 子代理会话（`parentSessionId`）不建候选：它们不会成为面板的当前会话，建了只是白克隆
     * 一份消息历史、再挤掉主会话的槽位。计划模式会话不建候选：该模式不进行下一句预测。
     */
    function remember(snapshot: AINextSuggestionSnapshot) {
        if (!snapshot || !snapshot.sessionId) return;
        const id = String(snapshot.sessionId);
        candidates.delete(id);
        if (!enabled()) return;
        if (!snapshot.roundId) return;
        const session = deps.sessionById(id);
        if (!session || session.parentSessionId) return;
        if (planModeBlocked(session)) return;
        if (candidates.size >= CANDIDATE_LIMIT) {
            const oldest = candidates.keys().next().value;
            if (oldest !== undefined) candidates.delete(oldest);
        }
        candidates.set(id, {
            sessionId: id,
            roundId: String(snapshot.roundId),
            messages: captureSuggestionTurns(snapshot.messages),
            tools: [],
            profileCfg: copyPredictionProfileConfig(snapshot.profileCfg),
            source: sourceSignature(session),
        });
    }

    /**
     * 主轮自然结束的检查点（回合执行器在 finishStream 末尾调用）。
     * 自然完成 + 来源可复用才进入；宿主说忙（本会话在跑新一轮 / 压缩，或子代理在跑）就跳过，
     * 记一句原因。**不看面板是否打开、是否正看着该会话**——后台轮次也发，切过去就能看到。
     */
    function complete(meta: any) {
        if (!meta) return;
        const sessionId = String(meta.sessionId || '');
        const snapshot = candidates.get(sessionId);
        if (!snapshot) {
            if (enabled() && planModeBlocked(deps.sessionById(sessionId))) skip('计划模式下不预测');
            else if (enabled()) skip('没有来源快照', '本轮未建立候选（后台会话 / 工具续轮 / 子代理）');
            return;
        }
        // 先比对再消费：complete 是延后一 tick 的，期间同一会话可能已经开始新一轮并 remember
        // 了新候选。旧轮的迟到 meta 不许把新候选清掉。
        if (String(meta.roundId || '') !== snapshot.roundId) {
            skip('迟到的完成事件与当前候选不匹配', 'meta=' + String(meta.roundId || '') + ' 候选=' + snapshot.roundId);
            return;
        }
        candidates.delete(sessionId);
        // 从记住来源到轮末，账号、端点或开关可能已变：快照的 profileCfg 属于旧来源，不要拿它
        // 发下一句请求（此时还没有建议，只是不发起）。已有建议不受影响，见 sync()。
        const session = deps.sessionById(sessionId);
        if (!enabled() || !session || !sameSignature(snapshot.source, sourceSignature(session))) return;
        if (planModeBlocked(session)) {
            skip('计划模式下不预测');
            return;
        }
        if (meta.stopped || meta.status !== 'done' || meta.finishReason !== 'stop') {
            skip('本轮不是自然结束', 'status=' + String(meta.status) + ' finish=' + String(meta.finishReason) + ' stopped=' + String(!!meta.stopped));
            return;
        }
        if (meta.naturalEnd !== true || meta.sourceReusable !== true) {
            skip('来源不可复用', 'naturalEnd=' + String(meta.naturalEnd === true) + ' sourceReusable=' + String(meta.sourceReusable === true));
            return;
        }
        const key = sessionId + '|' + snapshot.roundId;
        if (sent.has(key)) return;
        if (jobs.has(sessionId)) {
            skip('已有在途预测');
            return;
        }
        if (!deps.canSuggest(sessionId, snapshot.roundId)) {
            skip('会话忙或有子代理在跑', '本轮不预测');
            return;
        }
        sendPrediction(snapshot, meta);
    }

    /** 目标选择：三态辅助目标 → ready 用辅助；none 用来源快照；unavailable 明确跳过（不转发给别的账号）。 */
    function predictionTarget(snapshot: any): {kind: 'source' | 'helper'; account: any; entry: any} | null {
        const helper = deps.helperModelTarget();
        if (helper && helper.state === 'unavailable') {
            skip('辅助任务模型配置失效', '不回退到其它账号');
            return null;
        }
        if (helper && helper.state === 'ready' && helper.account && helper.entry) {
            return {kind: 'helper', account: helper.account, entry: helper.entry};
        }
        const session = deps.sessionById(snapshot.sessionId);
        const ref = deps.sourceModelRef(session) || {};
        const account = ref.account || ref.profile;
        const entry = ref.entry;
        if (!account || !entry) {
            skip('没有可用的目标模型');
            return null;
        }
        return {kind: 'source', account, entry};
    }

    /** 诊断日志用的策略简述（只含 revision 与投影策略，不含密钥 / 正文 / 自定义头）。 */
    function predictionPolicyOf(cfg: PredictionProfileConfig): {revision: string; policy: string} {
        const control = cfg.catalogControl;
        if (!control || typeof control !== 'object') return {revision: 'v1', policy: 'v1'};
        const parts = ['v2', String(control.effort || 'unknown')];
        if (control.off) parts.push(String(control.off));
        if (cfg.catalogOffRequested === true) parts.push('off');
        return {revision: String(control.revision), policy: parts.join('/')};
    }

    /** 组装并发出一次预测请求（判定已在 complete 里通过）。 */
    function sendPrediction(snapshot: any, meta: any) {
        const assistant = meta.assistant || {};
        const key = snapshot.sessionId + '|' + snapshot.roundId;
        const target = predictionTarget(snapshot);
        if (!target) return;
        // 没有辅助模型时直接复用来源快照的 profileCfg（已按普通 JSON 深拷贝，插件补丁/请求头
        // 与来源同源）：不再调用 configForProfile 或重新查表，避免再跑一次插件 prepare 或换掉来源。
        // 有辅助模型（ready）时才按辅助账号/条目解析一次。
        let cfg: PredictionProfileConfig;
        try {
            const built = target.kind === 'helper'
                ? deps.configForProfile(target.account, target.entry)
                : copyPredictionProfileConfig(snapshot.profileCfg);
            cfg = Object.assign({}, built && typeof built === 'object' ? built : {}, {
                predictNext: true,
                maxTokens: AI_SUGGEST_MAX_TOKENS,
            });
        } catch (e: any) {
            skip('请求配置组装失败', (e && e.message) || String(e));
            return;
        }
        if (!String(cfg.model || '').trim()) {
            skip('目标配置缺少模型');
            return;
        }
        if (String(cfg.model || '') !== String(target.entry.model || '')) {
            skip('目标配置与目标条目的模型不一致');
            return;
        }
        if (!catalogProjectionConsistentWithConfig(cfg)) {
            skip('目标配置与能力投影不一致', '协议或模型漂移');
            return;
        }
        const policy = predictionPolicyOf(cfg);
        // 诊断只写目标类型 / 协议 / revision / 策略；不写密钥、消息内容或自定义请求头。
        warn('[AI 预测] 目标：' + target.kind + ' protocol=' + catalogProtocolOfProvider(cfg.provider)
            + ' revision=' + policy.revision + ' policy=' + policy.policy);
        const windowSize = Number(deps.contextWindowOf({account: target.account, entry: target.entry}));
        const messages = predictionMessages(snapshot.sessionId, snapshot.messages, String(assistant.content || ''), windowSize);
        if (!messages) return;

        const id = newId();
        sent.add(key);
        while (sent.size > SENT_KEY_LIMIT) {
            const oldest = sent.values().next().value;
            if (oldest === undefined) break;
            sent.delete(oldest);
        }
        if (deferPrediction(snapshot.sessionId)) {
            skip('自适应预测暂停');
            return;
        }
        const options = deps.getConfig();
        const job: PredictionJob = {
            id,
            sample: {id, model:String(cfg.model), sourceModel:snapshot.source.entryModel, target:target.kind,
                protocol:catalogProtocolOfProvider(cfg.provider), policy:policy.policy,
                adaptive:options?.suggestAdaptive === true, style:options?.suggestStyle === true,
                behavior:options?.suggestBehavior === true && options.suggestBehaviorUse === true},
            sessionId: String(snapshot.sessionId),
            roundId: snapshot.roundId,
            at: now(), buffer: '',
            // 来源回复正文：清洗时用来判「抄了回复最后一句」这种复述。
            assistantText: String(assistant.content || ''),
            cancelRequested: false,
            reportError: helperErrorReporter(deps.notifyFailure, 'suggest', snapshot.sessionId, target.kind === 'helper' ? target : null),
            timer: 0,
        };
        job.timer = schedule(() => {
            if (jobs.get(job.sessionId) !== job) return;
            warn('[AI 预测] 超时（' + (AI_SUGGEST_TIMEOUT_MS / 1000) + 's），已取消');
            predictionFailed(job, '预测请求超时', true);
        }, AI_SUGGEST_TIMEOUT_MS);
        jobs.set(job.sessionId, job);
        effect(job.at, 'requested');
        trackAuxRequest({
            id,
            sessionId: job.sessionId,
            kind: 'predict',
            model: cfg.model || '',
            modelAccount: (target.account && target.account.name) || '',
            accountId: (target.account && target.account.id) || '',
            provider: (target.account && target.account.provider) || '',
        });
        try {
            const result = deps.sendChat(id, cfg, applyOutboundPrivacy(messages, {source: 'suggest'}, readPrivacyOwner(cfg)).messages, snapshot.tools, 0);
            if (result && typeof result.then === 'function') {
                result.then(() => {
                    // 绑定层登记流与 Promise 决议之间有窗口：决议前用户开了新一轮会把 job 清掉，
                    // 此刻再补一次取消，避免 Go 侧孤儿请求占住 20 秒期限与预测名额。
                    if (!job.cancelRequested) return;
                    try { deps.cancelChat(id); } catch (e) { /* 忽略原因：请求已经结束，补取消失败无副作用。 */ }
                }).catch((e: any) => {
                    if (jobs.get(job.sessionId) !== job) return;
                    // 绑定层拒绝（配置 / 消息 / 工具定义校验失败）或请求异常：清掉在途状态。
                    // Go 侧已按跳过原因留了日志，这里补一条前端侧记录。
                    warn('[AI 预测] 请求被拒绝：' + ((e && e.message) || String(e)));
                    predictionFailed(job, String(e?.message || e));
                });
            }
        } catch (e: any) {
            predictionFailed(job, String(e?.message || e));
            warn('[AI 预测] 请求异常：' + ((e && e.message) || e));
        }
    }

    /** 包裹引号的配对表：开 → 闭、闭 → 开（ASCII 引号两端同字）。 */
    const QUOTE_OPEN: Record<string, string> = {'「': '」', '『': '』', '“': '”', '‘': '’', '"': '"', "'": "'"};
    const QUOTE_CLOSE: Record<string, string> = {'」': '「', '』': '『', '”': '“', '’': '‘', '"': '"', "'": "'"};

    /**
     * 摘包裹引号：**首尾成对才一起摘，落单的（句中找不到另一半）才单独摘**。
     * 模型爱把整句包在引号里（“建议：补上测试”），那是包裹；句中引用术语的“执行中”是内容，不动。
     * 以前是首尾各自盲摘：句尾引用术语的闭引号被当成包裹摘掉——模型给的是
     * “徽标改成「视点」”，输入框里只剩“徽标改成「视点”（实测 2026-12-19）；
     * 句首那一侧同理会剩下落单的闭引号（“「执行中」挪到左边”变成“执行中」挪到左边”）。
     */
    function stripWrapQuotes(text: string) {
        let out = text;
        for (let guard = 0; out && guard < 6; guard++) {
            if (out.length < 2) {
                if (QUOTE_OPEN[out]) out = '';
                break;
            }
            const head = out[0];
            const tail = out[out.length - 1];
            if (QUOTE_OPEN[head] && tail === QUOTE_OPEN[head]) {
                // 首个引号已在句中闭合时，首尾属于不同引用。
                if (out.indexOf(tail, 1) !== out.length - 1) break;
                out = out.slice(1, -1).trim();
            } else if (QUOTE_OPEN[head] && out.slice(1).indexOf(QUOTE_OPEN[head]) < 0) {
                out = out.slice(1).trim();
            } else if (QUOTE_CLOSE[tail] && out.slice(0, -1).indexOf(QUOTE_CLOSE[tail]) < 0) {
                out = out.slice(0, -1).trim();
            } else {
                break;
            }
        }
        return out;
    }

    /**
     * 最长公共子序列长度：只用于「建议是不是回复最后一句的改字复述」这一判定。
     * 建议正文上限 80 字，回复最后一句通常更短；O(n·m) 的朴素 DP 足够。
     */
    function lcsLength(a: string, b: string) {
        if (!a || !b) return 0;
        let prev = new Array(b.length + 1).fill(0);
        for (let i = 1; i <= a.length; i++) {
            const cur = new Array(b.length + 1).fill(0);
            for (let j = 1; j <= b.length; j++) {
                cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
            }
            prev = cur;
        }
        return prev[b.length];
    }

    /** LCS 的 Dice 系数：2·LCS / (|a| + |b|)，相等为 1。 */
    function lcsDice(a: string, b: string) {
        return (2 * lcsLength(a, b)) / (a.length + b.length);
    }

    /**
     * 清洗模型输出：只留第一行，去包裹引号（成对才摘）/ 「建议」前缀，压空白；标签与 JSON 残片丢弃。
     *
     * 「用户口吻」的闸（都是实测踩过的）：
     *  ① 以助手征询口吻开头（需要我 / 要我 / 要不要我 / 我可以 / 我来…）→ 丢弃
     * （助手问「需要我按这个方案实现吗？」，模型抄成建议）；
     *  ② 与来源回复**最后一句**（忽略标点空白）完全相同 → 丢弃（那是助手自己的话）；
     *  ②' 与最后一句**近似复述**（只改了几个字）→ 丢弃（聊天模式实测：助手回
     *     「你好，橙天赪，有什么想聊的，或者需要我帮忙看的吗？」，建议是
     *     「你好，橙天赪，有什么想聊的或需要帮忙看的？」——整句相同的闸拦不住改字复述）；
     * ③ 旁白 / 元描述 → 丢弃（「用户说「加吧」或「按这个方案实现」，
     *     这是在确认要添加联动功能」——模型在解释这条建议是什么，而不是给出那句话）；
     * ④ 思考链混进正文 → 丢弃（默认开思考的模型无视 reasoning_effort=none，
     *     把整段推理当正文吐出来，必然复述预测指令本身或自报「我在预测」）。
     *
     * **问号、以及「吗 / 呢」结尾一律放行**：用户经常接着追问「这个方案有什么风险？」
     * 「能加个快捷键吗」，那是用户真会发出去的内容。也**不做无条件的「相似就丢」**——
     * 「按这个方案实现」正是「需要我按这个方案实现吗？」的子串，按相似度判会误杀正确答案；
     * 近似复述只在 Dice ≥ 0.85 且建议不短于 8 字时才判（正例 0.78 / 0.84，改字复述 ≥ 0.89）。
     */
    function cleanSuggestion(raw: string, assistantText?: string) {
        let text = String(raw == null ? '' : raw).replace(/\r/g, '');
        const firstLine = text.split('\n').map((line) => line.trim()).find((line) => !!line) || '';
        // 「摘句末句号 → 摘包裹引号 → 去「建议：」前缀」循环到不再变化，三步会互相让位：
        // “建议：补上测试” 先摘外层引号，前缀才露出来；建议：“补上测试” 先去前缀，引号才首尾成对。
        text = firstLine;
        for (let pass = 0; pass < 4; pass++) {
            const before = text;
            text = stripWrapQuotes(text.replace(/[\s。]+$/, '').trim())
                .replace(/^(?:建议(?:回复|回答|下一步)?|下一步|你可以|您可以|您可以回复)[：:]\s*/, '');
            if (text === before) break;
        }
        text = text.replace(/\s+/g, ' ').trim();
        if (!text) return '';
        if (text.length > AI_SUGGEST_MAX_CHARS) return '';
        // 标签 / JSON 残片 / 代码围栏：覆盖层展示这些只会误导用户。
        if (/^[[{]/.test(text) || /<\/?[a-z][^>]*>/i.test(text) || /^```/.test(text)) return '';
        // ① 助手在征询「要不要我做…」：主语是「我」的提议，不是用户要发的话。
        if (/^(?:需要我|要我|要不要我|是否要我|需不需要我|我可以(?:直接|帮|替|为)|我来(?!.*[，,]你)|我继续)/.test(text)) return '';
        // ③ 旁白：解释「这句话是什么」而不是给出这句话。
        if (/(?:^|[，,。；;])\s*这(?:是|就|正)在/.test(text)) return '';
        if (/^(?:用户|对方|你(?!说的))(?:问|说|会说|可能|接下来|想|应该)/.test(text)) return '';
        if (/^(?:这句话是|答案是|输出[：:]|回复[：:]|你可以说)/.test(text)) return '';
        // ④ 思考链混进正文（实测，sensenova-6.8-flash）：模型收到
        // `reasoning_effort=none` 仍照常思考，并把思考当正文输出——
        // 「用户问的是「根据上面这条回复，直接写出用户接下来最可能输入的那一句话」。我需要预测用户会说什么」。
        // 这类输出必然**复述预测指令本身**或自报「我在预测」；用户不会这样写自己要说的话。
        if (/根据上面这条回复|最可能(?:输入|发出)的那一句话|直接写出用户|预测用户(?:接下来|会说什么|想什么)/.test(text)) return '';
        if (/based on (?:the )?(?:above|previous|last) (?:reply|response|message)|predict(?:ing)? what the user|what the user (?:will|would|might) (?:say|type|ask)/i.test(text)) return '';
        // 英文旁白（实测）：模型不写那句话，而是用第三人称描述它——
        // 「The user wants me to delete the nul file.」真正的用户口吻是第一人称
        // 「delete the nul file」，不会自称「the user」。命中即丢弃。
        if (/^the\s+(?:user|other party|assistant)\b/i.test(text)) return '';
        if (/^(?:would you like me to|shall I|do you want me to)\b/i.test(text) || /^\d+[.)、]\s*/.test(text)) return '';
        if (/^(?:this|that)\s+(?:is|means|confirms?)\b/i.test(text)) return '';
        if (/^(?:the\s+)?(?:answer|output|response|suggestion)\b[:\s]/i.test(text)) return '';
        // ② 复述：整体等于来源回复的最后一句（且那句是问句时才可能命中，普通句子不会）。
        const flat = (value: any) => String(value || '').replace(/[\s"'“”‘’「」『』。，、；：？！?!.,;:]/g, '');
        const tail = String(assistantText || '').split(/[。！？!?\n]+/).map((part) => part.trim()).filter(Boolean).pop() || '';
        const flatText = flat(text);
        const flatTail = flat(tail);
        if (/^(?:需要我|要不要我|是否要我)/.test(flatTail)
            && flatTail.replace(/^(?:需要我|要不要我|是否要我)/, '').replace(/吗$/, '') === flatText) return text;
        if (flatTail && flatText === flatTail) return '';
        // ②' 近似复述：把助手回复的最后一句改几个字抄回来（实测聊天模式的问候语）。
        // 阈值 0.85 与 8 字下限是为了不误杀「按这个方案实现」（7 字 / Dice 0.78）这类
        // 用户对助手提问的正常回答；改字复述的 Dice ≥ 0.89。
        if (flatTail && flatText.length >= 8 && flatText.length >= flatTail.length * 0.5
            && lcsDice(flatText, flatTail) >= 0.85) return '';
        return text;
    }

// ===== 发布与流式事件（publish / handleStreamEvent） =====
    /**
     * 收尾一次预测：清洗 → 存进该会话的常驻槽位 → 按当前视图重画。
     * `opts.truncated`（请求被 length 截断）时更保守：只接受以句末标点收尾的完整一句，
     * 半句宁可不要。返回是否真的发布了（调用方据此决定日志）。
     */
    function publish(job: PredictionJob, opts?: {truncated?: boolean}) {
        const text = cleanSuggestion(job.buffer, job.assistantText);
        if (!text) {
            skip('模型输出无法作为建议', '原始 ' + String(job.buffer || '').length + ' 字（含标签 / JSON / 超长 / 助手口吻 / 复述回复）');
            return false;
        }
        // 截断判定看**原始首行**是否以句末标点收尾——cleanSuggestion 会去掉尾部句号，
        // 用它判会把「完整一句」误判成半句。
        const rawLine = String(job.buffer || '').split('\n').map((line) => line.trim()).find((line) => !!line) || '';
        if (opts && opts.truncated && !/[。！？!?…～」』”’）)]$/.test(rawLine)) {
            skip('模型输出无法作为建议', '被截断且没有句末标点（' + text.length + ' 字）');
            return false;
        }
        const session = deps.sessionById(job.sessionId);
        if (!session) {
            skip('会话已不存在');
            return false;
        }
        if (planModeBlocked(session)) {
            skip('计划模式下不预测', '在途结果已丢弃');
            return false;
        }
        // 在途期间切模型 / 换账号不丢弃：请求已经发出，结果只是一句与模型无关的用户口吻建议。
        const elapsed = Math.max(0, now() - job.at);
        const review = createPredictionReview({...job.sample, ts:job.at, text, modelMs:elapsed, truncated:!!opts?.truncated},
            deps.recordEffect, now, warn);
        records.set(job.sessionId, {text, roundId: job.roundId, at: job.at, shown: false, adopted: false,
            active: false, elapsed, review});
        sync();
        if (!records.get(job.sessionId)?.shown) effect(job.at, 'hidden');
        return true;
    }

    /**
     * 流式事件认领：命中本窗口的预测返回 true；别窗口的预测同样返回 true（静默吞掉，
     * 不能让它落进主对话的提示分支）；非预测事件返回 false。
     */
    function handleStreamEvent(name: string, payload: any) {
        const id = payload && payload.id;
        if (typeof id !== 'string' || !id.startsWith(AI_SUGGEST_ID_PREFIX)) return false;
        let job: PredictionJob | null = null;
        for (const item of jobs.values()) {
            if (item.id === id) { job = item; break; }
        }
        if (!job) return true;
        switch (name) {
            case 'ai-chunk':
                if (payload.delta) job.buffer = (job.buffer + String(payload.delta)).slice(0, BUFFER_LIMIT);
                return true;
            case 'ai-think':
                return true;
            case 'ai-toolcall':
                // 服务端无视 tool_choice：整条建议不可信。
                warn('[AI 预测] 端点忽略了 tool_choice（返回了工具调用），建议已丢弃');
                endJob(job, true, 'filtered');
                return true;
            case 'ai-done':
                // 收到终态即释放。请求登记的 Promise 可能晚于 done，只有真正的取消才补发 AIStop。
                endJob(job, false, '');
                if (payload.naturalEnd !== true) {
                    // 注意：这里说的是**预测请求自己**的终态，与主轮无关（主轮此时已自然结束，
                    // 否则根本不会发起预测）。最常见的是 finishReason=length——输出预算被思考链
                    // 或冗长输出吃光。正文已经是完整一句（以句末标点收尾）就照常发布，
                    // 否则丢弃并说清原因，避免「闪一下就没有」的困惑。
                    const reasonText = '预测请求本身被截断/非自然结束（finishReason=' + String(payload.finishReason || '') + '，正文 ' + String(job.buffer || '').length + ' 字）';
                    if (payload.finishReason === 'length' && publish(job, {truncated: true})) {
                        warn('[AI 预测] ' + reasonText + '，但正文已是完整一句，仍采用');
                        return true;
                    }
                    effect(job.at, 'filtered');
                    skip('预测请求被截断（不是主轮的问题）', reasonText);
                    return true;
                }
                if (!publish(job)) effect(job.at, 'filtered');
                return true;
            case 'ai-error':
                warn('[AI 预测] 失败：' + String((payload && payload.message) || '未知错误'));
                predictionFailed(job, String(payload.message || '未知错误'));
                return true;
            default:
                return true;
        }
    }

// ===== 失效（invalidate）：只有该会话开新一轮或关掉功能才丢记录，其余只重画 =====
    /**
     * 宿主的所有「有变化了」通知都收在这里，但**只有建议真的失效才丢记录**：
     *  - `new-round` / `send` / `capture` / `edit-queued` / `takeover`：这个会话要开新一轮了，
     *    旧建议不再有意义 → 丢掉该会话的记录、候选与在途请求。
     *  - `config-saved`：设置保存（含切换模型 / 换账号 / 换端点，它们也经 saveAIConfig 落盘）
     *    **不清空建议**——建议文本与模型无关，保留到该会话开新一轮；只有把「预测下一句」
     *    关掉才顺手丢掉全部记录（免得重新打开时冒出上一轮的旧建议）。
     *  - 其余（`input` / `composing` / `attachment*` / `panel-toggle` / `switch-session` /
     *    `compact` / `history`）：只调 sync() 重画。打字时藏起来，清空输入区又回来，切会话看到各自的那条。
     * 传 sessionId 时只作用于该会话（别的会话 / 子代理的新一轮不许动本会话的建议）。
     */
    function invalidate(reason?: string, sessionId?: string) {
        const kind = String(reason || '');
        const id = String(sessionId || currentId());
        if (kind === 'input') {
            const record = records.get(id);
            if (record?.active && [...views].some(v => v.emptyFor(id))) record.active = false;
        }
        if (kind === 'config-saved') {
            if (!enabled() || deps.getConfig()?.suggestAdaptive !== true) frequency.clear();
            if (!enabled()) {
                records.clear();
                candidates.clear();
                for (const job of [...jobs.values()]) endJob(job, true);
            }
            sync();
            return;
        }
        if (kind === 'new-round' || kind === 'send' || kind === 'capture' || kind === 'edit-queued' || kind === 'takeover' || kind === 'plan') {
            if (id) {
                records.delete(id);
                candidates.delete(id);
                const job = jobs.get(id);
                if (job) endJob(job, true);
                for (const view of views) if (view.shown?.sessionId===id) view.clearShown(kind);
            }
            sync();
            return;
        }
        sync();
    }

    /** 只读快照（测试与诊断用）。 */
    function snapshot() {
        const shown=main.shown;
        return {
            hasCandidate: candidates.size > 0,
            inflight: jobs.size,
            showing: shown ? shown.text : '',
            showingSession: shown ? shown.sessionId : '',
            suggestions: records.size,
            sentKeys: sent.size,
        };
    }

    return {remember, complete, invalidate, sync, handleStreamEvent, adopt:main.adopt, dismiss:main.dismiss, review:main.review, prepareSend:main.prepareSend, mountView, snapshot};
}
