// ai-auto-title.ts：自动会话标题 —— 生成队列 + 尝试计数 + 流式收口。
//
// 依赖倒置「按分节搬」第 3 例（原 ai-panel.js:1049-1059 / 2708-2792 / 10023-10034）。
// 搬的是状态簇：titleJobs（在途）/ titleAttempts（已试次数）/ pendingTitleSessions（排队）
// 三个容器连同四个方法进本模块，**状态归模块自持**；宿主只剩 maybeAutoTitle 与事件分发两处。
//
// 三条不变量直接来自实测（当时标题大面积停在「首条消息前 24 字」）：
//   T1 请求 id 不能带「会话id#」前缀 —— AIStop(会话id) 按前缀取消会把标题流一起杀掉；
//   T2 失败（请求异常 / ai-error / ai-done 空回复）必须留日志，不许静默吞；
//   T3 尝试次数封顶且失败**不减计数** —— 减回去会退化成每轮都重试，永远触不到上限。
import {nextTitleJobId} from '../core/ai-seq.ts';
import {AI_TITLE_SYSTEM_PROMPT} from '../core/ai-constants.ts';
import {generatedTitle} from '../panel/pure-imports.ts';
import {splitTurnReminderPrefix} from '../chat/ai-turn-reminder.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';

/** 自动标题最多尝试 2 次：失败后下一轮还能补，但不会每轮白跑请求。 */
export const AI_TITLE_MAX_ATTEMPTS = 2;
/**
 * 输出预算是「防失控上限」而非标题长度目标：64 会被关不掉的思考链吃光（实测），
 * 4096 又白留一大截——标题本身由提示词限长（中文 6–16 字 / 其他 3–7 词），
 * `generatedTitle` 落库前还会截到 24 字。256 是「一行标题 + 少量围栏 / 客套」的余量，
 * 对齐同类 harness 的小预算口径（crush 给 40，DSH 按「输出就是一行标题」给）。
 */
export const AI_TITLE_MAX_TOKENS = 256;

export type AIAutoTitleDeps = {
    /** 重绘宿主界面（D 类共享端口，见 core/ai-ui-port.ts）：本模块只用 renderSessionList。 */
    ui: AIUiPort;
    /** 实时读配置（只看 autoTitle）。 */
    getConfig: () => any;
    /** 发一轮聊天（真实现是 backend.AISendChat）；缺省视为「没有后端」，不发起。 */
    sendChat?: (id: string, cfg: any, messages: any[]) => any;
    /** 按 id 找会话。 */
    sessionById: (id: string) => any;
    /** 会话的模型引用 {profile, entry} 与它的完整连接配置。 */
    sessionModelRef: (session: any) => any;
    configForProfile: (account: any, entry: any) => any;
    /**
     * 辅助任务模型（设置 → AI → 辅助任务模型）：返回 {account, entry}；
     * null / 缺省 / 引用已失效 = 跟随会话自己的模型（失效回退默认）。
     */
    helperModelRef?: () => any;
    /** 落标题后的两件后续：落盘 / 写对话日志（界面重绘走 ui 端口）。 */
    persistSessions: () => void;
    queueLogSave: (session: any) => void;
    /** 失败留痕（真实现是 console.warn 带 '[AI 标题]' 前缀）。 */
    warn?: (text: string) => void;
    /** 取用户正文里的第一段人话（真实现走 aiTextOf + splitTurnReminderPrefix）。 */
    userTextOf?: (message: any) => string;
};

export function createAIAutoTitle(deps: AIAutoTitleDeps) {
    // ---- 模块自持状态（宿主不再持有这三个容器）----
    const jobs = new Map();       // sessionId -> job（在途）
    const attempts = new Map();   // sessionId -> 已发起的请求次数
    const pending: string[] = [];           // 排队等前一个 job 结束的 sessionId

    const warn = deps.warn || ((text: string) => console.warn(text));
    const userTextOf = deps.userTextOf || ((message: any) => {
        const raw = message && message.content;
        return splitTurnReminderPrefix(raw == null ? '' : String(raw)).body;
    });

    // 标题请求失败：计数在发请求时已累加（代表「已尝试次数」），这里不再改动——
    // 保留计数才能形成「最多 AI_TITLE_MAX_ATTEMPTS 次」的封顶；减回去会变成每轮都重试。
    // 失败仍允许下一轮补（除非已达上限），日志留痕，别再静默吞。
    function fail(job: any, reason: string) {
        warn('[AI 标题] 会话 ' + job.sessionId + ' 生成失败（' + reason + '），标题保留为：' + job.titleBase);
    }

    function finish(job: any) {
        if (jobs.get(job.sessionId) !== job) return; // 已被取代/清理的过期 job 不落标题
        jobs.delete(job.sessionId);
        const session = deps.sessionById(job.sessionId);
        const title = session && session.title === job.titleBase ? generatedTitle(job.buffer) : '';
        if (title && title !== session.title) {
            session.title = title;
            deps.persistSessions();
            deps.ui.renderSessionList();
            deps.queueLogSave(session);
        } else if (session && session.title !== job.titleBase) {
            // 用户/AI 在生成期间改过名：不覆盖、不算失败（改名优先于自动生成）
        } else {
            // ai-done 但没拿到可用标题（空回复 / 答非所问 / 被取消）——按失败处理，允许下轮重试
            fail(job, '未返回有效标题');
        }
        // 结束（无论成败）后再处理排队的会话：多会话同时收尾时都能拿到标题
        drain();
    }

    // 排队的会话不能丢：以前 job 忙时第二个会话的标题会被静默跳过，要等它下一轮才补。
    function drain() {
        while (pending.length) {
            const nextId = pending.shift();
            if (!nextId) continue;
            const session = deps.sessionById(nextId);
            if (session) maybeAutoTitle(session);
        }
    }

    /**
     * 首轮进行中就并行请求一次模型生成标题（与主对话流分离）；失败/用户已改名时保留原标题。
     * 返回 true 表示真的发起了请求。
     */
    function maybeAutoTitle(session: any) {
        const config = deps.getConfig() || {};
        if (!config.autoTitle) return false;
        if (!session || session.archivedAt || typeof deps.sendChat !== 'function') return false;
        if ((attempts.get(session.id) || 0) >= AI_TITLE_MAX_ATTEMPTS) return false;
        const user = (session.messages || []).find((m: any) => m && m.role === 'user' && !m.systemNote);
        if (!user) return false;
        // 标题只依据用户正文：开头的 <system-reminder> 环境块是宿主注入的每轮状态，不参与命名
        //（fallback 与落标题时的口径必须一致，否则「标题仍是首条消息截断」的判定永远不成立）
        const text = String(userTextOf(user) || '').trim();
        if (!text) return false;
        const fallback = text.replace(/\s+/g, ' ').trim().slice(0, 24);
        if (session.title !== fallback) return false;
        const ref = deps.sessionModelRef(session) || {};
        const profile = ref.profile;
        if (!profile) return false;
        // 同一会话已有标题任务在途：排队等它结束（同会话连发多条消息时常见）
        if (jobs.has(session.id)) {
            if (!pending.includes(session.id)) pending.push(session.id);
            return false;
        }
        attempts.set(session.id, (attempts.get(session.id) || 0) + 1);
        // 关键：id 不能带「会话id#」前缀，否则 AIStop(会话id) 的前缀匹配（chat.go:129）
        // 会把标题请求一起取消；用独立前缀与主对话流、压缩流、分类器流互相隔离。
        const id = nextTitleJobId();
        const job = {id, sessionId: session.id, buffer: '', titleBase: session.title};
        jobs.set(session.id, job);
        // 任务框架写进用户消息（deepseek-harness 取法）：素材用 JSON 数组包住，弱指令跟随的模型也少答话。
        const requestMessages = [
            {role: 'system', content: AI_TITLE_SYSTEM_PROMPT},
            {role: 'user', content: 'Generate the session title from this JSON array of human messages:\n'
                + JSON.stringify([text.slice(0, 4000)])},
        ];
        // 辅助任务模型（设置 → AI → 辅助任务模型）有效时用它，否则跟随会话自己的模型；
        // 引用失效由 resolveModelRefTarget 归一为 null，这里自动回退默认。
        const helper = typeof deps.helperModelRef === 'function' ? deps.helperModelRef() : null;
        const requestAccount = helper && helper.account && helper.entry ? helper.account : profile;
        const requestEntry = helper && helper.account && helper.entry ? helper.entry : ref.entry;
        const titleConfig = Object.assign(deps.configForProfile(requestAccount, requestEntry), {
            maxTokens: AI_TITLE_MAX_TOKENS,
            temperature: 0.3,
            thinking: false,
            // 空串 = 不下发该字段 = 服务端默认（对默认开思考的模型就是「开着」）。
            // 标题没有推理价值，显式压到最低档：各家 harness 一致——claude-code 写死
            // thinking disabled、crush 拼 /no_think、DSH 取路由最小档、codex 给 low。
            // 方言由 Go 侧翻译：OpenAI 兼容 → reasoning_effort，Responses → reasoning.effort；
            // Anthropic 不发该字段（不下发 thinking 即不思考）。网关不认这个字段时会 400，
            // 由既有的降级重发兜底，不会让标题整体失败。
            reasoningEffort: 'none',
        });
        try {
            Promise.resolve(deps.sendChat(id, titleConfig, requestMessages)).catch((e: any) => {
                if (jobs.get(session.id) === job) {
                    jobs.delete(session.id);
                    fail(job, '请求异常：' + ((e && e.message) || e));
                }
                drain();
            });
        } catch (e: any) {
            // 同步抛（后端桩缺失 / 配置炸）：按请求异常处理，别让它冒到起轮流程里
            jobs.delete(session.id);
            fail(job, '请求异常：' + ((e && e.message) || e));
            drain();
            return false;
        }
        return true;
    }

    /**
     * 流式事件分发：命中在途标题请求时返回 true（事件已消费，宿主不要再往下派）。
     * 三个出口都要 drain（即使失败），否则排队会话永远等不到下一个机会。
     */
    function handleStreamEvent(name: string, payload: any): boolean {
        if (!payload || !payload.id) return false;
        let job: any = null;
        for (const candidate of jobs.values()) {
            if (candidate.id === payload.id) { job = candidate; break; }
        }
        if (!job) return false;
        if (name === 'ai-chunk' && payload.delta) job.buffer += payload.delta;
        else if (name === 'ai-done') finish(job);
        else if (name === 'ai-error') {
            jobs.delete(job.sessionId);
            fail(job, '服务端返回错误：' + (String((payload && payload.message) || '').slice(0, 120) || '未知'));
            drain();
        }
        return true;
    }

    /** 只读快照（测试与诊断用）。 */
    function snapshot() {
        return {inflight: jobs.size, queued: pending.length, attempted: attempts.size};
    }

    return {maybeAutoTitle, handleStreamEvent, snapshot};
}
