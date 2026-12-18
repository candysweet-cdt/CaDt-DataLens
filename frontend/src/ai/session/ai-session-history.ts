// ai-session-history.ts：session_history 工具的执行体（AP-8a 自 ai-panel.js 拆出）——
// 查询本会话的原始历史（上下文压缩后找回早期内容）。数据源优先磁盘 JSONL（唯一真源，含已归档
// 消息），读取失败退回内存会话（archived + messages 同源）；vacuum 过的归档正文只在 sidecar，
// 拼接读回（预算内的头部页），保住「含已归档」的承诺。硬预算（扫描条数 / 单条摘要 / 总输出）
// 在 core/ai-constants.ts，超限截断并在结果里注明——这是给模型的输出，宁可截断也不许爆上下文。
// deps：backend（活引用，读 AISessionRead / AISessionReadArchive 两个后端方法）/
// sessionUseDisk（「当前是落盘模式」判定，宿主闭包里含 sessionsLoaded 与存储模式）。
import {compactScope} from '../chat/ai-compact-plan.ts';
import {collectArchiveEvents} from './ai-archive-events.ts';
import {aiTextOf, aiClampInt, AI_SESSION_HISTORY_SNIPPET, AI_SESSION_HISTORY_OUTPUT, AI_SESSION_HISTORY_SCAN_MAX} from '../core/ai-constants.ts';
import {replaySessionLog} from './ai-session-store.ts';

type HistoryMessage = {
    role?: string;
    name?: string;
    content?: unknown;
    toolCalls?: Array<{ name?: string } | null | undefined> | null;
    ts?: number | string | null;
};
type HistorySession = {
    id: string;
    title?: string;
    archived?: HistoryMessage[];
    messages?: HistoryMessage[];
};
type HistoryBackend = {
    AIArtifactRead?: (sessionId:string,name:string)=>Promise<string>;
    AISessionRead?: ((sessionId: string) => Promise<string | null | undefined>) | null;
    AISessionReadArchive?: ((sessionId: string, from: number, count: number) => Promise<{ total?: number; events?: string[] | null } | null | undefined>) | null;
};
type AISessionHistoryDeps = {
    backend: () => HistoryBackend;
    sessionUseDisk: () => boolean;
};

/**
 * deps
 */
export function createAISessionHistory(deps: AISessionHistoryDeps) {
    /** 拼一条消息的可搜索文本：正文优先；无正文时退回工具名与参数摘要。 */
    function sessionHistoryMessageText(message: HistoryMessage): string {
        const content = aiTextOf(message && message.content);
        if (content.trim()) return content;
        if (message && message.role === 'tool') return aiTextOf(message.name);
        if (message && Array.isArray(message.toolCalls)) {
            return message.toolCalls.map((call) => aiTextOf(call && call.name)).join(' ');
        }
        return '';
    }

    /**
     * 目标会话
     * 工具入参（query / from / limit）
     */
    async function runSessionHistoryQuery(session: HistorySession, input: Record<string, unknown> | null | undefined): Promise<string> {
        const backend = deps.backend();
        const query = aiTextOf(input && input.query).trim().toLowerCase();
        const from = Math.max(0, Math.round(Number(input && input.from) || 0));
        const limit = aiClampInt(input && input.limit, 1, 50, 20);
        if (/^compact-history-[0-9a-z]+-[a-f0-9]{8}$/.test(query)) {
            const archive=await backend.AIArtifactRead?.(compactScope(session),query);
            if(!archive)return '这份压缩副本已清理或不可用，请按关键词或消息序号查询本会话原始历史。';
            const start=Math.min(from,archive.length),end=Math.min(archive.length,start+Math.min(12000,limit*360));
            return archive.slice(start,end)+(end<archive.length?'\n[续读：from='+end+']':'');
        }
        let messages: HistoryMessage[] | null = null;
        let source = '内存会话';
        if (deps.sessionUseDisk() && backend.AISessionRead) {
            try {
                const raw = await backend.AISessionRead(session.id) || '';
                const replay = replaySessionLog(raw);
                let sidecarArchived: HistoryMessage[] = [];
                if (backend.AISessionReadArchive) {
                    try {
                        const head = await backend.AISessionReadArchive(session.id, 0, 0);
                        const total = Math.max(0, Number(head && head.total) || 0);
                        if (total) {
                            const read = backend.AISessionReadArchive;
                            const events = await collectArchiveEvents((offset, count) => read(session.id, offset, count),
                                head, 0, Math.min(total, AI_SESSION_HISTORY_SCAN_MAX), 250);
                            if (events.length) {
                                sidecarArchived = replaySessionLog(events.join('\n') + '\n').archived;
                            }
                        }
                    } catch (e) { /* 侧车拼接失败属尽力而为 */ }
                }
                if (replay.archived.length || replay.messages.length || sidecarArchived.length) {
                    messages = sidecarArchived.concat(replay.archived, replay.messages);
                    source = '磁盘 JSONL';
                }
            } catch (e) { /* 落盘读取失败时退回内存会话 */ }
        }
        if (!messages) {
            messages = (session.archived || []).concat(session.messages || []);
        }
        if (messages.length > AI_SESSION_HISTORY_SCAN_MAX) {
            messages = messages.slice(0, AI_SESSION_HISTORY_SCAN_MAX);
        }
        const archivedCount = Array.isArray(session.archived) ? session.archived.length : (source === '磁盘 JSONL' ? undefined : 0);
        const matched: Array<{ index: number; message: HistoryMessage; text: string }> = [];
        for (let i = 0; i < messages.length; i++) {
            const message = messages[i];
            const text = sessionHistoryMessageText(message);
            if (!text) continue;
            if (query && !text.toLowerCase().includes(query)) continue;
            matched.push({index: i, message, text});
        }
        if (!matched.length) {
            return '会话「' + (session.title || '') + '」共 ' + messages.length + ' 条原始消息' +
                (query ? '，没有匹配「' + query + '」的内容。' : '（无正文消息）。');
        }
        const lines = ['会话「' + (session.title || '') + '」原始历史（' + source +
            '）：共 ' + messages.length + ' 条，匹配 ' + matched.length + ' 条' +
            '，显示第 ' + Math.min(from + 1, matched.length) + '–' + Math.min(from + limit, matched.length) + ' 条：', ''];
        let outputChars = lines.join('\n').length;
        let shown = 0;
        let truncated = false;
        for (let i = from; i < matched.length && shown < limit; i++, shown++) {
            const item = matched[i];
            const role = item.message.role === 'user' ? '用户'
                : (item.message.role === 'assistant' ? 'AI'
                    : (item.message.role === 'tool' ? '工具:' + (item.message.name || '') : String(item.message.role)));
            const time = item.message.ts ? new Date(Number(item.message.ts)).toLocaleString() : '';
            let snippet = aiTextOf(item.text);
            if (snippet.length > AI_SESSION_HISTORY_SNIPPET) {
                snippet = snippet.slice(0, AI_SESSION_HISTORY_SNIPPET) + '…（已截断）';
            }
            const block = '[#' + item.index + ' ' + role + (time ? ' ' + time : '') + ']\n' + snippet;
            if (outputChars + block.length > AI_SESSION_HISTORY_OUTPUT && shown > 0) {
                truncated = true;
                break;
            }
            lines.push(block, '');
            outputChars += block.length + 2;
        }
        const nextFrom = from + shown;
        if (truncated) lines.push('…（输出达到上限，已停止）');
        if (nextFrom < matched.length) {
            lines.push('…还有 ' + (matched.length - nextFrom) + ' 条命中：用 from=' + nextFrom + ' 继续翻页。');
        }
        if (archivedCount && archivedCount > 0) lines.push('（其中前 ' + archivedCount + ' 条已被上下文压缩归档，不在当前上下文里。）');
        return lines.join('\n');
    }

    return {runSessionHistoryQuery, sessionHistoryMessageText};
}
