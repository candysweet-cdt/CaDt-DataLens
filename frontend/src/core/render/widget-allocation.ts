// allocation v1：只接受容量、初值和步长，卡内唯一可变值是整数档位。
// 展示、读屏、导出都从同一个定点计算结果产生；没有设备读写。
import {createSlider} from '../ui/public.ts';
import {VISUAL_BUDGET, visualFigure} from './visual-spec.ts';
import {widgetButton, widgetFrame, widgetPalette, type WidgetHost, type WidgetView} from './widget-host.ts';

function fields(value: unknown, keys: string[]): asserts value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        Object.keys(value).length !== keys.length || keys.some(k => !Object.hasOwn(value, k))) {
        throw new Error('显存分配的字段不符合 v1 规范');
    }
}

function milli(value: unknown) {
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error('显存值必须是有限数字');
    const scaled = Math.round(value * 1000);
    if (!Number.isSafeInteger(scaled) || scaled / 1000 !== value) throw new Error('仅支持千分之一 GiB 精度');
    return scaled;
}

export function parseAllocation(code: string) {
    const data: unknown = JSON.parse(code);
    fields(data, ['version', 'kind', 'unit', 'capacity', 'allocated']);
    if (data.version !== 1 || data.kind !== 'allocation' || data.unit !== 'GiB') throw new Error('仅支持 allocation v1 / GiB');
    fields(data.allocated, ['value', 'step']);
    // 即使 JSON.parse 把超长小数舍入到整档，也不默认接受。
    for (const token of code.matchAll(/"(?:[^"\\]|\\.)*"|(-?\d+(?:\.\d+)?(?:[Ee][+-]?\d+)?)/g)) {
        if (!token[1]) continue;
        const [base, exponent] = token[1].toLowerCase().split('e');
        const digits = (base.split('.')[1] || '').length;
        const n = Number(exponent || 0) - digits + 3;
        if (n < 0 || n > 18 || base.length > 22 ||
            BigInt(base.replace('.', '')) * 10n ** BigInt(n) !== BigInt(milli(Number(token[1])))) {
            throw new Error('显存值必须能精确表示，最多三位小数');
        }
    }
    const capacity = milli(data.capacity), value = milli(data.allocated.value), step = milli(data.allocated.step);
    if (capacity <= 0 || step <= 0 || value < 0 || value > capacity) throw new Error('容量和步长必须为正，分配量须在容量内');
    if (capacity % step || value % step) throw new Error('容量与初值须对齐步长');
    if (capacity / step > VISUAL_BUDGET.allocationTicks) throw new Error('显存档位过多');
    return Object.freeze({capacity, step, max: capacity / step, initial: value / step});
}
type Allocation = ReturnType<typeof parseAllocation>;

function gib(n: number) {
    const part = String(Math.abs(n) % 1000).padStart(3, '0').replace(/0+$/, '');
    return (n < 0 ? '−' : '') + Math.trunc(Math.abs(n) / 1000) + (part ? '.' + part : '') + ' GiB';
}
export function allocationValues(spec: Allocation, tick: number) {
    if (!Number.isInteger(tick) || tick < 0 || tick > spec.max) throw new Error('分配档位越界');
    const value = tick * spec.step, delta = (tick - spec.initial) * spec.step;
    return {used: gib(value), free: gib(spec.capacity - value), capacity: gib(spec.capacity),
        percent: Math.round(tick * 1000 / spec.max) / 10 + '%', fraction: tick / spec.max,
        change: (delta > 0 ? '+' : '') + gib(delta)};
}

export function allocationSvg(spec: Allocation, tick: number) {
    const a = allocationValues(spec, tick), p = widgetPalette();
    return visualFigure(680, 168,
        '<rect width="680" height="168" fill="' + p.bg + '"/>' +
        '<g font-family="sans-serif" font-size="16" fill="' + p.ink + '">' +
        '<text x="24" y="34">显存分配 · ' + a.capacity + '</text><text x="656" y="34" text-anchor="end">' + a.percent + '</text>' +
        '<rect x="24" y="54" width="632" height="14" rx="7" fill="' + p.line + '"/>' +
        '<rect x="24" y="54" width="' + 632 * a.fraction + '" height="14" rx="7" fill="' + p.accent + '"/>' +
        '<text x="24" y="104">已分配 ' + a.used + '</text><text x="656" y="104" text-anchor="end">剩余 ' + a.free + '</text>' +
        '<text x="24" y="140" fill="' + p.mute + '">相对初值 ' + a.change + ' · 仅演示</text></g>');
}

export function mountAllocation(host: WidgetHost, spec: Allocation): WidgetView {
    let tick = spec.initial;
    const card = document.createElement('div');
    card.className = 'ai-widget-allocation';
    const title = document.createElement('strong'), percent = document.createElement('strong');
    const header = document.createElement('div'), row = document.createElement('div'), footer = document.createElement('div');
    const used = document.createElement('span'), free = document.createElement('span'), difference = document.createElement('small');
    const track = document.createElement('div'), fill = document.createElement('div');
    track.className = 'ai-allocation-track';
    track.append(fill);
    title.textContent = '显存分配 · ' + gib(spec.capacity);
    header.append(title, percent);
    row.append(used, free);
    footer.append(difference);
    card.append(header, track, row);
    const frame = widgetFrame(draw);
    const slider = host.interactive ? createSlider({
        min: 0, max: spec.max, step: 1, value: tick, showValue: false, attrs: {'aria-label': '已分配显存'},
        onInput(value: number) { tick = value; frame.request(); },
    }) : null;
    function draw() {
        const a = allocationValues(spec, tick);
        used.textContent = '已分配 ' + a.used;
        free.textContent = '剩余 ' + a.free;
        percent.textContent = a.percent;
        difference.textContent = '相对初值 ' + a.change + ' · 仅演示';
        fill.style.transform = 'scaleX(' + a.fraction + ')';
        slider?.control.setAttribute('aria-valuetext', a.used + '，剩余 ' + a.free);
    }
    function reset() { frame.cancel(); tick = spec.initial; slider?.setValue(tick); draw(); }
    if (slider) {
        card.append(slider.element);
        footer.append(widgetButton('复位', reset));
    }
    card.append(footer);
    draw();
    host.body.replaceChildren(card);
    return {
        read() { frame.flush(); return {version:1, mode:'allocation', tick}; },
        restore(state) {
            if (state.mode !== 'allocation' || !Number.isInteger(state.tick) || state.tick < 0 || state.tick > spec.max) return;
            frame.cancel(); tick = state.tick; slider?.setValue(tick); draw();
        },
        snapshot() { frame.flush(); return allocationSvg(spec, tick); },
        theme: draw, reset, visible(on) { if (!on) frame.flush(); }, dispose: frame.cancel,
    };
}
