// 拖拽排序：沿用 HTML5 内核的几何函数，抓取改用 Pointer Capture。
// DOM 只在确认后变序；取消、数据刷新、失焦都不会把预览顺序提交给宿主。
import {el} from '../dom.ts';
import {createIconButton} from './button.ts';
import {computeDropTarget, computeShifts, type DragAxisRect} from './drag-reorder.ts';
import {checkDataKeys, dataMovement} from './interaction-data-shared.ts';

export type ReorderListItem = {id: string; label: string};
export type ReorderListOptions<T extends ReorderListItem = ReorderListItem> = {
    label: string;
    items: readonly T[];
    /** 每项内容。拖动把手、顺序号和上移/下移按钮由组件管理。 */
    render?: (item: T) => Node | string;
    onChange?: (items: readonly T[], from: number, to: number) => void;
};

function scrollParent(list: HTMLElement) {
    for (let node = list.parentElement; node; node = node.parentElement) {
        if (node.scrollHeight > node.clientHeight && /auto|scroll/.test(getComputedStyle(node).overflowY)) return node;
    }
    return document.scrollingElement;
}

function buildRow<T extends ReorderListItem>(item: T, render?: (item: T) => Node | string) {
    const node = el('li', 'ui-dx-item');
    const rank = el('span', 'ui-dx-rank');
    rank.setAttribute('aria-hidden', 'true');
    const content = el('span', 'ui-dx-task');
    content.title = item.label;
    content.append(render?.(item) ?? item.label);
    const control = (icon: string, action: string) => createIconButton({
        appearance: 'plain', icon, iconSize: 16, className: 'ui-dx-btn', accessibleName: action + ' ' + item.label,
    });
    const grip = control('grip', '抓取');
    grip.classList.add('ui-dx-grip');
    grip.setAttribute('aria-pressed', 'false');
    grip.setAttribute('aria-keyshortcuts', 'Space Enter ArrowUp ArrowDown Home End Escape');
    const up = control('chevron-up', '上移'), down = control('chevron-down', '下移');
    node.append(grip, rank, content, up, down);
    return {node, item, grip, rank, up, down};
}

type Grab = {
    from: number;
    to: number;
    rects: DragAxisRect[];
    pointer?: number;
    origin: number;
    y: number;
    scroller: Element | null;
    lifetime: AbortController;
};

export function createReorderList<T extends ReorderListItem>(options: ReorderListOptions<T>) {
    const element = el('div', 'ui-dx ui-dx-order');
    const list = el('ol', 'ui-dx-list');
    const report = el('div', 'ui-dx-note');
    report.setAttribute('role', 'status');
    list.setAttribute('aria-label', options.label);
    element.append(list, report);
    const motion = dataMovement();
    type Row = ReturnType<typeof buildRow<T>>;
    let rows: Row[] = [];
    let events = new AbortController();
    let grab: Grab | undefined;
    let frame = 0;
    let disposed = false;

    function ranks() {
        rows.forEach(({rank, up, down, grip}, i) => {
            rank.textContent = String(i + 1).padStart(2, '0');
            up.setAttribute('aria-disabled', String(i === 0));
            down.setAttribute('aria-disabled', String(i === rows.length - 1));
            grip.disabled = rows.length < 2;
        });
    }

    function finish(commit: boolean, focus?: HTMLButtonElement) {
        if (!grab) return;
        const {from, to, pointer, lifetime} = grab;
        grab = undefined;
        lifetime.abort();
        cancelAnimationFrame(frame);
        frame = 0;
        const row = rows[from];
        if (pointer !== undefined && row.grip.hasPointerCapture(pointer)) row.grip.releasePointerCapture(pointer);
        row.grip.setAttribute('aria-pressed', 'false');
        const changed = commit && from !== to;
        motion.reposition(rows.map(r => r.node), () => {
            row.node.classList.remove('is-grabbed', 'is-following');
            list.classList.add('is-placing');
            for (const r of rows) r.node.style.removeProperty('transform');
            if (changed) {
                rows.splice(from, 1);
                rows.splice(to, 0, row);
                list.insertBefore(row.node, rows[to + 1]?.node ?? null);
                ranks();
            }
        }, 145);
        list.classList.remove('is-placing');
        focus?.focus({preventScroll: true});
        report.textContent = commit ? row.item.label + ' 已放在第 ' + (to + 1) + ' 位' : '已还原原来的顺序';
        if (changed) options.onChange?.(rows.map(r => r.item), from, to);
    }

    function preview(g: Grab, to: number, delta?: number) {
        const {from, rects} = g;
        const row = rows[from];
        const a = rects[from], b = rects[to];
        if (g.to !== to) {
            const shifts = computeShifts(rects, a.id, {targetId: b.id, before: to < from});
            const pixels = new Map(shifts.map(s => [s.id, s.delta]));
            rows.forEach(({node, item}, i) => {
                if (i !== from) node.style.transform = 'translateY(' + (pixels.get(item.id) ?? 0) + 'px)';
            });
            g.to = to;
        }
        const distance = b.start - a.start + (to > from ? b.size - a.size : 0);
        row.node.style.transform = 'translateY(' + (delta ?? distance) + 'px)';
        const message = '第 ' + (to + 1) + ' 位 · ' + row.item.label + '，松开或空格放下';
        if (report.textContent !== message) report.textContent = message;
    }

    function follow(g: Grab) {
        const {from, rects} = g;
        const own = rects[from], last = rects[rects.length - 1];
        const dy = g.y - list.getBoundingClientRect().top - g.origin;
        const delta = Math.max(rects[0].start - own.start, Math.min(last.start + last.size - own.start - own.size, dy));
        // 用运动方向的前缘越过邻项中线判槽，避免最上方恰好卡在第一项中心而无法置顶。
        const edge = own.start + delta + (dy > 0 ? own.size : 0);
        const hit = computeDropTarget(rects, own.id, edge);
        if (!hit) return;
        const slot = rects.findIndex(r => r.id === hit.targetId);
        const to = slot + Number(!hit.before) - Number(slot > from);
        preview(g, to, delta);
    }

    function scrollEdge() {
        frame = 0;
        if (!grab?.scroller || !list.isConnected) return;
        const {scroller, y} = grab;
        const box = scroller === document.scrollingElement
            ? {top: 0, bottom: window.innerHeight} : scroller.getBoundingClientRect();
        const edge = Math.min(28, (box.bottom - box.top) / 4);
        const delta = Math.min(0, y - box.top - edge) + Math.max(0, y - box.bottom + edge);
        const start = scroller.scrollTop;
        if (delta) scroller.scrollTop += Math.max(-15, Math.min(15, delta / 2));
        if (scroller.scrollTop === start) return;
        follow(grab);
        frame = requestAnimationFrame(scrollEdge);
    }

    function take(row: Row, event?: PointerEvent) {
        if (grab || rows.length < 2) return;
        motion.cancel();
        const top = list.getBoundingClientRect().top;
        const rects = rows.map(({node, item}) => {
            const box = node.getBoundingClientRect();
            return {id: item.id, start: box.top - top, size: box.height};
        });
        const from = rows.indexOf(row);
        if (from < 0) return;
        const lifetime = new AbortController();
        const cancel = () => finish(false);
        window.addEventListener('blur', cancel, {signal: lifetime.signal});
        document.addEventListener('visibilitychange', cancel, {signal: lifetime.signal});
        const y = event?.clientY ?? 0;
        grab = {from, to: from, rects, pointer: event?.pointerId, y, origin: y - top,
            lifetime, scroller: event ? scrollParent(list) : null};
        row.node.classList.add('is-grabbed');
        row.node.classList.toggle('is-following', !!event);
        row.grip.setAttribute('aria-pressed', 'true');
        preview(grab, from);
    }

    function key(row: Row, e: KeyboardEvent) {
        if (e.isComposing) return;
        if (e.key === 'Escape' && grab) {
            e.preventDefault();
            e.stopPropagation();
            finish(false, row.grip);
            return;
        }
        if (grab?.pointer !== undefined) return;
        if (e.key === ' ' || e.key === 'Enter') {
            e.preventDefault();
            if (!e.repeat) grab ? finish(true, row.grip) : take(row);
            return;
        }
        if (!grab || rows[grab.from] !== row) return;
        if (e.key === 'Tab') return finish(false);
        const target: Record<string, number> = {ArrowDown: grab.to + 1, ArrowUp: grab.to - 1, Home: 0, End: rows.length - 1};
        if (!Object.hasOwn(target, e.key)) return;
        e.preventDefault();
        e.stopPropagation();
        const to = Math.max(0, Math.min(rows.length - 1, target[e.key]));
        preview(grab, to);
        const box = list.getBoundingClientRect();
        const slot = grab.rects[to];
        const parent = scrollParent(list);
        if (!parent) return;
        const viewport = parent === document.scrollingElement
            ? {top: 0, bottom: window.innerHeight} : parent.getBoundingClientRect();
        const top = box.top + slot.start;
        parent.scrollTop += Math.min(0, top - viewport.top) + Math.max(0, top + slot.size - viewport.bottom);
    }

    function bind(row: Row) {
        const {grip, up, down} = row;
        const {signal} = events;
        grip.addEventListener('keydown', e => key(row, e), {signal});
        grip.addEventListener('blur', () => { if (grab && rows[grab.from] === row) finish(false); }, {signal});
        grip.addEventListener('click', e => {
            if (e.detail === 0 && !e.pointerType) grab ? finish(true, grip) : take(row);
        }, {signal});
        grip.addEventListener('pointerdown', e => {
            if (!e.isPrimary || e.button !== 0 || grab || rows.length < 2) return;
            e.preventDefault();
            grip.focus({preventScroll: true});
            try { grip.setPointerCapture(e.pointerId); }
            catch { return; }
            take(row, e);
        }, {signal});
        grip.addEventListener('pointermove', e => {
            if (!grab || grab.pointer !== e.pointerId || rows[grab.from] !== row) return;
            grab.y = e.clientY;
            follow(grab);
            if (!frame) frame = requestAnimationFrame(scrollEdge);
        }, {signal});
        grip.addEventListener('pointerup', e => {
            if (!grab || grab.pointer !== e.pointerId || rows[grab.from] !== row) return;
            grab.y = e.clientY;
            follow(grab);
            finish(true, grip);
        }, {signal});
        const abort = (e: PointerEvent) => {
            if (grab && grab.pointer === e.pointerId && rows[grab.from] === row) finish(false);
        };
        grip.addEventListener('lostpointercapture', abort, {signal});
        grip.addEventListener('pointercancel', abort, {signal});
        for (const arrow of [up, down]) {
            arrow.addEventListener('click', () => {
                if (grab) finish(false);
                if (arrow.getAttribute('aria-disabled') === 'true') return;
                take(row);
                if (grab) {
                    const state: Grab = grab;
                    state.to = state.from + (arrow === up ? -1 : 1);
                    finish(true, arrow);
                }
            }, {signal});
        }
    }

    function update(items: readonly T[]) {
        if (disposed) return;
        checkDataKeys(items.map(item => item.id));
        const next = items.map(item => buildRow(item, options.render));
        finish(false);
        motion.cancel();
        events.abort();
        events = new AbortController();
        rows = next;
        rows.forEach(bind);
        list.replaceChildren(...rows.map(r => r.node));
        report.textContent = '';
        ranks();
    }
    update(options.items);
    return {
        element, update, getItems: () => rows.map(r => r.item),
        dispose() {
            disposed = true;
            events.abort();
            finish(false);
            motion.cancel();
            element.remove();
        },
    };
}
