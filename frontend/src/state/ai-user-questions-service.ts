// ai-user-questions-service.ts：窗口级「AI 向用户提问」服务（在途请求的唯一所有者）。
//
// 为什么要有它（拆分工作单 B21 / docs/finished-plans/ai-panel-after-b20.md）：
// 提问的状态原本散在宿主闭包里——登记表在 approval/pending-requests.ts，计时器、暂停剩余、
// 超时决策、草稿在 ai-panel.js 与 ai/chat/ai-ask-cards.ts 之间来回转发。于是同一个请求有
// 四份"当前状态"：表里一条、toolMessage.ask 一份、卡片草稿一份、计时器闭包里的 entry 一份。
// 任何一处漏更新都表现为"卡片和状态条对不上"或"提交了还在倒计时"。
//
// 本服务按消费方边界收编（参照 DSH 的 userQuestions 服务：工具只调 ask()，不关心谁显示卡）：
//   · 在途请求 / resolve / timer / ticker / 暂停剩余 / 未提交草稿 / 终态——全在这里；
//   · 题号、键盘焦点、折叠态归视图（卡片自己的导航记录），服务不碰 DOM；
//   · 消息写入、结果文案、持久化、通知、abort 流归 AI 域（effects 回调），state/ 不 import ai/。
//
// 三条硬约定：
//   ① **同一请求只有一个终态**：settle 先判 `state === 'pending'` 再出表，提交与超时撞车、
//      停止与迟到 tick 撞车都只结算一次（旧实现靠 take 的返回值兜底，语义等价但更脆）。
//   ② **出表即不可见**：hasPending / records 立刻看不到已结算请求，视图不会拿到幽灵记录。
//   ③ **批量取消批末集中落盘**：effects.settle 的 bulk 参数让适配器跳过逐条持久化，
//      由 effects.flush 收尾一次——与旧 cancelPendingAsks 的次序（逐条刷新、批末持久化）一致。
//
// 不做的事：不读工作区、不读整份 config、不持 streams、不碰 DOM（这些留在适配器闭包里，
// 只有回调能把它们带回来）。服务不认识 stream 是什么，只知道"这次结算要求停本轮"。
//
// 非阻塞提问（ask_user_async）另走一张表 asyncPending：它的状态真源是 toolMessage.ask（持久化、
// 重启不丢），服务只留「哪张卡正占着接管区 + 未提交草稿」。刻意不进 pending——hasPending 是队列
// 冲刷的守卫、cancelSession 会在停止回合时结算、重载时在途提问会被标 expired，这三条对
// 「不等答案」的提问都不成立。

import type {Service} from '../core/service.ts';

/** 提问选项（与 ai/chat/ai-message-normalize.ts 的 parseAskQuestions 输出同形）。 */
export type AIAskOption = {
    label: string;
    description?: string;
    recommended?: boolean;
};

export type AIAskQuestion = {
    id: string;
    question: string;
    header?: string;
    detail?: string;
    multiSelect?: boolean;
    allowCustom?: boolean;
    options: AIAskOption[];
};

/** 单题答案。 */
export type AIAskAnswer = {
    id: string;
    selected: string[];
    custom: string;
};

/** 终态集合（与 normalizeAsk 认的 states 一致，这里只列结算能产生的几种）。 */
export type AIAskSettleState = 'answered' | 'skipped' | 'timeout' | 'timeout_abort' | 'cancelled';

/** 一次结算的结果。`source` 决定适配器用哪段文案，`stop` 表示要停本轮。 */
export type AIAskOutcome = {
    state: AIAskSettleState;
    answers: AIAskAnswer[];
    /** user / skip / timeout_recommended / timeout_ai / timeout_abort / cancelled */
    source: string;
    stop: boolean;
    /** 取消时的交还文案（工具结果字符串）。 */
    reason: string;
};

/** AI 域的回调面。服务只调这几个，不反向 import。 */
export type AIAskEffects = {
    /** 状态转换：写消息、格式化结果、通知；返回交给工具的结果字符串。bulk = 批量取消中。 */
    settle: (outcome: AIAskOutcome, bulk: boolean) => string;
    /** 批量结算收尾：集中持久化 + 接管区/列表刷新。 */
    flush?: () => void;
    /** 每秒 tick（只更新可见倒计时）。 */
    tick?: () => void;
    /** 暂停 / 继续等状态变更后的 UI 收敛。 */
    changed?: () => void;
};

/** 在途请求记录。`ask` 是持久化载荷（toolMessage.ask），`subject` 是宿主不透明上下文。 */
export type AIAskRecord = {
    id: string;
    sessionId: string;
    questions: AIAskQuestion[];
    /** 持久化载荷：服务只写 state / answers / deadline / paused / remainingMs 五个字段。 */
    ask: any;
    /** 宿主上下文（session / toolMessage / stream / key），服务不解释。 */
    subject: any;
    /** 未提交草稿（内存；结算即释放）。视图可读可改，写入方只有卡片输入。 */
    draft: AIAskAnswer[];
    state: string;
    deadline: number;
    paused: boolean;
    remainingMs: number;
    timeoutAction: string;
    timer: any;
    ticker: any;
    effects: AIAskEffects;
};

export type AIAskOpenRequest = {
    id: string;
    sessionId: string;
    questions: AIAskQuestion[];
    /** 持久化载荷（适配器已填好 questions / timeoutSec / timeoutCustom / ignoredSec 等）。 */
    ask: any;
    timeoutSec: number;
    timeoutAction: string;
    subject?: any;
};

/** 非阻塞提问的在途记录：终态写在 toolMessage.ask（持久化），这里只留「卡是否开着 + 草稿」。 */
export type AIAsyncAskRecord = {
    /** sessionId:toolCallId——会话分支后的副本各有自己的记录。 */
    id: string;
    sessionId: string;
    /** 模型给的批次 id（撤回时定位；可为空）。 */
    askId: string;
    questions: AIAskQuestion[];
    /** 持久化载荷（toolMessage.ask）：终态由适配器写，服务不动它。 */
    ask: any;
    /** 宿主上下文（session / toolMessage / key），服务不解释。 */
    subject: any;
    /** 未提交草稿（内存；出表即释放）。 */
    draft: AIAskAnswer[];
    /** 是否占着接管区：到达即弹出为 true，「×」收起为 false；同会话新问题到来时旧的让位。 */
    open: boolean;
};

export type AIAsyncAskOpenRequest = {
    id: string;
    sessionId: string;
    askId: string;
    questions: AIAskQuestion[];
    ask: any;
    subject?: any;
};

/** 时钟与定时器注入：测试用假时钟，生产不传。 */
export type AIUserQuestionsClock = {
    now: () => number;
    setTimeout: (fn: () => void, ms: number) => any;
    clearTimeout: (handle: any) => void;
    setInterval: (fn: () => void, ms: number) => any;
    clearInterval: (handle: any) => void;
};

const EMPTY_ANSWER = (id: string): AIAskAnswer => ({id, selected: [], custom: ''});

/** 填空答案（每题一行）。草稿与"跳过"共用同一形态。 */
export function emptyAnswers(questions: readonly AIAskQuestion[]): AIAskAnswer[] {
    return questions.map((question) => EMPTY_ANSWER(question.id));
}

function textOf(value: any): string {
    return value == null ? '' : String(value);
}

function hasAnswer(answer: AIAskAnswer | null | undefined): boolean {
    if (!answer) return false;
    return (Array.isArray(answer.selected) && answer.selected.length > 0)
        || !!textOf(answer.custom).trim();
}

/**
 * 归一化提交上来的答案：只认题目已有的选项标签、多选去重、单选截断、
 * 单选自填时清空选项（与提交语义一致：custom 优先于 selected）。
 */
export function normalizeAskAnswers(
    questions: readonly AIAskQuestion[],
    answers: readonly any[] | null | undefined,
): AIAskAnswer[] {
    return questions.map((question, index) => {
        const source = (answers && answers[index]) || {};
        let selected: string[] = Array.isArray(source.selected)
            ? (source.selected as any[]).map((value: any) => textOf(value))
                .filter((label: string) => question.options.some((option) => option.label === label))
            : [];
        selected = [...new Set(selected)];
        if (!question.multiSelect) selected = selected.slice(0, 1);
        const custom = textOf(source.custom).trim().slice(0, 500);
        if (!question.multiSelect && custom) selected = [];
        return {id: question.id, selected, custom};
    });
}

/** 超时动作：推荐项为空时 recommended 退化为 ai_decide。 */
export function askTimeoutAction(record: Pick<AIAskRecord, 'questions' | 'timeoutAction'>): string {
    const hasRecommended = record.questions.some((question) =>
        (question.options || []).some((option) => option.recommended));
    if (record.timeoutAction === 'recommended' && !hasRecommended) return 'ai_decide';
    return record.timeoutAction || 'recommended';
}

const REAL_CLOCK: AIUserQuestionsClock = {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle),
    setInterval: (fn, ms) => setInterval(fn, ms),
    clearInterval: (handle) => clearInterval(handle),
};

export class AIUserQuestionsService implements Service {
    readonly id = 'ai-user-questions';

    private readonly clock: AIUserQuestionsClock;
    /** 在途请求。结算即删——Map 本身就是"尚未结算"的唯一判据。 */
    private readonly pending = new Map<string, AIAskRecord>();
    /** 非阻塞提问的在途记录。回答 / 拒答 / 撤回即删；与 pending 互不相干。 */
    private readonly asyncPending = new Map<string, AIAsyncAskRecord>();
    private readonly resolvers = new WeakMap<AIAskRecord, (value: string) => void>();
    private disposed = false;

    constructor(clock?: Partial<AIUserQuestionsClock>) {
        this.clock = {...REAL_CLOCK, ...(clock || {})};
    }

    /** 在途请求数（诊断用；视图判存在请走 hasPending）。 */
    get size(): number {
        return this.pending.size;
    }

    /**
     * 打开一个提问请求，返回交给工具的 Promise。
     *
     * 同步完成登记（调用方返回后即可查 hasPending / records），异步只等用户作答或超时。
     * 同一 id 重复打开直接抛错：那意味着两次工具调用撞了同一个 toolCallId。
     */
    open(request: AIAskOpenRequest, effects: AIAskEffects): Promise<string> {
        if (this.disposed) throw new Error('提问服务已销毁');
        if (!request || !request.id) throw new Error('提问请求缺少 id');
        if (this.pending.has(request.id)) throw new Error('提问请求重复登记：' + request.id);

        const record: AIAskRecord = {
            id: request.id,
            sessionId: request.sessionId,
            questions: request.questions,
            ask: request.ask,
            subject: request.subject,
            draft: emptyAnswers(request.questions),
            state: 'pending',
            deadline: 0,
            paused: false,
            remainingMs: 0,
            timeoutAction: request.timeoutAction,
            timer: 0,
            ticker: 0,
            effects,
        };

        return new Promise<string>((resolve) => {
            this.resolvers.set(record, resolve);
            this.pending.set(record.id, record);
            this.startTimer(record, request.timeoutSec);
        });
    }

    /** 是否还有未结算请求（状态条判阶段用；只答有无，不外传记录）。 */
    hasPending(sessionId: string): boolean {
        for (const record of this.pending.values()) {
            if (record.sessionId === sessionId) return true;
        }
        return false;
    }

    /** 把所有在途请求的会话 id 交给 add（LRU 淘汰保护名单）。 */
    forEachPendingSession(add: (sessionId: string) => void): void {
        for (const record of this.pending.values()) add(record.sessionId);
    }

    /** 在途记录（接管卡按会话对象身份匹配，故交出记录而不只是 id）。 */
    records(): AIAskRecord[] {
        return [...this.pending.values()];
    }

    /** 按 id 取在途记录（已结算返回 undefined）。 */
    get(id: string): AIAskRecord | undefined {
        return this.pending.get(id);
    }

    /** 未提交草稿（活引用：卡片输入直接写它，视图之间共享同一份）。阻塞与非阻塞记录同形。 */
    draftOf(record: AIAskRecord | AIAsyncAskRecord | null | undefined): AIAskAnswer[] {
        return record ? record.draft : [];
    }

    // ── 非阻塞提问（ask_user_async）──
    // 状态真源是 toolMessage.ask；这里只管「哪张卡开着 + 草稿」，不结算、不定时、不回调。

    /** 非阻塞提问的在途记录（按登记先后）。 */
    asyncRecords(): AIAsyncAskRecord[] {
        return [...this.asyncPending.values()];
    }

    /** 按 id 取非阻塞提问记录（已出表返回 undefined）。 */
    getAsync(id: string): AIAsyncAskRecord | undefined {
        return this.asyncPending.get(id);
    }

    /**
     * 登记一条非阻塞提问并让它占住接管区。同会话其它在途异步提问让位——每张卡只自动弹一次，
     * 新问题到来时替换当前卡，旧的回到对话区卡片等用户点「回答」。
     * 同 id 已在表里直接抛错：那意味着同一个 toolCallId 被执行了两次。
     */
    openAsync(request: AIAsyncAskOpenRequest): AIAsyncAskRecord {
        if (this.disposed) throw new Error('提问服务已销毁');
        if (!request || !request.id) throw new Error('异步提问请求缺少 id');
        if (this.asyncPending.has(request.id)) throw new Error('异步提问请求重复登记：' + request.id);
        for (const record of this.asyncPending.values()) {
            if (record.sessionId === request.sessionId) record.open = false;
        }
        const record: AIAsyncAskRecord = {
            id: request.id,
            sessionId: request.sessionId,
            askId: request.askId || '',
            questions: request.questions,
            ask: request.ask,
            subject: request.subject,
            draft: emptyAnswers(request.questions),
            open: true,
        };
        this.asyncPending.set(record.id, record);
        return record;
    }

    /** 让一条在途异步提问回到接管区（对话区卡片点「回答」）；已出表返回 undefined。 */
    reopenAsync(id: string): AIAsyncAskRecord | undefined {
        const record = this.asyncPending.get(id);
        if (!record) return undefined;
        for (const other of this.asyncPending.values()) {
            if (other !== record && other.sessionId === record.sessionId) other.open = false;
        }
        record.open = true;
        return record;
    }

    /** 「×」收起：只让出接管区，问题仍在表里、仍可回答。 */
    closeAsync(record: AIAsyncAskRecord | null | undefined): void {
        if (!record) return;
        const live = this.asyncPending.get(record.id);
        if (live) live.open = false;
    }

    /**
     * 提交回答：归一化后出表并交回答案（写入消息与投递归调用方）。
     * 记录已出表返回 null；没有一题被作答也返回 null（调用方负责提示"请至少回答一个问题"）。
     */
    answerAsync(
        record: AIAsyncAskRecord | null | undefined,
        answers: readonly any[] | null | undefined,
    ): AIAskAnswer[] | null {
        if (!record || !this.asyncPending.has(record.id)) return null;
        const normalized = normalizeAskAnswers(record.questions, answers);
        if (!normalized.some(hasAnswer)) return null;
        this.dropAsync(record);
        return normalized;
    }

    /** 「不回答」：出表并交还题目（写消息、是否通知模型归调用方）；已出表返回 null。 */
    declineAsync(record: AIAsyncAskRecord | null | undefined): AIAskQuestion[] | null {
        if (!record || !this.asyncPending.has(record.id)) return null;
        this.dropAsync(record);
        return record.questions;
    }

    /** 模型撤回：取出该会话在途的异步提问（askId 缺省 = 全部）并出表。 */
    cancelAsync(sessionId: string, askId?: string): AIAsyncAskRecord[] {
        const targets = [...this.asyncPending.values()].filter((record) =>
            record.sessionId === sessionId && (!askId || record.askId === askId));
        targets.forEach((record) => this.dropAsync(record));
        return targets;
    }

    /** 直接出表（宿主对象换过要重建记录时用）；返回是否真的出表了。 */
    forgetAsync(record: AIAsyncAskRecord | string | null | undefined): boolean {
        const id = typeof record === 'string' ? record : (record && record.id) || '';
        if (!id || !this.asyncPending.has(id)) return false;
        this.dropAsync(this.asyncPending.get(id)!);
        return true;
    }

    private dropAsync(record: AIAsyncAskRecord): void {
        this.asyncPending.delete(record.id);
        // 草稿内存释放：同一 toolCallId 复用时不会带着上一轮进度。
        record.draft.length = 0;
        record.open = false;
    }

    /**
     * 提交答案。没有一题被作答时返回 false（调用方负责提示"请至少回答一个问题"）。
     */
    submit(record: AIAskRecord | null | undefined, answers: readonly any[] | null | undefined): boolean {
        if (!record || record.state !== 'pending') return false;
        const normalized = normalizeAskAnswers(record.questions, answers);
        if (!normalized.some(hasAnswer)) return false;
        this.settle(record, {
            state: 'answered',
            answers: normalized,
            source: 'user',
            stop: false,
            reason: '',
        }, false);
        return true;
    }

    /** 跳过：不中断本轮，把"用户选择不回答"交还模型。 */
    skip(record: AIAskRecord | null | undefined): void {
        if (!record || record.state !== 'pending') return;
        this.settle(record, {
            state: 'skipped',
            answers: emptyAnswers(record.questions),
            source: 'skip',
            stop: false,
            reason: '',
        }, false);
    }

    /**
     * 暂停 / 继续倒计时：暂停冻结剩余毫秒并清 timer/ticker，继续用剩余时间重算 deadline。
     * 无 deadline（wait / 0 秒）不可暂停。
     */
    togglePause(record: AIAskRecord | null | undefined): void {
        if (!record || record.state !== 'pending') return;
        const ask = record.ask;
        if (!ask || !ask.deadline) return;
        if (!ask.paused) {
            record.remainingMs = Math.max(0, ask.deadline - this.clock.now());
            ask.remainingMs = record.remainingMs;
            record.paused = true;
            ask.paused = true;
            this.clearTimers(record);
        } else {
            record.deadline = this.clock.now() + record.remainingMs;
            ask.deadline = record.deadline;
            record.paused = false;
            ask.paused = false;
            record.remainingMs = 0;
            ask.remainingMs = 0;
            this.arm(record);
        }
        record.effects.changed?.();
    }

    /**
     * 取消某个会话的在途请求（停止回合 / 会话删除）。sessionId 缺省 = 全部。
     * 结算逐条交还、批末集中持久化（与旧 cancelPendingAsks 的次序一致）。
     */
    cancelSession(reason: string, sessionId?: string): void {
        this.cancelWhere(reason, sessionId ? (record) => record.sessionId === sessionId : null);
    }

    /** 取消全部在途请求（窗口退出 / 面板销毁）。 */
    cancelAll(reason: string): void {
        this.cancelWhere(reason, null);
    }

    /** 幂等释放：未结算的按"窗口已关闭"结算，清空所有定时器。 */
    dispose(): void {
        if (this.disposed) return;
        this.cancelAll('窗口已关闭');
        // 非阻塞提问的终态在 toolMessage.ask 里，重开后按消息惰性重建，这里直接丢表。
        this.asyncPending.clear();
        this.disposed = true;
    }

    // ── 内部 ──────────────────────────────────────────

    private cancelWhere(reason: string, match: ((record: AIAskRecord) => boolean) | null): void {
        // 先快照再遍历：settle 会改 pending，直接在迭代中删除会让遍历跳过条目。
        const targets = [...this.pending.values()].filter((record) => !match || match(record));
        if (!targets.length) return;
        const effects = targets[0].effects;
        try {
            for (const record of targets) {
                this.settle(record, {
                    state: 'cancelled',
                    answers: [],
                    source: 'cancelled',
                    stop: false,
                    reason,
                }, true);
            }
        } finally {
            // 单条结算抛错也要收尾：否则前面几条的消息写了一半、没落盘。
            effects.flush?.();
        }
    }

    private startTimer(record: AIAskRecord, timeoutSec: number): void {
        const useTimer = timeoutSec > 0 && record.timeoutAction !== 'wait';
        if (!useTimer) return;
        record.deadline = this.clock.now() + timeoutSec * 1000;
        if (record.ask) record.ask.deadline = record.deadline;
        this.arm(record);
    }

    private arm(record: AIAskRecord): void {
        if (!record.ask || !record.deadline || record.paused) return;
        const delay = Math.max(0, record.deadline - this.clock.now());
        record.timer = this.clock.setTimeout(() => this.onTimeout(record), delay);
        record.ticker = this.clock.setInterval(() => {
            if (record.state !== 'pending') return;
            record.effects.tick?.();
        }, 1000);
    }

    private clearTimers(record: AIAskRecord): void {
        if (record.timer) this.clock.clearTimeout(record.timer);
        if (record.ticker) this.clock.clearInterval(record.ticker);
        record.timer = 0;
        record.ticker = 0;
    }

    /** 到点结算。已答的题保留用户答案，未答的才套推荐项 / 交 AI。 */
    private onTimeout(record: AIAskRecord): void {
        if (record.state !== 'pending') return;
        const action = askTimeoutAction(record);
        if (action === 'abort') {
            this.settle(record, {
                state: 'timeout_abort',
                answers: [],
                source: 'timeout_abort',
                stop: true,
                reason: '',
            }, false);
            return;
        }
        if (action === 'recommended') {
            const answers = record.questions.map((question, index) => {
                const draft = record.draft[index];
                if (hasAnswer(draft)) return this.copyAnswer(draft, question);
                const recommended = (question.options || [])
                    .filter((option) => option.recommended)
                    .map((option) => option.label);
                return {
                    id: question.id,
                    selected: question.multiSelect ? recommended : recommended.slice(0, 1),
                    custom: '',
                };
            });
            if (answers.some(hasAnswer)) {
                this.settle(record, {
                    state: 'timeout',
                    answers,
                    source: 'timeout_recommended',
                    stop: false,
                    reason: '',
                }, false);
                return;
            }
        }
        // ai_decide（及推荐项为空的 recommended）：把已答部分一并交给模型，未答的由它决定。
        const answered = record.draft
            .map((answer, index) => (hasAnswer(answer) ? this.copyAnswer(answer, record.questions[index]) : null))
            .filter((answer): answer is AIAskAnswer => !!answer);
        this.settle(record, {
            state: 'timeout',
            answers: answered,
            source: 'timeout_ai',
            stop: false,
            reason: '',
        }, false);
    }

    /** 草稿答案的浅拷贝：结算是快照，不能把草稿数组交出去后又被视图改掉。 */
    private copyAnswer(answer: AIAskAnswer, question: AIAskQuestion): AIAskAnswer {
        return {
            id: question.id,
            selected: Array.isArray(answer.selected) ? [...answer.selected] : [],
            custom: textOf(answer.custom),
        };
    }

    private settle(record: AIAskRecord, outcome: AIAskOutcome, bulk: boolean): void {
        // 唯一终态闸：提交 / 超时 / 停止撞车时只有第一个进来。
        if (!record || record.state !== 'pending') return;
        record.state = outcome.state;
        this.clearTimers(record);
        this.pending.delete(record.id);
        if (record.ask) {
            record.ask.state = outcome.state;
            record.ask.answers = outcome.answers;
            record.ask.deadline = 0;
            record.ask.paused = false;
            record.ask.remainingMs = 0;
        }
        record.deadline = 0;
        record.paused = false;
        record.remainingMs = 0;
        // 草稿内存释放：同一 toolCallId 复用时不会带着上一轮进度。
        record.draft.length = 0;

        let result = '';
        try {
            result = record.effects.settle(outcome, bulk);
        } finally {
            const resolve = this.resolvers.get(record);
            this.resolvers.delete(record);
            if (resolve) resolve(result);
        }
    }
}
