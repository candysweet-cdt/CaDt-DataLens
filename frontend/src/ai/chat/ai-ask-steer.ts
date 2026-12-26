// ai-ask-steer.ts：非阻塞提问（ask_user_async）的回答投递——纯规划 + 文案 + 一个薄投递口。
//
// 回答不走工具结果（那次工具调用早就返回了），而是作为一条新的 user 消息回到模型：
//   · 回合进行中 → 插话（delivery='steer'），下一个工具边界注入，入队会唤醒 wait_agent；
//   · 空闲        → 排队并立即冲刷，开新一轮；
//   · 停止收尾中  → 排队 + 抢占待发标记，收尾后发送；
//   · 压缩中      → 排队，压缩结束后由现有触发点冲刷。
// 四条分支与 composer 的插话（ai-message-queue.ts interjectComposerMessage）同口径，差别只在
// 判活：那里只认面板当前查看的会话（getStream），支线会话会被误降级成排队；这里直接查 streams。
// 投递仍走队列那一条发送路径，不另起一套。

export type AsyncAnswerLane = 'steer' | 'queue-now' | 'queue-on-finish' | 'queue-later';

/** 回合此刻的形态（宿主把流对象翻译成这三种，本模块不认识 stream）。 */
export type AsyncAnswerTurnState = 'none' | 'live' | 'stopping';

export function planAsyncAnswerLane(turn: AsyncAnswerTurnState, compacting: boolean): AsyncAnswerLane {
    if (compacting) return 'queue-later';
    if (turn === 'live') return 'steer';
    if (turn === 'stopping') return 'queue-on-finish';
    return 'queue-now';
}

/** 回答正文（落盘与气泡都是它；插话时再由 formatSteerMessage 包一层）。未答的题如实写「未回答」。 */
export function formatAsyncAnswerText(questions: readonly any[], answers: readonly any[]): string {
    const lines = ['（回答你之前发出的提问）'];
    questions.forEach((question: any, index: number) => {
        const answer = (answers || [])[index] || {};
        const selected = Array.isArray(answer.selected) ? answer.selected.filter(Boolean) : [];
        const custom = String(answer.custom == null ? '' : answer.custom).trim();
        const value = [...selected, custom].filter(Boolean).join('；') || '（未回答）';
        lines.push('', '问：' + String((question && question.question) || ''), '答：' + value);
    });
    return lines.join('\n');
}

/** 「不回答」正文：只在回合进行中才发（模型可能在等这条答复）。 */
export function formatAsyncDeclineText(questions: readonly any[]): string {
    const list = questions.map((question: any, index: number) =>
        (index + 1) + '. ' + String((question && question.question) || ''));
    return '用户对你之前发出的提问选择不回答：\n' + list.join('\n') +
        '\n\n请自行决定并继续，不要重复追问同一问题；按假设处理时在结果里说明。';
}

export type AsyncAnswerDeliveryDeps = {
    /** 消息队列的四个写口（主面板的 queueMod，形状见 ai-message-queue.ts）。 */
    queue: {
        enqueueItem: (payload: any) => any;
        renderMessageQueue: () => void;
        flushMessageQueue: (sessionId: any, opts?: any) => any;
        addInterject: (sessionId: any) => void;
    };
    /** 按会话 id 取活流（streams.get）；返回空 = 空闲。 */
    streamOf: (sessionId: any) => any;
    compactOf: (sessionId: any) => boolean;
};

export function createAsyncAnswerDelivery(deps: AsyncAnswerDeliveryDeps) {
    /**
     * 投递一条回答正文，返回实际走的车道。
     * opts.liveOnly：回合不在进行中就什么都不发（「不回答」用——回合已结束时不为它单独起一轮）。
     */
    return function deliverAsyncAnswer(
        session: any,
        text: string,
        opts?: {liveOnly?: boolean},
    ): AsyncAnswerLane | null {
        const sessionId = session && session.id;
        if (!sessionId || !String(text == null ? '' : text).trim()) return null;
        const stream = deps.streamOf(sessionId);
        const turn: AsyncAnswerTurnState = !stream ? 'none'
            : (stream.stopped || stream.finished ? 'stopping' : 'live');
        const lane = planAsyncAnswerLane(turn, !!deps.compactOf(sessionId));
        if (opts && opts.liveOnly && lane !== 'steer') return null;
        deps.queue.enqueueItem({
            sessionId,
            text,
            attachments: [],
            delivery: lane === 'steer' ? 'steer' : 'queue',
            roundId: (stream && stream.roundId) || '',
        });
        if (lane === 'queue-on-finish') deps.queue.addInterject(sessionId);
        deps.queue.renderMessageQueue();
        if (lane === 'queue-now') {
            // 回答是用户的明确动作：不受「输入区有草稿」保护拦挡（草稿原样留在输入框）。
            void deps.queue.flushMessageQueue(sessionId, {ignoreDraft: true});
        }
        return lane;
    };
}
