// ai-agent-dialogue.ts：将同轮的子代理提问和已投递回复投影成问答。
// 只读会话。回执只用于核对投递结果，回答始终取自 agent_send 调用参数。
import {parseJson} from '../../core/json/json-safe.ts';
import {splitTurnReminderPrefix} from './ai-turn-reminder.ts';

// 仅子代理收件箱投影的回报独立展示，主会话的后台通知仍走应用卡片。
export function isAgentPost(app:unknown):app is {kind:'parent-agent'} | {agentReport:true} {
    if(!app || typeof app!=='object') return false;
    return ('kind' in app && app.kind==='parent-agent') || ('agentReport' in app && app.agentReport===true);
}

type Message = {
    role?: string; app?: {kind?: unknown; parts?: unknown} | null; content?: unknown;
    name?: unknown; arguments?: unknown; status?: unknown; interrupted?: unknown;
    images?: unknown[] | null; videos?: unknown[] | null; silent?: unknown; systemNote?: unknown;
};
type Question = {text: string; options: string[]};
type Reply = {
    agentId: string; askId: string; name: string; text: string;
    args: string; receipt: string; late: boolean;
};
export type AgentDialogue = {
    name: string; agentId: string; askId: string; raw: string; questions: Question[];
    reply?: Reply; replyIndex?: number; selected?: string;
};
type Notice = {dialogues: AgentDialogue[]; remaining: string[]};
type Turn = {user?: Message | null; startIndex: number; items: {message: Message; index: number}[]};

// 与 buildAskNotice 的首尾对应。正文可能是多行代码，只有协议中的问题行、选项行参与拆分。
function parseAsk(raw: string): AgentDialogue | null {
    const body = splitTurnReminderPrefix(raw).body.trim().replace(/\r\n/g, '\n');
    const head = /^［子代理提问 · (.+?)］后台子代理「\1」需要你拍板（id=([^，\n]+)，askId=([^）\n]+)）：\n/.exec(body);
    if (!head) return null;
    const [, name, agentId, askId] = head;
    const tail = body.lastIndexOf("\n请用 agent_send(agentId='" + agentId + "', askId='" + askId + "',");
    if (tail <= head[0].length) return null;
    const questions: Question[] = [];
    for (const line of body.slice(head[0].length, tail).split('\n')) {
        const current = questions.at(-1);
        const prefix = 'Q' + (questions.length + 1) + '：';
        if (line.startsWith(prefix)) {
            questions.push({text: line.slice(prefix.length), options: []});
        } else if (!current) {
            return null;
        } else if (line.startsWith('  可选：') && !current.options.length) {
            current.options = line.slice('  可选：'.length).split(' / ');
        } else {
            current.text += '\n' + line;
        }
    }
    if (!questions.length || questions.some(q => !q.text.trim())) return null;
    return {name, agentId, askId, raw, questions};
}

function parseNotice(message: Message): Notice | null {
    if (message.role !== 'user' || !message.app || message.silent || message.systemNote ||
        message.images?.length || message.videos?.length || typeof message.content !== 'string') return null;
    const {kind, parts} = message.app;
    if (kind === 'subagent-ask') {
        const ask = parseAsk(message.content);
        return ask ? {dialogues: [ask], remaining: []} : null;
    }
    // 并发提问可与其他信箱消息合并。仅按宿主记录的分段长度拆，正文中的分隔线不作数。
    if (kind !== 'subagent' || !Array.isArray(parts) || !parts.some(p => p?.kind === 'subagent-ask')) return null;
    const {body} = splitTurnReminderPrefix(message.content);
    const prefix = message.content.slice(0, message.content.length - body.length);
    const sep = '\n\n———\n\n';
    const dialogues: AgentDialogue[] = [], remaining: string[] = [];
    let offset = 0;
    for (const part of parts) {
        if (!Number.isSafeInteger(part?.length) || part.length <= 0) return null;
        if (offset && !body.startsWith(sep, offset)) return null;
        if (offset) offset += sep.length;
        const text = body.slice(offset, offset + part.length);
        const ask = part.kind === 'subagent-ask' ? parseAsk(text) : null;
        if (ask) dialogues.push(ask);
        else remaining.push(text);
        offset += part.length;
    }
    if (offset !== body.length || !dialogues.length) return null;
    dialogues[0].raw = prefix + dialogues[0].raw;
    return {dialogues, remaining};
}

export function parseAgentReply(message: Message): Reply | null {
    if (message.role !== 'tool' || message.name !== 'agent_send' || message.status !== 'done' ||
        message.interrupted || message.silent || typeof message.content !== 'string' || typeof message.arguments !== 'string') return null;
    const receipt = message.content;
    const hit = /^已回答子代理「(.+?)」的提问（askId=([^）\n]+)）：/.exec(receipt);
    const late = receipt.startsWith('该提问已超时放行（子代理已自行决定继续），回答已作为普通消息排队');
    if (!hit && !late) return null;
    const args = parseJson(message.arguments);
    if (typeof args?.agentId !== 'string' || typeof args.message !== 'string') return null;
    const agentId = args.agentId.trim(), text = args.message.trim();
    // answerSubAsk 允许省略 askId，成功回执会补出实际命中的那一次。
    const requested = String(args.askId ?? '').trim();
    const askId = hit?.[2] || requested;
    if (!agentId || !text || !askId || (requested && requested !== askId)) return null;
    return {agentId, askId, name: hit?.[1] || '', text, args: message.arguments, receipt, late};
}

function selectedOption(ask: AgentDialogue, reply: Reply): string | undefined {
    if (reply.late || ask.questions.length !== 1) return;
    // 仅独立的首句或整条答复恰好等于某个选项时打勾，不从自由回答里猜决定。
    const first = reply.text.split(/[。！!\n]/, 1)[0].trim();
    const matches = ask.questions[0].options.filter(o => o === reply.text || o === first);
    if (matches.length === 1) return matches[0];
}

export function projectAgentDialogues(group: Turn) {
    const notices = new Map<number, Notice>();
    const paired = new Set<number>();
    const pending = new Map<string, AgentDialogue>();
    function visit(message: Message, index: number) {
        if (message.role === 'user') {
            const notice = parseNotice(message);
            if (!notice) return;
            notices.set(index, notice);
            for (const ask of notice.dialogues) pending.set(ask.agentId + '\n' + ask.askId, ask);
        } else if (pending.size && message.name === 'agent_send') {
            const reply = parseAgentReply(message);
            if (!reply) return;
            const key = reply.agentId + '\n' + reply.askId;
            const ask = pending.get(key);
            if (!ask) return;
            ask.reply = reply;
            ask.replyIndex = index;
            ask.selected = selectedOption(ask, reply);
            pending.delete(key);
            paired.add(index);
        }
    }
    if (group.user) visit(group.user, group.startIndex);
    for (const item of group.items) visit(item.message, item.index);
    return {notices, paired};
}
