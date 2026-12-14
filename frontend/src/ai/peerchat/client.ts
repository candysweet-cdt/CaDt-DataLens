import type {Room, Audience, Send, Snapshot, API, Message} from '../../types/peerchat/protocol.ts';
export type {Room, Audience, Send, Snapshot, API, Message};

export function memberLabel(room: Room, id: string) {
    if (!id) return '你';
    const index = room.members.findIndex(m => m.id === id);
    if (index < 0) return '已离群';
    const {name} = room.members[index];
    return room.members.some(m => m.id !== id && m.name === name) ? name + ' · ' + (index + 1) : name;
}

// 纯文本不驱动派发。只有明确通过成员控件选中的 ID 才能改变收件人。
export function audience(mode: Audience, ids: string[]): Pick<Send, 'mode'|'mentions'> {
    if (mode === 'all' || mode === 'share') return {mode, mentions: []};
    const mentions = [...new Set(ids)];
    return {mode: mentions.length ? 'selected' : 'auto', mentions};
}
export function wantsSend(e: Pick<KeyboardEvent, 'key'|'shiftKey'|'isComposing'|'keyCode'>): boolean {
    return e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229;
}
export function merge(current: Snapshot|null, change: Snapshot): Snapshot {
    if (!current || current.room.id !== change.room.id) return change;
    if (change.revision < current.revision) return current;
    const byId = new Map(current.messages.map(m => [m.id,m]));
    for (const row of change.messages) byId.set(row.id,row);
    return {...change, messages: [...byId.values()].sort((a,b) => a.seq-b.seq)};
}

// 只在房间打开时订阅。通知只携带 roomId；并发唤醒合并成单飞请求，恢复焦点时再补读。
// 切房后旧请求即使更晚返回也不能污染新房。
export function projection(api: API, render: (state: Snapshot) => void, fail: (e: unknown) => void) {
    let room = '', generation = 0;
    let current: Snapshot|null = null;
    let dirty = false, pending = false, disposed = false;
    async function refresh() {
        if (!room || disposed) return;
        dirty = true;
        if (pending) return;
        pending = true;
        try {
            while (dirty && !disposed && room) {
                dirty = false;
                const epoch = generation;
                try {
                    const next = await api.PeerSnapshot(room,current?.revision ?? 0);
                    if (disposed || epoch !== generation || next.room.id !== room) continue;
                    current = merge(current,next);
                    render(current);
                } catch (e) {
                    if (!disposed && epoch === generation) fail(e);
                }
            }
        } finally { pending = false; }
    }
    return {
        open(id: string) { generation++; room = id; current = null; return refresh(); },
        notify(id: unknown) { if (id === room) void refresh(); },
        refresh,
        dispose() { disposed = true; generation++; current = null; dirty = false; },
    };
}
