// 表格排序和网格筛选保留行/卡片节点，切换前后只做 FLIP 位移。
// 每轮 update 使用宿主原始顺序；排序和筛选不修改数据源，也不解析 HTML。
import {el} from '../dom.ts';
import {createButton} from './button.ts';
import {createSegmentedControl} from './segmented-control.ts';
import {checkDataKeys, dataMovement} from './interaction-data-shared.ts';

export type SortableTableColumn<T> = {
    label: string;
    value: (row: T) => number | string;
    format?: (value: string | number, row: T) => string | Node;
    compare?: (a: T, b: T) => number;
    align?: 'start' | 'end';
};
export type SortableTableOptions<T> = {
    label: string;
    rows: readonly T[];
    keyOf: (row: T) => string;
    columns: readonly SortableTableColumn<T>[];
    /** 传入行名时显示单行标记列，标记按稳定键跟随排序及刷新。 */
    labelOf?: (row: T) => string;
    onMark?: (key: string | null) => void;
    onSort?: (column: number | null, direction: 'ascending' | 'descending' | null) => void;
};

export function createSortableTable<T>(options: SortableTableOptions<T>) {
    if (!options.columns.length) throw new RangeError('Sortable table needs at least one column');
    const element = el('div', 'ui-dx ui-dx-scroll');
    const table = document.createElement('table');
    table.className = 'ui-dx-table';
    table.setAttribute('aria-label', options.label);
    const head = table.createTHead().insertRow(), body = table.createTBody();
    element.append(table);
    const lifetime = new AbortController();
    const {signal} = lifetime;
    const motion = dataMovement();
    type Row = {key: string; data: T; tr: HTMLTableRowElement; values: (number | string)[]; mark?: HTMLButtonElement};
    let rows: Row[] = [];
    let direction = 0, column = -1, marked: string | null = null;
    const collator = new Intl.Collator(undefined, {numeric: true});
    function heading() {
        const th = document.createElement('th');
        th.scope = 'col';
        head.append(th);
        return th;
    }
    if (options.labelOf) heading().textContent = '标记';
    const headers = options.columns.map((c, i) => {
        const th = heading();
        th.style.textAlign = c.align ?? 'start';
        const button = createButton({appearance: 'plain', label: c.label, className: 'ui-dx-btn'});
        button.addEventListener('click', () => sort(i), {signal});
        button.setAttribute('aria-label', c.label);
        th.append(button);
        return {th, button};
    });

    function drawMark() {
        for (const row of rows) {
            if (!row.mark) continue;
            const active = marked === row.key;
            row.tr.classList.toggle('is-marked', active);
            row.mark.setAttribute('aria-pressed', String(active));
            row.mark.textContent = active ? '★' : '☆';
        }
    }
    body.addEventListener('click', e => {
        const row = rows.find(r => r.mark === e.target);
        if (!row) return;
        marked = marked === row.key ? null : row.key;
        drawMark();
        options.onMark?.(marked);
    }, {signal});

    function createRow(data: T, key: string) {
        const tr = document.createElement('tr');
        const row: Row = {key, tr, data, values: []};
        if (options.labelOf) {
            row.mark = createButton({appearance: 'plain', label: '☆', className: 'ui-dx-btn'});
            row.mark.setAttribute('aria-label', '标记 ' + options.labelOf(data));
            tr.insertCell().append(row.mark);
        }
        options.columns.forEach(c => {
            const value = c.value(data);
            row.values.push(value);
            const cell = tr.insertCell();
            cell.style.textAlign = c.align ?? 'start';
            cell.append(c.format?.(value, data) ?? String(value));
        });
        return row;
    }

    function ordered() {
        if (!direction) return rows;
        const {compare} = options.columns[column];
        return rows.slice().sort((a, b) => {
            if (compare) return direction * compare(a.data, b.data);
            const x = a.values[column], y = b.values[column];
            const order = typeof x === 'number' && typeof y === 'number'
                ? x - y : collator.compare(String(x), String(y));
            return direction * order;
        });
    }

    function drawHeads() {
        headers.forEach(({th, button}, i) => {
            const active = column === i && direction;
            if (active) th.setAttribute('aria-sort', direction > 0 ? 'ascending' : 'descending');
            else th.removeAttribute('aria-sort');
            button.textContent = options.columns[i].label + (!active ? ' ↕' : direction > 0 ? ' ↑' : ' ↓');
        });
    }

    function sort(i: number) {
        if (signal.aborted || !Number.isInteger(i) || i < 0 || i >= headers.length) return;
        direction = column !== i ? 1 : direction === 1 ? -1 : direction === -1 ? 0 : 1;
        column = i;
        const nodes = ordered().map(row => row.tr);
        const active = document.activeElement;
        motion.reposition(nodes, () => {
            body.replaceChildren(...nodes);
            drawHeads();
        });
        if (active instanceof HTMLElement && body.contains(active)) active.focus({preventScroll: true});
        options.onSort?.(direction ? i : null, !direction ? null : direction > 0 ? 'ascending' : 'descending');
    }

    function update(data: readonly T[]) {
        if (signal.aborted) return;
        const keys = data.map(options.keyOf);
        checkDataKeys(keys);
        const next = data.map((row, i) => createRow(row, keys[i]));
        motion.cancel();
        rows = next;
        if (marked !== null && !keys.includes(marked)) marked = null;
        body.replaceChildren(...ordered().map(row => row.tr));
        drawMark();
    }
    drawHeads();
    update(options.rows);
    return {
        element, table, update, sort, getMarked: () => marked,
        dispose() {
            lifetime.abort();
            motion.cancel();
            element.remove();
        },
    };
}

export type FilterGridOptions<T> = {
    label: string;
    items: readonly T[];
    filters: readonly {value: string; label: string; test: (item: T) => boolean}[];
    render: (item: T) => string | Node;
    initial?: string;
    onChange?: (filter: string, count: number) => void;
};

export function createFilterGrid<T>(options: FilterGridOptions<T>) {
    const {filters} = options;
    if (!filters.length) throw new RangeError('Filter grid needs at least one filter');
    checkDataKeys(filters.map(f => f.value));
    const element = el('div', 'ui-dx ui-dx-filters');
    const scroller = el('div', 'ui-dx-scroll');
    const grid = el('div', 'ui-dx-grid');
    const motion = dataMovement();
    const lifetime = new AbortController();
    const {signal} = lifetime;
    const controls = createSegmentedControl([], {
        semantics: 'radio', activateOnFocus: true, ariaLabel: options.label,
        onChange: value => select(value),
    });
    scroller.append(controls.element);
    element.append(scroller, grid);
    let current = filters.findIndex(f => f.value === options.initial);
    if (current < 0) current = 0;
    let nodes: HTMLElement[] = [];
    let matches: boolean[][] = [];

    function draw() {
        nodes.forEach((node, i) => { node.hidden = !matches[current][i]; });
    }

    function select(value: string) {
        const i = filters.findIndex(f => f.value === value);
        if (signal.aborted || i < 0 || current === i) return;
        current = i;
        controls.setValue(value);
        motion.reposition(nodes, draw);
        options.onChange?.(value, matches[i].filter(Boolean).length);
    }

    // 组合控件的方向键会静默 setValue；键盘导航完成后再读取真实选中项。
    controls.element.addEventListener('keydown', () => select(controls.getValue()), {signal});
    function update(items: readonly T[]) {
        if (signal.aborted) return;
        const next = items.map(item => {
            const card = el('div', 'ui-dx-card');
            card.append(options.render(item));
            return card;
        });
        const matrix = filters.map(f => items.map(f.test));
        motion.cancel();
        matches = matrix;
        nodes = next;
        controls.setItems(filters.map(({value, label}, i) => {
            const count = matches[i].filter(Boolean).length;
            return {value, label, badge: String(count), ariaLabel: label + ' ' + count};
        }), filters[current].value);
        grid.style.setProperty('--ui-dx-rows', String(Math.ceil(nodes.length / 3)));
        grid.style.setProperty('--ui-dx-pairs', String(Math.ceil(nodes.length / 2)));
        grid.style.setProperty('--ui-dx-total', String(nodes.length));
        grid.replaceChildren(...nodes);
        draw();
    }
    update(options.items);
    return {
        element, update, select, getValue: () => filters[current].value,
        dispose() {
            lifetime.abort();
            motion.cancel();
            controls.destroy();
            element.remove();
        },
    };
}
