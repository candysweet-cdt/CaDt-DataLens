// multi-select.ts：多选弹层控件——触发器（按钮）+ body 挂载的勾选面板。
// 面板按 group 分组渲染（组头可空），顶部搜索框按 scoreMatch 过滤（与 combo-select 同口径）；
// 勾选即时回调 onChange（不设确定/取消），面板不自动关——连续勾选是常态。
// 关闭收口 overlay-stack（Esc 退栈 + closeOnOutsideClick + anchors），定位走 placePopover；
// 面板挂 body 绕开父容器 overflow 裁剪，本文件不自挂任何 document/window 监听
//（outside-click-guard / overlay-esc-guard 两道护栏盯着）。
// 值真源：内部 Set（value 串集合）；对外 get value 返回按 items 顺序排列的数组副本。

import {createCheckbox, createInput} from '../form-controls.ts';
import {iconSvg} from '../../icons.ts';
import {scoreMatch} from '../completion.ts';
import {placePopover} from '../popover-position.ts';
import {overlayStack} from '../overlay-stack.ts';

export type MultiSelectItem = {
    value: string;
    label?: string;
    group?: string;
};

export type MultiSelectOptions = {
    items?: MultiSelectItem[];
    /** 已选值集合（value 串数组）；不在 items 里的值会被忽略（失效引用不留悬空勾选）。 */
    selected?: string[];
    placeholder?: string;
    emptyText?: string;
    searchPlaceholder?: string;
    /** 触发器文案：空选文案 / 已选计数文案（参数为已选个数）。 */
    emptyLabel?: string;
    countLabel?: (count: number) => string;
    id?: string;
    disabled?: boolean;
    title?: string;
    className?: string;
    /** 每次勾选变化后调用（参数为按 items 顺序排列的已选值数组）。 */
    onChange?: (values: string[]) => void;
};

/**
 * 按 group 分组（保序）：无 group 的条目归到无组头的一组，组头按首次出现顺序排列。
 * @param {MultiSelectItem[]} items
 * @returns {{group: string, items: MultiSelectItem[]}[]}
 */
export function groupMultiSelectItems(items: MultiSelectItem[]) {
    const groups: {group: string; items: MultiSelectItem[]}[] = [];
    const byGroup = new Map<string, {group: string; items: MultiSelectItem[]}>();
    for (const it of Array.isArray(items) ? items : []) {
        const key = String(it && it.group != null ? it.group : '');
        let bucket = byGroup.get(key);
        if (!bucket) {
            bucket = {group: key, items: []};
            byGroup.set(key, bucket);
            groups.push(bucket);
        }
        bucket.items.push(it);
    }
    return groups;
}

/**
 * 搜索过滤：空查询全量；非空按 scoreMatch 打分（label 命中优先、group 命中降权），
 * 组内按分数降序、同分保序。过滤只影响展示分组，不改变已选集合。
 * @param {MultiSelectItem[]} items
 * @param {string} query
 * @returns {{group: string, items: MultiSelectItem[]}[]}
 */
export function filterMultiSelectItems(items: MultiSelectItem[], query: string) {
    const q = String(query == null ? '' : query).trim();
    if (!q) return groupMultiSelectItems(items);
    const scored: {it: MultiSelectItem; score: number; at: number}[] = [];
    (Array.isArray(items) ? items : []).forEach((it, at) => {
        const label = String(it && it.label != null ? it.label : (it && it.value != null ? it.value : ''));
        const mLabel = scoreMatch(q, label);
        const labelScore = mLabel ? mLabel.score : -1;
        const mGroup = it && it.group ? scoreMatch(q, String(it.group)) : null;
        const groupScore = mGroup ? mGroup.score - 200 : -1;
        const score = Math.max(labelScore, groupScore);
        if (score >= 0) scored.push({it, score, at});
    });
    scored.sort((a, b) => b.score - a.score || a.at - b.at);
    return groupMultiSelectItems(scored.map((s) => s.it));
}

/**
 * 切换一个值的选中态，返回新的已选数组（按 items 顺序排列、去重）。
 * @param {string[]} selected
 * @param {MultiSelectItem[]} items
 * @param {string} value
 * @returns {string[]}
 */
export function toggleMultiSelectValue(selected: string[], items: MultiSelectItem[], value: string) {
    const set = new Set((Array.isArray(selected) ? selected : []).map((v) => String(v)));
    const key = String(value);
    if (set.has(key)) set.delete(key);
    else set.add(key);
    return (Array.isArray(items) ? items : [])
        .map((it) => String(it.value))
        .filter((v) => set.has(v));
}

/**
 * 多选控件。返回 {element, control, value, setItems, setSelected, close}：
 * element 是要挂进布局的触发器容器；control 是触发器按钮（值真源仍是内部集合，
 * control 只负责开关面板）；value 是 getter，返回已选值数组副本。
 * @param {MultiSelectOptions} [o]
 */
export function createMultiSelect(o: MultiSelectOptions = {}): {
    element: HTMLElement;
    control: HTMLButtonElement;
    value: string[];
    close: () => void;
    setItems: (next: MultiSelectItem[]) => void;
    setSelected: (next: string[]) => void;
} {
    // 快照持有：items 复制一份，外部数组后续改动不串进面板
    let items = (Array.isArray(o.items) ? o.items.slice() : []) as MultiSelectItem[];
    const known = new Set(items.map((it) => String(it.value)));
    const selectedSet = new Set(
        (Array.isArray(o.selected) ? o.selected : []).map((v) => String(v)).filter((v) => known.has(v))
    );
    let handle: {dispose: Function} | null = null;

    const element = document.createElement('span');
    element.className = 'fc-multi' + (o.className ? ' ' + o.className : '');

    const control = document.createElement('button');
    control.type = 'button';
    control.className = 'fc-multi-btn set-select-btn';
    if (o.id) control.id = o.id;
    if (o.disabled) control.disabled = true;
    if (o.title != null) control.dataset.tip = String(o.title);
    control.setAttribute('aria-haspopup', 'true');
    control.setAttribute('aria-expanded', 'false');

    const labelEl = document.createElement('span');
    labelEl.className = 'fc-multi-label ss-label';
    const caretEl = document.createElement('span');
    caretEl.className = 'fc-multi-caret ss-chev';
    caretEl.setAttribute('aria-hidden', 'true');
    caretEl.innerHTML = iconSvg('chevron-down', 12);
    control.append(labelEl, caretEl);
    element.append(control);

    const panel = document.createElement('span');
    panel.className = 'fc-multi-panel hidden';

    const searchBuilt = createInput({
        placeholder: o.searchPlaceholder || '搜索模型或账号…',
        spellcheck: false,
        autocomplete: 'off',
        tabFillPlaceholder: false,
    });
    const searchInput = searchBuilt.control;
    searchInput.className = 'dlg-input fc-multi-search';
    const listEl = document.createElement('span');
    listEl.className = 'fc-multi-list';
    const footEl = document.createElement('span');
    footEl.className = 'fc-multi-foot';
    panel.append(searchBuilt.element, listEl, footEl);

    /** 按 items 顺序排列的已选值数组（副本）。 */
    function orderedValues() {
        return items.map((it) => String(it.value)).filter((v) => selectedSet.has(v));
    }

    function renderTrigger() {
        const count = selectedSet.size;
        labelEl.textContent = count
            ? (typeof o.countLabel === 'function' ? o.countLabel(count) : '已勾选 ' + count + ' 个')
            : (o.emptyLabel || '未启用');
        // 悬停看全名：title 列出已选标签（原生 title 即可，这个控件不进 tooltip 追踪面）
        const labels = items
            .filter((it) => selectedSet.has(String(it.value)))
            .map((it) => String(it.label != null ? it.label : it.value));
        control.title = labels.length ? labels.join('\n') : '';
        element.classList.toggle('is-open', isOpen());
    }

    function renderList() {
        listEl.innerHTML = '';
        const groups = filterMultiSelectItems(items, searchInput.value);
        const visibleCount = groups.reduce((sum, g) => sum + g.items.length, 0);
        if (!visibleCount) {
            const empty = document.createElement('span');
            empty.className = 'fc-multi-empty';
            empty.textContent = items.length ? (o.emptyText || '无匹配项') : '还没有可选项';
            listEl.append(empty);
        } else {
            for (const group of groups) {
                if (group.group) {
                    const head = document.createElement('span');
                    head.className = 'fc-multi-group';
                    head.textContent = group.group;
                    listEl.append(head);
                }
                for (const it of group.items) {
                    const value = String(it.value);
                    const built = createCheckbox({
                        label: String(it.label != null ? it.label : it.value),
                        checked: selectedSet.has(value),
                        onChange: () => {
                            if (selectedSet.has(value)) selectedSet.delete(value);
                            else selectedSet.add(value);
                            renderTrigger();
                            renderFoot();
                            if (typeof o.onChange === 'function') o.onChange(orderedValues());
                        },
                    });
                    built.element.className = 'fc-multi-item set-check';
                    listEl.append(built.element);
                }
            }
        }
        renderFoot();
    }

    function renderFoot() {
        footEl.innerHTML = '';
        const countEl = document.createElement('span');
        countEl.className = 'fc-multi-count';
        countEl.textContent = selectedSet.size ? '已选 ' + selectedSet.size + ' 个 · 勾选即生效' : '勾选即生效';
        footEl.append(countEl);
        if (selectedSet.size) {
            const clearBtn = document.createElement('button');
            clearBtn.type = 'button';
            clearBtn.className = 'fc-multi-clear';
            clearBtn.textContent = '清空';
            clearBtn.addEventListener('click', () => {
                if (!selectedSet.size) return;
                selectedSet.clear();
                renderList();
                renderTrigger();
                if (typeof o.onChange === 'function') o.onChange([]);
            });
            footEl.append(clearBtn);
        }
    }

    function isOpen() { return !panel.classList.contains('hidden'); }

    function placePanel() {
        const rect = element.getBoundingClientRect();
        panel.style.width = Math.max(220, Math.round(rect.width)) + 'px';
        placePopover(panel, element, {gap: 4});
    }

    function open() {
        if (isOpen() || control.disabled) return;
        document.body.append(panel);
        panel.classList.remove('hidden');
        searchInput.value = '';
        renderList();
        handle = overlayStack.open({
            kind: 'menu',
            el: panel,
            onClose: () => close(),
            // 面板挂 body，defaultIsAlive 查 panel.isConnected 永远为真；改查宿主
            isAlive: () => element.isConnected,
            closeOnOutsideClick: true,
            anchors: [element],
        });
        placePanel();
        renderTrigger();
        searchInput.focus();
    }

    function close() {
        if (!isOpen()) return;
        panel.classList.add('hidden');
        if (handle) { handle.dispose(); handle = null; }
        panel.remove();
        renderTrigger();
    }

    control.addEventListener('click', () => { if (isOpen()) close(); else open(); });
    searchInput.addEventListener('input', () => {
        renderList();
        placePanel();
    });
    searchInput.addEventListener('keydown', (e: KeyboardEvent) => {
        if (e.key === 'Escape') return; // Esc 归 overlay-stack 按层序关面板
        if (e.key === 'Tab') close(); // Tab 走人：面板跟着收，别悬在 body 上
    });

    renderTrigger();
    return {
        element,
        control,
        get value() { return orderedValues(); },
        close,
        /**
         * 整体替换候选（模型列表重载用）；已选值不在新列表里时剔除，
         * 与「失效引用不留悬空勾选」的口径一致。面板打开中会立即按当前搜索词重渲染。
         * @param {MultiSelectItem[]} next
         */
        setItems(next: MultiSelectItem[]) {
            items = Array.isArray(next) ? next.slice() : [];
            const nextKnown = new Set(items.map((it) => String(it.value)));
            for (const v of [...selectedSet]) if (!nextKnown.has(v)) selectedSet.delete(v);
            renderTrigger();
            if (isOpen()) { renderList(); placePanel(); }
        },
        /**
         * 回填已选值（外部数据导入 / 配置刷新用）；不在候选里的值忽略。
         * @param {string[]} next
         */
        setSelected(next: string[]) {
            selectedSet.clear();
            for (const v of Array.isArray(next) ? next : []) {
                const key = String(v);
                if (known.has(key) || items.some((it) => String(it.value) === key)) selectedSet.add(key);
            }
            renderTrigger();
            if (isOpen()) renderList();
        },
    };
}
