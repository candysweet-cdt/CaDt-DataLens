// ai-session-reload.ts：单会话正文重读 + 当前会话的目录 watch（B27 自 ai-panel.js 迁出）。
//
// 四条入口做的是同一件事：**在某会话上整份重读正文，期间它处于「重读中」**。
//   · handleResourceChange  别的窗口写了日志 / meta（等回合租约释放后重读）
//   · retryTidy             自动整理失败后重试（vacuum → 重读）
//   · forceLoad             超限会话临时整份载入
//   · vacuumArchive         右键「瘦身归档」
//
// 进行中状态本身归 ai-session-inflight：进入 `beginSessionReload` 拿租约，释放函数与本次
// 操作绑定。本模块是唯一的写入口（四条路径都从这里进），消费者只读 isSessionReloading。
// 各入口的差异全部保留：忙判、失败文案、侧车缓存失效、信箱冲刷时机、整理 toast 的条件。
//
// watch 控制器单独一个工厂：订阅 id 与就绪态是一对，散在宿主里最容易只改一半。

import {beginSessionReload, isSessionReloading} from './ai-session-inflight.ts';

export type AISessionReloadDeps = {
    backend: any;
    /** 本窗口用磁盘会话（false 时没有外部写入，重读与 watch 都不成立）。 */
    useDisk: () => boolean;
    sessions: {
        byId: (sessionId: string) => any;
        activeId: () => string;
        current: () => any;
        isOpen: () => boolean;
    };
    store: {
        /** 存储实例是否就绪（未水合 / 内存态时为 false）。 */
        ready: () => boolean;
        sameLogStat: (a: any, b: any) => boolean;
        reload: (session: any) => Promise<any>;
        reloadForce: (session: any) => Promise<any>;
        vacuumArchive: (session: any) => Promise<any>;
    };
    /** 回合 / 压缩是否占用该会话（整份重读会把在飞的 assistant 占位甩掉）。 */
    isBusy: (sessionId: string) => boolean;
    ui: {
        sideVisible?: (id:string)=>boolean;
        refreshSide?: (id:string)=>void;
        flash: (message: string, isError?: boolean) => void;
        renderList: () => void;
        renderMessages: (keepScroll: boolean) => void;
        updateComposer: () => void;
        updateContextCount: () => void;
        showNote: (text: string) => void;
        tidyToast: (sessionId: string, result: any) => void;
    };
    /** 重读收尾时冲刷该会话排队的信箱（投递尽力而为，不拦重读）。 */
    flushNotices: (sessionId: string) => void;
    /** 正文被重写后旧侧车分页不再对应，失效它。 */
    dropSidecarPages: (sessionId: string) => void;
    /** stub 会话先补水，成功后再重入原入口。 */
    ensureLoaded: (session: any) => Promise<boolean>;
};

import {prefersPagedHistory} from './ai-paged-history.ts';

/** 一次重读的收尾：释放租约后再冲刷信箱（顺序与旧实现一致）。 */
type ReloadRelease = () => void;

function errorText(e: any): string {
    return String((e && e.message) || e);
}

export function createAISessionReload(deps: AISessionReloadDeps) {
    /**
     * 进入重读；已被占用返回 null。返回的 done 必须放在 finally 里：
     * 先释放租约，再冲刷信箱——信箱可能正是在等这次重读的结果。
     */
    function enter(session: any): ReloadRelease | null {
        const release = beginSessionReload(session && session.id);
        if (!release) return null;
        return () => {
            release();
            try { deps.flushNotices(session && session.id); } catch (e) { /* 投递尽力而为 */ }
        };
    }

    // handleResourceChange：别的窗口写了当前会话的日志 / meta 时，等租约释放后重读。
    // 自己的写入（本进程持有回合租约）不重读；流式消息不落盘，所以中途不整份重载。
    async function handleResourceChange(payload: any): Promise<void> {
        if (!deps.useDisk()) return;
        if (!payload || payload.kind !== 'ai-session') return;
        const id = String(payload.key || '').trim();
        if (!id) return;
        const session = deps.sessions.byId(id);
        if (!session) return;
        if (deps.sessions.activeId() !== id && !(session.sideChatMode === 'work' && deps.ui.sideVisible?.(id))) {
            // 不是当前查看的会话：只让列表反映「有更新」，正文等切过去再读。
            deps.ui.renderList();
            return;
        }
        // 只关心日志 / meta；图片 / 视频等附件写入不触发重放。
        const paths = Array.isArray(payload.paths) ? payload.paths : [];
        if (paths.length && !paths.some((p: any) => /(^|[\\/])(session\.v1\.jsonl|archive\.v1\.jsonl|meta\.json)$/i.test(String(p)))) return;
        if (deps.isBusy(id) || isSessionReloading(id)) return;
        if (!deps.backend.AISessionStat || !deps.store.ready()) return;
        await check(4, session, id);
    }

    async function check(retries: number, session: any, id: string): Promise<void> {
        // 每次重试前都重判：等待期间可能起了新一轮，或另一条路径拿走了租约。
        if (deps.isBusy(id) || isSessionReloading(id)) return;
        const status = deps.backend.AISessionLeaseStatus
            ? deps.backend.AISessionLeaseStatus(id)
            : Promise.resolve({busy: false});
        const st = await status;
        // acquired = 本进程持有回合租约（自己的写入 / 释放尚未完成），不重读。
        if (st && (st.busy || st.acquired)) {
            if (retries > 0) setTimeout(() => { void check(retries - 1, session, id).catch(() => {}); }, 1500);
            return;
        }
        const stat = await deps.backend.AISessionStat(id);
        // 等租约 / stat 期间会话可能被切走再切回（同 id 新实例）：重读必须落到当前实例上，
        // 否则结果写回一个已废弃的对象，界面看到的是旧正文。
        const target = deps.sessions.byId(id) || session;
        if (stat && !stat.exists && target._logCreated) {
            // 会话已被另一窗口删除：绝不能 reload（空日志会清 _logCreated，随后的 Append 会把目录重建出来）。
            deps.ui.flash('该会话已被删除', true);
            deps.ui.renderList();
            return;
        }
        // 基线在 stat 返回后重取：入口捕获的 before 可能已被本轮 refreshStat 推进。
        const baseline = target._logStat || null;
        const archiveChanged = stat && (baseline ? stat.archiveExists !== baseline.archiveExists ||
            stat.archiveSize !== baseline.archiveSize || stat.archiveRevision !== baseline.archiveRevision : !!stat.archiveExists);
        if (prefersPagedHistory(target)) {
            if (archiveChanged) deps.dropSidecarPages(id);
            if (archiveChanged && deps.sessions.isOpen() && deps.sessions.current() === target) deps.ui.renderMessages(true);
            return;
        }
        if (!archiveChanged && deps.store.sameLogStat(baseline, stat)) return;
        // reload 会整份替换 messages：再查一次忙，避免覆盖刚起的新一轮。
        if (deps.isBusy(id) || isSessionReloading(id)) return;
        const done = enter(target);
        if (!done) return;
        try {
            if (archiveChanged) deps.dropSidecarPages(id);
            // Sidecar-only changes still need the guarded reload: it refreshes the declared
            // count (including 0→nonzero) and invalidates the old generation in this view.
            await deps.store.reload(target);
            if (target.sideChatMode === 'work') deps.ui.refreshSide?.(id);
            if (deps.sessions.isOpen() && deps.sessions.current() === target) deps.ui.renderMessages(true);
            deps.ui.renderList();
        } finally {
            done();
        }
    }

    // 「重试整理」：再走一次自动整理（vacuum → 重读 → 恢复会话视图）。
    async function retryTidy(session: any): Promise<void> {
        if (!session || !deps.backend.AISessionVacuum) return;
        // 整份重读会把在飞回合的 assistant 占位从 messages 里甩掉：与右键「瘦身归档」同一套
        // 守卫（回合 / 压缩中拒绝、拿重读租约防并发的 resource-change 重读）。
        if (deps.isBusy(session.id)) {
            deps.ui.flash('该会话正在运行，请先停止再重试整理', true);
            return;
        }
        const done = enter(session);
        if (!done) return;
        try {
            const result = await deps.backend.AISessionVacuum(session.id, false);
            if (result && result.liveDominant) {
                session._tidyFailed = false;
                session._liveDominant = true;
                deps.ui.renderMessages(true);
                return;
            }
            await deps.store.reload(session);
            session._tidyFailed = false;
            if (result && result.changed) deps.dropSidecarPages(session.id);
            deps.ui.renderList();
            deps.ui.renderMessages(true);
            deps.ui.updateComposer();
            if (result && result.changed && result.movedArchived) deps.ui.tidyToast(session.id, result);
        } catch (e) {
            const message = errorText(e);
            if (message.startsWith('session-too-large:')) {
                // 整理后仍然超限：不当作失败，切到「应当临时加载」的提示态。
                session._tidyFailed = false;
                session._liveDominant = true;
                deps.ui.renderMessages(true);
                return;
            }
            deps.ui.flash('重试整理失败：' + message, true);
        } finally {
            done();
        }
    }

    // 「临时加载」：真空角落整份读入（用户自担慢），载入后可正常对话与压缩。
    async function forceLoad(session: any): Promise<void> {
        if (!session || !deps.backend.AISessionReadForce) return;
        if (deps.isBusy(session.id)) {
            deps.ui.flash('该会话正在运行，请先停止再临时加载', true);
            return;
        }
        const done = enter(session);
        if (!done) return;
        try {
            const ok = await deps.store.reloadForce(session);
            if (!ok) return;
            deps.ui.renderList();
            deps.ui.renderMessages(true);
            deps.ui.updateComposer();
            deps.ui.showNote('已临时载入超限会话：建议尽快 /compact 回归常态。');
        } catch (e) {
            deps.ui.flash('临时加载失败：' + errorText(e), true);
        } finally {
            done();
        }
    }

    // 右键「瘦身归档」（≥16 MB 显示）：手动触发 vacuum，归档出栈、主文件瘦身。回合在跑时拒绝
    // （流式消息不落盘，整理后的整份重读会把它从内存里甩掉）；期间同样拿重读租约。
    async function vacuumArchive(session: any): Promise<void> {
        if (!session) return;
        if (deps.isBusy(session.id)) {
            deps.ui.flash('该会话正在运行，请先停止再整理', true);
            return;
        }
        if (session._stub) {
            // stub 还没读正文：先补水，成功后再重入本入口（重入时才拿租约）。
            const ok = await deps.ensureLoaded(session);
            if (ok) await vacuumArchive(session);
            return;
        }
        if (!deps.backend.AISessionVacuum) {
            deps.ui.flash('当前版本不支持会话整理', true);
            return;
        }
        const done = enter(session);
        // 旧实现这里无条件 add，会把别人持有的登记覆盖掉、收尾时再删掉对方的保护。
        // 现在拿不到租约就说明另一条重读路径正在跑，本次跳过。
        if (!done) return;
        try {
            const result = await deps.store.vacuumArchive(session);
            deps.dropSidecarPages(session.id);
            deps.ui.renderList();
            if (deps.sessions.isOpen() && deps.sessions.current() === session) {
                deps.ui.renderMessages(true);
                deps.ui.updateContextCount();
            }
            const moved = Math.max(0, Number(result && result.movedArchived) || 0);
            const before = Math.max(0, Number(result && result.beforeBytes) || 0);
            const after = Math.max(0, Number(result && result.afterBytes) || 0);
            const mb = (bytes: number) => Math.max(1, Math.round(bytes / (1024 * 1024)));
            deps.ui.flash('已瘦身归档：' + moved + ' 条移入侧车，正文 ' + mb(before) + '→' + mb(after) + ' MB');
        } catch (e) {
            deps.ui.flash('瘦身归档失败：' + errorText(e), true);
        } finally {
            done();
        }
    }

    return {handleResourceChange, retryTidy, forceLoad, vacuumArchive};
}

export type AISessionWatchDeps = {
    backend: any;
    /** 与重读同一个判定：内存态没有目录 watch 可订。 */
    useDisk: () => boolean;
};

export function createAISessionWatch(deps: AISessionWatchDeps) {
    type Slot = {id: string; ready: boolean; pending: boolean; bound: boolean};
    let slot: Slot | null = null;
    let disposed = false;
    // 后端按窗口 + id 解绑，不识别世代。同一 id 的 watch / unwatch 必须顺序执行；
    // 不同 id 并行，慢 A 不会挡住 B。解绑只针对实际发给后端的注册。
    const tails = new Map<string, Promise<void>>();
    function enqueue(id: string, work: () => Promise<void>) {
        const previous = tails.get(id);
        const pending = previous ? previous.then(work) : work();
        tails.set(id, pending);
        void pending.then(() => { if (tails.get(id) === pending) tails.delete(id); });
    }

    function clear() {
        const old = slot;
        slot = null;
        if (old?.bound && deps.backend.AISessionUnwatch) {
            enqueue(old.id, async () => {
                try { await deps.backend.AISessionUnwatch(old.id); } catch { /* 关闭时目录可能已移除 */ }
            });
        }
    }

    function sync(sessionId: any): void {
        if (disposed) return;
        const id = String(sessionId || '').trim();
        if (!deps.useDisk() || !id) { clear(); return; }
        if (slot?.id !== id) {
            clear();
            slot = {id, ready: false, pending: false, bound: false};
        }
        const mine = slot;
        if (mine.pending || mine.ready || !deps.backend.AISessionWatch) return;
        mine.pending = true;
        enqueue(id, async () => {
            if (mine !== slot) return;
            mine.bound = true;
            try {
                await deps.backend.AISessionWatch(id);
                if (mine === slot) mine.ready = true;
            } catch {
                // 目录尚未建好时允许下一次 sync 重试，但不重复在飞订阅。
                mine.bound = false;
            } finally {
                mine.pending = false;
            }
        });
    }

    function dispose(): void {
        disposed = true;
        clear();
    }

    /** 订阅状态（测试用；生产只经 sync 对齐）。 */
    function state(): {id: string; ready: boolean} {
        return {id: slot?.id || '', ready: !!slot?.ready};
    }

    return {sync, dispose, state};
}
