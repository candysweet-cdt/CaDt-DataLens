// ai-truncation.js：回复被截断的判定与文案（单一来源）。
// 传输层把结束原因归一成 tool / length / stop / unknown 四档（见 internal/aitransport/sse.go
// 的 aiFinishReason）；这里只回答「要不要告诉用户」与说什么，纯函数，便于单测。
//
// length ：输出预算打满（max_tokens / 上下文超限），内容确定被砍断，一律提示。
// unknown ：上游只发了 [DONE] 没给 finish_reason，完整性未知——只在正文停在不该停的位置
//           （冒号 / 逗号 / 破折号等悬空收尾）时才提示，否则正常网关每轮都会挂一条噪音。
import {neutralizeTurnReminderText, wrapTurnReminder} from './ai-turn-reminder.ts';

// 悬空收尾标点：句子/代码块没有收束就断在这里
const DANGLING_TAIL = '：:，,、…—-—';

// 返回 ''（不提示）/ 'length'（确定截断）/ 'suspect'（疑似被提前结束）。
export function resolveTruncation(finishReason: unknown, content: unknown): '' | 'length' | 'suspect' {
    const reason = (typeof finishReason === 'string' ? finishReason : '').trim().toLowerCase();
    if (reason === 'length') return 'length';
    if (reason !== 'unknown') return '';
    const text = typeof content === 'string' ? content.trim() : '';
    if (!text) return '';
    return DANGLING_TAIL.includes(text.slice(-1)) ? 'suspect' : '';
}

// 提示条文案（'' = 不显示）
export function truncatedNotice(kind: unknown): string {
    if (kind === 'length') return '输出达到上限，回复可能不完整';
    if (kind === 'suspect') return '上游没给结束原因，回复可能不完整';
    return '';
}

// 提示条上「继续」按钮要发的消息：让模型接着上次的断点写，不重复已输出内容。
export const CONTINUATION_PROMPT = '继续（从上次中断处接着写，不要重复已输出的内容）';

// ===== 错误中断后的「续写」（status=error 的半截回复）=====
// error 态的 assistant 消息不进模型上下文（见 ai-context-estimate.ts 的 status 跳过），所以
// 「续写」要把断点附近的尾部片段直接写进续写消息：包在 <system-reminder> 的
// <interrupted_output> 块里（气泡展示时由 splitTurnReminderPrefix 剥掉，只留给模型看）。
// 尾部片段取 1~3 千字足够接上：模型只需要看到「话说到哪儿」的上下文，不需要全文复述。
export const ERROR_CONTINUATION_TAIL_CHARS = 2000;

// 该条消息是否该给「续写」入口：error 态、有正文、且没有工具调用。
// 带工具调用的中断属于「工具调用没拿到结果」，该走重试 / 工具恢复，不是文字续写——
// 把半截工具调用前后的文字塞回提示里只会误导模型。
export function canContinueFromError(message: any): boolean {
    if (!message || message.status !== 'error') return false;
    if (!String(message.content || '').trim()) return false;
    if (Array.isArray(message.toolCalls) && message.toolCalls.length > 0) return false;
    return true;
}

// 续写消息：隐藏上下文块（已输出正文的尾部片段）+ 用户可见的续写指令。
// 片段里的闭合标签先中和，避免提前闭合包装；尾部按字符截尾（中文 1 字≈1 token 量级，2000 字约 1~2k token）。
export function errorContinuationPrompt(content: unknown): string {
    const text = String(content == null ? '' : content);
    const tail = text.length > ERROR_CONTINUATION_TAIL_CHARS
        ? text.slice(text.length - ERROR_CONTINUATION_TAIL_CHARS) : text;
    const safeTail = neutralizeTurnReminderText(tail)
        .replace(/<\/interrupted_output\s*>/gi, '<／interrupted_output>');
    const inner = '<interrupted_output>\n'
        + '上一轮回答在中途被中断，没有写完。下面是你当时已经写出的最后一段（可能被截断）：\n'
        + safeTail + '\n</interrupted_output>';
    return wrapTurnReminder(inner) + '\n\n' + CONTINUATION_PROMPT;
}
