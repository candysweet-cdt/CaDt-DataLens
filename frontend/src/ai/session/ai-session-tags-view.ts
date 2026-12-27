// ai-session-tags-view.ts：会话自定义标签的 DOM / 浮层 / 管理弹窗 / 聚合分区视图。
//
// 与 ai-session-tags.ts（纯函数、零 DOM）分工：本文件只做视图与交互编排，状态全在
// createSessionTagsView 闭包内（不写模块级单例）。落盘只改会话 meta.tags（同 pinned/group
// 策略，不动正文 JSONL），颜色偏好写 kv-store 独立键 SESSION_TAG_COLORS_KEY。
//
// 弹层纪律：编辑浮层经 core/ui/public.ts 的 attachDismissibleLayer 注册进 overlay-stack（Esc 栈序
// 与外点关闭都归栈，不自挂全局 Esc / 不挂 document pointerdown），定位按锚点 rect 算 fixed 坐标；
// 管理弹窗与确认框走 openModal。表单控件一律经 public.ts 的 createInput / Button / IconButton /
// createMarkerButton 工厂，不创建原生 button / input 裸标签（满足 ui-scan 与 form-controls 护栏）。

import {el} from '../../core/dom.ts';
import {iconSvg} from '../../core/icons.ts';
import {kvGetJson, kvSetJson} from '../../core/kv-store.ts';
import {SESSION_TAG_COLORS_KEY} from '../../core/storage-keys.ts';
import {
    Button, IconButton, createInput, createMarkerButton, attachDismissibleLayer, openModal,
    type ModalInstance,
} from '../../core/ui/public.ts';
import {
    SESSION_TAG_MAX_LEN, SESSION_TAGS_MAX_COUNT, SESSION_TAG_PALETTE_SIZE,
    collectUsedTags, filterTaggedSessions, hasTaggedSessions, normalizeSessionTags, normalizeTagColorMap,
    pruneTagFilterSelection, removeTagColorEntry, removeTagEverywhere, renameTagColorEntry, renameTagEverywhere,
    resolveTagColorIndex, tagKey, validateSessionTagInput, withTagColor,
    type TagBadgeLayout, type TagColorMap, type TagFilterMode,
} from './ai-session-tags.ts';
import {
    AI_SESSION_GROUP_PAGE, TAGS_PAGE_KEY, structureKeyOf, tagSectionStructureNodes,
} from './session-list-structure.ts';

type TagSession = {
    id: string;
    title?: string;
    tags?: string[];
    group?: string;
    archivedAt?: number | null;
    mode?: string;
};

export type SessionTagsViewDeps = {
    /** 全部会话（活引用 getter，含归档）。 */
    sessions: () => any[];
    current: () => any;
    wsPathOf: (session: any) => string;
    wsNameOf: (path: unknown) => string;
    persistAll: () => void;
    redrawList: () => void;
    flash: (message: string, isError?: boolean) => void;
    listEl: () => HTMLElement | null;
};

type HostHooks = {
    logEvent?: (channel: string, id: string, detail: Record<string, unknown>, meta: Record<string, unknown>) => void;
    confirm?: (message: string, onOk: () => void, okLabel?: string, opts?: unknown, tone?: string) => void;
};

export type TagSectionQuery = {
    folded: boolean;
    matchesSearch: (session: TagSession) => boolean;
    activityOf: (session: TagSession) => number;
    planTokenOf: (session: TagSession) => string;
};

/** 标签色板类名（CSS 中定义 .ai-tag-c0..c7 的 --tag-color）。 */
function colorClassOf(colorIndex: number): string {
    return 'ai-tag-c' + Math.max(0, Math.min(SESSION_TAG_PALETTE_SIZE - 1, colorIndex));
}

function setColorClass(node: HTMLElement, colorIndex: number): void {
    const target = colorClassOf(colorIndex);
    if (node.classList.contains(target)) return;
    for (let i = 0; i < SESSION_TAG_PALETTE_SIZE; i++) node.classList.remove('ai-tag-c' + i);
    node.classList.add(target);
}

function makeDot(): HTMLElement {
    const dot = el('span', 'ai-tag-dot');
    dot.setAttribute('aria-hidden', 'true');
    return dot;
}

/**
 * 条目上的 badge 片段（供 renderItem 调用）。layout='none' 返回 null（不生成任何节点）。
 * 徽章是 button（点击筛选走列表容器事件委托，读 data-tag，不闭包捕获 session 实例）。
 */
export function buildSessionTagBadges(
    layout: TagBadgeLayout,
    tags: readonly string[],
    opts: {colorIndexOf: (tag: string) => number; clickable: boolean; selectedOf?: (tag: string) => boolean},
): HTMLElement | null {
    if (layout === 'none' || !tags.length) return null;
    const wrap = el(layout === 'inline' ? 'span' : 'div', 'ai-session-tag-badges ' + layout);
    const max = layout === 'inline' ? 2 : 3;
    const shown = tags.slice(0, max);
    for (const tag of shown) {
        const btn = Button({label: tag, appearance: 'plain', className: 'ai-session-tag-badge ' + colorClassOf(opts.colorIndexOf(tag))});
        btn.dataset.tag = tag;
        const selected = !!opts.selectedOf?.(tag);
        if (selected) btn.classList.add('is-filtered');
        btn.setAttribute('aria-pressed', String(selected));
        const label = tag + (opts.clickable ? '（点击筛选标签）' : '');
        btn.dataset.tip = label;
        btn.setAttribute('aria-label', label);
        btn.replaceChildren(makeDot(), el('span', 'ai-tag-label', tag));
        wrap.appendChild(btn);
    }
    if (tags.length > max) {
        const more = el('span', 'ai-session-tag-more', '+' + (tags.length - max));
        const rest = tags.slice(max).join('、');
        more.dataset.tip = '其余标签：' + rest;
        more.title = '其余标签：' + rest;
        wrap.appendChild(more);
    }
    return wrap;
}

export function createSessionTagsView(deps: SessionTagsViewDeps) {
    let colors: TagColorMap = normalizeTagColorMap(kvGetJson(SESSION_TAG_COLORS_KEY, {}));
    let selectedTags: string[] = [];
    let filterMode: TagFilterMode = 'any';
    let tagVisibleLimit = AI_SESSION_GROUP_PAGE;
    let hooks: HostHooks = {};
    let storageBound = false;

    // 编辑浮层状态
    let editorEl: HTMLElement | null = null;
    let editorAbort: AbortController | null = null;
    let editorSessionId = '';
    let editorNewColor: number | null = null;
    let editorRefresh: (() => void) | null = null;
    let scrollCleanup: (() => void) | null = null;

    // 标签管理弹窗
    let managerModal: ModalInstance | null = null;

    function colorIndexOf(tag: string): number {
        return resolveTagColorIndex(tag, colors);
    }

    function saveColors(): void {
        kvSetJson(SESSION_TAG_COLORS_KEY, colors);
    }

    function logSessionOp(session: TagSession, detail: Record<string, unknown>): void {
        hooks.logEvent?.('ai.session', session.id, detail, {actor: 'user', source: 'user'});
    }

    /** 分区数据源：未归档、非聊天且归一后带有效标签的会话（与「工作区」段会话口径一致）。 */
    function activePool(): TagSession[] {
        return deps.sessions().filter((s) => !!s && !s.archivedAt && s.mode !== 'chat' &&
            normalizeSessionTags(s.tags).length > 0);
    }

    function originOf(session: TagSession): string {
        const path = deps.wsPathOf(session) || '';
        const wsName = path ? (deps.wsNameOf(path) || '工作区') : '未关联工作区';
        const group = String(session.group || '').trim();
        return group ? wsName + ' · ' + group : wsName;
    }

    function syncFilterState(pool: TagSession[]): void {
        const usedNames = collectUsedTags(pool, {includeArchived: false}).map((u) => u.name);
        const next = pruneTagFilterSelection(selectedTags, usedNames, pool.length > 0);
        if (next.length !== selectedTags.length || next.some((t, i) => t !== selectedTags[i])) {
            selectedTags = next;
        }
    }

    function currentRows(query: Pick<TagSectionQuery, 'matchesSearch' | 'activityOf'>, pool: TagSession[]): TagSession[] {
        return filterTaggedSessions(pool, selectedTags, filterMode, {
            includeArchived: false,
            extraFilter: query.matchesSearch,
            activityOf: query.activityOf,
        });
    }

    // ---------- 编辑浮层 ----------

    function closeEditor(): void {
        scrollCleanup?.();
        scrollCleanup = null;
        const abort = editorAbort;
        editorAbort = null;
        abort?.abort();
        if (editorEl && editorEl.parentNode) editorEl.parentNode.removeChild(editorEl);
        editorEl = null;
        editorRefresh = null;
        editorSessionId = '';
    }

    /**
     * 重绘后列表行可能已重建：先在主列表查，再在 document 全查（聊天段在独立容器
     * chatSectionHost），最后回落到调用方传入且仍连接的触发锚点——避免右键菜单 / 折叠分组 /
     * 分页外行的浮层因「只认主列表」而秒关。
     */
    function resolveEditorAnchor(fallback?: HTMLElement | null): HTMLElement | null {
        if (!editorSessionId) return fallback && fallback.isConnected !== false ? fallback : null;
        const pick = (root: ParentNode | null): HTMLElement | null => {
            if (!root || typeof root.querySelectorAll !== 'function') return null;
            const hit = Array.from(root.querySelectorAll<HTMLElement>('.ai-session-item[data-ai-session-id]'))
                .find((node) => node.dataset.aiSessionId === editorSessionId);
            return hit ? (hit.querySelector<HTMLElement>('.ai-session-title') || hit) : null;
        };
        return pick(deps.listEl()) || (typeof document !== 'undefined' ? pick(document) : null)
            || (fallback && fallback.isConnected !== false ? fallback : null);
    }

    function repositionEditor(fallbackAnchor?: HTMLElement | null): void {
        if (!editorEl) return;
        const anchor = resolveEditorAnchor(fallbackAnchor);
        const pw = editorEl.offsetWidth || 288, ph = editorEl.offsetHeight || 360;
        const vw = window.innerWidth || 1024, vh = window.innerHeight || 768;
        if (!anchor) {
            // 锚点已从所有列表消失（会话被删等）：保持浮层在当前位置但不越界，交给用户或外点关闭
            const left = Math.max(8, Math.min(parseFloat(editorEl.style.left) || 8, Math.max(8, vw - pw - 8)));
            const top = Math.max(8, Math.min(parseFloat(editorEl.style.top) || 8, Math.max(8, vh - ph - 8)));
            editorEl.style.left = Math.round(left) + 'px';
            editorEl.style.top = Math.round(top) + 'px';
            return;
        }
        const rect = typeof anchor.getBoundingClientRect === 'function' ? anchor.getBoundingClientRect() : null;
        // 锚点已完全滚出视口（滚动列表 / 切段）时关闭浮层，不让它钉在视口边缘指着一个看不见的行
        if (rect && (rect.width || rect.height) && (rect.bottom < 0 || rect.top > vh)) {
            closeEditor();
            return;
        }
        let left = rect ? rect.left : 120, top = rect ? rect.bottom + 6 : 120;
        if (rect && top + ph > vh - 8) top = rect.top - ph - 6;
        if (left + pw > vw - 8) left = Math.max(8, vw - pw - 8);
        if (top < 8) top = 8;
        editorEl.style.left = Math.round(left) + 'px';
        editorEl.style.top = Math.round(top) + 'px';
    }

    function setTagListOnSession(session: TagSession, nextTags: string[], opDetail: Record<string, unknown>): void {
        const next = normalizeSessionTags(nextTags);
        session.tags = next;
        logSessionOp(session, {op: 'set-tags', ...opDetail, tags: next.slice(), title: session.title || ''});
        deps.persistAll();
        deps.redrawList();
    }

    function openEditor(sessionInput: TagSession | null, anchor?: HTMLElement | null): void {
        const session = (sessionInput && sessionInput.id ? sessionInput : deps.current());
        if (!session || !session.id || typeof document === 'undefined') return;
        const sessionId = session.id;
        // 占位会话被读盘替换成新对象时，按 id 现查活实例，避免写进已废弃的旧对象而丢标签
        const liveSession = (): TagSession => deps.sessions().find((s) => s && s.id === sessionId) || session;
        closeEditor();
        editorSessionId = sessionId;
        editorNewColor = null;
        let suggestOpen = false;
        let suggestIndex = -1;
        let suggestMatches: string[] = [];

        const pop = el('div', 'ai-tag-pop');
        pop.setAttribute('aria-label', '编辑标签');

        const headRow = el('div', 'ai-tag-pop-head');
        const titleEl = el('span', 'ai-tag-pop-title', '编辑标签');
        const closeBtn = IconButton({
            icon: 'close', accessibleName: '关闭标签编辑', tip: '关闭', appearance: 'plain',
            className: 'ai-tag-pop-close', onClick: () => closeEditor(),
        });
        headRow.append(titleEl, closeBtn);

        const subEl = el('div', 'ai-tag-pop-sub', String(session.title || '').trim() || '新会话');
        subEl.title = String(session.title || '').trim() || '新会话';

        const countEl = el('div', 'ai-tag-pop-count');
        const chipsWrap = el('div', 'ai-tag-selected-chips');

        const inputWrap = el('div', 'ai-tag-input-wrap');
        const {element: inputEl, control: input} = createInput({
            className: 'dlg-input ai-tag-input',
            placeholder: '输入标签名（可加 #），回车添加',
            attrs: {'aria-label': '输入标签名', 'data-esc-local': '1', autocomplete: 'off'},
        });
        inputWrap.appendChild(inputEl);
        const suggestBox = el('div', 'ai-tag-suggest');
        suggestBox.hidden = true;
        inputWrap.appendChild(suggestBox);

        const hintEl = el('div', 'ai-tag-hint', '回车添加；已有标签直接复用原颜色');
        hintEl.setAttribute('role', 'status');

        const colorRow = el('div', 'ai-tag-newcolor-row');
        colorRow.appendChild(el('span', 'ai-tag-section-label', '新标签色'));
        const colorSwatches = el('div', 'ai-tag-swatches');
        const renderSwatches = () => {
            colorSwatches.replaceChildren();
            for (let i = 0; i < SESSION_TAG_PALETTE_SIZE; i++) {
                const swatch = createMarkerButton({
                    className: 'ai-tag-swatch ' + colorClassOf(i),
                    accessibleName: '新标签颜色 ' + (i + 1),
                    tip: '新标签颜色 ' + (i + 1),
                    onClick: () => { editorNewColor = i; renderSwatches(); },
                });
                if (editorNewColor === i) {
                    swatch.classList.add('selected');
                    swatch.setAttribute('aria-pressed', 'true');
                } else {
                    swatch.setAttribute('aria-pressed', 'false');
                }
                colorSwatches.appendChild(swatch);
            }
        };

        colorRow.appendChild(colorSwatches);
        const existLabel = el('div', 'ai-tag-section-label', '已有标签');
        const existList = el('div', 'ai-tag-exist-list');

        pop.append(headRow, subEl, countEl, chipsWrap, inputWrap, hintEl, colorRow, existLabel, existList);

        const setHint = (text: string, isError = false) => {
            hintEl.textContent = text;
            hintEl.classList.toggle('error', isError);
        };

        const allUsedTags = () => collectUsedTags(deps.sessions(), {includeArchived: true});

        const commitAdd = (raw: unknown) => {
            const check = validateSessionTagInput(liveSession().tags, raw);
            if (!check.ok) {
                setHint(check.error, true);
                return false;
            }
            const tag = check.tag;
            // 已有同名标签复用原色（即使浮层里手选了「新标签色」也不覆盖它的全局颜色）；
            // 新标签用所选颜色（未手选按哈希色）并落颜色偏好
            const hasExplicitColor = Object.keys(colors).some((k) => tagKey(k) === tagKey(tag));
            if (!hasExplicitColor) {
                colors = withTagColor(colors, tag, editorNewColor != null ? editorNewColor : colorIndexOf(tag));
                saveColors();
            }
            setTagListOnSession(liveSession(), [...normalizeSessionTags(liveSession().tags), tag], {action: 'add', tag});
            input.value = '';
            suggestMatches = [];
            suggestOpen = false;
            suggestIndex = -1;
            suggestBox.hidden = true;
            suggestBox.replaceChildren();
            setHint('已添加「' + tag + '」');
            editorRefresh?.();
            repositionEditor(anchor);
            input.focus({preventScroll: true});
            return true;
        };

        const removeFromSession = (tag: string) => {
            const next = normalizeSessionTags(liveSession().tags).filter((t) => tagKey(t) !== tagKey(tag));
            setTagListOnSession(liveSession(), next, {action: 'remove', tag});
            setHint('已移除「' + tag + '」');
            editorRefresh?.();
            repositionEditor(anchor);
        };

        const renderSuggestions = () => {
            const q = tagKey(input.value);
            suggestBox.replaceChildren();
            if (!q) {
                suggestOpen = false;
                suggestIndex = -1;
                suggestBox.hidden = true;
                return;
            }
            const owned = new Set(normalizeSessionTags(liveSession().tags).map(tagKey));
            suggestMatches = allUsedTags()
                .map((u) => u.name)
                .filter((name) => !owned.has(tagKey(name)) && tagKey(name).includes(q))
                .slice(0, 6);
            suggestOpen = suggestMatches.length > 0;
            suggestBox.hidden = !suggestOpen;
            if (suggestIndex >= suggestMatches.length) suggestIndex = suggestMatches.length - 1;
            suggestMatches.forEach((name, idx) => {
                const item = Button({
                    label: name, icon: 'tag', iconSize: 12, appearance: 'plain',
                    className: 'ai-tag-suggest-item' + (idx === suggestIndex ? ' active' : ''),
                    onClick: () => commitAdd(name),
                });
                if (idx === suggestIndex) item.setAttribute('aria-selected', 'true');
                suggestBox.appendChild(item);
            });
            repositionEditor(anchor);
        };

        const renderEditorBody = () => {
            const current = normalizeSessionTags(liveSession().tags);
            countEl.textContent = '当前标签（' + current.length + '/' + SESSION_TAGS_MAX_COUNT + '）';
            chipsWrap.replaceChildren();
            if (!current.length) {
                chipsWrap.appendChild(el('div', 'ai-tag-empty-inline', '还没有标签，输入名称或从下方勾选'));
            }
            for (const tag of current) {
                const chip = el('span', 'ai-tag-chip ' + colorClassOf(colorIndexOf(tag)));
                chip.append(makeDot(), el('span', 'ai-tag-chip-name', tag));
                const rm = IconButton({
                    icon: 'close', iconSize: 12, accessibleName: '移除标签 ' + tag, tip: '移除标签',
                    appearance: 'plain', className: 'ai-tag-chip-x', onClick: () => removeFromSession(tag),
                });
                chip.appendChild(rm);
                chipsWrap.appendChild(chip);
            }

            existList.replaceChildren();
            const all = allUsedTags();
            existLabel.hidden = all.length === 0;
            existList.hidden = all.length === 0;
            const owned = new Set(current.map(tagKey));
            for (const entry of all) {
                const on = owned.has(tagKey(entry.name));
                const row = Button({
                    label: entry.name, appearance: 'plain',
                    className: 'ai-tag-exist-row' + (on ? ' checked' : '') + ' ' + colorClassOf(colorIndexOf(entry.name)),
                    onClick: () => {
                        if (on) removeFromSession(entry.name);
                        else {
                            const check = validateSessionTagInput(current, entry.name);
                            if (!check.ok) { setHint(check.error, true); return; }
                            setTagListOnSession(liveSession(), [...current, entry.name], {action: 'add', tag: entry.name});
                            editorRefresh?.();
                            repositionEditor(anchor);
                        }
                    },
                });
                row.setAttribute('aria-pressed', String(on));
                row.prepend(makeDot());
                const cnt = el('span', 'ai-tag-exist-count', String(entry.count));
                const checkSpan = el('span', 'ai-tag-exist-check');
                checkSpan.innerHTML = on ? iconSvg('check', 12) : '';
                row.append(cnt, checkSpan);
                existList.appendChild(row);
            }
        };
        editorRefresh = renderEditorBody;

        input.addEventListener('input', () => {
            suggestIndex = -1;
            renderSuggestions();
            setHint('回车添加；已有标签直接复用原颜色');
        });
        input.addEventListener('keydown', (e: KeyboardEvent) => {
            if (e.isComposing) return;
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                if (suggestOpen && suggestMatches.length) {
                    e.preventDefault();
                    const delta = e.key === 'ArrowDown' ? 1 : -1;
                    // 未选中时 ↑ 落最后一项、↓ 落第一项（而不是倒数第二项）
                    suggestIndex = suggestIndex < 0 ? (delta > 0 ? 0 : suggestMatches.length - 1)
                        : (suggestIndex + delta + suggestMatches.length) % suggestMatches.length;
                    renderSuggestions();
                }
                return;
            }
            if (e.key === 'Enter') {
                if (e.isComposing) return;
                e.preventDefault();
                const candidate = suggestIndex >= 0 ? suggestMatches[suggestIndex] : input.value;
                if (String(candidate || '').trim()) commitAdd(candidate);
                return;
            }
            if (e.key === 'Backspace' && !input.value) {
                const current = normalizeSessionTags(liveSession().tags);
                if (current.length) {
                    e.preventDefault();
                    removeFromSession(current[current.length - 1]);
                }
                return;
            }
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                if (suggestOpen) {
                    suggestOpen = false;
                    suggestIndex = -1;
                    suggestBox.hidden = true;
                } else {
                    closeEditor();
                }
            }
        });

        // 焦点不在输入框（如刚点了联想项 / 色块）而联想下拉仍开着时，第一次 Esc 先收下拉，
        // 输入框自身的 data-esc-local 语义由上方 keydown 承担，避免二者重复消费。
        pop.addEventListener('keydown', (e: KeyboardEvent) => {
            if (e.key !== 'Escape' || e.isComposing || e.target === input || !suggestOpen) return;
            e.preventDefault();
            e.stopPropagation();
            suggestOpen = false;
            suggestIndex = -1;
            suggestBox.hidden = true;
        }, true);

        renderSwatches();
        renderEditorBody();
        document.body.appendChild(pop);
        editorEl = pop;
        // 注册进 overlay-stack（经 public 封装 attachDismissibleLayer）：Esc 由栈退本层、外点关闭；
        // 所有关闭路径（X / Esc / 外点 / 重开新浮层）统一收口 closeEditor → abort → dispose。
        const abort = new AbortController();
        editorAbort = abort;
        attachDismissibleLayer({
            id: 'ai-session-tag-editor', kind: 'popover', element: pop,
            close: () => closeEditor(), anchor: anchor || undefined, outside: true,
        }, abort.signal);
        const hostList = deps.listEl();
        if (hostList) {
            const onScroll = () => repositionEditor();
            hostList.addEventListener('scroll', onScroll, {passive: true});
            scrollCleanup = () => hostList.removeEventListener('scroll', onScroll);
        }
        repositionEditor(anchor);
        setTimeout(() => { if (editorEl === pop) input.focus({preventScroll: true}); }, 0);
    }

    // ---------- 标签管理弹窗（重命名 / 改色 / 删除） ----------

    function confirmAction(message: string, onOk: () => void, okLabel: string, danger = false): void {
        if (hooks.confirm) {
            hooks.confirm(message, onOk, okLabel, undefined, danger ? 'danger' : undefined);
            return;
        }
        // 兜底（浮窗 / 测试未注入宿主确认框时）：走 modal-shell 栈顶弹窗，不自造遮罩或二次确认按钮
        const body = el('div', 'ai-tag-confirm-msg', message);
        let inst: ModalInstance | null = null;
        inst = openModal({
            id: 'ai-tag-confirm', mask: 'auto', cardClass: ['ai-tag-confirm-dialog'], restoreFocus: true,
        }, {
            title: '确认操作', icon: danger ? 'trash' : 'tag', body,
            footer: [
                Button({label: '取消', size: 'sm', onClick: () => inst?.close()}),
                Button({
                    label: okLabel, size: 'sm', variant: danger ? 'danger' : 'primary',
                    onClick: () => { inst?.close(); onOk(); },
                }),
            ],
        });
    }

    function closeManager(): void {
        const inst = managerModal;
        managerModal = null;
        inst?.close();
    }

    function openManager(): void {
        if (managerModal) closeManager();
        const root = el('div', 'ai-tag-mgr');
        const listBox = el('div', 'ai-tag-mgr-list');
        const emptyBox = el('div', 'ai-tag-mgr-empty', '还没有正在使用的标签。给会话添加标签后可在这里统一改色、重命名或删除。');
        root.append(listBox, emptyBox);

        const renderRows = () => {
            listBox.replaceChildren();
            const allSessions = deps.sessions();
            const used = collectUsedTags(allSessions, {includeArchived: true});
            emptyBox.hidden = used.length > 0;
            for (const entry of used) {
                const row = el('div', 'ai-tag-mgr-row');
                const mainRow = el('div', 'ai-tag-mgr-main');

                const preview = el('span', 'ai-tag-mgr-preview ' + colorClassOf(colorIndexOf(entry.name)));
                preview.append(makeDot(), el('span', 'ai-tag-mgr-preview-text', entry.name));

                const swatches = el('div', 'ai-tag-swatches');
                const paintSwatchSelection = () => {
                    const activeIdx = colorIndexOf(entry.name);
                    Array.from(swatches.children).forEach((child, idx) => {
                        const on = idx === activeIdx;
                        child.classList.toggle('selected', on);
                        child.setAttribute('aria-pressed', String(on));
                    });
                };
                for (let i = 0; i < SESSION_TAG_PALETTE_SIZE; i++) {
                    const swatch = createMarkerButton({
                        className: 'ai-tag-swatch ' + colorClassOf(i),
                        accessibleName: '将标签「' + entry.name + '」颜色设为 ' + (i + 1),
                        tip: '改色',
                        onClick: () => {
                            colors = withTagColor(colors, entry.name, i);
                            saveColors();
                            setColorClass(preview, i);
                            paintSwatchSelection();
                            deps.redrawList();
                            editorRefresh?.();
                            repositionEditor();
                        },
                    });
                    swatches.appendChild(swatch);
                }
                paintSwatchSelection();

                const countLabel = el('span', 'ai-tag-mgr-count', entry.count + ' 个会话');
                const actions = el('div', 'ai-tag-mgr-actions');

                const renameBox = el('div', 'ai-tag-mgr-rename');
                renameBox.hidden = true;
                const closeRename = () => { renameBox.hidden = true; renameBox.replaceChildren(); };

                const submitRename = (nextInput: HTMLInputElement, errEl: HTMLElement) => {
                    const check = validateSessionTagInput([], nextInput.value);
                    if (!check.ok) {
                        errEl.textContent = check.error;
                        errEl.classList.add('error');
                        errEl.hidden = false;
                        return;
                    }
                    const targetName = check.tag;
                    if (targetName === entry.name) { closeRename(); return; }
                    const result = renameTagEverywhere(deps.sessions(), entry.name, targetName);
                    // 比较键相同时 renameTagEverywhere 同样负责改显示大小写；targetName 已归一非空
                    colors = renameTagColorEntry(colors, entry.name, result.to);
                    saveColors();
                    selectedTags = pruneTagFilterSelection(
                        selectedTags.map((t) => tagKey(t) === tagKey(entry.name) ? result.to : t),
                        collectUsedTags(deps.sessions(), {includeArchived: false}).map((u) => u.name),
                        activePool().length > 0,
                    );
                    if (result.changed.length || result.from !== result.to) {
                        hooks.logEvent?.('ai.session', result.changed[0]?.id || fallbackLogId(), {
                            op: 'rename-tag', from: entry.name, to: result.to, count: result.changed.length,
                        }, {actor: 'user', source: 'user'});
                        deps.persistAll();
                    }
                    deps.redrawList();
                    editorRefresh?.();
                    repositionEditor();
                    renderRows();
                    deps.flash('已将标签「' + entry.name + '」改为「' + result.to + '」' +
                        (result.changed.length ? '（' + result.changed.length + ' 个会话）' : ''));
                };

                const startRename = () => {
                    renameBox.replaceChildren();
                    renameBox.hidden = false;
                    const {element, control} = createInput({
                        value: entry.name, placeholder: '新标签名称（≤' + SESSION_TAG_MAX_LEN + ' 字）',
                        className: 'dlg-input ai-tag-rename-input',
                        attrs: {'aria-label': '新标签名称', 'data-esc-local': '1'},
                    });
                    const err = el('div', 'ai-tag-hint error');
                    err.hidden = true;
                    const ok = Button({label: '确定', size: 'sm', onClick: () => submitRename(control, err)});
                    const cancel = Button({label: '取消', size: 'sm', appearance: 'plain', onClick: closeRename});
                    control.addEventListener('keydown', (e: KeyboardEvent) => {
                        if (e.isComposing) return;
                        if (e.key === 'Enter') { e.preventDefault(); submitRename(control, err); }
                        else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closeRename(); }
                    });
                    control.addEventListener('input', () => { err.hidden = true; });
                    const btnRow = el('div', 'ai-tag-mgr-rename-btns');
                    btnRow.append(ok, cancel);
                    renameBox.append(element, btnRow, err);
                    control.focus();
                    control.select();
                };

                const renameBtn = Button({label: '重命名', size: 'sm', appearance: 'plain', className: 'ai-tag-mgr-btn', onClick: startRename});
                const delBtn = Button({
                    label: '删除', size: 'sm', appearance: 'plain', className: 'ai-tag-mgr-btn danger',
                    onClick: () => {
                        confirmAction('将从所有会话移除标签「' + entry.name + '」（不会删除会话本身），确定？', () => {
                            const changed = removeTagEverywhere(deps.sessions(), entry.name);
                            colors = removeTagColorEntry(colors, entry.name);
                            saveColors();
                            selectedTags = selectedTags.filter((t) => tagKey(t) !== tagKey(entry.name));
                            hooks.logEvent?.('ai.session', changed[0]?.id || fallbackLogId(), {
                                op: 'remove-tag', tag: entry.name, count: changed.length,
                            }, {actor: 'user', source: 'user'});
                            deps.persistAll();
                            deps.redrawList();
                            editorRefresh?.();
                            repositionEditor();
                            renderRows();
                            deps.flash('已移除标签「' + entry.name + '」（' + changed.length + ' 个会话保留）');
                        }, '移除标签', true);
                    },
                });

                actions.append(renameBtn, delBtn);
                mainRow.append(preview, countLabel, swatches, actions);
                row.append(mainRow, renameBox);
                listBox.appendChild(row);
            }
        };

        renderRows();
        managerModal = openModal({
            id: 'ai-session-tags-manager', mask: 'auto', cardClass: ['ai-tag-mgr-dialog'], restoreFocus: true,
            onClose: () => { managerModal = null; return true; },
        }, {
            title: '标签管理', icon: 'tag', body: root,
            footer: [Button({label: '完成', size: 'sm', variant: 'primary', onClick: closeManager})],
        });
    }

    // ---------- 侧栏「标签 ›」分区内容 ----------

    function structureSuffix(query: TagSectionQuery): string {
        const pool = activePool();
        syncFilterState(pool);
        const rows = currentRows(query, pool);
        const shown = rows.slice(0, tagVisibleLimit);
        const hasMore = rows.length > shown.length;
        // chips 名录与计数也进键：分页外会话的唯一标签被删 / 计数变化时，chips 必须跟着重建
        const used = collectUsedTags(pool, {includeArchived: false});
        const nodes = tagSectionStructureNodes({
            visible: pool.length > 0,
            folded: query.folded,
            filterKey: JSON.stringify([selectedTags, filterMode, tagVisibleLimit, used.map((u) => [u.name, u.count])]),
            hasFilterBar: selectedTags.length > 0,
            items: shown.map((s) => ({id: s.id, token: query.planTokenOf(s), origin: originOf(s)})),
            hasMore,
        });
        return structureKeyOf(nodes);
    }

    function renderTagSection(opts: {
        container: HTMLElement;
        openSection: () => {head: HTMLElement; body: HTMLElement};
        renderRow: (host: HTMLElement, session: any) => void;
        query: TagSectionQuery;
    }): void {
        const pool = activePool();
        syncFilterState(pool);
        if (!hasTaggedSessions(pool)) return; // D2：没有任何未归档带标签会话时整个分区（含分区头）不渲染

        const {head, body} = opts.openSection();
        const headActions = el('span', 'ai-session-workspace-head-actions ai-tag-head-actions');
        const cur = deps.current();
        const addBtn = IconButton({
            icon: 'plus', iconSize: 12, accessibleName: '给当前会话添加标签', tip: '给当前会话添加标签',
            appearance: 'plain', className: 'ai-session-workspace-head-action', disabled: !cur,
            onClick: (e) => { e.stopPropagation(); if (deps.current()) openEditor(deps.current(), addBtn); },
        });
        addBtn.dataset.aiListFocus = 'tags:add';
        const moreBtn = IconButton({
            icon: 'more', iconSize: 12, accessibleName: '标签管理', tip: '标签管理（重命名 / 改色 / 删除）',
            appearance: 'plain', className: 'ai-session-workspace-head-action',
            onClick: (e) => { e.stopPropagation(); openManager(); },
        });
        moreBtn.dataset.aiListFocus = 'tags:manage';
        moreBtn.setAttribute('aria-haspopup', 'dialog');
        headActions.append(addBtn, moreBtn);
        head.appendChild(headActions);
        if (body.hidden) return;

        const bar = el('div', 'ai-tag-bar');
        const chipsRow = el('div', 'ai-tag-chips');
        const used = collectUsedTags(pool, {includeArchived: false});
        for (const u of used) {
            const on = selectedTags.some((t) => tagKey(t) === tagKey(u.name));
            const chip = Button({
                label: u.name, appearance: 'plain',
                className: 'ai-tag-chip-btn ' + colorClassOf(colorIndexOf(u.name)) + (on ? ' selected' : ''),
                onClick: (e) => { e.stopPropagation(); toggleFilterTag(u.name); },
            });
            chip.dataset.aiTagChip = u.name;
            chip.setAttribute('aria-pressed', String(on));
            chip.dataset.tip = on ? '取消筛选「' + u.name + '」' : '按标签「' + u.name + '」筛选（可多选）';
            chip.dataset.aiListFocus = 'tag-chip:' + tagKey(u.name);
            chip.replaceChildren(makeDot(), el('span', 'ai-tag-chip-text', u.name), el('span', 'ai-tag-chip-count', String(u.count)));
            if (on) {
                const check = el('span', 'ai-tag-chip-check');
                check.innerHTML = iconSvg('check', 12);
                chip.appendChild(check);
            }
            chipsRow.appendChild(chip);
        }
        bar.appendChild(chipsRow);

        if (selectedTags.length) {
            const filterBar = el('div', 'ai-tag-filterbar');
            const summary = el('span', 'ai-tag-filter-summary',
                '已选 ' + selectedTags.length + ' 个标签' + (selectedTags.length > 1 ? (filterMode === 'any' ? ' · 任一命中' : ' · 全部包含') : ''));
            summary.dataset.tip = selectedTags.join('、');
            filterBar.appendChild(summary);
            const actions = el('span', 'ai-tag-filter-actions');
            if (selectedTags.length >= 2) {
                actions.appendChild(Button({
                    label: filterMode === 'any' ? '任一命中' : '全部包含', appearance: 'plain',
                    className: 'ai-tag-filter-btn', tip: filterMode === 'any' ? '切换为「全部包含」' : '切换为「任一命中」',
                    onClick: () => {
                        filterMode = filterMode === 'any' ? 'all' : 'any';
                        tagVisibleLimit = AI_SESSION_GROUP_PAGE;
                        deps.redrawList();
                    },
                }));
            }
            actions.appendChild(Button({
                label: '清除', appearance: 'plain', className: 'ai-tag-filter-btn',
                onClick: () => {
                    selectedTags = [];
                    tagVisibleLimit = AI_SESSION_GROUP_PAGE;
                    deps.redrawList();
                },
            }));
            filterBar.appendChild(actions);
            bar.appendChild(filterBar);
        }
        body.appendChild(bar);

        const rows = currentRows(opts.query, pool);
        const shown = rows.slice(0, tagVisibleLimit);
        if (!rows.length) {
            const empty = el('div', 'ai-session-archive-empty ai-tag-empty-hint',
                selectedTags.length ? '没有符合当前标签筛选的会话' : '没有匹配当前搜索的带标签会话');
            body.appendChild(empty);
        }
        for (const session of shown) opts.renderRow(body, session);

        if (rows.length > shown.length) {
            const remaining = rows.length - shown.length;
            const moreTip = '显示更多带标签会话（还有 ' + remaining + ' 条）';
            const more = IconButton({
                icon: 'more', accessibleName: moreTip, tip: moreTip, appearance: 'plain', className: 'ai-session-group-more',
                onClick: () => {
                    tagVisibleLimit = Math.min(rows.length, tagVisibleLimit + AI_SESSION_GROUP_PAGE);
                    deps.redrawList();
                },
            });
            more.dataset.aiListFocus = 'page:' + TAGS_PAGE_KEY;
            body.appendChild(more);
        }
    }

    function isFilterSelected(tag: string): boolean {
        return selectedTags.some((t) => tagKey(t) === tagKey(tag));
    }

    function toggleFilterTag(tag: string, ensureOpen?: () => void): void {
        const clean = normalizeSessionTags([tag])[0];
        if (!clean) return;
        const key = tagKey(clean);
        if (selectedTags.some((t) => tagKey(t) === key)) {
            selectedTags = selectedTags.filter((t) => tagKey(t) !== key);
        } else {
            selectedTags = [...selectedTags, clean];
        }
        // 无论新增还是取消筛选，点徽章都意味着要查看标签区：展开折叠的分区
        ensureOpen?.();
        tagVisibleLimit = AI_SESSION_GROUP_PAGE;
        deps.redrawList();
    }

    // 跨窗口改色同步：另一窗口写颜色偏好键时刷新内存字典并重绘列表与编辑浮层
    function onStorage(e: StorageEvent): void {
        if (e.key !== SESSION_TAG_COLORS_KEY) return;
        colors = normalizeTagColorMap(kvGetJson(SESSION_TAG_COLORS_KEY, {}));
        deps.redrawList();
        editorRefresh?.();
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !storageBound) {
        window.addEventListener('storage', onStorage);
        storageBound = true;
    }

    return {
        colorIndexOf,
        originOf,
        isFilterSelected,
        toggleFilterTag,
        openEditor,
        openManager,
        closeEditor,
        closeManager,
        structureSuffix,
        renderTagSection,
        buildItemBadges: (layout: TagBadgeLayout, tags: readonly string[], clickable: boolean) =>
            buildSessionTagBadges(layout, tags, {
                colorIndexOf, clickable, selectedOf: isFilterSelected,
            }),
        // 改色不改结构键（避免重建丢焦点/滚动/转环相位），快路径里把两处列表的徽章与 chips 全刷；
        // 顺便同步 .is-filtered（聊天段渲染早于 syncFilterState，归档 badge 恒不参与筛选）
        syncBadgeColors: (root: HTMLElement | null) => {
            if (!root || typeof document === 'undefined') return;
            for (const node of Array.from(document.querySelectorAll<HTMLElement>(
                '.ai-session-tag-badge[data-tag], .ai-tag-chip-btn[data-ai-tag-chip]'))) {
                const tag = node.dataset.tag || node.dataset.aiTagChip || '';
                setColorClass(node, colorIndexOf(tag));
                if (node.classList.contains('ai-session-tag-badge')) {
                    const archived = typeof node.closest === 'function' && !!node.closest('.ai-session-item.archived');
                    const selected = !archived && isFilterSelected(tag);
                    node.classList.toggle('is-filtered', selected);
                    node.setAttribute('aria-pressed', String(selected));
                }
            }
        },
        attachHost: (next: HostHooks) => { hooks = {...hooks, ...next}; },
        dispose: () => {
            closeEditor();
            closeManager();
            if (storageBound && typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
            storageBound = false;
        },
    };
}

// 兜底日志 id 占位（重命名 / 删除不归属单一会话，仅当整批 changed 为空时才用）
function fallbackLogId(): string {
    return '-';
}
