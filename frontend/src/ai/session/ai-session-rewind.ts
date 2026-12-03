// ai-session-rewind.ts：会话回退（丢弃某条之后的全部消息）。
//
// 2026-12-03 架构评估提交 11（原 ai-panel.js 的 rewindToMessage，89 行）。**安全路径**：
// 它会真的删掉磁盘历史，所以写权、重读与截断三件事必须按下面的顺序，一步都不能省：
//
//   ① **忙则不回退**：生成 / 压缩（含「正在准备压缩」）期间裁剪历史会与在飞的写入打架；
//   ② **先拿写权租约**（磁盘模式）：拿不到就放弃——另一个窗口在跑时回退会互相覆盖；
//   ③ **重读后按 `_mid` 重新定位**：磁盘上的日志若已被别的窗口改过，旧 index 指的可能
//      已经不是同一条消息；按 `_mid` 找不到就判定「已被其他窗口改写」并放弃，绝不按旧下标裁；
//   ④ **截断 → 落盘 → 重绘 → 释放租约**：租约在 `finally` 里随 `releaseTurnLease` 归还，
//      它内部会等 persistSessions 的队列尾（whenIdle），所以终态写盘一定发生在释放之前。
type SessionLike = any;
type MessageLike = any;

export type AISessionRewindDeps = {
    currentSession: () => SessionLike | null;
    /** 生成 / 压缩中都不许回退；compactStarting 也算（只阻塞正在准备压缩的那个会话）。 */
    busy: {
        isBusy: (sessionId: string, opts: {includeCompactStarting: boolean}) => boolean;
        compactOf: (sessionId: string) => string;
        compactPreparing: () => string;
    };
    flash: (text: string, isError?: boolean) => void;
    askConfirm: (text: string, onConfirm: () => Promise<void>, cancelLabel?: string, confirmLabel?: string) => void;
    backend: any;
    /** 写权租约：磁盘模式下必须先拿到，否则两个窗口会互相覆盖。 */
    lease: {
        acquire: (sessionId: string, purpose: string, owner: string, waitMs: number) => Promise<any>;
        release: (sessionId: string) => void;
        releaseNow: (sessionId: string) => Promise<any>;
        ownerLabel: () => string;
        usesDisk: () => boolean;
    };
    /**
     * 磁盘日志对照与重读。刻意平铺成两个键而不是塞一个 logStore 对象：
     * deps-shape 的兄弟域棘轮按名字（*Store$）识别整域对象，这里要的是两个具体能力。
     */
    sameLogStat: (a: any, b: any) => boolean;
    reloadSession: (session: SessionLike) => Promise<boolean>;
    /** 持久化与重绘出口。 */
    host: {
        persistSessions: () => void;
        queueLogSave: (session: SessionLike) => void;
        dropRenderWindows: (sessionId: string) => void;
        clearQueue: (sessionId: string) => void;
        setPendingEdit: (value: any) => void;
    };
    ui: {
        stickBottom: () => void;
        renderMessages: (force: boolean) => void;
        updateContextCount: () => void;
        updateComposerState: () => void;
        updateComposerTakeover: (force?: boolean) => void;
        /** 会话在支线标签页里被回退：面板没显示它，要单独通知宿主重绘。 */
        notifySideChatHosts: (sessionId: string) => void;
        renderSessionList: () => void;
    };
};

export type AISessionRewind = {
    rewind: (session: SessionLike | null | undefined, index: number) => void;
};

export function createAISessionRewind(deps: AISessionRewindDeps): AISessionRewind {
    function rewind(session: SessionLike | null | undefined, index: number): void {
        const target = session || deps.currentSession();
        if (!target) return;
        // 生成中 / 压缩中都不许回退（裁剪历史会与在飞的写入打架）。判定用统一构件；
        // compactStarting 也一并算上（只阻塞正在准备压缩的那个会话）。
        if (deps.busy.isBusy(target.id, {includeCompactStarting: true})) {
            deps.flash(deps.busy.compactOf(target.id) || deps.busy.compactPreparing() === target.id
                ? '该会话正在压缩上下文，请先停止'
                : '请先停止当前会话的生成', true);
            return;
        }
        const messages: MessageLike[] = target.messages || [];
        if (!Number.isInteger(index) || index < 0 || index >= messages.length) return;
        if (!messages[index] || messages[index].role !== 'assistant') return;
        const targetMid = messages[index]._mid || '';
        const removed = messages.length - (index + 1);
        if (removed <= 0) return;
        deps.askConfirm('回退到此轮？之后的 ' + removed + ' 条消息将被删除（已归档内容不受影响）。', async () => {
            let leaseHeld = false;
            let cutIndex = index;
            const backend = deps.backend;
            if (backend.AISessionLeaseAcquire && deps.lease.usesDisk()) {
                let lease = null;
                try {
                    lease = await deps.lease.acquire(target.id, 'rewind', deps.lease.ownerLabel(), 0);
                } catch (e) {
                    lease = null;
                }
                if (!lease || !lease.acquired) {
                    deps.flash(lease && lease.busy
                        ? '该会话正在另一窗口运行，暂不能回退'
                        : '无法获取会话写权，回退未执行', true);
                    return;
                }
                leaseHeld = true;
                const stat = lease.stat || null;
                const known = target._logStat || null;
                if (stat && !stat.exists && target._logCreated) {
                    await deps.lease.releaseNow(target.id);
                    deps.flash('该会话已被删除，回退未执行', true);
                    return;
                }
                const isNew = !target._logCreated && (!stat || !stat.exists);
                if (!isNew && (!known || !deps.sameLogStat(known, stat))) {
                    try {
                        const ok = await deps.reloadSession(target);
                        if (!ok) throw new Error('会话重读失败');
                    } catch (e) {
                        await deps.lease.releaseNow(target.id);
                        deps.flash('会话重读失败，回退未执行', true);
                        return;
                    }
                    if (targetMid) {
                        const found = target.messages.findIndex((m: MessageLike) => m && m._mid === targetMid);
                        if (found < 0) {
                            await deps.lease.releaseNow(target.id);
                            deps.flash('会话已被其他窗口改写，回退未执行', true);
                            return;
                        }
                        cutIndex = found;
                    }
                }
                if (stat) target._logStat = stat;
            }
            try {
                const beforeCount = target.messages.length;
                // 内存截断后由持久化层追加 truncate 事件，磁盘历史同步裁掉。
                target.messages = target.messages.slice(0, cutIndex + 1);
                deps.host.setPendingEdit(null);
                deps.host.clearQueue(target.id);
                deps.host.dropRenderWindows(target.id);
                deps.host.persistSessions();
                deps.host.queueLogSave(target);
                if (deps.currentSession() === target) {
                    deps.ui.stickBottom();
                    deps.ui.renderMessages(true);
                    deps.ui.updateContextCount();
                    deps.ui.updateComposerState();
                    deps.ui.updateComposerTakeover(true);
                }
                // 会话在支线标签页里被回退：面板没显示它，上面的面板路径不会画，单独通知宿主重绘
                deps.ui.notifySideChatHosts(target.id);
                deps.ui.renderSessionList();
                deps.flash('已回退到该轮，删除 ' + Math.max(0, beforeCount - target.messages.length) + ' 条消息');
            } finally {
                // 终态写盘完成后释放；whenIdle 会等 persistSessions 的队列尾。
                if (leaseHeld) deps.lease.release(target.id);
            }
        }, '回退', '回退到该轮');
    }

    return {rewind};
}
