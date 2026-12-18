// 只用于视图定位。保留 live 的数组下标语义；归档项以来源段 + 同代序号标识。
// 两段成员不会因新 live 消息或另一段追加而变号。不可把这些编号用于写盘或工具动作。
export const MEMORY_ARCHIVE_BASE = 0x10000000;
export const SIDECAR_ARCHIVE_BASE = 0x20000000;

export function lookupTranscriptIndex(host: ParentNode, index: number): HTMLElement | null {
    const attr = index < MEMORY_ARCHIVE_BASE ? 'data-ai-idx' : 'data-ai-archive-idx';
    return host.querySelector<HTMLElement>('.ai-msg[' + attr + '="' + index + '"]');
}
export function transcriptIndex(element: HTMLElement): number {
    return Number(element.dataset.aiIdx ?? element.dataset.aiArchiveIdx);
}