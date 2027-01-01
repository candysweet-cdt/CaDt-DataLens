// widget-plot.ts：plot 围栏的按需挂载入口，负责图例、滑块、指针与键盘。
// 不持有会话和文件权限。离屏保留数值，交互重绘合并到下一帧。
import {el} from '../dom.ts';
import {createButton, createIconButton} from '../ui/public.ts';
import {createPlotSliders} from './plot-sliders.ts';
import {widgetFrame, type WidgetHost, type WidgetView} from './widget-host.ts';
import type {PlotSpec} from './plot-expression.ts';
import {fitPlotY, movePlot, newPlotView, plotValueLabel, type PlotView} from './plot-geometry.ts';
import {drawPlot} from './plot-render.ts';
export {parsePlotFence} from './plot-expression.ts';

type Navigation = {
    get: () => PlotView;
    set: (next: PlotView) => void;
    chart: () => ReturnType<typeof drawPlot> | undefined;
    reset: () => void;
};

function bindNavigation(stage: HTMLElement, nav: Navigation, signal: AbortSignal) {
    let drag: {id: number; u: number; v: number; view: PlotView} | undefined;
    function location(event: MouseEvent) {
        const chart = nav.chart();
        if (!chart) return;
        const rect = stage.getBoundingClientRect();
        const {left, top, w, h} = chart.box;
        const u = ((event.clientX - rect.left) / rect.width * chart.svg.width.baseVal.value - left) / w;
        const v = 1 - ((event.clientY - rect.top) / rect.height * chart.svg.height.baseVal.value - top) / h;
        return {u, v, inside: u >= 0 && u <= 1 && v >= 0 && v <= 1};
    }
    function end() {
        drag = undefined;
        stage.classList.remove('dragging');
        nav.chart()?.probe();
    }
    stage.tabIndex = 0;
    stage.setAttribute('role', 'group');
    stage.setAttribute('aria-label', '函数图，方向键平移，加减键缩放，Home 重置');
    stage.addEventListener('pointerdown', event => {
        if (event.button !== 0 || !event.isPrimary || drag) return;
        const pos = location(event);
        if (!pos?.inside) return;
        drag = {id: event.pointerId, u: pos.u, v: pos.v, view: nav.get()};
        stage.focus({preventScroll: true});
        if (event.isTrusted && !stage.hasPointerCapture(event.pointerId)) stage.setPointerCapture(event.pointerId);
        stage.classList.add('dragging');
        nav.chart()?.probe();
    }, {signal});
    stage.addEventListener('pointermove', event => {
        const pos = location(event);
        if (!pos) return;
        if (!drag) nav.chart()?.probe(pos.inside ? pos.u : undefined);
        else if (drag.id === event.pointerId) nav.set(movePlot(drag.view, {dx: drag.u - pos.u, dy: drag.v - pos.v}));
    }, {signal});
    stage.addEventListener('pointerleave', () => { if (!drag) end(); }, {signal});
    for (const name of ['pointerup', 'pointercancel', 'lostpointercapture', 'blur']) stage.addEventListener(name, end, {signal});
    stage.addEventListener('wheel', event => {
        const pos = location(event);
        if (!pos?.inside || !event.deltaY || drag) return;
        // 滚过长对话时不截走滚轮。点击图面聚焦后可直接滚轮缩放。
        if (document.activeElement !== stage && !event.ctrlKey) return;
        event.preventDefault();
        event.stopPropagation();
        const scale = event.deltaY > 0 ? 1.2 : 1 / 1.2;
        nav.set(movePlot(nav.get(), {u: pos.u, v: pos.v, scale}));
    }, {passive: false, signal});
    stage.addEventListener('keydown', event => {
        if (event.ctrlKey || event.altKey || event.metaKey) return;
        const view = nav.get();
        switch (event.key) {
            case 'ArrowLeft': nav.set(movePlot(view, {dx: -0.1})); break;
            case 'ArrowRight': nav.set(movePlot(view, {dx: 0.1})); break;
            case 'ArrowUp': nav.set(movePlot(view, {dy: 0.1})); break;
            case 'ArrowDown': nav.set(movePlot(view, {dy: -0.1})); break;
            case '=': case '+': nav.set(movePlot(view, {scale: 0.8})); break;
            case '-': nav.set(movePlot(view, {scale: 1.25})); break;
            case 'Home': nav.reset(); break;
            default: return;
        }
        event.preventDefault();
        event.stopPropagation();
    }, {signal});
    return end;
}

function navigationTools(nav: Navigation, spec: PlotSpec) {
    const tools = el('div', 'ai-plot-tools');
    tools.append(
        createIconButton({icon: 'minus', accessibleName: '缩小', onClick: () => nav.set(movePlot(nav.get(), {scale: 1.4}))}),
        createIconButton({icon: 'plus', accessibleName: '放大', onClick: () => nav.set(movePlot(nav.get(), {scale: 1 / 1.4}))}),
        createIconButton({icon: 'locate', accessibleName: '适应纵轴', onClick: () => {
            const view = nav.get();
            nav.set({...view, y: fitPlotY(spec, view)});
        }}),
        createIconButton({icon: 'refresh', accessibleName: '重置视图和参数', onClick: nav.reset}),
    );
    return tools;
}

export function mountFunctionPlot(host: WidgetHost, spec: PlotSpec): WidgetView {
    const initial = newPlotView(spec);
    let view = initial, visible = false;
    const lifecycle = new AbortController();
    const stage = el('div', 'ai-plot-stage');
    const header = el('div', 'ai-plot-head');
    const legend = el('div', 'ai-plot-legend');
    let chart: ReturnType<typeof drawPlot> | undefined;
    const frame = widgetFrame(draw);
    const nav: Navigation = {
        get: () => view,
        set(next) {
            if (!host.current() || lifecycle.signal.aborted) return;
            view = next;
            if (visible) frame.request();
        },
        chart: () => chart,
        reset: () => restore(initial),
    };
    const switches = spec.curves.map(({label}, i) => {
        if (!host.interactive || spec.curves.length === 1) return el('span', 'ai-plot-key', label);
        return createButton({label, className: 'ai-plot-key', appearance: 'plain', onClick() {
            const shown = [...view.shown];
            shown[i] = !shown[i];
            if (shown.some(Boolean)) nav.set({...view, shown});
        }});
    });
    legend.append(...switches);
    header.append(legend);
    host.body.replaceChildren(header, stage);
    const sliders = host.interactive && spec.sliders.length ? createPlotSliders(spec, nav) : null;
    const end = host.interactive ? bindNavigation(stage, nav, lifecycle.signal) : undefined;
    if (host.interactive) {
        header.append(navigationTools(nav, spec));
        if (sliders) host.body.append(sliders.panel);
    } else if (spec.sliders.length) {
        host.body.append(el('small', 'ai-plot-fixed', spec.sliders.map(s => s.name + ' = ' + plotValueLabel(s.value)).join('   ')));
    }

    function restore(next: PlotView) {
        end?.();
        view = next;
        sliders?.sync(view);
        if (visible) frame.request();
    }
    function draw() {
        if (!visible || !host.current() || lifecycle.signal.aborted) return;
        const width = Math.max(220, stage.clientWidth), height = Math.max(210, stage.clientHeight);
        chart = drawPlot(spec, view, width, height);
        stage.replaceChildren(chart.svg);
        switches.forEach((item, i) => {
            item.style.setProperty('--curve-color', chart!.colors[i]);
            if (item.tagName === 'BUTTON') {
                item.setAttribute('aria-pressed', String(view.shown[i]));
                (item as HTMLButtonElement).disabled = view.shown[i] && view.shown.filter(Boolean).length === 1;
            }
        });
        host.changed();
    }
    return {
        read: () => view,
        restore(next) {
            // 仅同一条消息、同一围栏签名且内容逐字相同的宿主票据可恢复。
            if (next.mode === 'plot' && next.shown.length === spec.curves.length &&
                next.values.length === spec.sliders.length) restore(next);
        },
        visible(on) {
            visible = on;
            if (on) draw();
            else { end?.(); frame.cancel(); }
        },
        resize() {
            if (visible && (chart?.svg.width.baseVal.value !== Math.max(220, stage.clientWidth) ||
                chart.svg.height.baseVal.value !== Math.max(210, stage.clientHeight))) frame.request();
        },
        theme() { if (visible) frame.request(); },
        reset: nav.reset,
        snapshot(transparent) { frame.flush(); return chart?.snapshot(transparent) ?? null; },
        dispose() {
            lifecycle.abort();
            frame.cancel();
            chart = undefined;
        },
    };
}
