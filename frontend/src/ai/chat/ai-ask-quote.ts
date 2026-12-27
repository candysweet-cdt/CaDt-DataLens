// ai-ask-quote.ts：引用块样式下「已结算提问」收起行的纯投影（标题 / 首题 / 尾部摘要）。
//
// 引用块样式（aiToolChainStyle='quote'）把已回答 / 已跳过 / 已超时的提问压成过程里的一步
// （一行一步）：收起行只带问题与一条尾部摘要，点开才看完整问答。这里只决定「这一行显示什么」，
// 不碰 DOM；渲染在 tools/ai-tool-cards.ts 的 renderAskCard，样式在 styles/ai.css。
//
// 收尾行的口径与现有整卡一致：答案摘要来自同一份 answers（选择 / 补充），结局短句对得上
// askResultText —— 收起后不改口径，只是把长句压成一行。

export type AskQuoteTone = 'answer' | 'state' | 'warn';

export type AskQuoteTail = {
    /** 「选择：」这类标签（灰字）；无标签时为空串。 */
    prefix: string;
    /** 答案值 / 结局短句（正文色；state 跟随行灰字，warn 用警示黄）。 */
    value: string;
    /** answer = 人选的答案；state = 中性结局；warn = 超时等需要看见的去向。 */
    tone: AskQuoteTone;
};

/** 标题位：「AI 提问」/「AI 提问 · N 个问题」（与整卡标题同文案）。 */
export function askQuoteTitle(ask: any): string {
    const count = ask && Array.isArray(ask.questions) ? ask.questions.length : 0;
    return count > 1 ? 'AI 提问 · ' + count + ' 个问题' : 'AI 提问';
}

/** 收起行主文：第一题的问题（多题也一样，题数已在标题位）。 */
export function askQuoteFirstQuestion(ask: any): string {
    const list = ask && Array.isArray(ask.questions) ? ask.questions : [];
    const first = list[0];
    return first && first.question ? String(first.question) : '';
}

function answerTextOf(ask: any, question: any): string {
    const answers = ask && Array.isArray(ask.answers) ? ask.answers : [];
    const answer = answers.find((item: any) => item && item.id === (question && question.id)) || {};
    const selected = Array.isArray(answer.selected) ? answer.selected.filter(Boolean) : [];
    const custom = String(answer.custom == null ? '' : answer.custom).trim();
    const parts: string[] = [];
    if (selected.length) parts.push('选择：' + selected.join('、'));
    if (custom) parts.push('补充：' + custom);
    return parts.join('；');
}

/**
 * 收起行尾部摘要：
 *  - answered：单选给答案摘要（选择：… / 补充：…），多题只报「N 题已答」（全部答题时）；
 *  - skipped / cancelled / expired：中性结局短句（灰字）；
 *  - timeout / timeout_abort：警示语气写出去向（超时不是人拍的板，要看得见）。
 * pending 不在本函数范围（待回答永不收起，渲染端提前返回整卡）。
 */
export function askQuoteTail(ask: any): AskQuoteTail {
    const state = ask && ask.state;
    if (state === 'answered') {
        const questions = ask && Array.isArray(ask.questions) ? ask.questions : [];
        if (questions.length > 1) {
            const answered = questions.filter((question: any) => !!answerTextOf(ask, question)).length;
            const value = answered === questions.length
                ? answered + ' 题已答'
                : '已答 ' + answered + '/' + questions.length + ' 题';
            return {prefix: '', value, tone: 'state'};
        }
        const text = questions.length ? answerTextOf(ask, questions[0]) : '';
        if (!text) return {prefix: '', value: '未回答', tone: 'state'};
        // 首个「：」前是标签（选择：/ 补充：）走灰字，后面是值走正文色
        const cut = text.indexOf('：');
        if (cut > 0) return {prefix: text.slice(0, cut + 1), value: text.slice(cut + 1), tone: 'answer'};
        return {prefix: '', value: text, tone: 'answer'};
    }
    if (state === 'timeout') {
        return {
            prefix: '',
            value: ask.source === 'timeout_recommended' ? '已超时 · 自动采用推荐项' : '已超时 · 交给 AI 决定',
            tone: 'warn',
        };
    }
    if (state === 'timeout_abort') return {prefix: '', value: '已超时 · 已停止本轮', tone: 'warn'};
    // 非阻塞提问的结局用语不同：「不回答」是用户拒答，cancelled 是模型自己撤回的
    // （用户从「待处理」弹层关掉的记 source=user，显示为已关闭）。
    if (state === 'skipped') return {prefix: '', value: ask && ask.async === true ? '已拒答' : '已跳过', tone: 'state'};
    if (state === 'cancelled') {
        const value = ask && ask.async === true
            ? (ask.source === 'user' ? '已关闭' : '已撤回')
            : '已取消';
        return {prefix: '', value, tone: 'state'};
    }
    if (state === 'expired') return {prefix: '', value: '已过期', tone: 'state'};
    return {prefix: '', value: '', tone: 'state'};
}
