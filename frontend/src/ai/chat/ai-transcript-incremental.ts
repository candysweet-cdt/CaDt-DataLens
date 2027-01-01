// ai-transcript-incremental.ts：转录区轮次增量执行器（B2）。
//
// 职责边界：本模块只持有「宿主 → 已绘制轮次区间」的登记，并按计划器输出做整轮级的
// 保留 / 重建 / 追加。画什么仍由宿主注入的 renderTurn 决定；画到哪由这里的区间表决定。
//
// 硬约束（见 docs/unfinished-plans/ai-transcript-incremental-render.md §3.6）：
//   ① 全程同步：插入、索引刷新、懒建与滚动恢复在同一调用栈内完成，不引入 await / rAF /
//      微任务——宿主渲染目标的作用域一次都不能被别的会话事件打断（M2）。
//   ② 登记键是宿主导致的消息对象 / 节点数组，不缓存 session.messages 数组引用（D1）。
//   ③ 思考卡快照沿用整宿主实现，但恢复发生在同一同步块内，保留节点写回的是它们自己的
//      当前值，等价于不恢复（D4）。
//   ④ 任何无法判定的变化都返回 false，由调用方走全量；false 路径一定先清登记（D6/E9）。
import {readCompactPause} from './ai-compact-pause.ts';
import {snapshotThinkScrolls, restoreThinkScrolls} from './ai-think-scroll.ts';
import {
    describeTurn,
    planTranscriptTurns,
    turnFlagsSig,
    type TranscriptTurnDesc,
} from './ai-transcript-reconcile.ts';

type SessionLike = any;
type HostLike = any;

export type TranscriptIncrementalDeps = {
    /** 整轮绘制（ai-transcript-blocks 的成品，经宿主注入）。 */
    renderTurn: (group: unknown, session: SessionLike, isLast: boolean, parent: HostLike, options?: unknown) => void;
    streamOf: (sessionId: string) => any;
    settings: () => {aiShowThinking?: boolean; aiAlwaysCollapse?: boolean; aiToolChainStyle?: string};
    sidecarStateOf: (sessionId: string) => {messages?: unknown[]; error?: string} | null;
    lastAssistantIndex: (session: SessionLike) => number;
    /** 操作栏全量重刷（busy / 末条助手 / 归档只读态变化时）。 */
    refreshActions: (host: HostLike, session: SessionLike, liveNodes: HostLike[]) => void;
    /** 测试接缝：默认用 document.createDocumentFragment。 */
    createFragment?: () => any;
    /** 测试接缝：步骤链容器（.ai-chain）的创建，默认用 document.createElement。 */
    createChain?: () => HostLike;
};

export type TranscriptIncrementalContext = {start: number; end?: number};

type TurnRecord = {desc: TranscriptTurnDesc; nodes: HostLike[]};

type HostState = {
    sessionId: string;
    start: number;
    actionSig: string;
    historical: boolean;
    turns: TurnRecord[];
};

export type TranscriptIncremental = {
    visibleTurns: (host: HTMLElement, bufferScreens?: number) => {start: number; end: number; anchor: HTMLElement; top: number} | null;
    archiveSignature: (session: SessionLike) => string;
    shellSignature: (session: SessionLike, start: number) => string;
    tryApply: (host: HostLike, session: SessionLike, groups: unknown[], ctx: TranscriptIncrementalContext) => boolean;
    register: (
        host: HostLike,
        session: SessionLike,
        groups: unknown[],
        ctx: TranscriptIncrementalContext,
        nodesByIndex: HostLike[][],
    ) => void;
    /** 上滑加载更早：把刚前插的历史轮并进已有登记（失败时调用方应 forget）。 */
    prepend: (
        host: HostLike,
        session: SessionLike,
        groups: unknown[],
        nodesByIndex: HostLike[][],
        nextStart: number,
    ) => boolean;
    forget: (host: HostLike | null | undefined) => void;
    /** 已登记轮次的首 / 末顶层节点（外壳增量据此摆放前后缀，B5）。 */
    firstNode: (host: HostLike) => HostLike | null;
    lastNode: (host: HostLike) => HostLike | null;
    /** 工具卡追加：挂进所属活跃轮的区间内，返回 true 表示已接管落点。 */
    placeToolCard: (host: HostLike, session: SessionLike, wrap: HostLike, messageIndex: number) => boolean;
};

/**
 * 工具轮续轮：上一句 assistant 的卡片若还停在「最终回答」形态（不在任何 .ai-process 里，
 * 即流式期间画在折叠体外下方的 `已深度思考 · N 字` 那张），说明末轮 DOM 还是流式那一版。
 * 此时把新工具卡直接 append 进折叠体链尾，会排到该回复的思考条前面——看起来「终端在前、
 * 思考在后」（顺序倒挂）。返回 true 时调用方应整轮重绘，让 renderTurn 把这条 assistant 归回过程项。
 */
export function shouldRebuildBeforeToolCard(host: HostLike, prevIndex: number, prevMessage: any): boolean {
    if (!prevMessage || prevMessage.role !== 'assistant' || Number(prevIndex) < 0) return false;
    if (!host || typeof host.querySelector !== 'function') return false;
    const wrap = host.querySelector('.ai-msg.assistant[data-ai-idx="' + Number(prevIndex) + '"]');
    if (!wrap || typeof wrap.closest !== 'function') return false;
    return !wrap.closest('.ai-process');
}

/** 轮次后缀外壳（全量渲染里排在所有轮次之后的节点）：增量追加要插在它之前。 */function findSuffix(host: HostLike): HostLike | null {
    if (!host || typeof host.querySelector !== 'function') return null;
    if (host.lastElementChild !== undefined) {
        const tail = host.lastElementChild;
        return tail?.matches('.ai-interrupt-bar, .ai-streaming-bar') ? tail : null;
    }
    return host.querySelector('.ai-interrupt-bar') || host.querySelector('.ai-streaming-bar');
}

function sessionIdOf(session: SessionLike): string {
    return String((session && session.id) || '');
}

// 登记里每一轮含用户消息及全部过程项。只允许沿完整轮次前移，剩余区间还要通过对象身份校验。
function prefixTurnCount(state: HostState, start: number): number {
    let offset = state.start;
    let count = 0;
    while (offset < start && count < state.turns.length) {
        offset += state.turns[count++].desc.messages.length;
    }
    return offset === start ? count : -1;
}

export function createTranscriptIncremental(deps: TranscriptIncrementalDeps): TranscriptIncremental {
    const states = new WeakMap<object, HostState>();
    const newFragment = () => (deps.createFragment ? deps.createFragment() : document.createDocumentFragment());

    function flagsOf(live: any, isLast: boolean): string {
        const running = !!(live && isLast);
        const settings = deps.settings() || {};
        return turnFlagsSig({
            running,
            liveStartedAt: running ? Number(live.startedAt) || 0 : 0,
            showThinking: settings.aiShowThinking !== false,
            alwaysCollapse: settings.aiAlwaysCollapse === true,
        });
    }

    function describeGroups(groups: unknown[], session: SessionLike, historical: boolean): TranscriptTurnDesc[] {
        const live = deps.streamOf(sessionIdOf(session));
        return groups.map((group: any, index: number) =>
            describeTurn(group, flagsOf(live, !historical && index === groups.length - 1)));
    }

    // 两段静态归档不使用 live 数量、流式状态或当前窗口起点作为可见内容的版本。
    const archiveArrays = new WeakMap<object, number>();
    let archiveSerial = 0;
    function versionOf(items: unknown): string {
        if (!Array.isArray(items) || !items.length) return '';
        let identity = archiveArrays.get(items);
        if (!identity) {
            identity = ++archiveSerial;
            archiveArrays.set(items, identity);
        }
        return identity + ':' + items.length;
    }
    function archiveSignature(session: SessionLike): string {
        const state = deps.sidecarStateOf(sessionIdOf(session));
        const settings = deps.settings() || {};
        return JSON.stringify([
            sessionIdOf(session), versionOf(session.archived), versionOf(state?.messages),
            state?.error || '', session._archiveSidecarTotal ?? 0,
            session.summary || null, session.storageArchive || null,
            settings.aiShowThinking !== false, settings.aiAlwaysCollapse === true, settings.aiToolChainStyle || '',
        ]);
    }
    function shellSignature(session: SessionLike, start: number): string {
        const live = deps.streamOf(sessionIdOf(session));
        const liveSig = live ? [
            Number(live.startedAt) || 0,
            live.roundId || '',
            live.retryNote ? 'r:' + String(live.retryNote.roundId || '') : '',
            live.queueNote ? 'q:' + String(live.queueNote.roundId || '') : '',
        ].join('|') : '';
        // 只读不写：turnInFlight 的清除是 appendInterruptedTurnNotice 的副作用，签名不许触发它。
        const notice = !live && session && (session.turnInFlight || session._interruptNotice) ? 1 : 0;
        const paused = !live && session && readCompactPause(session) ? 1 : 0;
        return [Number(start) || 0, liveSig, notice, paused].join('#');
    }

    /** 操作栏敏感状态：忙闲 / 末条助手 / 归档只读。变化时只重刷操作行，不重建轮次。 */
    function actionSignature(session: SessionLike): string {
        return [
            deps.streamOf(sessionIdOf(session)) ? 1 : 0,
            Number(deps.lastAssistantIndex(session)) || 0,
            session && session.archivedAt ? 1 : 0,
        ].join(':');
    }

    function forget(host: HostLike | null | undefined): void {
        if (host && typeof host === 'object') states.delete(host);
    }

    function register(
        host: HostLike,
        session: SessionLike,
        groups: unknown[],
        ctx: TranscriptIncrementalContext,
        nodesByIndex: HostLike[][],
    ): void {
        const descs = describeGroups(groups, session, ctx.end != null);
        states.set(host, {
            sessionId: sessionIdOf(session),
            start: Number(ctx && ctx.start) || 0,
            actionSig: actionSignature(session),
            historical: ctx.end != null,
            turns: descs.map((desc, index) => ({desc, nodes: (nodesByIndex && nodesByIndex[index]) || []})),
        });
    }

    /**
     * 上滑加载更早：历史轮是前插的，窗口起点与外壳签名都会变；把新轮并进登记并更新
     * 起点，下一次重绘就能直接复用（否则会因 start 不符退回全量）。
     * 历史轮永远不是最后一段，流式标记一律取 false。
     */
    function prepend(
        host: HostLike,
        session: SessionLike,
        groups: unknown[],
        nodesByIndex: HostLike[][],
        nextStart: number,
    ): boolean {
        const state = states.get(host);
        if (!state || state.sessionId !== sessionIdOf(session)) return false;
        const live = deps.streamOf(sessionIdOf(session));
        const records: TurnRecord[] = groups.map((group: any, index: number) => ({
            desc: describeTurn(group, flagsOf(live, false)),
            nodes: (nodesByIndex && nodesByIndex[index]) || [],
        }));
        // 全量顺序里的最后一段仍是原来的末轮：只有它保留 running 标记。
        state.turns = records.concat(state.turns);
        state.start = Number(nextStart) || 0;
        return true;
    }

    function tryApply(
        host: HostLike,
        session: SessionLike,
        groups: unknown[],
        ctx: TranscriptIncrementalContext,
    ): boolean {
        const state = states.get(host);
        const sid = sessionIdOf(session);
        const start = Number(ctx && ctx.start) || 0;
        // 外壳（归档卡 / 加载更早入口 / 横幅 / 状态条）由视图单独增删。
        if (!state || state.sessionId !== sid) {
            forget(host);
            return false;
        }
        const historical = ctx.end != null;
        const nextDescs = describeGroups(groups, session, historical);
        // 仅在完整轮次对齐且身份匹配时复用交集。向前翻可同时前插和移除尾部。
        const drop = start < state.start ? 0 : prefixTurnCount(state, start);
        let prefix = 0, offset = start;
        while (offset < state.start && prefix < nextDescs.length) {
            offset += nextDescs[prefix++].messages.length;
        }
        if (drop < 0 || drop === state.turns.length || (prefix && offset !== state.start)) {
            forget(host);
            return false;
        }
        const remaining = nextDescs.slice(prefix);
        const retained = state.turns.slice(drop, historical ? drop + remaining.length : undefined);
        const plan = planTranscriptTurns(retained.map((turn) => turn.desc), remaining);
        if (plan.full) {
            forget(host);
            return false;
        }
        // 登记必须是「节点仍在宿主里、且同轮节点连续」——宿主被外部清空 / 接管时
        // 光比较消息描述看不出问题，继续操作会在错误位置插入（§7 / E6）。
        for (const turn of state.turns) {
            for (let i = 0; i < turn.nodes.length; i++) {
                const node = turn.nodes[i];
                if (!node || node.parentNode !== host) {
                    forget(host);
                    return false;
                }
                if (i + 1 < turn.nodes.length && turn.nodes[i].nextSibling !== turn.nodes[i + 1]) {
                    forget(host);
                    return false;
                }
            }
        }
        // 快照只拍将要替换的活动轮次；不进入不变的历史区。
        try {
            for (let i = 0; i < drop; i++) {
                for (const node of state.turns[i].nodes) host.removeChild(node);
            }
            for (const turn of state.turns.slice(drop + retained.length)) {
                for (const node of turn.nodes) host.removeChild(node);
            }
            state.turns = retained;
            state.start = start;
            state.historical = historical;
            for (let i = 0; i < plan.ops.length; i++) {
                const op = plan.ops[i];
                if (op.mode === 'keep') {
                    state.turns[i].desc = remaining[i];
                    continue;
                }
                const fragment = newFragment();
                // foldScope / scrollHost：节点先进 fragment，折叠头与滚动补偿必须指向真实宿主（M1）。
                deps.renderTurn(groups[i + prefix], session, !historical && i === remaining.length - 1, fragment, {foldScope: host, scrollHost: host});
                const nodes: HostLike[] = Array.from(fragment.childNodes || []);
                if (op.mode === 'rebuild') {
                    const record = state.turns[i];
                    const lastNode = record.nodes.length ? record.nodes[record.nodes.length - 1] : null;
                    const insertRef = lastNode && lastNode.nextSibling ? lastNode.nextSibling : null;
                    const snaps = record.nodes.map(node => snapshotThinkScrolls(node));
                    for (const node of record.nodes) {
                        if (node && node.parentNode) node.parentNode.removeChild(node);
                    }
                    host.insertBefore(fragment, insertRef || findSuffix(host));
                    for (const node of nodes) for (const snap of snaps) restoreThinkScrolls(node, snap);
                    state.turns[i] = {desc: remaining[i], nodes};
                } else {
                    const tail = lastNode(host);
                    host.insertBefore(fragment, tail?.nextSibling || findSuffix(host));
                    state.turns.push({desc: remaining[i], nodes});
                }
            }
            if (prefix) {
                const fragment = newFragment();
                const records = nextDescs.slice(0, prefix).map((desc, i) => {
                    const part = newFragment();
                    deps.renderTurn(groups[i], session, false, part, {foldScope: host, scrollHost: host});
                    const nodes = Array.from(part.childNodes);
                    for (const node of nodes) fragment.appendChild(node);
                    return {desc, nodes};
                });
                host.insertBefore(fragment, firstNode(host) || findSuffix(host));
                state.turns = records.concat(state.turns);
            }
        } catch (err) {
            // 半更新不可作为下一次比较的基线：清登记后交全量重建（E7），异常必须可见。
            forget(host);
            console.warn('转录增量重建失败，回退全量重建：', err);
            return false;
        }
        // 保留的节点原地保留其滚动，无须重扫宿主。
        const nextAction = actionSignature(session);
        if (nextAction !== state.actionSig) {
            state.actionSig = nextAction;
            deps.refreshActions(host, session, state.turns.flatMap(turn => turn.nodes));
        }
        return true;
    }

    // 保留范围按实际高度向两侧扩展，但补偿位置的锚点必须仍是屏内第一个可见节点。
    function visibleTurns(host: HTMLElement, bufferScreens = 0) {
        const state = states.get(host);
        if (!state) return null;
        const box = host.getBoundingClientRect();
        const buffer = host.clientHeight * bufferScreens;
        let pos = state.start;
        let first: number | undefined;
        let hit: {start: number; end: number; anchor: HTMLElement; top: number} | null = null;
        for (const turn of state.turns) {
            const end = pos + turn.desc.messages.length;
            for (const node of turn.nodes) {
                if (node.parentNode !== host || !node.getBoundingClientRect) continue;
                const rect = node.getBoundingClientRect();
                if (rect.bottom <= box.top - buffer || rect.height <= 0) continue;
                if (rect.top >= box.bottom + buffer) return hit;
                first ??= pos;
                if (!hit && rect.bottom > box.top && rect.top < box.bottom) {
                    hit = {start: first, end, anchor: node, top: rect.top};
                }
                if (hit) hit.end = end;
            }
            pos = end;
        }
        return hit;
    }

    /** 已登记轮次的首 / 末顶层节点：外壳增量据此把归档卡 / 加载更早入口摆到轮次之前。 */
    function firstNode(host: HostLike): HostLike | null {
        const state = states.get(host);
        if (!state || !state.turns.length) return null;
        const first = state.turns[0];
        return first.nodes.length ? first.nodes[0] : null;
    }

    function lastNode(host: HostLike): HostLike | null {
        const state = states.get(host);
        if (!state || !state.turns.length) return null;
        const last = state.turns[state.turns.length - 1];
        return last.nodes.length ? last.nodes[last.nodes.length - 1] : null;
    }

    /** 活跃轮里最后一个过程折叠体（工具卡在整轮渲染中属于这里）。 */
    function lastProcessBody(record: TurnRecord): HostLike | null {
        let body: HostLike | null = null;
        for (const node of record.nodes) {
            if (!node || node.nodeType !== 1 || typeof node.querySelectorAll !== 'function') continue;
            for (const found of node.querySelectorAll('.ai-process-body')) body = found;
        }
        return body;
    }

    /** 过程体末尾的步骤链（.ai-chain）：连续工具卡归它，新卡只能挂进链条，不能散在 body 上。
     *  引用块样式下链包在独立步骤块 .ai-step-block 里（块 = 摘要头 + 块体 + 链）。 */
    function lastChainOf(body: HostLike): HostLike | null {
        const kids = body && body.childNodes;
        if (!kids || !kids.length) return null;
        for (let i = kids.length - 1; i >= 0; i--) {
            const node = kids[i];
            if (!node || node.nodeType !== 1) continue;
            const cls = ' ' + String(node.className || '') + ' ';
            if (cls.includes(' ai-chain ')) return node;
            if (cls.includes(' ai-step-block ')) {
                const found = typeof node.querySelector === 'function'
                    ? node.querySelector('.ai-step-block-body > .ai-chain')
                    : null;
                return found || null;
            }
            return null;
        }
        return null;
    }

    /** 工具卡追加进引用块后通知组体贴底跟随 / 重算高度遮罩（监听挂在 .ai-step-block-body 上）。 */
    function notifyStepBlockScroll(node: HostLike): void {
        let current: HostLike | null = node;
        for (let depth = 0; depth < 6 && current; depth++) {
            const cls = ' ' + String(current.className || '') + ' ';
            if (cls.includes(' ai-step-block-body ')) {
                if (typeof current.dispatchEvent === 'function' && typeof Event === 'function') {
                    current.dispatchEvent(new Event('ai-step-block-grow'));
                }
                return;
            }
            current = (current.parentNode as HostLike) || null;
        }
    }

    function placeToolCard(host: HostLike, session: SessionLike, wrap: HostLike, messageIndex: number): boolean {
        const state = states.get(host);
        if (!state || state.sessionId !== sessionIdOf(session) || !state.turns.length) return false;
        // 浏览历史时，工具仍写入真实消息数组，等尾页进入窗口才渲染，不能挂到历史轮。
        if (state.historical) return true;
        const messages = Array.isArray(session && session.messages) ? session.messages : [];
        // 只接管「最新一条」工具消息：迟到的 append 若属于更早的轮次，挂进末轮就是错位。
        if (Number(messageIndex) !== messages.length - 1) return false;
        const last = state.turns[state.turns.length - 1];
        const body = lastProcessBody(last);
        if (body) {
            const chain = lastChainOf(body);
            if (chain) {
                chain.appendChild(wrap);
                notifyStepBlockScroll(chain);
            } else {
                // 末尾是中间回复 / 提问卡：另起一条步骤链，与整轮渲染（ensureBody）的分组口径一致。
                // 直接 append 到 body 会造出「链外孤卡」，下次重绘又被收进链里——位置会跳一下。
                const created = deps.createChain ? deps.createChain() : document.createElement('div');
                created.className = 'ai-chain';
                created.appendChild(wrap);
                body.appendChild(created);
            }
            return true;
        }
        // 折叠体没预建（非流式轮少见）：落回顶层并清登记，下一次重绘走全量。
        // 不把卡塞进区间节点表——那会破坏「同轮节点连续」的登记不变量。
        host.insertBefore(wrap, findSuffix(host));
        forget(host);
        return true;
    }

    return {visibleTurns, archiveSignature, shellSignature, tryApply, register, prepend, forget, firstNode, lastNode, placeToolCard};
}
