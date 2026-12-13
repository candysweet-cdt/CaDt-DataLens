// ai-compact-summary-doc.ts：压缩摘要的只读文档出口。
//
// DSH 口径：摘要不进消息流，对话里只留一行压缩标记；点标记按需打开摘要。
// 这里只做「取摘要正文 → 交给宿主的 openVirtualDoc」，不持有状态、不碰 DOM。
import {aiTextOf} from '../core/ai-constants.ts';

export type AICompactSummaryOpen = (name: string, content: string, options: {readOnlyFixed: boolean; viewKind: string}) => unknown;

/** 在只读标签页打开会话摘要；没有摘要正文时什么都不做。 */
export function openCompactSummaryDoc(openVirtualDoc: AICompactSummaryOpen | null | undefined, session: any): void {
    const text = aiTextOf(session && session.summary && session.summary.text).trim();
    if (!text || !openVirtualDoc) return;
    const title = aiTextOf(session && session.title).trim() || '会话';
    openVirtualDoc('会话摘要 — ' + title + '.md', text, {readOnlyFixed: true, viewKind: 'document'});
}
