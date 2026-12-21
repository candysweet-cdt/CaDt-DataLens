// memo-close-review.ts：真实持仓窗口预检，取消时恢复编辑。宿主只认同代回执。
import type {WindowLifetime} from './window-lifetime.ts';

type MemoClosePort = {
    prepareClose: (reason: 'review' | 'close') => Promise<void>;
    resumeClose: () => void;
};
export type MemoCloseReviewPorts = {
    events: WindowLifetime['appEvents'];
    port: () => Promise<MemoClosePort | null>;
    vote: (id: string, status: 'saved' | 'failed' | 'discard') => Promise<boolean>;
    notify: (message: string, discard?: () => void) => void;
};

export function installMemoCloseReview(ports: MemoCloseReviewPorts) {
    type Review = {id: string; port?: MemoClosePort | null; explanation?: string; canDiscard: boolean};
    let review: Review | null = null;
    let lastSeen = 0;
    const appEvents = ports.events;
    appEvents.onWindow('memo-close-review', async (raw: unknown) => {
        if (!raw || typeof raw !== 'object' || !('id' in raw) || typeof raw.id !== 'string' ||
            !/^[0-9]{1,15}$/.test(raw.id) || Number(raw.id) <= lastSeen) return;
        lastSeen = Number(raw.id);
        if (review) review.port?.resumeClose();
        const current: Review = {id: raw.id, canDiscard: 'canDiscard' in raw && raw.canDiscard === true};
        review = current;
        try {
            const port = await ports.port();
            if (review !== current) return;
            current.port = port;
            await port?.prepareClose(current.canDiscard ? 'close' : 'review');
        } catch (error) {
            if (review !== current) return;
            current.explanation = String(error);
            console.warn('退出时保存便签失败', error);
        }
        if (review !== current) return;
        try { await ports.vote(current.id, current.explanation ? 'failed' : 'saved'); }
        catch (error) { console.warn('便签关闭回执未送达', error); }
    });
    appEvents.onWindow('memo-close-abort', (id: unknown) => {
        if (typeof id !== 'string' || !/^[0-9]{1,15}$/.test(id)) return;
        lastSeen = Math.max(lastSeen, Number(id));
        if (!review || review.id !== id) return;
        const active = review;
        review = null;
        active.port?.resumeClose();
        const message = active.explanation
            ? '未关闭：便签保存失败，当前草稿仍在本窗。请修改后重试。' + active.explanation
            : '退出已取消：未确认所有便签保存，请稍后重试。';
        const discard = active.canDiscard && active.explanation
            ? () => {
                void ports.vote(active.id, 'discard').then(authorized => {
                    if (!authorized) ports.notify('关闭请求已过期，请重新尝试。');
                }, error => {
                    console.warn('便签舍弃确认未送达', error);
                    ports.notify('无法确认关闭，草稿仍在本窗。');
                });
            }
            : undefined;
        ports.notify(message, discard);
    });
}
