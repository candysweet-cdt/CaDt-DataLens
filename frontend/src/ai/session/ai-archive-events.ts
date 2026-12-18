// Read the raw (not preview) archive stream for export, disk search and log tails.
// IPC may stop early because of its byte budget. Advance the event cursor, not
// the number of replayed messages; never blend results from different revisions.
export type ArchiveEventPage = {
    total?: number;
    events?: string[] | null;
    generation?: string;
    nextOffset?: number;
    complete?: boolean;
};
export async function collectArchiveEvents(
        read: (offset: number, limit: number) => Promise<ArchiveEventPage | null | undefined>,
        head: ArchiveEventPage | null | undefined, start: number, end: number, batch: number,
): Promise<string[]> {
    const out: string[] = [];
    const generation = head?.generation;
    for (let offset = start; offset < end;) {
        const page = await read(offset, Math.min(batch, end - offset));
        if (generation && page?.generation !== generation) throw new Error('归档已更新，请重试');
        const events = Array.isArray(page?.events) ? page.events : [];
        const next = page?.nextOffset ?? offset + events.length;
        if (!Number.isSafeInteger(next) || next <= offset || next > end || next !== offset + events.length) {
            throw new Error('归档未完整读取，请重试');
        }
        out.push(...events);
        offset = next;
        if (page?.complete && offset < end) throw new Error('归档未完整读取，请重试');
    }
    return out;
}
