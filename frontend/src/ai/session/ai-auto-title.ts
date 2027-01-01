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
import {maskObjectLocators} from '../../core/ai-settings/composer-objects.ts';
import {nextTitleJobId} from '../core/ai-seq.ts';
import {helperErrorReporter, type HelperErrorNotify} from '../notify/ai-helper-error.ts';
import {auxiliaryForcedOffRequest} from '../core/ai-config-model.ts';
import {AI_TITLE_REGENERATE_SYSTEM_PROMPT, AI_TITLE_REFRESH_SYSTEM_PROMPT, AI_TITLE_SYSTEM_PROMPT} from '../core/ai-constants.ts';
import {generatedTitle} from '../panel/pure-imports.ts';
import {conversationKind,conversationPolicy,sideDefaultTitle} from '../../core/conversation-policy.ts';
import {splitQuotePrefix} from '../chat/ai-quote.ts';
import {splitTurnReminderPrefix} from '../chat/ai-turn-reminder.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
import {trackAuxRequest} from '../usage/ai-aux-usage.ts';
import {applyOutboundPrivacy} from '../security/ai-privacy-gateway.ts';
import {readPrivacyOwner} from '../../core/ai-settings/privacy-policy.ts';

/** 自动标题最多尝试 2 次：失败后下一轮还能补，但不会每轮白跑请求。 */
export const AI_TITLE_MAX_ATTEMPTS = 2;
/**
 * 输出预算是「防失控上限」而非标题长度目标：64 会被关不掉的思考链吃光（实测），
 * 4096 又白留一大截——标题本身由提示词限长（中文 6–16 字 / 其他 3–7 词），
 * `generatedTitle` 落库前还会截到 24 字。256 是「一行标题 + 少量围栏 / 客套」的余量，
 * 对齐同类 harness 的小预算口径（crush 给 40，DSH 按「输出就是一行标题」给）。
 */
export const AI_TITLE_MAX_TOKENS = 256;

/**
 * 「随对话更新标题」（实验性，默认关）的调度参数。
 * - THROTTLE：每 N 条**合格**用户消息才评估一次；短追问不计入（也不因它本身触发）。
 * - RECENT：输入 = 首条 + 最近 N 条，避免长会话全量灌进去（DSH 是全量 + 4096 字节硬失败，
 *   长会话直接停更；这里改成尾部截取，保住话题变化的信号）。
 * - MSG_CHARS / TOTAL_CHARS：单条与总量字符截断（字符不是 token，中文按 1 字≈1 token 估）。
 * - MAX_FAILURES：连续失败这么多次就停止该会话的刷新，避免每隔 N 轮白跑一次请求。
 */
export const AI_TITLE_REFRESH_THROTTLE = 5;
export const AI_TITLE_REFRESH_RECENT = 6;
export const AI_TITLE_REFRESH_MSG_CHARS = 400;
export const AI_TITLE_REFRESH_TOTAL_CHARS = 3000;
export const AI_TITLE_REFRESH_MAX_FAILURES = 3;

// 短追问白名单：这些消息不携带新话题，不该触发标题重算，也不计入节流轮次。
// 只认「整条消息就是这句话」（trim + 去尾部标点后精确匹配），「继续把 parser 改了」不算。
const SHORT_FOLLOWUP_RE = /^(?:继续(?:吧|一下)?|接着(?:来|说吧?)?|下一步|往下|好(?:的|吧)?|行|可以|嗯+|对的?|是的|收到|明白|谢谢|多谢|感谢|辛苦(?:了)?|ok(?:ay)?|k|continue|go on|next|thanks(?: a lot)?|thank you|ty|yes|y|no|n|\+1)$/;

/** 是否「没有新信息的短追问 / 应答」：空消息也算（图片对话之类没文字的情况由调用方另行判定）。 */
export function isShortFollowUp(text: any): boolean {
    const value = String(text == null ? '' : text).trim()
        .replace(/[\s，。！？、,.!?~～…:：；;"'“”‘’()（）]+$/g, '')
        .replace(/\s+/g, ' ')
        .toLowerCase();
    if (!value) return true;
    if (value.length > 12) return false;
    if (SHORT_FOLLOWUP_RE.test(value)) return true;
    // 纯表情 / 纯符号（没有字母数字汉字）同样没有新话题
    return !/[\p{L}\p{N}]/u.test(value);
}

/** 统计 CJK（汉字 / 假名 / 谚文）与拉丁字母数：判断消息的主要书写系统。 */
function scriptCounts(text: any) {
    const value = String(text == null ? '' : text);
    return {
        cjk: (value.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g) || []).length,
        latin: (value.match(/[A-Za-z]/g) || []).length,
    };
}

/**
 * 标题语言与消息主要书写系统是否冲突：消息以 CJK 为主（CJK 数至少是拉丁字母的 1/3）
 * 而标题一个 CJK 都没有。实测：中文消息「我电脑上现在运行这39个终端，除了这个
 * 全杀了」被小模型给成 "Kill All Other 39 Termin"——英文提示词把输出语言带偏。提示词已加
 * 置顶语言规则，这里再拦一道确定性校验：命中按「未返回有效标题」处理，保留兜底标题 / 下轮重试。
 */
export function titleLanguageMismatch(sourceText: any, title: any): boolean {
    const src = scriptCounts(sourceText);
    if (src.cjk === 0 || src.cjk * 3 < src.latin) return false;
    return scriptCounts(title).cjk === 0;
}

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
    notifyFailure?: HelperErrorNotify;
    /** 落标题后的两件后续：落盘 / 写对话日志（界面重绘走 ui 端口）。 */
    persistSessions: () => void;
    queueLogSave: (session: any) => void;
    /** 失败留痕（真实现是 console.warn 带 '[AI 标题]' 前缀）。 */
    warn?: (text: string) => void;
    /** 状态栏瞬时提示（真实现是 ai-panel 的 flash）：显式「重新生成标题」没改到标题时的反馈。 */
    flash?: (text: string, isError?: boolean) => void;
    /** 常规诊断日志（真实现写 logFrontend('info', …) → 调试控制台）：显式重新生成的结果留痕。 */
    info?: (text: string) => void;
    /** 取用户正文里的第一段人话（真实现走 aiTextOf + splitTurnReminderPrefix）。 */
    userTextOf?: (message: any) => string;
};

type TitleJob = {
    id: string; sessionId: string; mode: 'first' | 'refresh';
    /** 菜单「重新生成标题」发起的请求（非自动刷新）：结果没改到标题时必须给反馈，不能静默。 */
    explicit: boolean;
    sideOwner?:string;
    buffer: string; titleBase: string; sourceText: string;
    reportError?: (message: string) => void;
};

export function createAIAutoTitle(deps: AIAutoTitleDeps) {
    // ---- 模块自持状态（宿主不再持有这三个容器）----
    const jobs = new Map<string, TitleJob>();       // sessionId -> job（在途）
    const attempts = new Map<string, number>();   // sessionId -> 已发起的请求次数（首条模式）
    const pending = new Set<string>();           // 排队等前一个 job 结束的 sessionId

    // 刷新模式（随对话更新）的每会话节奏：lastIndex 按消息下标去重（起轮 + 收尾各调一次
    // maybeAutoTitle，同一条消息只能计一次），ticks 是「合格消息」计数，failures 连续失败次数。
    type RefreshState = {lastIndex: number; ticks: number; failures: number};
    const refreshStates = new Map<string, RefreshState>();

    const warn = deps.warn || ((text: string) => console.warn(text));
    const info = deps.info || ((text: string) => console.info(text));
    const userTextOf = deps.userTextOf || ((message: any) => {
        const raw = message && message.content;
        return splitTurnReminderPrefix(raw == null ? '' : String(raw)).body;
    });

    function ownTitleText(m:any) {
        if (!m || m.role!=='user' || m.systemNote || m.sideInherited || m.kind==='sidechat-context') return '';
        return splitQuotePrefix(String(userTextOf(m)||'')).body.replace(/\[(?:(?:图片|附件|视频)\s*\d+|引用\d+：[^\]\n]*)\]/gu,'').trim();
    }
    function firstOwnText(session:any) {
        for(const m of session.messages || []) {
            const text=ownTitleText(m);
            if(text) return text;
        }
        return '';
    }

    // 标题请求失败：计数在发请求时已累加（代表「已尝试次数」），这里不再改动——
    // 保留计数才能形成「最多 AI_TITLE_MAX_ATTEMPTS 次」的封顶；减回去会变成每轮都重试。
    // 失败仍允许下一轮补（除非已达上限），日志留痕，别再静默吞。
    // 刷新模式没有尝试上限（靠节流），但要记连续失败次数：一直失败就别每隔几轮白跑一次。
    function fail(job: TitleJob, reason: string) {
        if (job.mode === 'refresh') {
            const state = refreshStates.get(job.sessionId);
            if (state) state.failures += 1;
        }
        warn('[AI 标题] 会话 ' + job.sessionId + ' 生成失败（' + reason + '），标题保留为：' + job.titleBase);
    }

    // 只认当前请求的异常；空回复、语言不符等内容校验失败仍只走 fail 留痕。
    function requestFailed(job: TitleJob, message: string, server = false) {
        if (jobs.get(job.sessionId) !== job) return;
        jobs.delete(job.sessionId);
        fail(job, server ? '服务端返回错误：' + message.slice(0, 120) : '请求异常：' + message);
        job.reportError?.(message);
        drain(job.sessionId);
    }

    function finish(job: TitleJob) {
        if (jobs.get(job.sessionId) !== job) return; // 已被取代/清理的过期 job 不落标题
        jobs.delete(job.sessionId);
        const session = deps.sessionById(job.sessionId);
        if(job.sideOwner && (!session || session.sideOf!==job.sideOwner ||
            (!job.explicit && (session.titleSource==='user' || firstOwnText(session)!==job.sourceText)))) return;
        if (job.mode === 'refresh') {
            finishRefresh(job, session);
            drain(job.sessionId);
            return;
        }
        const title = session && session.title === job.titleBase ? generatedTitle(job.buffer) : '';
        if (title && titleLanguageMismatch(job.sourceText, title)) {
            // 语言不一致的标题不落库：保留兜底标题，允许下一轮重试
            fail(job, '标题语言与消息不一致：' + title);
        } else if (title && title !== session.title) {
            session.title = title;
            session.titleSource = 'provider';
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
        drain(job.sessionId);
    }

    /** 刷新模式的收口：模型原样返回旧标题算成功（锚定提示词的正常结果），不算失败也不重写。
     *  但菜单显式「重新生成标题」（explicit）没有改到标题时不能静默：flash 一句 + 调试控制台 info。 */
    function reportExplicitUnchanged(job: TitleJob, detail: string) {
        info('[AI 标题] 会话 ' + job.sessionId + ' 显式重新生成后标题未变化（' + detail + '），保留：' + job.titleBase);
        if (typeof deps.flash === 'function') deps.flash('标题未变化：' + detail);
    }

    function finishRefresh(job: TitleJob, session: any) {
        if (!session) return;
        const state = refreshStates.get(job.sessionId);
        const title = generatedTitle(job.buffer);
        if (session.title !== job.titleBase) {
            // 生成期间用户 / 别处改过名：不覆盖、不算失败（改名优先于自动生成）
            if (job.explicit) reportExplicitUnchanged(job, '生成期间标题已被修改，未覆盖');
            return;
        }
        if (!title) {
            fail(job, '未返回有效标题');
            return;
        }
        if (titleLanguageMismatch(job.sourceText, title)) {
            fail(job, '标题语言与消息不一致：' + title);
            return;
        }
        if (state) state.failures = 0;
        if (title === session.title) {
            if (job.explicit) reportExplicitUnchanged(job, '模型给出了与当前相同的标题「' + title + '」');
            return;
        }
        session.title = title;
        session.titleSource = 'provider';
        deps.persistSessions();
        deps.ui.renderSessionList();
        deps.queueLogSave(session);
    }

    // 只唤醒刚腾出槽的会话。取出别的在途会话再入队会在同一 JS tick 死循环。
    function drain(sessionId: string) {
        if (jobs.has(sessionId) || !pending.delete(sessionId)) return;
        const session = deps.sessionById(sessionId);
        if (session) maybeAutoTitle(session);
    }

    /**
     * 首轮进行中就并行请求一次模型生成标题（与主对话流分离）；失败/用户已改名时保留原标题。
     * 返回 true 表示真的发起了请求。
     */
    function maybeAutoTitle(session: any) {
        const config = deps.getConfig() || {};
        if (!session || session.archivedAt) return false;
        const rule=conversationPolicy[conversationKind(session)].title;
        if(rule==='assignment') return false;
        const side=rule==='firstOwnMessage';
        let own='';
        if(side) {
            if(session.sideTitleDone || session.titleSource || session.title!==sideDefaultTitle) return false;
            own=firstOwnText(session);
            if(!own) return false;
            session.sideTitleDone=true;
            session.title=own.replace(/\s+/g,' ').slice(0,24);
            deps.persistSessions();
            deps.queueLogSave(session);
            deps.ui.renderSessionList();
        }
        if(typeof deps.sendChat!=='function') return false;
        // 「随对话更新标题」（实验性，默认关）开启时接管：首条 + 最近 N 条，节流重算。
        if (!side && config.autoTitleRefresh === true) return maybeRefreshTitle(session);
        if (session.archivedAt) return false;
        if (!config.autoTitle) return false;
        if ((attempts.get(session.id) || 0) >= AI_TITLE_MAX_ATTEMPTS) return false;
        const user = side ? own : (session.messages || []).find((m: any) => m && m.role === 'user' && !m.systemNote);
        if (!user) return false;
        // 标题只依据用户正文：开头的 <system-reminder> 环境块是宿主注入的每轮状态，不参与命名
        //（fallback 与落标题时的口径必须一致，否则「标题仍是首条消息截断」的判定永远不成立）
        const text = side ? own : String(userTextOf(user) || '').trim();
        if (!text) return false;
        const fallback = text.replace(/\s+/g, ' ').trim().slice(0, 24);
        if (session.title !== fallback) return false;
        const ref = deps.sessionModelRef(session) || {};
        const profile = ref.profile;
        if (!profile) return false;
        // 同一会话已有标题任务在途：排队等它结束（同会话连发多条消息时常见）
        if (jobs.has(session.id)) {
            pending.add(session.id);
            return false;
        }
        attempts.set(session.id, (attempts.get(session.id) || 0) + 1);
        // 关键：id 不能带「会话id#」前缀，否则 AIStop(会话id) 的前缀匹配（chat.go:129）
        // 会把标题请求一起取消；用独立前缀与主对话流、压缩流、分类器流互相隔离。
        const id = nextTitleJobId();
        const job: TitleJob = {id, sessionId: session.id, buffer: '', titleBase: session.title, mode: 'first', explicit: false, sideOwner:session.sideOf, sourceText: text};
        jobs.set(session.id, job);
        // 任务框架写进用户消息（deepseek-harness 取法）：素材用 JSON 数组包住，弱指令跟随的模型也少答话。
        const requestMessages = [
            {role: 'system', content: AI_TITLE_SYSTEM_PROMPT},
            {role: 'user', content: 'Generate the session title from this JSON array of human messages:\n'
                + JSON.stringify([maskObjectLocators(text).slice(0, 4000)])},
        ];
        return startChat(session, job, ref, requestMessages);
    }

    /**
     * 「随对话更新标题」：每 AI_TITLE_REFRESH_THROTTLE 条合格用户消息评估一次。
     * 合格 = 非 systemNote、有文本、且不是短追问（「继续 / 谢谢 / ok」这类不计入轮次，
     * 也不因它本身触发一次生成）。用户手动改过名（titleSource === 'user'）的会话钉住不动；
     * force = 菜单「重新生成标题」，是显式动作：不吃节流与失败封顶，也是唯一的解钉手段。
     */
    function maybeRefreshTitle(session: any, force?: boolean) {
        if (!session) return false;
        if (session.archivedAt) {
            refreshStates.delete(session.id);
            return false;
        }
        // 用户手动改名钉住：只有显式「重新生成标题」能越过（与 DSH 的 refresh() 解钉同义）
        const rule=conversationPolicy[conversationKind(session)].title;
        if(rule==='assignment' || (!force && (rule==='firstOwnMessage' || session.titleSource==='user'))) return false;
        /** 会话里最后一条用户消息（跳过 systemNote）；index 用于节流去重。 */
        function latestUserMessage() {
            const messages = session.messages || [];
            for (let i = messages.length - 1; i >= 0; i--) {
                const m = messages[i];
                if(session.sideOf && !ownTitleText(m)) continue;
                if (m && m.role === 'user' && !m.systemNote) {
                    return {index: i, text: String(userTextOf(m) || '').trim()};
                }
            }
            return null;
        }
        const state = refreshStates.get(session.id) || {lastIndex: -1, ticks: 0, failures: 0};
        refreshStates.set(session.id, state);
        const latest = latestUserMessage();
        if (!latest) return false;
        // 压缩 / 重新载入会重建消息数组，下标可能比上次记录的更小：这时按「新的一轮」重算，
        // 否则 lastIndex 卡在旧值上，该会话将长时间不再评估标题。
        if (latest.index < state.lastIndex) state.lastIndex = -1;
        if (force) {
            // 显式动作同步推进下标：紧接着的一轮自动评估不会因为同一条消息再发一次
            state.lastIndex = latest.index;
            state.failures = 0;
        } else {
            if (state.failures >= AI_TITLE_REFRESH_MAX_FAILURES) return false;
            if (latest.index > state.lastIndex) {
                state.lastIndex = latest.index;
                // 短追问：不计数、也不触发（等下一句有信息量的消息）
                if (isShortFollowUp(latest.text)) return false;
                state.ticks += 1;
            }
            // 首次生成（还没出过模型标题）不节流：节流管的是「重新触发」，标题悬在首条截断
            // 上等 5 轮体验太差。失败时会靠 failures 封顶停下，不会变成每轮重试。
            const firstEver = session.titleSource !== 'provider';
            if (!firstEver && state.ticks < AI_TITLE_REFRESH_THROTTLE) return false;
        }
        // 在途：保留计数不动，等这次结束后下一轮立刻补（不排队，避免连发两次）
        if (jobs.has(session.id)) return false;
        const inputs = refreshInputTexts(session);
        if (!inputs.length) return false;
        const ref = deps.sessionModelRef(session) || {};
        if (!ref.profile) return false;
        state.ticks = 0;
        const id = nextTitleJobId();
        const job: TitleJob = {id, sessionId: session.id, buffer: '', titleBase: session.title, mode: 'refresh', sideOwner:session.sideOf, explicit: !!force, sourceText: inputs.join('\n')};
        jobs.set(session.id, job);
        // 锚定：自动刷新时「上一条标题也是模型生成的」才作为 currentTitle 传下去要求原样保留。
        // fallback（首条截断）与用户标题都不锚——前者值得被改写，后者已被上方钉住。
        // 显式「重新生成标题」（force）绝不走锚定：提示词要求原样返回旧标题，用户点了等于白点
        // （实测 2026-12-19：两次请求都成功，标题仍是同一个）。改走重生成提示词，把现标题作为
        // previousTitle 交出并要求换一种措辞。
        const current = !force && session.titleSource === 'provider' && session.title ? String(session.title) : '';
        const previous = session.title ? String(session.title) : '';
        const requestMessages = force
            ? [
                {role: 'system', content: AI_TITLE_REGENERATE_SYSTEM_PROMPT},
                {role: 'user', content: previous
                    ? 'Regenerate the session title from this JSON object (the new title must differ from previousTitle):\n'
                        + JSON.stringify({previousTitle: previous, messages: inputs})
                    : 'Generate the session title from this JSON array of human messages:\n' + JSON.stringify(inputs)},
            ]
            : [
                {role: 'system', content: AI_TITLE_REFRESH_SYSTEM_PROMPT},
                {role: 'user', content: current
                    ? 'Update the session title from this JSON object:\n'
                        + JSON.stringify({currentTitle: current, messages: inputs})
                    : 'Generate the session title from this JSON array of human messages:\n' + JSON.stringify(inputs)},
            ];
        return startChat(session, job, ref, requestMessages);
    }

    /**
     * 菜单「重新生成标题」：显式重算一次，不看自动开关 / 节流 / 失败封顶 / 名字钉住。
     * 与自动刷新不同：不复用 currentTitle 锚定（那会要求原样返回旧标题），走重生成提示词要求
     * 一个与现标题不同的新标题；结果仍未变化时由 finishRefresh 给出 flash + info 反馈。
     * 返回 true 表示已发起（结果经流事件回到 finishRefresh），false 表示暂时无法发起
     * （没有后端、没有用户消息、没有可用模型、或已有标题请求在途）。
     */
    function refreshTitle(session: any) {
        if (!session || typeof deps.sendChat !== 'function') return false;
        return maybeRefreshTitle(session, true);
    }

    /**
     * 刷新模式的素材：首条 + 最近 N 条，单条与总量都有字符截断。
     * 不学 DSH「超上限直接失败」——长会话那样会永久停更；这里从尾部丢消息，保住首条基调与最新话题。
     */
    function refreshInputTexts(session: any) {
        const texts: string[] = [];
        for (const m of session.messages || []) {
            if (!m || m.role !== 'user' || m.systemNote) continue;
            const text = maskObjectLocators(session.sideOf ? ownTitleText(m) : String(userTextOf(m) || '').trim());
            if (text) texts.push(text);
        }
        if (!texts.length) return [];
        const first = texts[0].slice(0, AI_TITLE_REFRESH_MSG_CHARS);
        const out = [first];
        const tail = texts.length > 1 ? texts.slice(Math.max(1, texts.length - AI_TITLE_REFRESH_RECENT)) : [];
        for (const text of tail) {
            if (text === texts[0]) continue;   // 首条已在最前，别重复
            out.push(text.slice(0, AI_TITLE_REFRESH_MSG_CHARS));
        }
        let total = out.reduce((sum, text) => sum + text.length, 0);
        while (out.length > 1 && total > AI_TITLE_REFRESH_TOTAL_CHARS) {
            total -= out.pop()!.length;
        }
        return out;
    }

    /**
     * 两种模式共用的发请求尾巴：补辅助任务模型路由、把输出压到「一行标题」的预算，同步抛兜底。
     * 返回 true 表示真的发起了请求。
     */
    function startChat(session: any, job: TitleJob, ref: any, requestMessages: any[]) {
        try {
            // 辅助任务模型（设置 → AI → 辅助任务模型）有效时用它，否则跟随会话自己的模型；
            // 引用失效由 resolveModelRefTarget 归一为 null，这里自动回退默认。
            const helper = typeof deps.helperModelRef === 'function' ? deps.helperModelRef() : null;
            job.reportError = helperErrorReporter(deps.notifyFailure, 'title', job.sessionId, helper);
            const requestAccount = helper && helper.account && helper.entry ? helper.account : ref.profile;
            const requestEntry = helper && helper.account && helper.entry ? helper.entry : ref.entry;
            const baseConfig = deps.configForProfile(requestAccount, requestEntry);
            // 标题没有推理价值，尽量显式关思考：v1 用旧字段（thinking=false + reasoning_effort=none）；
            // v2 由能力投影决定（可关 → catalogOffRequested + 投影 off 编码；不可关 → 最低档；
            // 未知 → 不发思考字段），避免对 deepseek 这类档位不含 none 的模型发非法关闭值。
            const titleConfig = Object.assign({}, baseConfig, {
                maxTokens: AI_TITLE_MAX_TOKENS,
                temperature: 0.3,
            }, auxiliaryForcedOffRequest(baseConfig, 'none'));
            const requestId = job.id;
            trackAuxRequest({
                id: requestId,
                sessionId: session.id,
                kind: 'title',
                model: titleConfig.model || '',
                modelAccount: (requestAccount && requestAccount.name) || '',
                accountId: (requestAccount && requestAccount.id) || '',
                provider: (requestAccount && requestAccount.provider) || '',
            });
            const titleSendMessages = applyOutboundPrivacy(requestMessages, {session, source: 'title'}, readPrivacyOwner(titleConfig)).messages;
            Promise.resolve(deps.sendChat!(requestId, titleConfig, titleSendMessages)).catch((e: any) => {
                requestFailed(job, String(e?.message || e));
            });
        } catch (e: any) {
            // 同步抛（后端桩缺失 / 配置炸）：按请求异常处理，别让它冒到起轮流程里
            requestFailed(job, String(e?.message || e));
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
        let job: TitleJob | null = null;
        for (const candidate of jobs.values()) {
            if (candidate.id === payload.id) { job = candidate; break; }
        }
        if (!job) return false;
        if (name === 'ai-chunk' && payload.delta) job.buffer += payload.delta;
        else if (name === 'ai-done') finish(job);
        else if (name === 'ai-error') {
            requestFailed(job, String(payload.message || '未知'), true);
        }
        return true;
    }

    /** 只读快照（测试与诊断用）。 */
    function snapshot() {
        return {inflight: jobs.size, queued: pending.size, attempted: attempts.size};
    }

    return {maybeAutoTitle, refreshTitle, handleStreamEvent, snapshot};
}
