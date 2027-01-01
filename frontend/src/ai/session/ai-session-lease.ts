// ai-session-lease.ts：多实例回合租约（AP-16a 自 ai-panel.js 的「多实例回合租约」节抽出）。
//
// 语义（改之前先读 docs/…/multi-instance-sync.md）：拿到 lease 才能改会话/落盘；
// 终态写盘完成后才释放。写盘失败时**保持租约**并定时重试释放——宁可让资源暂时不可写，
// 也不交接半成品。
//
// 为什么这一节能整体搬（实测）：它不写任何宿主可变状态，自带的两块状态
// （leaseWarned / leaseReleaseStates）语义自成一体、没有第二个读者，随迁进模块最干净。
// 搬完之后宿主少两个顶层容器，且「谁拥有租约重试状态」在构造点一眼可见。
//
// 状态边界（arch-policy R7）：模块只经 deps 调宿主能力，不碰 sessions / config / DOM。
// 释放循环的状态严格按 sessionId 分区：finish / schedule / attempt 三处都先比对
// `leaseReleaseStates.get(id) === state`——中途被别的路径替换掉时，旧循环必须静默退出，
// 否则会清掉新一轮登记的回调。

export type SessionLeaseDeps = {
    /** 后端绑定（AISessionLeaseRelease）。 */
    backend: any;
    /** 会话：磁盘存储、按 id 取、挂起通知投递。 */
    sessions: {
        /** 会话磁盘存储（whenIdle / persistSession）。 */
        store: any;
        /** 按 id 取内存会话。 */
        byId: (id: string) => any;
        /** 把挂起的代理通知投递出去（尽力而为，失败不拦收尾）。 */
        flushNotices: (sessionId: string) => void;
        onIdle?: () => void;
    };
    /** 面板内联提示。 */
    ui: {
        note: (sessionId: string, text: string) => void;
        clearNote: (sessionId: string) => void;
    };
};

export type SessionLease = {
    /** 早期取消/失败路径也要可靠释放；瞬时错误先快速重试，仍失败转统一重试器。 */
    releaseLeaseNow: (sessionId: string) => Promise<boolean>;
    /** 统一租约重试器：等会话落盘空闲后再释放，失败按 3 秒退避重排。 */
    releaseTurnLease: (sessionId: string, onReleased?: () => void) => void;
};

/**
 * deps：后端租约绑定与会话存储。模块自持两块重试状态，不写宿主。
 */
export function createSessionLease(deps: SessionLeaseDeps): SessionLease {
    const {backend, sessions, ui} = deps;
    // 已提示过「会话保存失败」的会话：只提示一次，释放成功再移除。
    const leaseWarned = new Set<string>();
    function clearWarning(id:string) {
        if (!leaseWarned.delete(id)) return;
        try { ui.clearNote(id); } catch (error) { console.warn('撤下会话保存提示失败',id,error); }
    }
    const leaseReleaseStates = new Map<string, {
        timer: any;
        running: boolean;
        pending: number;
        callbacks: Set<() => void>;
    }>();

    function releaseTurnLease(sessionId: string, onReleased?: () => void) {
        const id = String(sessionId || '').trim();
        if (!id || !backend.AISessionLeaseRelease) {
            if (typeof onReleased === 'function') onReleased();
            return;
        }
        let state = leaseReleaseStates.get(id);
        if (!state) {
            state = {timer: 0, running: false, pending: 0, callbacks: new Set()};
            leaseReleaseStates.set(id, state);
        }
        // Go 对同一窗口的每次 acquire 都增加一个持有引用。合并的是循环，释放次数要保留。
        state.pending += 1;
        if (typeof onReleased === 'function') state.callbacks.add(onReleased);
        if (state.running || state.timer) return;
        state.running = true;

        const finish = () => {
            if (leaseReleaseStates.get(id) !== state) return;
            state!.pending -= 1;
            if (state!.pending > 0) {
                // 下一轮可能在上一轮释放期间写入了新终态，逐次等写盘空闲。
                attempt();
                return;
            }
            leaseReleaseStates.delete(id);
            state!.running = false;
            if (state!.timer) clearTimeout(state!.timer);
            state!.timer = 0;
            const callbacks = Array.from(state!.callbacks);
            state!.callbacks.clear();
            for (const callback of callbacks) {
                try { callback(); } catch (e) { /* 单个恢复回调失败不影响其他回调 */ }
            }
            sessions.onIdle?.(); // 终态落盘且租约释放后，重新核算缓存。
            try { sessions.flushNotices(id); } catch (e) { /* 投递尽力而为，不拦租约收尾 */ }
        };
        const schedule = () => {
            if (leaseReleaseStates.get(id) !== state || state!.timer) return;
            state!.timer = setTimeout(() => {
                state!.timer = 0;
                if (leaseReleaseStates.get(id) === state) attempt();
            }, 3000);
        };
        const attempt = () => {
            if (leaseReleaseStates.get(id) !== state) return;
            const wait = (sessions.store && typeof sessions.store.whenIdle === 'function')
                ? sessions.store.whenIdle(id)
                : Promise.resolve({ok: true});
            Promise.resolve(wait).then((res: any) => {
                if (res && res.ok === false) {
                    if (String(res.error || '').includes('session-gone')) {
                        clearWarning(id);
                        return Promise.resolve().then(() => backend.AISessionLeaseRelease(id)).then(finish).catch(schedule);
                    }
                    const session = sessions.byId(id);
                    if (session && sessions.store && typeof sessions.store.persistSession === 'function') {
                        Promise.resolve(sessions.store.persistSession(session)).catch(() => {});
                    }
                    if (!leaseWarned.has(id)) {
                        leaseWarned.add(id);
                        try { ui.note(id,'会话保存失败，其他窗口暂时无法写入本会话。' + (res.error || '未知错误')); }
                        catch (error) { console.warn('显示会话保存提示失败',id,error); }
                    }
                    schedule();
                    return;
                }
                clearWarning(id);
                return Promise.resolve().then(() => backend.AISessionLeaseRelease(id)).then(finish).catch((e: any) => {
                    try { console.warn('AISessionLeaseRelease 失败', id, e); } catch (err) {}
                    schedule();
                });
            }).catch(schedule);
        };
        attempt();
    }

    function releaseLeaseNow(sessionId: string) {
        const id = String(sessionId || '').trim();
        if (!id || !backend.AISessionLeaseRelease) return Promise.resolve(true);
        // 早期取消/失败路径也要可靠释放；瞬时错误先快速重试，仍失败则交给统一租约重试器。
        return new Promise<boolean>((resolve) => {
            let attempts = 0;
            const attempt = () => {
                Promise.resolve().then(() => backend.AISessionLeaseRelease(id)).then(() => resolve(true)).catch((e: any) => {
                    attempts += 1;
                    if (attempts < 4) {
                        setTimeout(attempt, 200);
                        return;
                    }
                    try { console.warn('AISessionLeaseRelease 提前释放失败，转统一重试', id, e); } catch (err) {}
                    // 不提前 resolve(false)：调用方必须等租约真正释放后才能继续冲队列或重试。
                    releaseTurnLease(id, () => resolve(true));
                });
            };
            attempt();
        });
    }

    // 注：租约归属标签留在宿主侧（它读的是窗口绑定的工作区路径，属窗口级语义），
    // root-scope 守卫的合法用途白名单不为搬家扩容。

    return {releaseLeaseNow, releaseTurnLease};
}
