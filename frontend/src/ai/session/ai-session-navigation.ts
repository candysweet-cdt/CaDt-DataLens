// ai-session-navigation.ts：前台会话切换（面板「当前看哪个会话」的唯一写入口）。
//
// 架构评估提交 2 的导航部分（原 ai-panel.js:10158-10265，108 行）。
// 端口收口：deps 从 39 个平铺键收成 18 个（会话状态 / UI 刷新 / 草稿各成端口），
// 目的是让后续同类搬迁不再为「一堆 set* 写口」付 39 键的接线成本。
// 第一批完成契约：补水 / 工作区对齐 / 本地提交共享一次切换意图（同一个 seq），
// 每次 await 后核查最新意图并重取会话对象；Promise 在可判定的落点返回，不再早于补水。
//
// 为什么单独成模块：这段是**所有会话切换入口的收口处**（会话列表点击、投递跳转、重启恢复、
// 工具跳转、跨工作区软切换之后、通知唤醒六个入口）。它同时管三件容易被拆散的事：
//   ① 切换世代（`seq.next` / `seq.isCurrent`）——await 期间又点了别的会话时，
//      本次切换的所有后续副作用必须作废，且要按**新工作区**重新对齐一次；
//   ② 草稿（`drafts.save` / `load` / `discardVirgin`）——同 id 重复切换必须保持输入区现场
//      （草稿可能落后于用户正在敲的内容）；
//   ③ 支线重定向——支线会话不在面板里显示，要转成「切母会话 + 开/激活支线标签页」。
//
// 宿主状态（pendingSwitchId / pendingEdit / chipsPopKind）走 getter/setter，模块内不自持副本：
// 它们还有别的读者，各自搬一份就是两份真相。世代令牌由宿主 `seq` 持有，本模块只持有本次调用的编号。
import {aiTextOf} from '../core/ai-constants.ts';
import {setStickBottom} from '../chat/ai-scroll-runtime.ts';

type SessionLike = any;

/** 会话状态写口：活动会话 / 模型同步 / 未读 / 淘汰登记 / 切换广播。 */
export type AISessionSwitchPort = {
    /** 活动会话写口（按窗口工作区分桶，内部走 rememberActiveSession）。 */
    setActive: (id: string, reason: string) => void;
    syncWatch: (id: string) => void;
    /** 窗口默认模型同步成该会话的账号+条目（新会话才继承得对）。 */
    syncModel: (session: SessionLike) => void;
    clearUnread: (session: SessionLike) => void;
    /** 记为「最近使用」，并在下一拍把超额的冷会话回退成占位。 */
    touch: (id: string) => void;
    scheduleEvict: () => void;
};

/** 面板视图刷新口：切换后要跟着变的那批 UI。 */
export type AISessionUiPort = {
    renderList: () => void;
    /** 会话级 chrome 的统一刷新入口（消息区 / 输入区 / 各胶囊）。 */
    syncActiveUi: () => void;
    refreshUi: () => void;
    hideChipsPop: () => void;
    viewOf: () => string;
    setPanelView: (view: string) => void;
    inlineEditOf: () => any;
    setInlineEdit: (edit: any) => void;
    /** 进入会话时把待答的非阻塞提问弹回接管区；没有提问卡的宿主不传。 */
    reopenPendingAsk?: (session: SessionLike) => void;
};

export type AISessionNavigationDeps = {
    seq: {next: () => number; isCurrent: (seq: number) => boolean; disposed?: () => boolean};
    sessions: {list: () => SessionLike[]; byId: (id: string) => SessionLike | null; current: () => SessionLike | null};
    /** 懒加载会话补水（切到未水合的会话时先补正文再走切换流程）。 */
    hydrate: (session: SessionLike) => Promise<boolean>;
    workspace: {
        /** 把工作区切到目标会话所属仓库；返回 soft / assigned / window 等既有语义。 */
        syncTo: (session: SessionLike) => Promise<string>;
        adopt: () => boolean;
    };
    drafts: {
        save: (id: string) => void;
        load: (id: string, session: SessionLike) => void;
        discardVirgin: (session: SessionLike) => void;
    };
    session: AISessionSwitchPort;
    ui: AISessionUiPort;
    /** 支线标签页出口；悬浮窗等宿主没有 openTab 时（undefined）不重定向。 */
    sideChat: {openTab?: (info: {sessionId: string; ownerId?: string; title: string; ownerTitle: string; snapAt: number}) => unknown};
    pendingSwitch: {get: () => string; set: (id: string) => void};
    /** 待生效的原地编辑收尾（切会话时清空）。 */
    pendingEdit: {set: (edit: any) => void};
    /** 头部弹层（团队 / 后台终端）当前种类：切会话要收起来，它是「上个会话的」列表。 */
    chipsPop: {kind: () => string};
    persistSessions: () => void;
    saveConfig: () => void;
    logActivity: (action: string, target: string, detail: Record<string, any>, extra: Record<string, any>) => void;
    flash: (message: string, isError?: boolean) => void;
    sessionBackingWorkspace: (session: SessionLike) => void;
    flushMessageQueue: (id: string) => void;
    flushAgentNotices: (id: string) => void;
};

/**
 * 切换完成结果——内部调用方据此分辨「本次操作把窗口落到了哪里」。
 *
 * `local` 带实际提交的会话（支线重定向时是母会话，不是请求的支线）；
 * `window` 是交给别的窗口，本地活动选择保持原值；其余是可判定的未完成原因。
 * 消息队列与信箱冲刷本来就在 0ms 定时器里，不属于完成条件。
 */
export type AISessionSwitchResult =
    | {outcome: 'local'; id: string; session: SessionLike}
    | {outcome: 'side-tab'; id: string; session: SessionLike}
    | {outcome: 'window'; id: string; session: SessionLike}
    | {outcome: 'missing'; id: string}
    | {outcome: 'hydrate'; id: string; reason: string}
    | {outcome: 'stale'; id: string}
    | {outcome: 'error'; id: string; reason: string};

export type AISessionNavigation = {
    switchTo: (id: string, origin?: string) => Promise<AISessionSwitchResult>;
};

/** 补水结果：成功带最新对象；失败 / 删除 / 被抢占都明确返回，绝不拿旧对象继续提交。 */
type HydrateOutcome =
    | {session: SessionLike}
    | {stale: true}
    | {missing: true}
    | {failed: true; reason: string};

// ===== 导航工厂与切换意图（createAISessionNavigation / hydrateIntent） =====
export function createAISessionNavigation(deps: AISessionNavigationDeps): AISessionNavigation {
    /**
     * 补一次正文，并在每次 await 后重取对象。
     *
     * 同 id 也可能被磁盘重读换成新对象：旧对象补完时新对象可能仍是占位，
     * 此时继续用现有补水能力处理新对象（有上限，避免 stub 不翻转时无限重试）。
     */
    async function hydrateIntent(id: string, seq: number, first: SessionLike): Promise<HydrateOutcome> {
        let current = first;
        for (let attempt = 0; attempt < 4 && current && current._stub; attempt++) {
            deps.pendingSwitch.set(id);
            let ok = false;
            let thrown = '';
            try {
                ok = await deps.hydrate(current);
            } catch (e: any) {
                thrown = String((e && (e.message || e)) || '未知原因');
            }
            // 每次异步返回后先核查意图：被新请求取代时连 flash 都不发（用户看的是新会话）
            if (!deps.seq.isCurrent(seq)) return {stale: true};
            const fresh = deps.sessions.list().find((s) => s.id === id);
            if (deps.pendingSwitch.get() === id) deps.pendingSwitch.set('');
            if (!fresh) return {missing: true};
            if (!ok) {
                const reason = thrown || String(fresh._loadError || current._loadError || '未知原因');
                deps.flash('会话正文读取失败：' + reason, true);
                return {failed: true, reason};
            }
            current = fresh;
        }
        if (current && current._stub) {
            const reason = String(current._loadError || '正文仍未载入');
            deps.flash('会话正文读取失败：' + reason, true);
            return {failed: true, reason};
        }
        return {session: current};
    }

// ===== 前台会话切换（runSwitch / switchTo） =====
    /** 一次切换意图的实际执行体；支线重定向复用同一个 seq，避免重定向晚到时盖掉更新的请求。 */
    async function runSwitch(id: string, origin: string | undefined, seq: number): Promise<AISessionSwitchResult> {
        let target = deps.sessions.list().find((s) => s.id === id);
        if (!target) return {outcome: 'missing', id};
        // 切会话即退出原地编辑（编辑区 DOM 属于旧会话的消息气泡）；内容不丢，重画即可
        const askInTab = target.sideChatMode === 'ask' && !!target.sideOf && !!deps.sideChat.openTab;
        if (!askInTab && deps.ui.inlineEditOf() && deps.ui.inlineEditOf().sessionId !== id) {
            deps.ui.setInlineEdit(null);
            deps.flash('已退出消息编辑（会话已切换）');
        }
        // 点会话即退出群聊视图（G6 面板化）：群讨论继续在 runtime 里跑，只是不显示
        if (!askInTab && deps.ui.viewOf() !== 'session') deps.ui.setPanelView('session');
        // 懒加载会话：正文还没读上来（启动只补了当前会话 + 最近若干条）。先补正文再走切换流程，
        // 界面永远看不到「空对话」；同时避免任何一次写盘把还没读完的历史当成空内容写出去。
        // 大会话也先完整重放；分页投影不作为可交互会话。
        if (target._stub) {
            const loaded = await hydrateIntent(id, seq, target);
            if (!deps.seq.isCurrent(seq) || 'stale' in loaded) return {outcome: 'stale', id};
            if ('missing' in loaded) return {outcome: 'missing', id};
            if ('failed' in loaded) return {outcome: 'hydrate', id, reason: loaded.reason};
            target = loaded.session;
        } else if (deps.pendingSwitch.get() === id) {
            deps.pendingSwitch.set('');
        }
        // 补水完成到正式选中之间，工作区同步可能跨多帧，LRU 仍须保护目标。
        deps.pendingSwitch.set(id);
        let sync: string;
        try {
            sync = await deps.workspace.syncTo(target);
        } catch (e: any) {
            if (!deps.seq.isCurrent(seq)) return {outcome: 'stale', id};
            const reason = String((e && (e.message || e)) || '未知原因');
            deps.flash('切换工作区失败：' + reason, true);
            return {outcome: 'error', id, reason};
        } finally {
            if (deps.seq.isCurrent(seq) && deps.pendingSwitch.get() === id) deps.pendingSwitch.set('');
        }
        // await 期间又触发了别的切换（连点/软切换/新建会话）：以最后那次为准，本半段作废。
        // 工作区切换是 sync 的既成副作用（openFolderWorkspace 已落地），这里按新工作区
        // 再对齐一次，避免「面板会话属于 A 仓、工具却按 B 仓解析」的错配。
        if (!deps.seq.isCurrent(seq)) {
            if (!deps.seq.disposed?.() && deps.workspace.adopt()) deps.ui.refreshUi();
            return {outcome: 'stale', id};
        }
        // await 期间目标会话可能被删除、或被磁盘重读换成了同 id 的新对象：
        // 按 id 重新解析（stale 对象会让后续 syncModel / clearUnread
        // 作用在已淘汰的副本上，并把已删 id 写进 activeSessionId）。
        const fresh = deps.sessions.list().find((s) => s.id === id);
        if (!fresh) return {outcome: 'missing', id};
        target = fresh;
        // 软切换：目标会话属于另一个工作区，新窗口会带着该会话启动，本窗口保持原状态；
        // 'reused'（复用别的窗口）已在 syncTo 里映射成 'window' 同样短路。
        if (sync === 'window') return {outcome: 'window', id, session: target};
        if (sync === 'assigned') deps.persistSessions();
        // 不变量：支线对话不在面板里显示。目标是支线时重定向为「切母会话 + 在内容区
        // 开/激活支线标签页」——六个入口（列表、投递跳转、重启恢复、工具跳转、跨工作区
        // 软切换之后、通知唤醒）全靠这一处收口；母会话已删除时清 sideOf 按普通会话继续。
        // 没有标签页出口（悬浮窗）时不重定向：否则会切回母会话，用户就再也看不到这条支线。
        const sideOfId = aiTextOf(target.sideOf).trim();
        if (target.sideChatMode === 'work' || target.sideChatMode === 'unsupported') {
            const owner = deps.sessions.byId(sideOfId);
            if (!owner && sideOfId && target.sideChatMode === 'work' && deps.sideChat.openTab) {
                const doc = deps.sideChat.openTab({sessionId:id, ownerId:sideOfId, title:target.title,
                    ownerTitle:'已删除的主会话', snapAt:Number(target.createdAt) || 0}) as {activation?:Promise<unknown>} | null;
                if (!doc) return {outcome:'missing',id};
                await doc.activation;
                if (!deps.seq.isCurrent(seq) || deps.sessions.byId(id) !== target) return {outcome:'stale',id};
                return {outcome:'side-tab',id,session:target};
            }
            if (!deps.sideChat.openTab || !owner || owner.sideOf || owner.id === id || target.sideChatMode !== 'work') {
                deps.flash('侧聊来源不可用或版本不受支持，保留原记录', true);
                return {outcome:'missing',id};
            }
            if (deps.sessions.current()?.id !== owner.id || owner._stub || deps.ui.viewOf() !== 'session') {
                const switched = await runSwitch(owner.id, origin, seq);
                if (switched.outcome !== 'local') return switched;
            }
            if (!deps.seq.isCurrent(seq) || deps.sessions.current()?.id !== owner.id ||
                deps.sessions.byId(id)?.sideOf !== owner.id) return {outcome:'stale',id};
            const doc = deps.sideChat.openTab({sessionId:id, ownerId:owner.id, title:target.title, ownerTitle:owner.title,
                snapAt:Number(target.createdAt) || Date.now()}) as {activation?:Promise<unknown>} | null;
            if (!doc) return {outcome:'missing',id};
            await doc.activation;
            if (!deps.seq.isCurrent(seq) || deps.sessions.current()?.id !== owner.id ||
                deps.sessions.byId(id)!==target || target.sideOf!==owner.id || target.sideChatMode!=='work' ||
                ('pane' in doc && !(doc.pane as HTMLElement|null)?.classList.contains('active'))) return {outcome:'stale',id};
            deps.session.clearUnread(target);
            return {outcome:'side-tab', id, session:target};
        }
        if (sideOfId && sideOfId !== id && deps.sideChat.openTab) {
            const owner = deps.sessions.byId(sideOfId);
            if (target.sideChatMode === 'ask') {
                // 已经走过补水、工作区与窗口归属检查；只打开旁问，不提交其他面板选择。
                // 母会话已删除也要保留 ask 限制，只有用户明确「转为独立会话」才解除。
                deps.sideChat.openTab({sessionId:target.id, title:target.title || '支线对话',
                    ownerTitle:owner?.title || '', snapAt:Number(target.createdAt) || Date.now()});
                return {outcome:'side-tab', id:target.id, session:target};
            }
            if (owner) {
                deps.sideChat.openTab({
                    sessionId: target.id,
                    title: target.title || '支线对话',
                    ownerTitle: owner.title || '',
                    snapAt: Number(target.createdAt) || Date.now(),
                });
                return runSwitch(owner.id, origin, seq);
            }
            target.sideOf = '';
            deps.persistSessions();
        }
        const previous = deps.sessions.current();
        // 同 id 重复切换（信箱行 / 失联返回 / 桥跳转打在当前会话上）：输入区保持现场——
        // 不保存（当前输入就是草稿真相），也不用草稿覆盖（草稿可能落后于用户正在敲的内容；
        // 历史遗留草稿还会把已发出 / 已排队的文本复活回输入框，排队消息回流实测）。
        const sameSession = !!(previous && previous.id === id);
        if (previous && !sameSession) {
            deps.drafts.save(previous.id);
            // 没发过消息的空会话：切走就删（草稿已转存到工作区槽），列表里不留占位
            deps.drafts.discardVirgin(previous);
        }
        deps.session.setActive(id, 'switch-session');
        deps.session.syncWatch(id);
        // 切会话即「我改用这个模型了」：窗口默认同步成该会话的账号+条目，新会话才继承得对
        deps.session.syncModel(target);
        deps.saveConfig();
        deps.session.clearUnread(target);
        deps.logActivity('ai.session', id, {op: 'switch', via: origin || 'user', title: target.title || ''}, {actor: 'user', source: 'user'});
        setStickBottom(true);
        deps.pendingEdit.set(null);
        // 输入框 / 附件换成目标会话自己的草稿（各会话互不夹带）；目标若是新建的空会话，
        // loadComposerDraft 会把它所属工作区暂存的草稿接过来。同 id 重复切换不动输入区。
        if (!sameSession) deps.drafts.load(id, target);
        deps.ui.renderList();
        deps.ui.syncActiveUi();
        // 真正「进入」一个会话（从别的会话切过来 / 启动参数直接落到它）：有待答的非阻塞提问就弹回接管区，
        // 点过 × 收起的也算——「稍后再答」要等用户回到这个会话时再提醒一次。同 id 重复切换
        // （信箱行 / 通知唤醒打在当前会话上）不算进入：停留期间点 × 收起后不再自己弹回。
        // 启动时默认恢复上次会话不经过这里，由 ai-session-presentation 的 onBootLoaded 另行弹回。
        if (!sameSession && deps.ui.reopenPendingAsk) deps.ui.reopenPendingAsk(target);
        // 头部弹层（智能体团队 / 后台终端）是「上个会话的」列表：切会话就收起来
        if (deps.chipsPop.kind()) deps.ui.hideChipsPop();
        setTimeout(() => deps.flushMessageQueue(id), 0);
        // 切到该会话时也冲一次通知：用户切回来往往是「看到信箱角标想读内容」，
        // 若只冲用户队列，通知会一直等到重试退避或下次发消息（子代理审查 #4）。
        setTimeout(() => {
            try { deps.flushAgentNotices(id); } catch (e) { /* 投递尽力而为，不拦切换 */ }
        }, 0);
        // 选择变化的唯一发布口是宿主的 setActiveSessionId（只在 id 真变化时发布）。
        // 这里不再二次广播：订阅者（支线标签页 / 多工作区视图）会对一次改选各收到一次。
        // 同 id 重开时宿主改走显式刷新动作，不发布选择变化。
        // 会话沙盒预取（批次 F4）：切到 noWorkspace 会话时先把 backing workspace 目录拿回来，
        // 否则第一条消息里的工具路径会撞上「沙盒还没解析完」的空根。命中缓存时是纯 Map 查表。
        deps.sessionBackingWorkspace(target);
        // 切到的会话记为「最近使用」，并把超额的冷会话回退成占位（当前会话在保护名单里）
        deps.session.touch(id);
        deps.session.scheduleEvict();
        return {outcome: 'local', id: target.id, session: target};
    }

    async function switchTo(id: string, origin?: string): Promise<AISessionSwitchResult> {
        // 一个请求一个世代；补水重试与支线重定向都复用它，不另取新号。
        // 同 id 的两次点击也会拿到不同世代，旧请求 await 回来后无权提交。
        if (deps.seq.disposed?.()) return {outcome: 'stale', id};
        const seq = deps.seq.next();
        // A → 慢 B → 点回 A：即使面板尚在 A，也必须先作废 B。不要重绘 A 或覆盖输入区。
        if (origin === 'list-click') {
            const current = deps.sessions.current();
            if (current && current.id === id && !current._stub) return {outcome: 'local', id, session: current};
        }
        return runSwitch(id, origin, seq);
    }

    return {switchTo};
}
