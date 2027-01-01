// ai-changes-ui.js：变更记录 UI（按钮徽标 / 弹层 / 轮尾文件改动汇总卡 / 审阅虚拟 diff）。
// 从 ai-panel.js 拆出（docs/unfinished-plans/structure-cleanup.md 阶段 3），函数体逐字搬移。
// 依赖（opts 常量、const Map、面板函数）均引用稳定，经 ctx 注入。
import {isSnapshot} from '../tools/isolation-provider.ts';
// 附加目录成员的限定名（api::src/x.json）：变更列表显示它，真实路径仍由 path 承载。
import {workspaceMemberLabel} from '../core/ai-workspace-paths.ts';
import {normalizeTurnReviewRef, parseTurnReviewResult, reviewSealState, type TurnReviewBridge} from './ai-turn-review.ts';
import {formatTurnReviewFile, groupConfirmedReview} from './ai-turn-review-view.ts';
import {aiFormatTime, aiTextOf} from '../core/ai-constants.ts';
import {createFileIcon} from '../../core/fileicons.ts';
import {el as domEl} from '../../core/dom.ts';
import {legacyPathKey, toPosixPath} from '../../core/path-key.ts';
import {iconSvg} from '../../core/icons.ts';
import {createButton, createMarkerButton} from '../../core/ui/public.ts';
import type {AIDomRefs} from '../panel/ai-dom-refs.ts';
import type {AIFlash, SessionLike} from '../core/ai-contract-types.ts';
import type {Backend} from '../../types/backend.d.ts';

// 审阅 diff 块归一：GitDiffFor 的输出**不能整串 trim**——git 的空上下文行是「单个空格」的行，hunk 恰好以空上下文行结尾时
// （markdown 等文档极常见），整串 trim 会把它连同换行整行吃掉，hunk 实际行数便与 @@ 头对不上（PatchParseText 报 PATCH_PARSE：
// 头部声明 -141,7 +141,7，实际数出 -6 +6）。只裁首尾的换行；空上下文行原样保留，解析端对传输吃尾空格的空行已有兜底
// （patch_parse.go 的空行按上下文补计）。
export function normalizeGitDiffBlock(diff: any) {
    return String(diff == null ? '' : diff)
        .replace(/^(?:\r?\n)+/, '')
        .replace(/(?:\r?\n)+$/, '');
}

/** 文件改动汇总卡的「审阅」虚拟文档选项（只读快照，连解锁入口都不给）。 */
type ChangesReviewOptions = {
    patchReview?: boolean;
    viewKind?: 'diff';
    readOnly?: boolean;
    readOnlyFixed?: boolean;
    /** 顶部说明：未跟踪 / 与 HEAD 一致 / 被截断的文件。 */
    reviewNotes?: string[];
};

/** `GitDiffFor` 的返回（同上：Backend 侧是 unknown）。 */
type GitDiffLike = {diff?: string};

/**
 * createAIChangesUI 的依赖。
 *
 * 值类型按**本模块内实际的 `ctx.xxx` 用法**写（deps 契约类型化 S5 收窄）。
 * 三条口径：横切概念取 S0 类型（`el` → `AIDomRefs`、`flash` → `AIFlash`、`backend` →
 * `Backend`、`currentSession` → `SessionLike`）；可缺省的能力写 `X | null`（代码里都有
 * `typeof … === 'function'` 的降级分支）；宿主内建对象（改动记录）写 `unknown`。
 */
export type AIChangesUIDeps = {
    /** Wails 绑定面（本模块只用 GitStatusFor / GitDiffFor 两个口）。 */
    backend: Backend & TurnReviewBridge;
    /** 面板当前会话（改动汇总按会话算）。 */
    currentSession: () => SessionLike | null;
    el: AIDomRefs;
    flash: AIFlash;
    /** 窗口工作区根（会话根为空时的回退）。 */
    getScopeRoot: () => string;
    /** 打开改动文件（真路径）。 */
    openPath: (path: string) => unknown;
    /** 开只读虚拟文档标签（本轮改动审阅）；未注入时降级为逐个 openPath。 */
    openVirtualDoc: ((name: string, content: string, opts?: ChangesReviewOptions) => void) | null;
    /** 面板根节点（弹层相对它定位与夹边）。 */
    panel: HTMLElement;
    /** 会话根（回滚与审阅的 diff 基准，harness 下与窗口根不同）；未注入时回退窗口根。 */
    scopeRootOf: ((session: SessionLike | null) => string) | null;
};

/** 汇总本批保留改动记录的条数与增删行数（记录数 ≠ 去重文件数，上限 AI_CHANGES_LIMIT）。 */
export function summarizeChangeRecords(changes: any): {count: number; added: number; removed: number} {
    const list = Array.isArray(changes) ? changes : [];
    let added = 0;
    let removed = 0;
    for (const item of list) {
        added += Math.max(0, Number(item && item.added) || 0);
        removed += Math.max(0, Number(item && item.removed) || 0);
    }
    return {count: list.length, added, removed};
}

/** 同一会话在多个摘要中显示时，只更新传入的入口。 */
export function paintSummaryChanges(button: HTMLElement, records: unknown) {
    const {count, added, removed} = summarizeChangeRecords(records);
    const statHost = button.querySelector('.ai-sum-changes-stat');
    if (statHost) {
        statHost.textContent = '';
        if (count > 0) {
            const addEl = document.createElement('span');
            addEl.className = 'add';
            addEl.textContent = '+' + added;
            const delEl = document.createElement('span');
            delEl.className = 'del';
            delEl.textContent = '−' + removed;
            statHost.append(addEl, delEl);
        }
    }
}

export function createAIChangesUI(ctx: AIChangesUIDeps) {
    // 文件改动汇总卡的「再显示 N 个文件」展开记忆（key = message 标识）。
    // **本模块是唯一所有者**（S0-1 从宿主闭包迁入）：全部读写都在下面的卡片渲染里，
    // 宿主原先只是把这个 Map 传进来，没有第二读者。
    const changesSummaryFold = new Map();
    const el = ctx.el;
    const panel = ctx.panel;
    const currentSession = ctx.currentSession;
    const openPath = ctx.openPath;
    const openVirtualDoc = ctx.openVirtualDoc;
    const getScopeRoot = ctx.getScopeRoot;
    // 会话根（批次 B，ai-panel 注入 sessionScopeRoot）：汇总卡列的是**这个会话**改过的文件，
    // 撤销/状态查询必须按会话根算——否则换标签后就回滚到别的仓库的同名路径上。
    const scopeRootOf = typeof ctx.scopeRootOf === 'function' ? ctx.scopeRootOf : null;
    const backend = ctx.backend;
    const flash = ctx.flash;
    function inSnapshot(session: SessionLike | null) { return isSnapshot(session?.worktree); }

    // 变更记录的显示名：附加目录成员显示限定名（api::src/x.json）；主目录与工作区外保持旧显示。
    function changeLabel(change: any, session: SessionLike | null): string {
        const abs = String((change && change.path) || '');
        if (!abs) return '';
        const root = (scopeRootOf && scopeRootOf(session)) || getScopeRoot();
        return workspaceMemberLabel(root, abs) || '';
    }

    // 改动是否落在**主目录审阅范围**内：附加目录的改动没有主目录的 Git 基线，
    // 首版不提供跨根差异审阅与撤销——不能显示成「可审阅 / 可撤销」。
    function insideReviewRoot(session: SessionLike | null, path: string): boolean {
        const root = String(((scopeRootOf && scopeRootOf(session)) || getScopeRoot() || '').replace(/\\/g, '/').replace(/[\\/]+$/, '').toLowerCase());
        const target = String(path || '').replace(/\\/g, '/').toLowerCase();
        if (!root || !target) return false;
        return target === root || target.startsWith(root + '/');
    }

    // 摘要底部内嵌列表的刷新回调（由摘要模块注册/注销；按钮本体与计数仍由本模块单一写入）。
    let changesViewListener: (() => void) | null = null;
    function setChangesViewListener(fn: (() => void) | null) {
        changesViewListener = typeof fn === 'function' ? fn : null;
    }

    function updateChangesUI() {
        if (!el.changesBtn) return;
        const session = currentSession();
        const records = session && Array.isArray(session.changes) ? session.changes : [];
        const count = records.length;
        if (el.changesCount) el.changesCount.textContent = String(count);
        // 底部入口常显：零条时禁用（不再 hidden），并清空增删汇总。
        el.changesBtn.classList.remove('hidden');
        el.changesBtn.disabled = count === 0;
        el.changesBtn.setAttribute('aria-disabled', String(count === 0));
        paintSummaryChanges(el.changesBtn, records);
        if (!count) hideChangesPopover();
        else if (el.changesPop && !el.changesPop.classList.contains('hidden')) renderChangesPopover();
        if (changesViewListener) changesViewListener();
    }

    function buildChangeRow(change: any, session: SessionLike | null, afterOpen: () => void, fileName?: string): HTMLButtonElement {
        const row = createMarkerButton({
            className: 'ai-change-row',
            accessibleName: '打开改动文件：' + String(change.relPath || change.path || ''),
        });
        row.dataset.changePath = String(change.path || '');
        const path = document.createElement('span');
        path.className = 'ai-change-path';
        path.textContent = fileName || changeLabel(change, session) || change.relPath || change.path;
        path.dataset.tip = change.path || '';
        const stat = document.createElement('span');
        stat.className = 'ai-change-stat';
        const add = document.createElement('span');
        add.className = 'add';
        add.textContent = '+' + change.added;
        const del = document.createElement('span');
        del.className = 'del';
        del.textContent = '−' + change.removed;
        if (!fileName || change.added) stat.appendChild(add);
        if (!fileName || change.removed) stat.appendChild(del);
        row.append(createFileIcon(change.relPath || change.path, 'ai-tool-fileicon'), path, stat);
        if (!fileName) row.appendChild(domEl('span', 'ai-change-time', aiFormatTime(change.time)));
        row.addEventListener('click', () => {
            afterOpen();
            try {
                openPath(change.path);
            } catch (e) {}
        });
        return row;
    }

    type ChangedFile = {path: string; relPath: string; name: string; added: number; removed: number};

    // 按真实路径合并，不用显示名做键（附加工作区可能有同名文件）。最新写入的目录排在前面。
    function groupFiles(records: any[], session: SessionLike) {
        const files = new Map<string, ChangedFile>();
        const dirs = new Map<string, {label: string; files: ChangedFile[]}>();
        const roots: ChangedFile[] = [];
        for (const change of records) {
            const key = legacyPathKey(change.path);
            let file = files.get(key);
            if (!file) {
                const label = toPosixPath(changeLabel(change, session) || change.relPath || change.path);
                const slash = label.lastIndexOf('/');
                // 附加目录根文件的限定名形如 api::file.ts，别丢掉成员前缀。
                const prefix = label.includes('::') ? label.indexOf('::') + 2 : 0;
                const dir = slash >= 0 ? label.slice(0, slash) : label.slice(0, prefix);
                const name = label.slice(slash >= 0 ? slash + 1 : prefix);
                file = {path: change.path, relPath: label, name, added: 0, removed: 0};
                files.set(key, file);
                if (dir) {
                    const dirKey = legacyPathKey(dir);
                    if (!dirs.has(dirKey)) dirs.set(dirKey, {label: dir, files: []});
                    dirs.get(dirKey)!.files.push(file);
                } else roots.push(file);
            }
            file.added += Math.max(0, Number(change.added) || 0);
            file.removed += Math.max(0, Number(change.removed) || 0);
        }
        return {dirs, roots};
    }

    /** 目录折叠只切换本组，不拆掉焦点所在的按钮。 */
    function appendDirectory(host: HTMLElement, key: string, label: string, state: Map<string, boolean>) {
        const head = createButton({label, appearance: 'plain', className: 'ai-sum-folder', tip: label});
        const body = domEl('div', 'ai-sum-folder-files');
        const arrow = domEl('span', 'ai-sum-folder-arrow');
        const folder = domEl('span', 'ai-sum-folder-icon');
        folder.innerHTML = iconSvg('folder', 14);
        head.textContent = '';
        head.append(arrow, folder, domEl('span', 'ai-change-path', label));
        const sync = () => {
            const open = state.get(key);
            head.setAttribute('aria-expanded', String(open));
            arrow.innerHTML = iconSvg(open ? 'chevron-down' : 'chevron-right', 12);
            body.classList.toggle('hidden', !open);
        };
        head.addEventListener('click', () => {
            state.set(key, !state.get(key));
            sync();
        });
        sync();
        host.append(head, body);
        return body;
    }

    /** 活动记录逐次倒序展示；提供目录状态时按文件展示，根目录文件不套空目录。 */
    function renderChangesListInto(host: HTMLElement, folders?: Map<string, boolean>, expandAll = false, session = currentSession()) {
        if (!host) return;
        host.textContent = '';
        if (!session || !Array.isArray(session.changes)) return;
        const records = session.changes.slice().reverse();
        if (!folders) {
            for (const change of records) host.appendChild(buildChangeRow(change, session, () => {}));
            return;
        }
        const {dirs, roots} = groupFiles(records, session);
        const appendFile = (parent: HTMLElement, file: ChangedFile) => {
            parent.appendChild(buildChangeRow(file, session, () => {}, file.name));
        };
        for (const key of folders.keys()) if (!dirs.has(key)) folders.delete(key);
        for (const [key, group] of dirs) {
            if (!folders.has(key)) folders.set(key, expandAll || !folders.size);
            const body = appendDirectory(host, key, group.label, folders);
            for (const file of group.files) appendFile(body, file);
        }
        for (const file of roots) appendFile(host, file);
    }

    function renderChangesPopover() {
        if (!el.changesPop) return;
        const session = currentSession();
        el.changesPop.innerHTML = '';
        if (!session || !session.changes.length) {
            el.changesPop.classList.add('hidden');
            return;
        }
        const title = document.createElement('div');
        title.className = 'ai-pop-title';
        title.textContent = '变更记录（' + session.changes.length + '）';
        el.changesPop.appendChild(title);
        const list = document.createElement('div');
        list.className = 'ai-pop-list';
        for (const change of session.changes.slice().reverse()) {
            list.appendChild(buildChangeRow(change, session, () => hideChangesPopover()));
        }
        el.changesPop.appendChild(list);
    }

    function showChangesPopover() {
        if (!el.changesPop || !el.changesBtn) return;
        renderChangesPopover();
        const session = currentSession();
        if (!session || !session.changes.length) return;
        el.changesPop.classList.remove('hidden');
        const panelRect = panel.getBoundingClientRect();
        const btnRect = el.changesBtn.getBoundingClientRect();
        const width = 260;
        let left = btnRect.right - panelRect.left - width;
        left = Math.max(8, Math.min(left, panel.clientWidth - width - 8));
        el.changesPop.style.left = left + 'px';
        el.changesPop.style.top = (btnRect.bottom - panelRect.top + 6) + 'px';
    }

    function hideChangesPopover() {
        if (el.changesPop) el.changesPop.classList.add('hidden');
    }

    // ---------- 每轮文件改动汇总卡（Qoder 风格） ----------

    const AI_CHANGES_SUMMARY_VISIBLE = 3;

    // 轮次结束（finishStream）时聚合本轮新增的 recordChange 记录，追加汇总卡消息。
    // 用「轮开始时的 changes 快照」做切分，而不是比较时间戳：审批/写入耗时长、
    // 系统时钟回拨或跨轮复用时，时间窗会把本轮记录整段过滤掉，卡片就静默消失。
    function changesSnapshot(session: any) {
        const list = Array.isArray(session && session.changes) ? session.changes : [];
        const last = list.length ? list[list.length - 1] : null;
        return {index: list.length, time: Number(last && last.time) || 0};
    }

    function appendChangesSummary(session: any, mark: any) {
        if (!session) return;
        const list = Array.isArray(session.changes) ? session.changes : [];
        const index = Math.max(0, Math.round(Number(mark && mark.index) || 0));
        const since = Number(mark && mark.time) || 0;
        // 索引可用时按位置切分（最准）；记录被上限裁剪过时退回按时间切分。
        let start = 0;
        let useIndex = false;
        if (index > 0 && index <= list.length) {
            const boundary = list[index - 1];
            // 校验边界记录没被裁剪挪位：时间对得上才认索引。
            if (!since || (boundary && Number(boundary.time) === since)) {
                start = index;
                useIndex = true;
            }
        }
        const merged = new Map();
        for (let i = start; i < list.length; i++) {
            const change = list[i];
            if (!change) continue;
            if (!useIndex && since && Number(change.time) <= since) continue;
            const relPath = aiTextOf(change.relPath) || aiTextOf(change.path);
            if (!relPath) continue;
            const prev = merged.get(relPath) || {relPath, path: aiTextOf(change.path), added: 0, removed: 0};
            prev.added += Math.max(0, Math.round(Number(change.added) || 0));
            prev.removed += Math.max(0, Math.round(Number(change.removed) || 0));
            merged.set(relPath, prev);
        }
        const files = [...merged.values()];
        const reviewTurn = normalizeTurnReviewRef(mark?.reviewTurn);
        if (!files.length && !reviewTurn) return;
        session.messages.push({
            role: 'assistant',
            kind: reviewTurn ? 'turn-review-summary' : 'changes-summary',
            content: '',
            status: 'done',
            ts: Date.now(),
            changes: reviewTurn ? {files, reviewTurn} : {files},
        });
    }

    // 只返回卡片本身：外层 .ai-msg 壳由调用方提供（轮尾 / 消息渲染各一处），
    // 避免重放时套两层 .ai-msg 导致缩进与宽度和其它消息不一致。
    function renderChangesSummaryCard(message: any, session: any) {
        const changes = (message.changes && Array.isArray(message.changes.files)) ? message.changes.files : [];
        const reviewTurn = normalizeTurnReviewRef(message.changes?.reviewTurn);
        const isTurnReview = message.kind === 'turn-review-summary';
        const card = document.createElement('div');
        card.className = 'ai-changes-card';
        const totalAdded = changes.reduce((sum: any, file: any) => sum + file.added, 0);
        const totalRemoved = changes.reduce((sum: any, file: any) => sum + file.removed, 0);
        const head = document.createElement('div');
        head.className = 'ai-changes-card-head';
        // 图标带浅灰圆角底衬（造型见 core/icons.ts 的 doc-diff）
        const icon = document.createElement('span');
        icon.className = 'ai-changes-card-icon';
        icon.innerHTML = iconSvg('doc-diff', 20);
        const heading = document.createElement('div');
        heading.className = 'ai-changes-card-heading';
        const title = document.createElement('span');
        title.className = 'ai-changes-card-title';
        title.textContent = '已编辑 ' + changes.length + ' 个文件';
        const stat = document.createElement('span');
        stat.className = 'ai-changes-card-stat';
        const add = document.createElement('span');
        add.className = 'add';
        add.textContent = '+' + totalAdded;
        const del = document.createElement('span');
        del.className = 'del';
        del.textContent = '−' + totalRemoved;
        stat.append(add, del);
        heading.append(title, stat);
        const actions = document.createElement('div');
        actions.className = 'ai-changes-card-actions';
        // 全部改动都在附加目录时：首版没有跨根差异审阅/撤销，不能显示成可审阅的按钮
        const crossRootOnly = !isTurnReview && changes.length > 0 &&
            changes.every((file: any) => !insideReviewRoot(session, file.path));
        const reviewBtn = createButton({
            variant:'primary', className:'ai-changes-card-review',
            label:isTurnReview ? '审阅本轮差异' : inSnapshot(session) ? '查看已记录的文件'
                : (crossRootOnly ? '附加目录改动 · 不在主目录审阅范围' : '查看当前 Git 差异'),
        });
        const pending = isTurnReview && reviewSealState(reviewTurn);
        if (pending) {
            reviewBtn.disabled = true;
            reviewBtn.textContent = '正在保存差异';
            void pending.then(status => {
                const available = status === 'ready' || status === 'partial';
                reviewBtn.disabled = !available;
                reviewBtn.textContent = available ? '审阅本轮差异' : unavailableReviewLabel(status);
            });
        }
        reviewBtn.addEventListener('click', event => {
            if (reviewBtn.disabled || (session?.sideChatMode === 'work' && !event.isTrusted)) return;
            if (isTurnReview) void openTrackedReview(card, session, reviewTurn, reviewBtn);
            else void reviewChangesSummary(changes, session);
        });
        actions.appendChild(reviewBtn);
        head.append(icon, heading, actions);
        card.appendChild(head);
        // 超过 3 个文件默认折叠，靠「再显示 N 个文件」展开
        // 折叠状态按会话隔离：不同会话的汇总卡可能共用同一个消息序号
        const foldKey = 'changes:' + ((session && session.id) || '') + ':' + (message._mid || message.ts || changes.length);
        const expanded = changesSummaryFold.has(foldKey) ? changesSummaryFold.get(foldKey) : false;
        const list = document.createElement('div');
        list.className = 'ai-changes-card-list';
        const visible = expanded ? changes.length : Math.min(AI_CHANGES_SUMMARY_VISIBLE, changes.length);
        for (const file of changes.slice(0, visible)) {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'ai-changes-card-row';
            const name = document.createElement('span');
            name.className = 'ai-changes-card-path';
            const fileLabel = changeLabel(file, session) || file.relPath;
            name.textContent = fileLabel;
            name.dataset.tip = fileLabel;
            const nums = document.createElement('span');
            nums.className = 'ai-changes-card-nums';
            const fAdd = document.createElement('span');
            fAdd.className = 'add';
            fAdd.textContent = '+' + file.added;
            const fDel = document.createElement('span');
            fDel.className = 'del';
            fDel.textContent = '−' + file.removed;
            nums.append(fAdd, fDel);
            row.append(createFileIcon(file.relPath, 'ai-tool-fileicon'), name, nums);
            row.addEventListener('click', () => openPath(file.path || file.relPath));
            list.appendChild(row);
        }
        card.appendChild(list);
        if (changes.length > AI_CHANGES_SUMMARY_VISIBLE) {
            const more = document.createElement('button');
            more.type = 'button';
            more.className = 'ai-changes-card-more';
            more.textContent = expanded ? '收起' : '查看全部';
            more.addEventListener('click', () => {
                const next = !expanded;
                changesSummaryFold.set(foldKey, next);
                const cardHost = card.parentNode;
                const fresh = renderChangesSummaryCard(message, session);
                if (cardHost) cardHost.replaceChild(fresh, card);
            });
            card.appendChild(more);
        }
        return card;
    }

    // 轮尾/重放共用的外壳：保证两种渲染路径的层叠与缩进完全一致。
    function changesSummaryBlock(message: any, session: any) {
        const wrap = document.createElement('div');
        wrap.className = 'ai-msg assistant';
        if (session) wrap.dataset.session = session.id;
        wrap.appendChild(renderChangesSummaryCard(message, session));
        return wrap;
    }

    // 只在点击时读取本轮记录，卡片不保存正文，也不展开第二份文件列表。
    const pendingReviews = new WeakSet<HTMLElement>();
    function unavailableReviewLabel(status?: string) {
        switch (status) {
            case 'superseded': return '已有更新的差异';
            case 'expired': return '本轮差异已过期';
            case 'cleared': return '本轮差异已清除';
            case 'quota': return '差异超出存储上限';
            case 'metadata': return '无可读差异';
            default: return '本轮差异暂不可用';
        }
    }
    async function openTrackedReview(card: HTMLElement, session: SessionLike | null, turn: string, button: HTMLButtonElement) {
        if (pendingReviews.has(card)) return;
        const side = session?.sideChatMode === 'work';
        const root = scopeRootOf?.(session) || '';
        const active = () => card.isConnected !== false && currentSession()?.id === (side ? session?.sideOf : session?.id);
        if (!turn || !session?.id || !root || !openVirtualDoc) {
            flash('本轮差异暂不可用');
            return;
        }
        pendingReviews.add(card);
        try {
            const review = parseTurnReviewResult(side ? await backend.AISideReviewRead?.(session.id, turn, root)
                : await backend.AITurnReviewRead?.(session.id, turn, root));
            if (!active()) return;
            if (!review || review.turn !== turn || !['ready', 'partial'].includes(review.status)) {
                const status = review?.turn === turn ? review.status : '';
                const label = unavailableReviewLabel(status);
                if (['expired', 'superseded', 'cleared', 'metadata', 'quota'].includes(status)) {
                    button.disabled = true;
                    button.textContent = label;
                }
                flash(label);
                return;
            }
            const {diffs, unavailable, unmerged} = groupConfirmedReview(review);
            const partial = review.status === 'partial' || unavailable > 0;
            if (!diffs.length) {
                flash(partial ? '没有可读取的本轮差异' : '本轮没有可展示的改动');
                return;
            }
            const notes: string[] = [];
            if (partial) notes.push('仅展示本轮可读取的改动。');
            if (unmerged) notes.push('同一文件的版本不连续，已按写入顺序分开展示。');
            if (diffs.some(d => d.observed)) notes.push('写入前后对比可能包含同时发生的外部修改。');
            const blocks = diffs.map(diff => formatTurnReviewFile(diff, notes)).filter(Boolean);
            const count = new Set(diffs.map(diff => diff.path)).size;
            openVirtualDoc('本轮差异 · ' + count + ' 个文件.diff', blocks.join('\n'), {
                viewKind: 'diff', patchReview: true, readOnly: true, readOnlyFixed: true, reviewNotes: notes,
            });
        } catch {
            if (active()) flash('无法打开本轮差异，请稍后重试', true);
        } finally {
            pendingReviews.delete(card);
        }
    }

    async function reviewChangesSummary(changes: any, session: SessionLike | null = currentSession()) {
        if (inSnapshot(session)) {
            // A Git HEAD diff is not a directory snapshot diff, and after
            // merging its rollback button could destroy independent edits.
            if (openVirtualDoc) {
                openVirtualDoc('目录快照 · 本轮文件.txt', changes.map((file: any) =>
                    file.relPath + '  （+' + file.added + ' −' + file.removed + '）').join('\n')
                    + '\n\n请通过 worktree_manage(action=export) 预览待合并差异。', {readOnly: true, readOnlyFixed: true});
            } else for (const file of changes) openPath(file.path || file.relPath);
            return;
        }
        if (!openVirtualDoc) {
            for (const file of changes) openPath(file.path || file.relPath);
            return;
        }
        // 审阅的 diff 基准必须与回滚同源（会话根）：harness 下窗口根与会话根不同时，
        // 用窗口根取 diff 会拿不到本会话改动的文件，审阅视图变空白。
        const root = scopeRootOf && session ? scopeRootOf(session) : (session === currentSession() ? getScopeRoot() : '');
        const limited = changes.slice(0, 20);
        const blocks: any[] = [];
        const notes: string[] = ['以下比较的是当前文件与 Git 基线，不是本轮完整变更。'];
        for (const file of limited) {
            const label = (changeLabel(file, session) || file.relPath) + '  （+' + file.added + ' −' + file.removed + '）';
            let body = '';
            if (!insideReviewRoot(session, file.path)) {
                notes.push(label + '：本次修改不在主目录审阅范围内（附加目录的改动没有主目录的 Git 基线，首版不提供跨根差异审阅与撤销）');
                continue;
            }
            try {
                const result = root && backend.GitDiffFor
                    ? (await backend.GitDiffFor(root, file.relPath)) as GitDiffLike | null
                    : null;
                if (result && result.diff && String(result.diff).trim()) body = normalizeGitDiffBlock(result.diff);
            } catch (e) {
                notes.push(label + '：获取 Git 差异失败（' + ((e as Error)?.message || e) + '）');
                continue;
            }
            if (!body) {
                notes.push(label + '：未被 Git 跟踪或内容与 HEAD 一致，没有可展示的差异');
                continue;
            }
            blocks.push(body);
        }
        if (changes.length > limited.length) {
            notes.push('文件较多，只展示前 ' + limited.length + ' 个（共 ' + changes.length + ' 个）');
        }
        openVirtualDoc('当前 Git 差异 · ' + changes.length + ' 个已记录文件.diff', blocks.join('\n'), {
            patchReview: true,
            // 审阅是已发生改动的只读快照：固定只读，连解锁入口都不给
            readOnly: true,
            readOnlyFixed: true,
            reviewNotes: notes,
        });
    }

    return {
        updateChangesUI,
        renderChangesPopover,
        renderChangesListInto,
        setChangesViewListener,
        showChangesPopover,
        hideChangesPopover,
        changesSnapshot,
        appendChangesSummary,
        renderChangesSummaryCard,
        changesSummaryBlock,
        reviewChangesSummary,
    };
}
