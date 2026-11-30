// @ts-check
// ai-quote.js：对话引用（把 AI 回复 / 用户消息引用到输入框）的标记与展示纯函数单一来源。
// 标记拼在 user content 前缀，不进 <attachments>：语义上是「用户在指这段」而不是系统规则，
// 且随消息落 JSONL，历史可复查、压缩不丢。气泡渲染时由 ai-panel.js 拆出引用块单独展示。
import {aiTextOf} from '../core/ai-constants.js';

export const AI_QUOTE_KIND = 'message_quote';
export const AI_QUOTE_EXCERPT_LIMIT = 160;

// 一条对话引用（气泡引用与 composer 附件共用；content/text 兼容两种来源字段）。
type AIQuote = {
    source?: unknown;
    index?: unknown;
    scope?: unknown;
    text?: unknown;
    content?: unknown;
    kind?: unknown;
};

// 只认 buildQuoteMarkup 生成的严格形状，避免把用户正文里手写的 <quote> 误判成引用块。
const QUOTE_PREFIX_RE = /^<quote source="([^"]*)" index="(-?\d+)" scope="(message|selection)">\n([\s\S]*?)\n<\/quote>\s*/;

/** @param {unknown} value @returns {string} */
function escAttr(value: unknown): string {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;').replace(/"/g, '&quot;')
        .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** @param {unknown} value @returns {string} */
function unescAttr(value: unknown): string {
    return String(value == null ? '' : value)
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

// 引用正文里的 </quote> 会提前闭合标记；换成全角斜杠，内容基本原样保留。
/** @param {unknown} text @returns {string} */
export function neutralizeQuoteText(text: unknown): string {
    return aiTextOf(text).replace(/<\/quote\s*>/gi, '<／quote>');
}

/** @param {ReadonlyArray<AIQuote> | null | undefined} [quotes] @returns {string} */
export function buildQuoteMarkup(quotes?: ReadonlyArray<AIQuote> | null | undefined): string {
    const list = (quotes || []).filter((item) => item && aiTextOf(item.text).trim());
    if (!list.length) return '';
    return list.map((item) => {
        const source = aiTextOf(item.source) || 'assistant';
        const index = Number.isInteger(Number(item.index)) ? Number(item.index) : -1;
        const scope = item.scope === 'selection' ? 'selection' : 'message';
        return '<quote source="' + escAttr(source) + '" index="' + index + '" scope="' + scope + '">\n' +
            neutralizeQuoteText(item.text) + '\n</quote>';
    }).join('\n\n');
}

/** @param {ReadonlyArray<unknown> | null | undefined} [attachments] @returns {string} */
export function quoteMarkupFromAttachments(attachments?: ReadonlyArray<unknown> | null | undefined): string {
    const src =  (attachments || []) as (AIQuote[]);
    const list = src.filter((item) => item && item.kind === AI_QUOTE_KIND);
    return buildQuoteMarkup(list.map((item) => ({
        source: item.source,
        index: item.index,
        scope: item.scope,
        text: item.content,
    })));
}

// 附件 → startSessionTurn 的载荷分组（**单一来源**，2026-11-27 收口）：
// 图片 / 视频各自成组，其余（文件 / 选区 / 技能）走文本附件；对话引用已在正文
// <quote> 前缀里，不能再当附件送一遍（否则 <attachments> 块重复）。
// 手动发送（submitText）/ 排队冲刷（queuedAttachmentsPayload）/ 原地编辑（inlineEditPayload）
// 三条路曾各写一份，口径一致但改一处必漏两处；现在统一到这里。
// 注意：null 项要滤掉——三处旧实现的 texts 谓词对 null 会读到 undefined.kind 而抛错，
// 这里统一安全处理。
/** @param {ReadonlyArray<unknown> | null | undefined} [attachments] @returns {{images: AIQuote[], videos: AIQuote[], texts: AIQuote[]}} */
export function groupAttachmentsForTurn(attachments?: ReadonlyArray<unknown> | null | undefined): { images: AIQuote[]; videos: AIQuote[]; texts: AIQuote[]; } {
    const list = Array.isArray(attachments) ?  (attachments) as (AIQuote[]) : [];
    return {
        images: list.filter((att) => att && att.kind === 'image'),
        videos: list.filter((att) => att && att.kind === 'video'),
        texts: list.filter((att) => att && att.kind !== 'image' && att.kind !== 'video' && att.kind !== AI_QUOTE_KIND),
    };
}

/** @param {unknown} content @returns {{quotes: Array<{source: string, index: number, scope: string, text: string}>, body: string}} */
export function splitQuotePrefix(content: unknown): { quotes: Array<{ source: string; index: number; scope: string; text: string; }>; body: string; } {
    const text = aiTextOf(content);
    const quotes = [];
    let rest = text;
    let match = QUOTE_PREFIX_RE.exec(rest);
    while (match) {
        quotes.push({
            source: unescAttr(match[1]) || 'assistant',
            index: Number(match[2]),
            scope: match[3],
            text: match[4],
        });
        rest = rest.slice(match[0].length);
        match = QUOTE_PREFIX_RE.exec(rest);
    }
    return {quotes, body: rest};
}

// 气泡里截断成单行摘要；完整原文交给 title/tooltip，不改动持久化内容。
/** @param {unknown} text @param {number} [limit=AI_QUOTE_EXCERPT_LIMIT] @returns {string} */
export function quoteExcerpt(text: unknown, limit: number = AI_QUOTE_EXCERPT_LIMIT): string {
    const full = aiTextOf(text);
    const flat = full.replace(/\s+/g, ' ').trim();
    const cap = Math.max(20, Number(limit) || AI_QUOTE_EXCERPT_LIMIT);
    if (flat.length <= cap) return flat;
    return flat.slice(0, cap) + '…（共 ' + full.length + ' 字符，悬浮查看全部）';
}

/** @param {AIQuote | null | undefined} quote @returns {string} */
export function quoteChipLabel(quote: AIQuote | null | undefined): string {
    const role = quote && quote.source === 'user' ? '用户消息' : '助手回复';
    const index = (quote && Number(quote.index)) || 0;
    return role + ' #' + index + (quote && quote.scope === 'selection' ? '（选区）' : '（整条）');
}

/** @param {AIQuote | null | undefined} quote @returns {string} */
export function quoteLabel(quote: AIQuote | null | undefined): string {
    return '引用 · ' + quoteChipLabel(quote);
}

// 卡片摘要：压平空白后按 limit 截断，只补一个省略号。与 quoteExcerpt 不同，
// 卡片已有 tooltip 与「点击看全文」，不再追加「（共 N 字符，悬浮查看全部）」的啰嗦尾巴。
/** @param {unknown} text @param {number} [limit=120] @returns {string} */
export function quoteCardExcerpt(text: unknown, limit: number = 120): string {
    const flat = aiTextOf(text).replace(/\s+/g, ' ').trim();
    const cap = Math.max(20, Number(limit) || 120);
    if (flat.length <= cap) return flat;
    return flat.slice(0, cap) + '…';
}

// 点击引用开全文时用的虚拟只读文档：标题含角色/索引/scope，content 兼容
// composer 附件（item.content）与气泡引用（quote.text）两种字段名。
/** @param {AIQuote | null | undefined} quote @returns {{name: string, content: string}} */
export function quoteFullDoc(quote: AIQuote | null | undefined): { name: string; content: string; } {
    const name = '引用全文 — ' + quoteChipLabel(quote) + '.txt';
    const content = aiTextOf((quote && (quote.content || quote.text)) || '');
    return {name, content};
}
