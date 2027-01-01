// widget-plot3d.ts：三维函数卡片的交互、快照和可见性管理。
// 离屏只保留数值状态，恢复时按当前画布布局重新采样。
import {el} from '../dom.ts';
import {createIconButton} from '../ui/public.ts';
import {widgetButton, widgetFrame, widgetPalette, type WidgetHost, type WidgetState, type WidgetView} from './widget-host.ts';
import {modelSvg} from './model-render.ts';
import {ensureThree} from './three-loader.ts';
import {createPlotSliders} from './plot-sliders.ts';
import {surfacePose, type PlotSurfaceSpec} from './plot-surface.ts';
import {createSurfaceScene} from './plot3d-scene.ts';
export {parsePlot3D} from './plot-expression.ts';

type View = Extract<WidgetState, {mode: 'plot3d'}>;
type Controls = {
    move(dx: number, dy: number, factor?: number): void;
    reset(): void;
    probe(u?: number, v?: number): void;
};

function bind(canvas: HTMLCanvasElement, controls: Controls, signal: AbortSignal) {
    let drag: {id: number; x: number; y: number} | undefined;
    canvas.tabIndex = 0;
    canvas.setAttribute('aria-label', '三维函数图，拖动或方向键旋转，滚轮或加减键缩放，Home 重置');
    canvas.addEventListener('pointerdown', e => {
        if (e.button !== 0 || !e.isPrimary) return;
        canvas.focus({preventScroll: true});
        drag = {id: e.pointerId, x: e.clientX, y: e.clientY};
        if (e.isTrusted && !canvas.hasPointerCapture(e.pointerId)) canvas.setPointerCapture(e.pointerId);
        controls.probe();
    }, {signal});
    canvas.addEventListener('pointermove', e => {
        if (!drag) {
            const r = canvas.getBoundingClientRect();
            controls.probe((e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height);
        } else if (drag.id === e.pointerId) {
            controls.move((drag.x - e.clientX) * .5, (e.clientY - drag.y) * .5);
            drag.x = e.clientX; drag.y = e.clientY;
        }
    }, {signal});
    const stop = () => { drag = undefined; controls.probe(); };
    for (const name of ['pointerup','pointercancel','lostpointercapture','blur']) canvas.addEventListener(name, stop, {signal});
    canvas.addEventListener('pointerleave', () => controls.probe(), {signal});
    canvas.addEventListener('dblclick', controls.reset, {signal});
    canvas.addEventListener('wheel', e => {
        if (!e.deltaY || (document.activeElement !== canvas && !e.ctrlKey)) return;
        e.preventDefault(); e.stopPropagation();
        controls.move(0, 0, e.deltaY > 0 ? 1 / 1.15 : 1.15);
    }, {signal, passive: false});
    canvas.addEventListener('keydown', e => {
        if (e.ctrlKey || e.metaKey || e.altKey) return;
        switch (e.key) {
            case 'ArrowLeft': controls.move(6, 0); break;
            case 'ArrowRight': controls.move(-6, 0); break;
            case 'ArrowUp': controls.move(0, -6); break;
            case 'ArrowDown': controls.move(0, 6); break;
            case '+': case '=': controls.move(0, 0, 1.2); break;
            case '-': controls.move(0, 0, 1 / 1.2); break;
            case 'Home': controls.reset(); break;
            default: return;
        }
        e.preventDefault(); e.stopPropagation();
    }, {signal});
    return stop;
}

export function mountPlot3D(host: WidgetHost, spec: PlotSurfaceSpec): WidgetView {
    const initial: View = {mode: 'plot3d', version: 1, yaw: -54, pitch: 32, zoom: 1, wire: false,
        values: spec.sliders.map(s => s.value)};
    let view = initial, scene: ReturnType<typeof createSurfaceScene> | undefined;
    let visible = false, epoch = 0, message = '', width = 0, height = 0;
    const life = new AbortController();
    const header = el('div', 'ai-plot-head');
    const formula = el('div', 'ai-plot-legend', spec.label);
    const stage = el('div', 'ai-surface-stage');
    const canvas = document.createElement('canvas');
    const readout = el('div', 'ai-surface-readout');
    const frame = widgetFrame(draw);
    const sliders = host.interactive && spec.sliders.length ? createPlotSliders(spec, {get: () => view, set}) : null;
    const reset = () => { set(initial); sliders?.sync(initial); };
    const wire = widgetButton('线框', () => set({...view, wire: !view.wire}));
    let cursor: [number, number] | undefined;
    const hover = widgetFrame(() => {
        const hit = cursor && scene?.pick(...cursor);
        readout.textContent = hit || message;
    });
    const controls: Controls = {
        move(dx, dy, factor) { set(surfacePose(view, dx, dy, factor)); },
        reset,
        probe(u, v) {
            cursor = u == null || v == null ? undefined : [u, v];
            if (cursor) hover.request();
            else { hover.cancel(); readout.textContent = message; }
        },
    };
    const stop = host.interactive ? bind(canvas, controls, life.signal) : undefined;
    header.append(formula);
    if (host.interactive) {
        const tools = el('div', 'ai-plot-tools');
        tools.append(wire,
            createIconButton({icon: 'minus', accessibleName: '缩小', onClick: () => controls.move(0, 0, .8)}),
            createIconButton({icon: 'plus', accessibleName: '放大', onClick: () => controls.move(0, 0, 1.25)}),
            createIconButton({icon: 'refresh', accessibleName: '重置视角和参数', onClick: reset}));
        header.append(tools);
    }
    stage.append(canvas);
    host.body.replaceChildren(header, stage, readout);
    if (sliders) host.body.append(sliders.panel);
    else if (spec.sliders.length) host.body.append(el('small', 'ai-plot-fixed', spec.sliders.map(s => s.name + ' = ' + s.value).join('   ')));

    function set(next: View) {
        view = next;
        wire.setAttribute('aria-pressed', String(view.wire));
        controls.probe();
        if (scene && visible) frame.request();
    }
    function draw() {
        if (!visible || !scene || !host.current()) return;
        width = stage.clientWidth; height = stage.clientHeight;
        if (!width || !height) return;
        const result = scene.draw(view, width, height);
        message = result.note;
        readout.textContent = message;
        host.changed(result.ready);
    }
    async function show(ticket: number) {
        readout.textContent = '正在绘制曲面…';
        try {
            const lib = await ensureThree();
            if (ticket !== epoch || !visible || !host.current()) return;
            scene = createSurfaceScene(lib, canvas, spec, draw);
            draw();
        } catch (err) {
            if (ticket !== epoch) return;
            hide();
            readout.textContent = '三维函数图不可用 · ' + (err as Error).message;
        }
    }
    function hide() {
        visible = false; epoch++;
        stop?.(); hover.cancel(); frame.cancel();
        scene?.dispose(); scene = undefined;
        canvas.width = canvas.height = 1;
        host.changed(false);
    }
    set(initial);
    return {
        read: () => view,
        restore(next) {
            if (next.mode !== 'plot3d' || next.values.length !== spec.sliders.length) return;
            set(next);
            sliders?.sync(next);
        },
        reset,
        visible(on) {
            if (!on) { hide(); return; }
            visible = true;
            void show(++epoch);
        },
        resize() { if (scene && (stage.clientWidth !== width || stage.clientHeight !== height)) frame.request(); },
        theme() { if (visible && scene) frame.request(); },
        snapshot(transparent) {
            frame.flush();
            if (!scene || !width || !height) return null;
            return modelSvg(canvas.toDataURL('image/png'), width, height, transparent ? undefined : widgetPalette().bg);
        },
        dispose() { life.abort(); hide(); },
    };
}
