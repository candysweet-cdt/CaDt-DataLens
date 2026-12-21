/** Only after the window-scoped bridge verified the native destination. */
export function memoWorkspaceChange(value: unknown, windowName: string, epoch: string):
    {document: boolean; images: boolean} | null {
    if (!epoch || !windowName || !value || typeof value !== 'object') return null;
    const data = value as Record<string, unknown>;
    if (data.window !== windowName || data.epoch !== epoch ||
        typeof data.document !== 'boolean' || typeof data.images !== 'boolean') return null;
    return data.document || data.images ? {document: data.document, images: data.images} : null;
}
