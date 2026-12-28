// ai-suggestion-context.ts：从请求快照保留纯文本问答，按本轮需要选择预测预算。
// 仅本轮能触发扩容。历史按剩余空间整组放入，保留原始角色和顺序。
type Line = {role: 'user' | 'assistant'; content: string};
type Turn = {user: string; answer: string};
type Estimate = (messages: Line[], tools: any[]) => number;
const tiers = [4096, 8192, 16384, 32768];
const decision = /约定|必须|禁止|不要|先不|阶段|目标|决定|改为|下一步|待办|尚未|未完成|未解决|未通过|失败|阻塞|推荐|建议|第[一二三四五六七八九十]步/;

function excerpt(text: string, size: number) {
    if (text.length <= size) return text;
    const n = Math.floor((size - 1) / 2);
    return text.slice(0, n).replace(/[\uD800-\uDBFF]$/, '') + '…'
        + text.slice(-n).replace(/^[\uDC00-\uDFFF]/, '');
}

function briefAnswer(text: string) {
    const lines = excerpt(text, 12000).split(/\r?\n/);
    if (lines.length < 6) return excerpt(text, 900);
    const shape = (line: string) => line.trim().replace(/\d+/g, '#').slice(0, 8);
    const counts = new Map<string, number>();
    for (const line of lines) counts.set(shape(line), (counts.get(shape(line)) || 0) + 1);
    const useful = lines.filter(line => decision.test(line) || counts.get(shape(line))! < 5);
    const important = useful.filter(line => decision.test(line));
    return excerpt((important.length && useful.join('\n').length > 900 ? important : useful).join('\n').trim(), 900);
}

export function captureSuggestionTurns(messages: any[]): Turn[] {
    // 从后往前只认用户与其后的最终答复，最后一轮的正文由 complete 单独提供。
    const turns: Turn[] = [];
    let answer = '';
    for (let i = messages.length - 1; i >= 0 && turns.length < 16; i--) {
        const m = messages[i];
        if (typeof m?.content !== 'string' || !m.content.trim()) continue;
        if (m.role === 'assistant' && turns.length && !answer && !m.toolCalls?.length && !m.tool_calls?.length) {
            answer = briefAnswer(m.content);
        }
        if (m.role !== 'user') continue;
        turns.unshift({user: excerpt(m.content.trim(), turns.length ? 1200 : 131072), answer});
        answer = '';
    }
    return turns;
}

export function buildSuggestionContext(turns: Turn[], reply: string, prompt: string, windowBudget: number, estimate: Estimate): Line[] | null {
    const latest = turns.at(-1);
    if (!latest || !reply.trim()) return null;
    const pack = (user: string, answer: string): Line[] => [
        {role: 'user', content: user}, {role: 'assistant', content: answer}, {role: 'user', content: prompt},
    ];
    // 分词器和消息封装因供应商而异，预留 10% 和固定封装余量。
    const size = (lines: Line[]) => Math.ceil(estimate(lines, []) * 1.1) + 48;
    const cap = Math.min(32768, windowBudget);
    const answer = excerpt(reply, 131072);
    const user = latest.user;
    const core = pack(user, answer);
    const required = size(core);
    if (!Number.isFinite(required) || cap <= 0) return null;
    if (required > cap) {
        // 历史已全部让位。优先缩短占用较大的一方，二分保留尽可能多的首尾。
        let low = 8, high = Math.max(user.length, answer.length);
        let best: Line[] | null = null;
        while (low <= high) {
            const mid = Math.floor((low + high) / 2);
            const candidate = pack(excerpt(user, mid), excerpt(answer, mid));
            if (size(candidate) <= cap) {
                best = candidate;
                low = mid + 1;
            } else high = mid - 1;
        }
        return best;
    }
    const budget = Math.min(cap, tiers.find(n => n >= required) ?? cap);
    const history = turns.slice(0, -1).map(({user, answer}, i) => ({
        i, user, answer, rank: decision.test(user) || decision.test(answer) ? 1 : 0,
    }));
    const selected: typeof history = [];
    function assemble(): Line[] {
        const lines: Line[] = [];
        for (const t of [...selected].sort((a,b) => a.i - b.i)) {
            const prev = lines.at(-1);
            if (prev?.role === 'user') prev.content += '\n\n' + t.user;
            else lines.push({role: 'user', content: t.user});
            if (t.answer) lines.push({role: 'assistant', content: t.answer});
        }
        const last = lines.at(-1);
        if (last?.role === 'user') return [...lines.slice(0, -1), ...pack(last.content + '\n\n' + user, answer)];
        return [...lines, ...core];
    }
    let result = core;
    for (const t of history.sort((a,b) => b.rank - a.rank || b.i - a.i)) {
        selected.push(t);
        const next = assemble();
        if (size(next) <= budget) result = next;
        else selected.pop();
    }
    return result;
}
