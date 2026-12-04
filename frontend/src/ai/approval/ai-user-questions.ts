// ai-user-questions.ts：普通会话的提问适配器（工具 ←→ 窗口提问服务）。
//
// B21（2026-12-04，docs/unfinished-plans/ai-panel-after-b20.md）：提问的**状态**搬进了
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

import {aiClampInt, aiNowId} from '../core/ai-constants.ts';
import {parseAskQuestions} from '../chat/ai-message-normalize.ts';
import {askAnswerSummary, formatAskAnswers} from '../panel/pure-format.ts';
import type {
    AIAskAnswer,
    AIAskOutcome,
    AIAskQuestion,
    AIAskRecord,
    AIUserQuestionsService,
} from '../../state/ai-user-questions-service.ts';

/** 跳过时交还模型的文案（不中断本轮，也不让模型重复追问）。 */
const SKIP_RESULT_TEXT = '用户跳过了提问（选择不回答）。请基于现有上下文继续执行，不要重复追问同一问题；'
    + '确实缺少关键信息时，可换更简单的方式再问一次，或做出合理假设并在结果中说明。';

const ASK_TIMEOUT_ACTIONS = ['recommended', 'wait', 'abort', 'ai_decide'];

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
    flash: (text: string, error?: boolean) => any;
};

export type AIUserQuestions = {
    /** 工具入口：`ask_user` 的 user 分支。 */
    ask: (input: any, ctx: any) => Promise<string>;
    /** 在途记录（接管卡按会话对象身份匹配）。 */
    records: () => AIAskRecord[];
    /** 记录 → 视图对象（每次现建，避免视图留住已结算记录的可变引用）。 */
    viewOf: (record: AIAskRecord) => AIAskEntryView;
    hasPending: (sessionId: string) => boolean;
    forEachPendingSession: (add: (sessionId: string) => void) => void;
    /** 未提交草稿（活引用：卡片输入直接写它，主面板与支线共享同一份）。 */
    draftOf: (entry: any) => AIAskAnswer[];
    submit: (entry: any, answers: any) => boolean;
    skip: (entry: any) => void;
    togglePause: (entry: any) => void;
    cancelSession: (reason: string, sessionId?: string) => void;
    cancelAll: (reason: string) => void;
};

/** 视图对象或记录都能进（面板传视图，内部方法互相传记录）。 */
function recordOf(entry: any): AIAskRecord | null {
    if (!entry) return null;
    return entry.record || (entry.id && entry.effects ? entry : null);
}

/** 本次提问的超时设置：工具可逐次覆盖，未传才回落到配置；0 表示不限时。 */
function resolveTimeout(
    settings: {timeoutSec: any; timeoutAction: any},
    input: any,
): {timeoutSec: number; timeoutAction: string; custom: boolean} {
    const rawSec = input ? input.timeoutSec : undefined;
    const hasOwnSec = rawSec !== undefined && rawSec !== null && String(rawSec).trim() !== '';
    const timeoutSec = hasOwnSec
        ? aiClampInt(rawSec, 0, 3600, settings.timeoutSec)
        : aiClampInt(settings.timeoutSec, 0, 3600, 300);
    const rawAction = String((input && (input.timeoutAction || input.timeout_action)) || '').trim();
    const timeoutAction = ASK_TIMEOUT_ACTIONS.includes(rawAction)
        ? rawAction
        : (ASK_TIMEOUT_ACTIONS.includes(settings.timeoutAction) ? settings.timeoutAction : 'recommended');
    return {timeoutSec, timeoutAction, custom: hasOwnSec || !!rawAction};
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

    function viewOf(record: AIAskRecord): AIAskEntryView {
        const subject = record.subject || {};
        return {
            key: record.id,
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

    return {
        ask,
        records: () => service.records(),
        viewOf,
        hasPending: (sessionId: string) => service.hasPending(sessionId),
        forEachPendingSession: (add) => service.forEachPendingSession(add),
        draftOf: (entry: any) => service.draftOf(recordOf(entry)),
        submit: (entry: any, answers: any) => service.submit(recordOf(entry), answers),
        skip: (entry: any) => service.skip(recordOf(entry)),
        togglePause: (entry: any) => service.togglePause(recordOf(entry)),
        cancelSession: (reason: string, sessionId?: string) => service.cancelSession(reason, sessionId),
        cancelAll: (reason: string) => service.cancelAll(reason),
    };
}
