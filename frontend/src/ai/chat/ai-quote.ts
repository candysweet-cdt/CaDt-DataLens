// ai-quote.js：对话引用（把 AI 回复 / 用户消息引用到输入框）的标记与展示纯函数单一来源。
// 标记拼在 user content 前缀，不进 <attachments>：语义上是「用户在指这段」而不是系统规则，
// 且随消息落 JSONL，历史可复查、压缩不丢。气泡渲染时由 ai-panel.js 拆出引用块单独展示。
import {uniqueComposerImages} from './composer-resources.ts';
import {aiTextOf} from '../core/ai-constants.ts';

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

function escAttr(value: unknown): string {
    return String(value == null ? '' : value)
        .replace(/&/g, '&amp;').replace(/"/g, '&quot;')
        .replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function unescAttr(value: unknown): string {
    return String(value == null ? '' : value)
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

// 引用正文里的 </quote> 会提前闭合标记；换成全角斜杠，内容基本原样保留。
export function neutralizeQuoteText(text: unknown): string {
    return aiTextOf(text).replace(/<\/quote\s*>/gi, '<／quote>');
}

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

// 附件 → startSessionTurn 的载荷分组（**单一来源**）：图片 / 视频各自成组，其余（文件 / 选区 / 技能）走文本附件；
// 对话引用已在正文 <quote> 前缀里，不能再当附件送一遍（否则 <attachments> 块重复）。手动发送（submitText）/ 排队冲刷
// （queuedAttachmentsPayload）/ 原地编辑（inlineEditPayload）三条路曾各写一份，口径一致但改一处必漏两处；现在统一到这里。
// 元素附件的截图并入卡片后以 item.shot 存放（kind=image 的完整图片项），发送时拆进 images 组、
// 本体仍走 texts——这样模型同时拿到选择器正文与截图，且三条发送路径自动一致。
// 注意：null 项要滤掉——三处旧实现的 texts 谓词对 null 会读到 undefined.kind 而抛错，这里统一安全处理。
export function groupAttachmentsForTurn(attachments?: ReadonlyArray<unknown> | null | undefined,verify=true): { images: AIQuote[]; videos: AIQuote[]; texts: AIQuote[]; } {
    const list = Array.isArray(attachments) ?  (attachments) as (AIQuote[]) : [];
    const images: AIQuote[] = [];
    const videos: AIQuote[] = [];
    const texts: AIQuote[] = [];
    const pictures=new Set(uniqueComposerImages(list,verify));
    for (const att of list) {
        if (!att) continue;
        if (att.kind === 'image') { if(pictures.delete(att)) images.push(att); continue; }
        if (att.kind === 'video') { videos.push(att); continue; }
        if (att.kind === AI_QUOTE_KIND) continue;
        texts.push(att);
        const shot = (att as {shot?: unknown}).shot;
        if (shot && typeof shot === 'object' && (shot as AIQuote).kind === 'image') images.push(shot as AIQuote);
    }
    return {images, videos, texts};
}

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
export function quoteExcerpt(text: unknown, limit: number = AI_QUOTE_EXCERPT_LIMIT): string {
    const full = aiTextOf(text);
    const flat = full.replace(/\s+/g, ' ').trim();
    const cap = Math.max(20, Number(limit) || AI_QUOTE_EXCERPT_LIMIT);
    if (flat.length <= cap) return flat;
    return flat.slice(0, cap) + '…（共 ' + full.length + ' 字符，悬浮查看全部）';
}

export function quoteChipLabel(quote: AIQuote | null | undefined): string {
    const role = quote && quote.source === 'user' ? '用户消息' : '助手回复';
    const index = (quote && Number(quote.index)) || 0;
    return role + ' #' + index + (quote && quote.scope === 'selection' ? '（选区）' : '（整条）');
}

export function quoteLabel(quote: AIQuote | null | undefined): string {
    return '引用 · ' + quoteChipLabel(quote);
}

// 卡片摘要：保留换行（代码引用压平后不可读），只归一空白行并按 limit 截断补省略号；
// 两行 clamp 由 CSS 负责，这里只保证文本量有界。与 quoteExcerpt 不同，卡片已有 tooltip
// 与「点击看全文」，不再追加「（共 N 字符，悬浮查看全部）」的啰嗦尾巴。
export function quoteCardExcerpt(text: unknown, limit: number = 120): string {
    const kept = aiTextOf(text).replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
    const cap = Math.max(20, Number(limit) || 120);
    if (kept.length <= cap) return kept;
    return kept.slice(0, cap) + '…';
}

// 引用卡悬浮气泡的文案：正文截断 + 字数尾巴（tooltip 气泡有 max-height 可滚动，
// 但整段原文倒进去仍会溢出可读区——这里截到 ~500 字，剩余靠点击开全文）。
// 出处（引用 · 助手回复 #N）是内部下标噪声，不进气泡，只留在点开的全文标题里。
export function quoteTipText(quote: AIQuote | null | undefined): string {
    const full = aiTextOf((quote && (quote.content || quote.text)) || '');
    if (!full) return '';
    const cap = 500;
    const body = full.length > cap ? full.slice(0, cap) + '\n…（截断）' : full;
    return body + '\n共 ' + full.length + ' 字 · 点击卡片看全文';
}

// 点击引用开全文时用的虚拟只读文档：标题含角色/索引/scope，content 兼容
// composer 附件（item.content）与气泡引用（quote.text）两种字段名。
export function quoteFullDoc(quote: AIQuote | null | undefined): { name: string; content: string; } {
    const name = '引用全文 — ' + quoteChipLabel(quote) + '.txt';
    const content = aiTextOf((quote && (quote.content || quote.text)) || '');
    return {name, content};
}
