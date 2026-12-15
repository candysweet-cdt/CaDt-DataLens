// 只接收数据和展示参数，不读取业务配置。容量环和分段仪表共用量程、越界和阈值语义。
// 每个实例只更新自己的文本与图形，不要求调用方重建 DOM。
import {el} from '../dom.ts';
import {createButton} from './button.ts';

const numeric = (n: number) => n.toLocaleString(undefined, {maximumFractionDigits: 6});

export type ValueFlashOptions = {
    label: string;
    value: number;
    format?: (n: number) => string;
    formatDelta?: (absoluteDelta: number) => string;
    durationMs?: number;
};

export function createValueFlash(options: ValueFlashOptions) {
    const element = el('div', 'ui-dx ui-dx-flash');
    const reading = el('strong', 'ui-dx-number');
    const delta = el('span', 'ui-dx-delta');
    const format = options.format ?? numeric;
    element.setAttribute('role', 'status');
    element.setAttribute('aria-atomic', 'true');
    element.append(el('span', 'ui-dx-note', options.label), reading, delta);
    let current: number | undefined;
    let timeout = 0;
    let disposed = false;

    function clear() {
        window.clearTimeout(timeout);
        delta.textContent = '';
        delete element.dataset.trend;
    }
    function update(value: number) {
        if (disposed || value === current) return;
        clear();
        const previous = current;
        current = Number.isFinite(value) ? value : undefined;
        reading.textContent = current === undefined ? '—' : format(current);
        if (previous === undefined || current === undefined) return;
        const up = current > previous;
        const gap = Math.abs(current - previous);
        element.dataset.trend = up ? 'up' : 'down';
        delta.textContent = (up ? '↑ +' : '↓ −') + (options.formatDelta ?? numeric)(gap);
        timeout = window.setTimeout(clear, Math.max(0, options.durationMs ?? 1100));
    }
    update(options.value);
    return {
        element, update,
        dispose() { disposed = true; clear(); element.remove(); },
    };
}

export type QuotaRingOptions = {
    label: string;
    value: number;
    max: number;
    unit?: string;
    /** 0 到 1 之间的占比，默认 0.70 / 0.90。 */
    warnAt?: number;
    criticalAt?: number;
    format?: (n: number) => string;
};
export type SegmentMeterOptions = QuotaRingOptions & {segments?: number};

function makeMeter(options: QuotaRingOptions, segments?: number) {
    const {label, unit, warnAt = .7, criticalAt = .9, format = numeric} = options;
    if (!(warnAt >= 0 && warnAt <= criticalAt && criticalAt <= 1)) {
        throw new RangeError('Expected 0 <= warnAt <= criticalAt <= 1');
    }
    const element = el('div', segments ? 'ui-dx ui-dx-segments' : 'ui-dx ui-dx-quota');
    const meter = el('div', segments ? 'ui-dx-track' : 'ui-dx-ring');
    const percentage = el('strong', 'ui-dx-percent');
    const description = el('div', 'ui-dx-details');
    const reading = el('span', 'ui-dx-note');
    const status = el('strong', 'ui-dx-status');
    meter.setAttribute('role', 'meter');
    meter.setAttribute('aria-label', label);
    meter.setAttribute('aria-valuemin', '0');
    description.append(el('span', '', label), reading, status);
    const band = (n: number) => n >= criticalAt ? 'critical' : n >= warnAt ? 'warn' : 'normal';
    let paint: (fraction: number) => void;
    if (segments) {
        const bars = Array.from({length: segments}, (_, i) => {
            const bar = el('i');
            bar.dataset.band = band(i / segments);
            return bar;
        });
        meter.style.setProperty('--ui-dx-count', String(segments));
        meter.append(...bars);
        paint = fraction => {
            const count = Math.round(fraction * segments);
            bars.forEach((bar, i) => bar.classList.toggle('is-on', i < count));
        };
        const thresholds = el('span', 'ui-dx-note',
            '提醒 ' + numeric(warnAt * 100) + '% · 紧张 ' + numeric(criticalAt * 100) + '%');
        element.append(description, meter, percentage, thresholds);
    } else {
        const ns = 'http://www.w3.org/2000/svg';
        const svg = document.createElementNS(ns, 'svg');
        svg.setAttribute('viewBox', '0 0 100 100');
        svg.setAttribute('aria-hidden', 'true');
        const arc = document.createElementNS(ns, 'circle');
        arc.setAttribute('cx', '50');
        arc.setAttribute('cy', '50');
        arc.setAttribute('r', '44');
        arc.setAttribute('pathLength', '100');
        svg.append(arc.cloneNode(), arc);
        meter.append(svg, percentage);
        element.append(meter, description);
        paint = fraction => {
            arc.style.strokeDashoffset = String((1 - fraction) * 100);
            arc.style.visibility = fraction > 0 ? 'visible' : 'hidden';
        };
    }
    let disposed = false;
    let limit = options.max;
    const suffix = unit ? ' ' + unit : '';
    function update(value: number, max = limit) {
        if (disposed) return;
        if (!Number.isFinite(value) || !Number.isFinite(max) || max <= 0) {
            throw new RangeError('Meter requires a finite value and positive finite maximum');
        }
        limit = max;
        const used = Math.max(0, value);
        const ratio = used / max;
        const state = band(ratio);
        const pct = (ratio * 100).toLocaleString(undefined, {maximumFractionDigits: 1}) + '%';
        const text = state === 'critical' ? '紧张' : state === 'warn' ? '注意余量' : '充足';
        element.dataset.band = state;
        percentage.textContent = pct;
        reading.textContent = format(used) + ' / ' + format(max) + suffix;
        status.textContent = used > max
            ? '已超出 ' + format(used - max) + suffix
            : text + ' · 剩余 ' + format(max - used) + suffix;
        meter.setAttribute('aria-valuemax', String(max));
        meter.setAttribute('aria-valuenow', String(Math.min(max, used)));
        meter.setAttribute('aria-valuetext', pct + '，' + reading.textContent + '，' + status.textContent);
        paint(Math.min(1, ratio));
    }
    update(options.value);
    return {
        element, update,
        dispose() { disposed = true; element.remove(); },
    };
}

export function createQuotaRing(options: QuotaRingOptions) {
    return makeMeter(options);
}

export function createSegmentMeter(options: SegmentMeterOptions) {
    const count = options.segments ?? 50;
    if (!Number.isInteger(count) || count < 1 || count > 200) throw new RangeError('Expected 1–200 segments');
    return makeMeter(options, count);
}

export type HeatCell = {label: string; count: number; level?: 0 | 1 | 2 | 3 | 4};
export type HeatCellsOptions = {
    label: string;
    /** 按时间先后排列，每列默认 7 个；日期名称由调用方决定，不强制时区。 */
    cells: readonly HeatCell[];
    unit?: string;
    rows?: number;
    onSelect?: (cell: HeatCell, index: number) => void;
};

export function createHeatCells(options: HeatCellsOptions) {
    const {rows = 7, unit = '次'} = options;
    if (!Number.isInteger(rows) || rows < 1 || rows > 31) throw new RangeError('Expected 1–31 rows');
    const element = el('div', 'ui-dx ui-dx-heat');
    const heading = el('div', 'ui-dx-spread');
    const total = el('span', 'ui-dx-note');
    const region = el('div', 'ui-dx-scroll');
    const grid = el('div', 'ui-dx-cells');
    const footer = el('div', 'ui-dx-spread');
    const detail = el('span', 'ui-dx-readout');
    const scale = el('div', 'ui-dx-scale ui-dx-note', '少');
    for (let i = 0; i <= 4; i++) {
        const sample = el('i');
        sample.dataset.heat = String(i);
        scale.append(sample);
    }
    scale.append('多');
    grid.setAttribute('role', 'group');
    grid.setAttribute('aria-label', options.label);
    grid.style.setProperty('--ui-dx-height', String(rows));
    heading.append(el('strong', '', options.label), total);
    region.append(grid);
    footer.append(detail, scale);
    element.append(heading, region, footer);
    let buttons: HTMLButtonElement[] = [];
    let cursor = -1, active = -1;
    let eventGroup = new AbortController();
    let disposed = false;

    function inspect(i: number) {
        if (active === i) return;
        buttons[active]?.classList.remove('is-inspected');
        active = i;
        buttons[active]?.classList.add('is-inspected');
        detail.textContent = buttons[active]?.getAttribute('aria-label') ?? '—';
    }
    function select(i: number) {
        if (cursor >= 0) buttons[cursor].tabIndex = -1;
        cursor = i;
        if (cursor >= 0) buttons[cursor].tabIndex = 0;
        inspect(i);
    }
    function cellButton(cell: HeatCell, i: number, peak: number) {
        const {signal} = eventGroup;
        const name = cell.label + ' · ' + numeric(cell.count) + ' ' + unit;
        const button = createButton({appearance: 'plain', label: name});
        button.setAttribute('aria-label', name);
        button.textContent = '';
        button.tabIndex = -1;
        button.dataset.heat = String(cell.level ?? Math.ceil(4 * (cell.count / peak)));
        button.addEventListener('pointerenter', () => inspect(i), {signal});
        button.addEventListener('focus', () => select(i), {signal});
        button.addEventListener('click', () => {
            select(i);
            options.onSelect?.(cell, i);
        }, {signal});
        button.addEventListener('keydown', e => {
            const last = buttons.length - 1;
            const targets: Record<string, number> = {
                ArrowRight: i + rows, ArrowLeft: i - rows, ArrowUp: i - 1, ArrowDown: i + 1, Home: 0, End: last,
            };
            if (!Object.hasOwn(targets, e.key)) return;
            e.preventDefault();
            e.stopPropagation();
            buttons[Math.min(last, Math.max(0, targets[e.key]))].focus();
        }, {signal});
        return button;
    }
    function update(cells: readonly HeatCell[]) {
        if (disposed) return;
        if (cells.some(c => !Number.isFinite(c.count) || c.count < 0)) {
            throw new RangeError('Heat cell counts must be finite and non-negative');
        }
        const focus = grid.contains(document.activeElement);
        const index = focus ? Math.min(cursor, cells.length - 1) : cells.length - 1;
        eventGroup.abort();
        eventGroup = new AbortController();
        const peak = cells.reduce((max, c) => Math.max(max, c.count), 1);
        buttons = cells.map((c, i) => cellButton(c, i, peak));
        cursor = active = -1;
        grid.replaceChildren(...buttons);
        grid.addEventListener('pointerleave', () => inspect(cursor), {signal: eventGroup.signal});
        total.textContent = numeric(cells.reduce((sum, c) => sum + c.count, 0)) + ' ' + unit;
        detail.textContent = '—';
        select(index);
        if (focus) buttons[index]?.focus({preventScroll: true});
    }
    update(options.cells);
    return {
        element, update,
        dispose() { disposed = true; eventGroup.abort(); element.remove(); },
    };
}
