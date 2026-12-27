// ai-session-hydration-controller.ts：会话正文的补水任务、LRU 访问表与两处定时器（B28）。
//
// 为什么单独一个控制器：这四块状态是**同一件事的四半**——
//   · hydrateJobs      同一个会话并发只读一次（去重键就是会话 id）
//   · hydratedAccess   最近访问时间，淘汰按它排序
//   · evictTimer       攒到下一拍再回退冷会话（切换中的会话还没稳定下来）
//   · listRefreshTimer 补水会改变「待审批 / 计划待批准」徽标，攒 150ms 再重画
// 原先三块在 ai-panel.js、两块在 session-factory.ts，靠 `ports.persist.hydratedAccess`
// 与 `refreshTimer: {get, set}` 传活引用/读写器——「表在 A、写口在 B」正是双写点。
//
// 归属：淘汰挑选仍是 ai-session-hydration.ts 的纯函数 pickEvictable；本模块持有状态、
// 决定时机，并把「谁正拿着正文」的聚合放在一处。根只提供**活的保护来源**（容器 / 遍历口），
// 不再提供「已算好的保护集合」——否则每加一处保护都要改根。

import {prefersPagedHistory} from './ai-paged-history.ts';
import {pickEvictable} from './ai-session-hydration.ts';
import {sessionActivityTs} from './ai-session-store.ts';

/** 启动补正文的范围：当前会话 + 最近若干条（正好覆盖列表首页）。 */
const STARTUP_HYDRATE = 8;
/** 常驻数量由正文预算决定；轻量会话另设数量上限，与启动预读解耦。 */
const HYDRATED_MAX = 32;

export type AISessionHydrationDeps = {
    store: {
        /** 批量补水（store 内部 6 路并发，单条失败只打 _loadError）。 */
        hydrateSessions: (targets: any[]) => Promise<any>;
        hydrateSession: (session: any) => Promise<boolean>;
        /** 回退安全闸：写盘在途 / 读取失败 / 未落盘一律 false。 */
        canStub: (session: any) => boolean;
        stubSession: (session: any) => boolean;
        persist: (session: any) => void;
    };
    useDisk: () => boolean;
    sessions: {
        list: () => any[];
        activeId: () => string;
        current: () => any;
        isOpen: () => boolean;
    };
    /**
     * 活的保护来源。全部是遍历口而不是容器本身：根不需要知道「保护集合怎么算」，
     * 聚合在本模块一处完成（B28 前这段散在宿主的 evictProtectedIds 里）。
     */
    protect: {
        current: () => string;
        switchingTo: () => string;
        forEachStream: (cb: (sessionId: string) => void) => void;
        forEachStartingTurn: (cb: (sessionId: string) => void) => void;
        forEachCompacting: (cb: (sessionId: string) => void) => void;
        forEachReloading: (cb: (sessionId: string) => void) => void;
        forEachSideChat: (cb: (sessionId: string) => void) => void;
        forEachApproval: (cb: (entry: any) => void) => void;
        forEachPendingRequest: (cb: (sessionId: string) => void) => void;
        forEachPendingAsk: (cb: (sessionId: string) => void) => void;
        bgJobSessionIds: () => string[];
        /** 子代理还在后台跑的会话（记录挂在会话上，正文抽空会丢转写）。 */
        runningSubAgentCount: (sessionId: string) => number;
    };
    ui: {
        renderList: () => void;
        renderMessages: (keepScroll: boolean) => void;
        updateComposer: () => void;
        stickBottom: (value: boolean) => void;
        refreshPromptEstimate: (force: boolean) => void;
    };
    notify: {
        flash: (message: string, isError?: boolean) => void;
        failure: (title: string, detail: string, opts: any) => void;
    };
    /** 补正文后判定「哪些会话其实是空的」（启动时占位不能当「没动过」）。 */
    dedupeVirgins: () => void;
    /** 支线对话标签页共用同一套渲染：正文补上后要让它们重画。 */
    notifySideChats: (sessionId: string) => void;
    /** 子代理跨进程续跑：只重建可续记录，不自动起轮。 */
    restoreAgentRuns: (session: any) => void;
};

export function createAISessionHydration(deps: AISessionHydrationDeps) {
    const hydrateJobs = new Map<string, Promise<boolean>>();
    const startupLoading = new Set<any>();
    const hydratedAccess = new Map<string, number>();
    let listRefreshTimer: any = 0;
    let evictTimer: any = 0;
    let disposed = false;

    function touch(sessionId: any): void {
        if (sessionId) hydratedAccess.set(String(sessionId), Date.now());
    }

    /** 不可淘汰的会话：只要有任何一处还拿着它的正文，回退就等于把这些视图抽空。 */
    function protectedIds(): Set<string> {
        const ids = new Set<string>();
        const add = (value: any) => { if (value) ids.add(String(value)); };
        add(deps.protect.current());
        add(deps.protect.switchingTo());
        for (const id of hydrateJobs.keys()) add(id);
        for (const session of startupLoading) add(session.id);
        deps.protect.forEachStream(add);
        deps.protect.forEachStartingTurn(add);
        deps.protect.forEachCompacting(add);
        deps.protect.forEachReloading(add);
        deps.protect.forEachSideChat(add);
        // 审批卡引用着会话里的工具消息
        deps.protect.forEachApproval((entry: any) => add(entry && entry.session && entry.session.id));
        deps.protect.forEachPendingRequest(add);
        deps.protect.forEachPendingAsk(add);
        // 后台终端作业归属会话（输出还要追加回它的工具消息）
        for (const id of deps.protect.bgJobSessionIds()) add(id);
        for (const session of deps.sessions.list()) {
            if (!session || session._stub) continue;
            try {
                if (deps.protect.runningSubAgentCount(session.id) > 0) add(session.id);
            } catch (e) {
                // 子代理模块尚未就绪（初始化早期）：判不出就按「不能淘汰」处理，宁可不省内存。
                add(session.id);
            }
        }
        for (const s of deps.sessions.list()) {
            if (s?.sideChatMode === 'work' && s.sideOf && ids.has(s.id)) add(s.sideOf);
        }
        return ids;
    }

    /** 立即执行一轮淘汰（尽力而为：抛错只吞掉，绝不影响切换 / 渲染主流程）。 */
    function evictNow(): void {
        // legacy 模式的「列表」就是 localStorage 全量快照，没有懒加载这一层，不参与淘汰。
        if (!deps.useDisk()) return;
        const victims = pickEvictable({
            sessions: deps.sessions.list(),
            max: HYDRATED_MAX,
            protectedIds: protectedIds(),
            accessOf: (id: string) => Number(hydratedAccess.get(String(id))) || 0,
            canEvict: (session: any) => deps.store.canStub(session),
        });
        for (const session of victims) {
            if (deps.store.stubSession(session)) hydratedAccess.delete(String(session.id));
        }
    }

    /** 攒到下一拍执行：switchSession 里 await 期间 renderTarget / 临时态已恢复，不会把正在切的会话误判成冷会话。 */
    function scheduleEvict(): void {
        if (evictTimer || disposed) return;
        evictTimer = setTimeout(() => {
            evictTimer = 0;
            try { evictNow(); } catch (e) { /* 内存优化尽力而为 */ }
        }, 0);
    }

    /** 补水会改变列表徽标：150ms 合并一次重绘，别每条都整树重建。 */
    function scheduleListRefresh(): void {
        if (listRefreshTimer || disposed) return;
        listRefreshTimer = setTimeout(() => {
            listRefreshTimer = 0;
            deps.ui.renderList();
        }, 150);
    }

    /** 启动补水目标：当前会话优先，其余按活动时间取最近的若干个 stub。 */
    function startupTargets(): any[] {
        const out: any[] = [];
        const list = deps.sessions.list();
        const active = list.find((session) => session.id === deps.sessions.activeId());
        // 当前会话走正常完整加载；只限制未打开大会话的后台预读。
        if (active && active._stub) out.push(active);
        const recent = list.slice().sort((a, b) => sessionActivityTs(b) - sessionActivityTs(a));
        for (const session of recent) {
            if (out.length >= STARTUP_HYDRATE) break;
            if (session._stub && !session._hasMedia && !prefersPagedHistory(session) && !out.includes(session)) out.push(session);
        }
        return out;
    }

    async function hydrateStartup(): Promise<void> {
        const targets = startupTargets();
        if (!targets.length) return;
        // 批量读期间，早完成的会话仍要等待后续自愈及恢复处理。
        for (const target of targets) startupLoading.add(target);
        try {
            // store 内部 6 路并发；单条失败只会打 _loadError，不影响其余会话。
            await deps.store.hydrateSessions(targets);
        } catch (e) {
            return;
        } finally {
            for (const target of targets) startupLoading.delete(target);
        }
        deps.ui.renderList();
        if (deps.sessions.isOpen()) {
            deps.ui.stickBottom(true);
            deps.ui.renderMessages(true);
            deps.ui.updateComposer();
            deps.ui.refreshPromptEstimate(true);
        }
        // 补完才算「真知道」哪些会话是空的：启动时的去重跳过占位，这里补一次。
        deps.dedupeVirgins();
        // 子代理跨进程续跑：只重建可续记录——自动起轮会在用户不知情时消耗 token，
        // 也可能重复上次未完成的写操作。
        for (const session of targets) {
            if (!session) continue;
            try { deps.restoreAgentRuns(session); } catch (e) {}
        }
        // 上次进程在生成 / 工具执行中被杀过：正文补上后尽早把收尾状态写回。
        for (const session of targets) {
            // 对象身份守卫：dedupeVirgins 可能刚把它从内存表剔除（空会话去重只剔内存、
            // 不删磁盘）。对已淘汰对象整份重写会让它下次读盘又复活。
            if (session && session._needsRewrite && deps.sessions.list().includes(session)) deps.store.persist(session);
        }
        const failed = targets.filter((session) => session._loadError);
        if (failed.length) {
            const detail = String(failed[0]._loadError || '未知错误');
            // 点名会话（列表上同批会有「超限」胶囊可对号）：最多列 3 个，多了给省略提示。
            // live 主导（真空角落）的失败也照常通知——那是用户得知「有个 270 MB 会话」的唯一主动信号。
            const names = failed.slice(0, 3).map((session) => session.title || session.id).join('、');
            const namesSuffix = '（共 ' + failed.length + ' 个会话' +
                (names ? '：' + names + (failed.length > 3 ? ' 等' : '') : '') + '）';
            deps.notify.flash('部分会话读取失败：' + detail + namesSuffix, true);
            // A 级：会话正文读取失败可能丢历史，需用户回来处理。
            deps.notify.failure('部分会话读取失败', detail + namesSuffix, {key: 'session-load', kind: 'error'});
        }
        // 启动补水的会话里超过上限的部分立刻回落（其余等首次切换 / 重读时再收）。
        touch(deps.sessions.activeId());
        scheduleEvict();
    }

    /** 按需补正文（点开 / 要发消息 / 桥切会话）：同一个会话并发只读一次。 */
    function ensureLoaded(session: any): Promise<boolean> {
        if (!session || !session._stub) return Promise.resolve(true);
        const running = hydrateJobs.get(String(session.id));
        if (running) return running;
        const job = Promise.resolve()
            .then(() => deps.store.hydrateSession(session))
            .then((ok) => {
                // 对象身份守卫：磁盘重读会整体替换 sessions 数组，手头这个对象可能已被淘汰。
                // 它代表的是**更早**的磁盘快照，_needsRewrite 补写会把别人其后写入的内容回滚——
                // 对象不在内存表时只补内存、绝不写盘。
                if (ok && session._needsRewrite && deps.sessions.list().includes(session)) deps.store.persist(session);
                return ok;
            })
            .catch(() => false)
            .then((ok) => {
                hydrateJobs.delete(String(session.id));
                scheduleListRefresh();
                if (ok) {
                    // 支线标签页的 DOM 还停在「正在载入对话…」，正文补上后必须叫它们重画
                    // （面板自己的重绘是下一行，两边互不重复：通知只遍历支线宿主）。
                    deps.notifySideChats(session.id);
                    // 懒加载会话此前永远不重建可续记录；restoreAgentRuns 幂等，重复调用安全。
                    try { deps.restoreAgentRuns(session); } catch (e) {}
                    if (deps.sessions.isOpen() && deps.sessions.current() === session) {
                        deps.ui.renderMessages(true);
                        deps.ui.updateComposer();
                    }
                    // 刚水合的会话记为「最近使用」，并在下一拍把超额的冷会话回退成占位。
                    touch(session.id);
                    scheduleEvict();
                }
                return ok;
            });
        hydrateJobs.set(String(session.id), job);
        return job;
    }

    /** 面板关闭 / 窗口退出：定时器必须清掉，否则退出后还会摸一次已拆的视图。 */
    function dispose(): void {
        disposed = true;
        if (evictTimer) { clearTimeout(evictTimer); evictTimer = 0; }
        if (listRefreshTimer) { clearTimeout(listRefreshTimer); listRefreshTimer = 0; }
        hydrateJobs.clear();
        hydratedAccess.clear();
    }

    /** 最近访问时间（只读；测试与调试用，不交表本身）。 */
    function accessOf(sessionId: any): number {
        return Number(hydratedAccess.get(String(sessionId))) || 0;
    }

    return {hydrateStartup, ensureLoaded, touch, accessOf, scheduleEvict, evictNow, protectedIds, scheduleListRefresh, dispose, startupTargets};
}
