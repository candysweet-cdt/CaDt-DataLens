// dev mock 的极简重放：只认 msg（含 a:1）/ truncate / archive / reset / meta.summary，
// 坏行按 issues 计数跳过。dedupeKey 折叠与 torn 细节不在 dev 演示范围。
export function replayMockSession(log: string) {
    const lines = log.split('\n');
    const live: any[] = [];
    const archived: any[] = [];
    let summary: Record<string, unknown> | null = null;
    let issues = 0;
    for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        let event: any = null;
        try { event = JSON.parse(line); } catch (e) { issues++; continue; }
        if (!event || typeof event !== 'object' || (Number(event.v) || 0) > 1) { issues++; continue; }
        if (event.t === 'msg' && event.m && typeof event.m === 'object') {
            const message = Object.assign({}, event.m, {_mid: String(event.mid == null ? '' : event.mid)});
            (event.a ? archived : live).push(message);
        } else if (event.t === 'truncate') {
            live.length = Math.max(0, Math.min(live.length, Number(event.keep) || 0));
        } else if (event.t === 'archive') {
            const keep = Math.max(0, Math.min(live.length, Number(event.keep) || 0));
            archived.push(...live.slice(0, keep));
            // 语义对齐 replaySessionLog：移走 [0,keep)，保留尾部 slice(keep)。
            live.splice(0, keep);
            if (event.summary && typeof event.summary === 'object') summary = event.summary;
        } else if (event.t === 'reset') {
            live.length = 0;
            archived.length = 0;
            summary = null;
        } else if (event.t === 'meta' && event.patch && typeof event.patch === 'object' &&
            Object.prototype.hasOwnProperty.call(event.patch, 'summary')) {
            summary = (event.patch.summary && typeof event.patch.summary === 'object') ? event.patch.summary : null;
        }
    }
    return {live, archived, summary, issues};
}

// Browser dev mode follows the read-only AISessionHistory contract.
type Source = {log: string; archive?: string};
const snapshots = new WeakMap<Source, ReturnType<typeof snapshot>>();
let serial = 0;

function preview(text: string) {
    const chars = Array.from(text.replace(/\s+/g, ' ').trim());
    return chars.length > 100 ? chars.slice(0, 100).join('') + '…' : chars.join('');
}

function project(m: Record<string, any>, index: number) {
    const label = preview(String(m.app?.label ?? ''));
    let text = typeof m.content === 'string' ? m.content : '';
    if (m.role === 'user') {
        text = text.trim();
        for (const tag of ['system-reminder', 'quote']) {
            if (!text.startsWith('<' + tag + '>')) continue;
            const end = '</' + tag + '>';
            const at = text.indexOf(end);
            text = at < 0 ? '' : text.slice(at + end.length).trim();
        }
        if (m.app) text = label;
    }
    if (m.systemNote || m.silent || m.kind === 'model-switch') text = '';
    // Clip on a complete UTF-8 boundary, never return a blob, tool arguments or media payloads.
    const max = 64 * 1024;
    const n = text.length * 3 <= max ? text.length : new TextEncoder().encodeInto(text, new Uint8Array(max)).read;
    return {index, mid: String(m._mid ?? ''), role: String(m.role ?? ''), label,
        text: text.slice(0, n), omitted: n < text.length,
        images: Array.isArray(m.images) ? m.images.length : 0,
        videos: Array.isArray(m.videos) ? m.videos.length : 0};
}

function snapshot({log, archive}: Source) {
    // Vacuum writes archived events (a:1) to the sidecar. A later reset in
    // the main log must clear that older prefix too. Ignore torn trailing events.
    const committed = (s: string) => s.slice(0, s.lastIndexOf('\n') + 1);
    const {archived, live} = replayMockSession(committed(archive ?? '') + committed(log));
    const last = new Map<string, number>();
    live.forEach((m, i) => { if (m.dedupeKey) last.set(m.dedupeKey, i); });
    const messages = archived.concat(live.filter((m, i) => !m.dedupeKey || last.get(m.dedupeKey) === i));
    const rows = messages.map(project);
    const items: {index: number; mid: string; round: number; steer: boolean; text: string; summary: string}[] = [];
    let round = 0;
    let current: typeof items[number] | undefined;
    rows.forEach((row, index) => {
        const m = messages[index];
        if (index === archived.length) current = undefined;
        const shortcut = m.app && (m.app.kind === 'git' || m.app.kind === 'outline' || /^(Git )?快捷操作 · /.test(row.label));
        if (!shortcut && (m.systemNote || m.silent || m.kind === 'model-switch')) return;
        if (row.role === 'user') {
            current = undefined;
            if (m.app && !shortcut) return;
            const text = preview(row.text || row.label) || (row.images || row.videos ? '（含附件）' : '');
            if (!text) return;
            if (!m.steer) round++;
            current = {index, mid: row.mid, round: round || 1, steer: !!m.steer, text, summary: ''};
            items.push(current);
        } else if (current && row.role === 'assistant' && row.text.trim()) {
            current.summary = preview(row.text);
            current = undefined;
        }
    });
    // Thin the entire rail evenly and retain the first and last turn.
    const ticks = items.length <= 400 ? items : Array.from({length: 400}, (_, i) =>
        items[Math.floor(i * (items.length - 1) / 399)]);
    return {log, archive, generation: 'mock-' + ++serial, rows, ticks};
}

export function mockSessionHistory(source: Source | undefined, expected: string, offset: number, limit: number) {
    if (!source) throw new Error('session-gone: 会话已被删除');
    let page = snapshots.get(source);
    if (!page || page.log !== source.log || page.archive !== source.archive) {
        page = snapshot(source);
        snapshots.set(source, page);
    }
    if (expected && expected !== page.generation) throw new Error('会话历史有更新，请重新打开分页视图');
    const total = page.rows.length;
    const size = Math.min(32, Math.max(1, Math.trunc(limit)));
    const start = offset < 0 ? Math.max(0, total - size) : Math.min(total, Math.trunc(offset));
    return {generation: page.generation, total, start, messages: page.rows.slice(start, start + size),
        ticks: expected ? undefined : page.ticks};
}
