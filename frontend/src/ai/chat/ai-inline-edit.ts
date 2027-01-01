// ai-inline-edit.js：用户消息原地编辑的纯数据层（快照归一 / 保存载荷组装）。
// DOM 与控制器在 ai-panel.js；这里不碰 DOM，便于单测（test/ai/ai-inline-edit.test.ts）。
// 方案见 docs/finished-plans/inline-message-edit.md。
import {quoteMarkupFromAttachments, groupAttachmentsForTurn} from './ai-quote.ts';

// 快照里允许的附件种类：只收「文本类」附件。图片 / 视频继续走 message.images / videos
// （落盘时已外置成文件引用），引用块继续从 content 前缀解析（旧消息也认），都不进快照。
export const INLINE_EDIT_SNAPSHOT_KINDS = ['file', 'skill', 'reference', 'selection', 'selection_reference', 'element'];
export const INLINE_EDIT_MAX_ITEMS = 40;
export const INLINE_EDIT_LABEL_MAX = 200;
export const INLINE_EDIT_CONTENT_MAX = 64 << 10;
// 附件来源 / 预览形态：粘贴长文本转的附件带 source='paste'，供气泡卡片与 chip 点击开预览。
// 白名单防脏值：字段有界字符串，缺省不写入——旧消息没有这两个字段，读取归一后照常工作。
export const INLINE_EDIT_SNAPSHOT_SOURCES = ['paste', 'file', 'selection', 'skill', 'reference'];
export const INLINE_EDIT_META_MAX = 32;
/** 元素附件用户口径摘要的上限（比 content 小得多：只放选择器/尺寸/样式/组件/文本）。 */
export const INLINE_EDIT_PREVIEW_MAX = 4 << 10;

// 一条附件快照项（随用户消息落 JSONL）。kind / source 只收白名单；缺省的预览元数据
// 字段不出现在归一结果里，旧消息（没有 source/previewKind）的往返仍稳定。
type InlineEditItem = {
    kind: string;
    label: string;
    path: string;
    content: string;
    source?: string;
    delivery?: 'text'|'path'|'truncated';
    previewKind?: string;
    range?: { start: { line: number; column: number; }; end: { line: number; column: number; }; };
    start?: unknown;
    end?: unknown;
    /** 元素截图在 message.images 中的认领名（截图本体走 images 外置落盘，这里只存名字对齐）。 */
    shotName?: string;
    /** 元素附件的用户口径摘要（悬浮 / 只读预览用）；content 是给模型的上下文，不能直接展示。 */
    preview?: string;
};

function textOf(value: unknown): string {
    return typeof value === 'string' ? value : (value == null ? '' : String(value));
}

// 一条快照项：kind 白名单 + 字段规范化；非法项返回 null（由调用方丢弃）。
function normalizeItem(raw: unknown): InlineEditItem | null {
    if (!raw || typeof raw !== 'object') return null;
    const rec =  (raw) as (Record<string, unknown>);
    // typeof 守卫保证 includes 只收字符串（数组 .includes 对非字符串恒假，语义同旧写法）
    const kind = typeof rec.kind === 'string' && INLINE_EDIT_SNAPSHOT_KINDS.includes(rec.kind) ? rec.kind : '';
    if (!kind) return null;
    
    const item: InlineEditItem = {
        kind,
        label: textOf(rec.label).slice(0, INLINE_EDIT_LABEL_MAX),
        path: textOf(rec.path),
        content: textOf(rec.content).slice(0, INLINE_EDIT_CONTENT_MAX),
    };
    // 新增的预览元数据：只收白名单里的有界字符串，脏值 / 旧消息一律不写入。
    // 缺省字段不出现在归一结果里，旧消息（没有 source/previewKind）的往返仍稳定。
    if (typeof rec.source === 'string' && INLINE_EDIT_SNAPSHOT_SOURCES.includes(rec.source)) item.source = rec.source;
    if(kind==='file' && (rec.delivery==='path' || rec.delivery==='truncated' || rec.delivery==='text')) item.delivery=rec.delivery;
    if (typeof rec.previewKind === 'string' && rec.previewKind) {
        item.previewKind = rec.previewKind.slice(0, INLINE_EDIT_META_MAX);
    }
    // 选区引用的行列范围：随消息落盘，编辑后重发时原样带回
    const range = rec.range && typeof rec.range === 'object'
        ?  (rec.range) as ({ start?: { line?: unknown; column?: unknown; }; end?: { line?: unknown; column?: unknown; }; })
        : null;
    if (range) {
        item.range = {
            start: {line: Number(range.start && range.start.line) || 0, column: Number(range.start && range.start.column) || 0},
            end: {line: Number(range.end && range.end.line) || 0, column: Number(range.end && range.end.column) || 0},
        };
    }
    if (rec.start && rec.end) {
        item.start = rec.start;
        item.end = rec.end;
    }
    // 元素截图只存认领名（本体在 message.images 里外置落盘）；旧快照没有这个字段照常工作
    if (kind === 'element' && typeof rec.shotName === 'string' && rec.shotName) {
        item.shotName = rec.shotName.slice(0, INLINE_EDIT_META_MAX);
    }
    // 元素附件的用户口径摘要：有界保存，旧快照没有该字段时退回展示 content（旧行为）
    if (kind === 'element' && typeof rec.preview === 'string' && rec.preview) {
        item.preview = rec.preview.slice(0, INLINE_EDIT_PREVIEW_MAX);
    }
    return item;
}

// 落盘快照的读取归一：非数组 / null 安全；逐项校验 kind、截断长度、封顶数量。
// 空数组返回 []（调用方据「有没有可编辑附件」决定是否显示附件条）。
export function normalizeMessageAttachments(raw: unknown): InlineEditItem[] {
    if (!Array.isArray(raw)) return [];
    
    const out: InlineEditItem[] = [];
    for (const entry of raw) {
        const item = normalizeItem(entry);
        if (!item) continue;
        out.push(item);
        if (out.length >= INLINE_EDIT_MAX_ITEMS) break;
    }
    return out;
}

// 保存载荷：与输入区 submitText 的口径逐条对齐——
// 引用 chip 拼回正文前缀（不进 <attachments>），媒体/文本分组走 ai-quote.js 的
// groupAttachmentsForTurn（三条发送路径共用）。
/** items text 返回含 value 与引用分组字段（ai-quote 组装，unchecked 侧） text 返回含 value 与引用分组字段（ai-quote 组装，unchecked 侧） 返回含 value 与引用分组字段（ai-quote 组装，unchecked 侧） */
export function inlineEditPayload(items: ReadonlyArray<unknown> | null | undefined, text: unknown): { value: string; images: any[]; videos: any[]; texts: any[]; } {
    const list = (Array.isArray(items) ? items : []).filter((item) => item && typeof item === 'object');
    const quoteMarkup = quoteMarkupFromAttachments(list);
    const body = textOf(text).trim();
    return {
        value: quoteMarkup ? (body ? quoteMarkup + '\n\n' + body : quoteMarkup) : body,
        ...groupAttachmentsForTurn(list),
    };
}

// 发消息时把输入区的文本类附件固化成快照（随用户消息落 JSONL）。
// 只收快照白名单里的种类；媒体 / 引用由既有字段与前缀承载，不重复存。
// 元素截图并入卡片后本体走 message.images（外置落盘），快照只留认领名 shotName，
// 编辑组装时按名认领回元素项（见 ai-inline-edit-controller 的 inlineAttachmentsOf）。
export function snapshotFromAttachments(attachments: ReadonlyArray<unknown> | null | undefined): InlineEditItem[] {
    const list = Array.isArray(attachments) ? attachments : [];
    
    const out: InlineEditItem[] = [];
    for (const item of list) {
        const normalized = normalizeItem(item);
        if (!normalized) continue;
        const shot = (item as {shot?: unknown}).shot;
        if (normalized.kind === 'element' && shot && typeof shot === 'object') {
            const shotName = textOf((shot as {name?: unknown}).name).slice(0, INLINE_EDIT_META_MAX);
            if (shotName) normalized.shotName = shotName;
        }
        out.push(normalized);
        if (out.length >= INLINE_EDIT_MAX_ITEMS) break;
    }
    return out;
}
