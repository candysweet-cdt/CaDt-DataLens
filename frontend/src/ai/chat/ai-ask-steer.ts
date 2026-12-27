// ai-ask-steer.ts：非阻塞提问（ask_user_async）的回答投递——纯规划 + 文案 + 应用消息投递。
//
// 回答不走工具结果（那次工具调用早已返回），也不是用户手打的气泡：它作为一条**应用消息**
// （会话信箱 · kind=ask-answer）回到会话，urgent 让它在信箱里插队首、下一个轮边界最先注入：
//   · 回合进行中 → 信箱排队，下一个工具轮边界折叠为 user 消息（与插话同一生效点）；
//   · 空闲        → 信箱立即唤醒一轮（startSessionTurn 带 app 元数据，渲染成应用消息卡片）；
//   · 停止收尾中  → 排队，收尾结束后的 flushNotices 唤醒新一轮；
//   · 压缩中      → 排队，压缩结束后由现有触发点冲刷。
// 四条分支与 composer 的插话（ai-message-queue.ts interjectComposerMessage）同口径，差别只在
// 判活：那里只认面板当前查看的会话（getStream），支线会话会被误降级成排队；这里直接查 streams。

/** 应用消息 kind（与 security/ai-app-message.ts 的图标映射 / 前缀识别同源）。 */
export const ASK_ANSWER_KIND = 'ask-answer';

export type AsyncAnswerLane = 'steer' | 'queue-now' | 'queue-on-finish' | 'queue-later';

/** 回合此刻的形态（宿主把流对象翻译成这三种，本模块不认识 stream）。 */
export type AsyncAnswerTurnState = 'none' | 'live' | 'stopping';

/** 交给会话信箱的应用消息载荷。 */
export type AsyncAnswerNotice = {
    kind: string;
    label: string;
    content: string;
    /** 插队首：同批待注入通知里排最前，下一个轮边界最先注入。 */
    urgent: boolean;
};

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

/** 应用消息载荷：urgent 让它插队首；标题区分「回答」与「不回答」。 */
export function buildAskAnswerNotice(text: string, declined = false): AsyncAnswerNotice {
    return {
        kind: ASK_ANSWER_KIND,
        label: declined ? '提问回答 · 不回答' : '提问回答',
        content: text,
        urgent: true,
    };
}

export type AsyncAnswerDeliveryDeps = {
    /** 应用消息投递口（ai/agent/ai-agent-notices.ts 的 deliverAgentNotice）：忙则排队、闲则起一轮。 */
    deliverNotice: (session: any, notice: AsyncAnswerNotice) => any;
    /** 按会话 id 取活流（streams.get）；返回空 = 空闲。 */
    streamOf: (sessionId: any) => any;
    compactOf: (sessionId: any) => boolean;
};

export function createAsyncAnswerDelivery(deps: AsyncAnswerDeliveryDeps) {
    /**
     * 投递一条回答正文，返回实际走的车道（决定状态栏提示；投递被拒收返回 null）。
     * opts.liveOnly：回合不在进行中就什么都不发（「不回答」用——回合已结束时不为它单独起一轮）。
     * opts.declined：这条是「不回答」而不是回答（应用消息标题不同）。
     */
    return function deliverAsyncAnswer(
        session: any,
        text: string,
        opts?: {liveOnly?: boolean; declined?: boolean},
    ): AsyncAnswerLane | null {
        const sessionId = session && session.id;
        const body = text == null ? '' : String(text);
        if (!sessionId || !body.trim()) return null;
        const stream = deps.streamOf(sessionId);
        const turn: AsyncAnswerTurnState = !stream ? 'none'
            : (stream.stopped || stream.finished ? 'stopping' : 'live');
        const lane = planAsyncAnswerLane(turn, !!deps.compactOf(sessionId));
        if (opts && opts.liveOnly && lane !== 'steer') return null;
        const receipt = deps.deliverNotice(session, buildAskAnswerNotice(body, !!(opts && opts.declined)));
        if (receipt && receipt.ok === false) return null;
        return lane;
    };
}
