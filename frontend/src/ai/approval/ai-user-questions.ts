// ai-user-questions.ts：普通会话的提问适配器（工具 ←→ 窗口提问服务）。
//
// B21（docs/finished-plans/ai-panel-after-b20.md）：提问的**状态**搬进了
// state/ai-user-questions-service.ts（在途请求 / resolve / 计时器 / 草稿 / 终态），本文件只留
// **AI 域的语义**——解析工具入参、归一化本次超时设置、把结算结果写回工具消息、持久化与通知、
// 按结算要求停本轮。两者之间只有 `open(request, effects)` 一条边，服务不认识 session / stream / DOM。
//
// 为什么适配器必须留在 AI 域：结果文案（formatAskAnswers / askAnswerSummary）、消息形态
// （toolMessage.status / content）、持久化与桌面通知、abort 流全是 AI 域知识；搬进 state/ 会让
// 服务反向依赖 ai/，那正是 B21 要消掉的那类边。services 只作状态转换，格式与副作用归这里。
//
// 语义上仍保持消费者边界（参照 DSH）：工具侧只见 `ask(input, ctx): Promise<string>`，不知道
// 谁渲染卡片、谁持有在途请求、卡片在哪个视图。
//
// 非阻塞提问（ask_user_async）也在这里落 AI 域语义：登记问题卡后立即返回、回答 / 拒答 / 撤回时写消息，
// 回答经 chat/ai-ask-steer.ts 以应用消息插队投递（会话信箱 urgent：忙则在下一个轮边界注入，空闲开新一轮）。

import {aiClampInt, aiNowId} from '../core/ai-constants.ts';
import {parseAskQuestions} from '../chat/ai-message-normalize.ts';
import {askAnswerSummary, formatAskAnswers} from '../panel/pure-format.ts';
import {formatAsyncAnswerText, formatAsyncDeclineText} from '../chat/ai-ask-steer.ts';
import type {
    AIAskAnswer,
    AIAskOutcome,
    AIAskQuestion,
    AIAskRecord,
    AIAsyncAskRecord,
    AIUserQuestionsService,
} from '../../state/ai-user-questions-service.ts';

/** 跳过时交还模型的文案（不中断本轮，也不让模型重复追问）。 */
const SKIP_RESULT_TEXT = '用户跳过了提问（选择不回答）。请基于现有上下文继续执行，不要重复追问同一问题；'
    + '确实缺少关键信息时，可换更简单的方式再问一次，或做出合理假设并在结果中说明。';

const ASK_TIMEOUT_ACTIONS = ['recommended', 'wait', 'abort', 'ai_decide'];

/** 非阻塞提问的记录键：会话 id + 消息键（会话分支后的副本各有自己的记录）。 */
function asyncRecordId(sessionId: any, key: any): string {
    return String(sessionId) + ':' + String(key);
}

/** 非阻塞提问登记即返回给模型的文案：它拿到的是「已送达」，不是答案。 */
function asyncAcceptedText(ask: any): string {
    return '已把 ' + ask.questions.length + ' 个问题发给用户，本轮不等待：继续手头的工作。' +
        '回答会作为应用消息插队送达（你还在工作时在下一个工具边界注入，否则开新一轮）；用户也可能选择不回答。' +
        (ask.askId
            ? '不需要回答了就用 ask_user_async({action:"cancel", id:"' + ask.askId + '"}) 撤回。'
            : '不需要回答了就用 ask_user_async({action:"cancel"}) 撤回。');
}

/** 回答投递后的状态条文案（与 composer 插话的几句同口径）。 */
function asyncDeliveredText(lane: any): string {
    return ({
        steer: '回答已插队：将在下一个工具边界生效',
        'queue-now': '回答已发送',
        'queue-on-finish': '当前轮正在收尾，回答将在收尾后发送',
        'queue-later': '正在压缩上下文，回答已排队',
    } as Record<string, string>)[String(lane)] || '';
}

/**
 * 接管卡渲染用的视图对象：把服务记录摊平回旧形态（key / session / toolMessage / ask），
 * 卡片与接管模块不需要知道"记录"这一层。`record` 是写回服务时的凭据。
 */
export type AIAskEntryView = {
    key: string;
    session: any;
    toolMessage: any;
    ask: any;
    record: AIAskRecord;
};

export type AIUserQuestionsDeps = {
    /** 窗口级提问服务（main.ts 装配、经 ai-panel-deps 注入）。 */
    service: AIUserQuestionsService;
    /** 本次提问的默认超时设置（config.askTimeout / askTimeoutAction）。 */
    getAskSettings: () => {timeoutSec: any; timeoutAction: any};
    persistSessions: () => any;
    /** 单条工具消息原地刷新（消息区 + 接管区）。 */
    refreshTool: (session: any, toolMessage: any) => any;
    /** 新请求出现时：当前会话整区重渲，其余会话只刷那一条。 */
    refreshOpen: (session: any, toolMessage: any) => any;
    updateComposerTakeover: (force?: any) => any;
    renderSessionList: () => any;
    /** 桌面通知（受 config.notifyAsk 与通知开关约束，实现留在宿主）。 */
    notifyAsked: (session: any, toolMessage: any) => any;
    /** 按结算要求停本轮（延迟一拍，避免误停下一轮）。 */
    stopStream: (stream: any) => any;
    /** 每秒倒计时刷新（DOM 归宿主，服务只发 tick）。 */
    updateCountdown: (entry: AIAskEntryView) => any;
    /** 非阻塞提问的回答投递口（chat/ai-ask-steer.ts）：应用消息 · 插队首，回合进行中在下一轮边界注入，空闲即开新一轮。 */
    deliverAsyncAnswer: (session: any, text: string, opts?: {liveOnly?: boolean; declined?: boolean}) => any;
    /** 支线标签页宿主刷新：异步卡在支线里开合后要重画那边的接管区。 */
    refreshSide: (sessionId: any) => any;
    flash: (text: string, error?: boolean) => any;
};

export type AIUserQuestions = {
    /** 工具入口：`ask_user` 的 user 分支。 */
    ask: (input: any, ctx: any) => Promise<string>;
    /** 在途记录（接管卡按会话对象身份匹配）。 */
    records: () => AIAskRecord[];
    /** 非阻塞提问的在途记录（接管区按会话对象找「正占着的那条」）。 */
    asyncRecords: () => AIAsyncAskRecord[];
    /** 记录 → 视图对象（每次现建，避免视图留住已结算记录的可变引用）。阻塞与异步两种记录都进。 */
    viewOf: (record: any) => AIAskEntryView;
    hasPending: (sessionId: string) => boolean;
    forEachPendingSession: (add: (sessionId: string) => void) => void;
    /** 未提交草稿（活引用：卡片输入直接写它，主面板与支线共享同一份）。 */
    draftOf: (entry: any) => AIAskAnswer[];
    submit: (entry: any, answers: any) => boolean;
    skip: (entry: any) => void;
    togglePause: (entry: any) => void;
    cancelSession: (reason: string, sessionId?: string) => void;
    cancelAll: (reason: string) => void;
    /** 工具入口：`ask_user_async` 的提问分支——登记问题卡后立即返回，不等回答。 */
    askAsync: (input: any, ctx: any) => Promise<string>;
    /** 工具入口：`ask_user_async` 的撤回分支（模型自己解决了问题）。 */
    cancelAsync: (input: any, ctx: any) => Promise<string>;
    /** 对话区卡片点「回答」：让这条待答提问回到接管区（记录不在时按消息重建）。 */
    openAsyncAsk: (toolMessage: any, session: any) => void;
    /**
     * 进入会话时调用：把最新一批待答的非阻塞提问弹回接管区，点过 × 收起的也算。
     * 返回是否真的弹了一张（没有待答提问时什么都不做）。
     */
    openLatestAsyncAsk: (session: any) => boolean;
    /** 头部「待处理」弹层：关掉问题（不再待处理，落为已关闭；回合进行中顺带告知模型不回答）。 */
    dismissAsync: (toolMessage: any, session: any) => void;
    /** 异步卡右上角「×」：让出接管区，问题仍待答。 */
    closeAsync: (entry: any) => void;
};

/** 视图对象或记录都能进（面板传视图，内部方法互相传记录）。异步与阻塞两种记录都在这里过，故不收窄类型。 */
function recordOf(entry: any): any {
    if (!entry) return null;
    return entry.record || (entry.id && entry.effects ? entry : null);
}

/** 本次提问的超时设置：工具可逐次覆盖，未传才回落到配置；0 表示不限时。 */
function resolveTimeout(
    settings: {timeoutSec: any; timeoutAction: any},
    input: any,
): {timeoutSec: number; timeoutAction: string; custom: boolean} {
    const rawSec = input ? input.timeoutSec : undefined;
    const hasOwnSec = rawSec !== -1 && rawSec !== undefined && rawSec !== null && String(rawSec).trim() !== '';
    const timeoutSec = hasOwnSec
        ? aiClampInt(rawSec, 0, 3600, settings.timeoutSec)
        : aiClampInt(settings.timeoutSec, 0, 3600, 300);
    const rawAction = String((input && (input.timeoutAction || input.timeout_action)) || '').trim();
    const timeoutAction = ASK_TIMEOUT_ACTIONS.includes(rawAction)
        ? rawAction
        : (ASK_TIMEOUT_ACTIONS.includes(settings.timeoutAction) ? settings.timeoutAction : 'recommended');
    return {timeoutSec, timeoutAction, custom: hasOwnSec || (!!rawAction && rawAction !== 'default')};
}

/** 结算 → 交还工具的结果字符串（唯一来源；旧的 settleAsk 分支文案原样搬来）。 */
function resultText(ask: any, outcome: AIAskOutcome): string {
    switch (outcome.state) {
    case 'answered':
        return formatAskAnswers(ask, outcome.answers, '用户回答：');
    case 'skipped':
        return SKIP_RESULT_TEXT;
    case 'timeout_abort':
        return '用户未在时限内回答（超时），已停止本轮。';
    case 'timeout':
        if (outcome.source === 'timeout_recommended') {
            return formatAskAnswers(ask, outcome.answers, '用户未在时限内回答（超时），已按已选答案与推荐项继续：');
        }
        return outcome.answers.length
            ? formatAskAnswers(ask, outcome.answers,
                '用户未在时限内回答（超时），以下是超时前已选答案，其余问题请根据上下文自行决定并继续执行：')
            : '用户未在时限内回答（超时）。请根据上下文自行决定每个问题的答案，并继续执行。';
    case 'cancelled':
        return outcome.reason || '用户未回答';
    default:
        return outcome.reason || '用户未回答';
    }
}

export function createAIUserQuestions(deps: AIUserQuestionsDeps): AIUserQuestions {
    const service = deps.service;
    if (!service) throw new Error('提问服务未注入：main.ts 的 ai-user-questions 经 ai-panel-deps 传入');

    function viewOf(record: any): AIAskEntryView {
        const subject = record.subject || {};
        return {
            key: subject.key || record.id,
            session: subject.session,
            toolMessage: subject.toolMessage,
            ask: record.ask,
            record,
        };
    }

    /** 结算副作用：写消息 / 落盘 / 刷新 / 停流。返回值就是工具拿到的那段字符串。 */
    function applyOutcome(
        ask: any,
        session: any,
        toolMessage: any,
        stream: any,
        outcome: AIAskOutcome,
        bulk: boolean,
    ): string {
        const result = resultText(ask, outcome);
        ask.answer = outcome.state === 'cancelled' ? '' : askAnswerSummary(ask, outcome.answers);
        ask.source = outcome.source;
        ask.answeredAt = Date.now();
        toolMessage.status = 'done';
        toolMessage.content = result;
        if (bulk) {
            // 批量取消：逐条刷新，持久化与接管区刷新由 flush 收尾（旧 cancelPendingAsks 的次序）。
            deps.refreshTool(session, toolMessage);
        } else {
            deps.persistSessions();
            deps.refreshTool(session, toolMessage);
            deps.updateComposerTakeover();
            deps.renderSessionList();
        }
        if (outcome.stop && stream) {
            stream.stopped = true;
            setTimeout(() => {
                try { deps.stopStream(stream); } catch (e) { /* 流已结束：停止是尽力而为 */ }
            }, 0);
        }
        return result;
    }

    async function ask(input: any, ctx: any): Promise<string> {
        if (!ctx || !ctx.session || !ctx.toolMessage) throw new Error('ask_user 缺少会话上下文');
        const questions: AIAskQuestion[] = parseAskQuestions(input);
        if (!questions.length) throw new Error('ask_user 至少需要一个有效问题');
        const {timeoutSec, timeoutAction, custom} = resolveTimeout(deps.getAskSettings(), input);
        const useTimer = timeoutSec > 0 && timeoutAction !== 'wait';
        const askPayload = {
            questions,
            answers: questions.map((question) => ({id: question.id, selected: [], custom: ''})),
            state: 'pending',
            answer: '',
            source: '',
            deadline: useTimer ? Date.now() + timeoutSec * 1000 : 0,
            answeredAt: 0,
            timeoutSec,
            timeoutAction,
            timeoutCustom: custom,
            // wait 时不启动计时器：记住被忽略的秒数（数据层保留，面板不展示）
            ignoredSec: useTimer ? 0 : timeoutSec,
            paused: false,
            remainingMs: 0,
        };
        const toolMessage = ctx.toolMessage;
        toolMessage.ask = askPayload;
        toolMessage.status = 'pending';
        toolMessage.content = '等待用户回答…';
        deps.persistSessions();

        const session = ctx.session;
        const stream = ctx.stream;
        // toolCallId 缺失（老数据 / 手写调用）时现造一个：卡片仍能定位这条请求。
        const key = toolMessage.toolCallId || aiNowId('ask-');
        const view: AIAskEntryView = {key, session, toolMessage, ask: askPayload, record: null as any};

        const promise = service.open({
            id: key,
            sessionId: session.id,
            questions,
            ask: askPayload,
            timeoutSec,
            timeoutAction,
            subject: {session, toolMessage, stream, key},
        }, {
            settle: (outcome, bulk) => applyOutcome(askPayload, session, toolMessage, stream, outcome, bulk),
            flush: () => {
                deps.persistSessions();
                deps.updateComposerTakeover();
                deps.renderSessionList();
            },
            // 每秒只更新可见倒计时：DOM 归宿主，服务只负责到点。
            tick: () => deps.updateCountdown(view.record ? viewOf(view.record) : view),
            changed: () => {
                deps.persistSessions();
                deps.updateCountdown(view.record ? viewOf(view.record) : view);
                deps.updateComposerTakeover(true);
            },
        });
        // 记录已登记（open 同步完成），把视图对象补上记录引用：tick / changed 走它取实时状态。
        const record = service.get(key);
        if (record) view.record = record;

        deps.refreshOpen(session, toolMessage);
        deps.updateComposerTakeover();
        deps.renderSessionList();
        deps.notifyAsked(session, toolMessage);
        return promise;
    }

    // ── 非阻塞提问（ask_user_async）──
    // 状态真源是 toolMessage.ask（持久化）；窗口服务只留「哪张卡开着 + 草稿」。
    // 与阻塞提问的三点差别：不定时、不随停止回合结算、回答不走工具结果而是一条插队的应用消息。

    /** 这条视图 / 记录是不是异步提问：看持久化载荷上的 async 标记（重载后仍在）。 */
    function isAsyncEntry(entry: any, record: any): boolean {
        const ask = (record && record.ask) || (entry && entry.ask);
        return !!(ask && ask.async === true);
    }

    /** 按消息键在会话现行消息里找那条提问：记录里的 toolMessage 可能是重载前的旧对象。 */
    function liveAskMessage(session: any, key: string, fallback: any): any {
        const messages = session && Array.isArray(session.messages) ? session.messages : [];
        const found = messages.find((message: any) =>
            message && message.role === 'tool' && message.ask && message.ask.async === true &&
            (message.ask.key === key || message.toolCallId === key));
        return found || fallback;
    }

    /** 异步提问的状态变化之后：落盘 + 刷新消息、接管区、列表与支线宿主。 */
    function refreshAsync(session: any, toolMessage: any): void {
        deps.persistSessions();
        deps.refreshOpen(session, toolMessage);
        deps.updateComposerTakeover(true);
        deps.renderSessionList();
        if (deps.refreshSide) deps.refreshSide(session && session.id);
    }

    async function askAsync(input: any, ctx: any): Promise<string> {
        if (!ctx || !ctx.session || !ctx.toolMessage) throw new Error('ask_user_async 缺少会话上下文');
        const questions: AIAskQuestion[] = parseAskQuestions(input);
        if (!questions.length) throw new Error('ask_user_async 至少需要一个有效问题');
        const toolMessage = ctx.toolMessage;
        const session = ctx.session;
        // 无 toolCallId（老数据 / 手写调用）时现造一个并写进载荷：重开后靠它找回同一条记录。
        const key = String(toolMessage.toolCallId || aiNowId('ask-'));
        const askPayload = {
            questions,
            answers: questions.map((question) => ({id: question.id, selected: [], custom: ''})),
            state: 'pending',
            answer: '',
            source: '',
            // 不限时：deadline 为 0，卡片不出倒计时与暂停键（与 ask_user 的 wait / 0 秒同一表现）。
            deadline: 0,
            answeredAt: 0,
            timeoutSec: 0,
            timeoutAction: 'wait',
            timeoutCustom: false,
            ignoredSec: 0,
            paused: false,
            remainingMs: 0,
            async: true,
            key,
            askId: String((input && input.id) || '').trim(),
        };
        toolMessage.ask = askPayload;
        // 工具调用到此结束：模型拿到的是「已送达」，不是「等待用户回答…」。
        toolMessage.status = 'done';
        toolMessage.content = asyncAcceptedText(askPayload);
        service.openAsync({
            id: asyncRecordId(session.id, key),
            sessionId: session.id,
            askId: askPayload.askId,
            questions,
            ask: askPayload,
            subject: {session, toolMessage, key},
        });
        refreshAsync(session, toolMessage);
        deps.notifyAsked(session, toolMessage);
        return toolMessage.content;
    }

    async function cancelAsync(input: any, ctx: any): Promise<string> {
        if (!ctx || !ctx.session) throw new Error('ask_user_async 撤回缺少会话上下文');
        const askId = String((input && input.id) || '').trim();
        const session = ctx.session;
        const records = service.cancelAsync(session.id, askId || undefined);
        for (const record of records) {
            const subject = record.subject || {};
            const key = String((subject.toolMessage && subject.toolMessage.toolCallId) || (record.ask && record.ask.key) || '');
            const toolMessage = key ? liveAskMessage(session, key, subject.toolMessage) : subject.toolMessage;
            const ask = (toolMessage && toolMessage.ask) || record.ask;
            if (ask.state === 'pending') {
                ask.state = 'cancelled';
                ask.source = 'model';
                ask.answeredAt = Date.now();
            }
            refreshAsync(session, toolMessage);
        }
        if (!records.length) {
            return askId
                ? '没有待回答的提问 ' + askId + '（可能已回答、已拒答或已撤回）。'
                : '当前没有待回答的提问。';
        }
        return '已撤回 ' + records.length + ' 个待回答的提问' + (askId ? '（' + askId + '）' : '') +
            '，用户那边不再显示作答入口。';
    }

    /** 回答异步提问：写消息 + 投递。返回 false = 一题都没答（已出表的卡片不会再调它）。 */
    function submitAsync(entry: any, record: any, answers: any): boolean {
        const normalized = service.answerAsync(record, answers);
        if (!normalized) return false;
        const subject = (record && record.subject) || {};
        const session = subject.session || entry.session;
        const toolMessage = subject.toolMessage || entry.toolMessage;
        const ask = (toolMessage && toolMessage.ask) || entry.ask || (record && record.ask);
        ask.state = 'answered';
        ask.answers = normalized;
        ask.source = 'user';
        ask.answeredAt = Date.now();
        ask.answer = askAnswerSummary(ask, normalized);
        const lane = deps.deliverAsyncAnswer(session, formatAsyncAnswerText(ask.questions, normalized));
        refreshAsync(session, toolMessage);
        const note = asyncDeliveredText(lane);
        if (note) deps.flash(note);
        return true;
    }

    /** 「不回答」：卡片落为拒答；只在回合进行中才通知模型（回合已结束不为它单独起一轮）。 */
    function declineAsync(entry: any, record: any): void {
        const questions = service.declineAsync(record);
        if (!questions) return;
        const subject = (record && record.subject) || {};
        const session = subject.session || entry.session;
        const toolMessage = subject.toolMessage || entry.toolMessage;
        const ask = (toolMessage && toolMessage.ask) || entry.ask || (record && record.ask);
        ask.state = 'skipped';
        ask.source = 'skip';
        ask.answeredAt = Date.now();
        deps.deliverAsyncAnswer(session, formatAsyncDeclineText(questions), {liveOnly: true, declined: true});
        refreshAsync(session, toolMessage);
    }

    function openAsyncAsk(toolMessage: any, session: any): void {
        const ask = toolMessage && toolMessage.ask;
        if (!ask || ask.async !== true || ask.state !== 'pending' || !session) return;
        let key = String(toolMessage.toolCallId || ask.key || '');
        if (!key) {
            key = aiNowId('ask-');
            ask.key = key;
        }
        const id = asyncRecordId(session.id, key);
        const existing = service.getAsync(id);
        const subject = (existing && existing.subject) || null;
        if (existing && subject && subject.session === session && subject.toolMessage === toolMessage) {
            // 同一批宿主对象：直接让卡回到接管区。
            service.reopenAsync(id);
        } else {
            // 重载 / 分支后对象换了，或窗口重开后记录不在：按现行消息重建一份。
            service.forgetAsync(id);
            service.openAsync({
                id,
                sessionId: session.id,
                askId: String(ask.askId || ''),
                questions: parseAskQuestions(ask),
                ask,
                subject: {session, toolMessage, key},
            });
        }
        deps.updateComposerTakeover(true);
        if (deps.refreshSide) deps.refreshSide(session.id);
    }

    /**
     * 进入会话（从别的会话切过来 / 重启恢复）：把最新一批待答的非阻塞提问弹回接管区。
     * 记录只在内存里，重启后必然丢——不按现行消息重建的话，第二天打开就等于没问过，
     * 而模型早已按假设在往下做。点过 × 收起的也重开：「稍后再答」要等用户回到这个会话时
     * 再提醒一次才算兑现。拒答 / 已答 / 已撤回的不在此列。
     */
    function openLatestAsyncAsk(session: any): boolean {
        const messages: any[] = (session && Array.isArray(session.messages)) ? session.messages : [];
        for (let i = messages.length - 1; i >= 0; i--) {
            const ask = messages[i] && messages[i].ask;
            if (ask && ask.async === true && ask.state === 'pending') {
                openAsyncAsk(messages[i], session);
                return true;
            }
        }
        return false;
    }

    /**
     * 关掉问题（头部「待处理」弹层）：用户把一条待答的非阻塞提问关掉，不再等回答。
     * 与「不回答」的区别只在终态文案：这里落为已关闭（cancelled / source=user），
     * 卡片收起行显示「已关闭」；回合进行中同样顺带告知模型不回答，空闲不为它单独起一轮。
     */
    function dismissAsync(toolMessage: any, session: any): void {
        const ask = toolMessage && toolMessage.ask;
        if (!ask || ask.async !== true || ask.state !== 'pending' || !session) return;
        const key = String(toolMessage.toolCallId || ask.key || '');
        const record = (key ? service.getAsync(asyncRecordId(session.id, key)) : undefined)
            || service.asyncRecords().find((item) =>
                item.sessionId === session.id && item.subject && item.subject.toolMessage === toolMessage);
        if (record) service.forgetAsync(record.id);
        ask.state = 'cancelled';
        ask.source = 'user';
        ask.answeredAt = Date.now();
        deps.deliverAsyncAnswer(session, formatAsyncDeclineText(parseAskQuestions(ask)), {liveOnly: true, declined: true});
        refreshAsync(session, toolMessage);
    }

    return {
        ask,
        records: () => service.records(),
        asyncRecords: () => service.asyncRecords(),
        viewOf,
        hasPending: (sessionId: string) => service.hasPending(sessionId),
        forEachPendingSession: (add) => service.forEachPendingSession(add),
        draftOf: (entry: any) => service.draftOf(recordOf(entry)),
        submit: (entry: any, answers: any) => {
            const record = recordOf(entry);
            return isAsyncEntry(entry, record) ? submitAsync(entry, record, answers) : service.submit(record, answers);
        },
        skip: (entry: any) => {
            const record = recordOf(entry);
            if (isAsyncEntry(entry, record)) return declineAsync(entry, record);
            service.skip(record);
        },
        togglePause: (entry: any) => service.togglePause(recordOf(entry)),
        cancelSession: (reason: string, sessionId?: string) => service.cancelSession(reason, sessionId),
        cancelAll: (reason: string) => service.cancelAll(reason),
        askAsync,
        cancelAsync,
        openAsyncAsk,
        openLatestAsyncAsk,
        dismissAsync,
        closeAsync: (entry: any) => {
            service.closeAsync(recordOf(entry));
            deps.updateComposerTakeover(true);
        },
    };
}
