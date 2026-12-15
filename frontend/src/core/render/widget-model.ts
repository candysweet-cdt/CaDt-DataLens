// widget-model.ts：只对显式 model interactive 提供宿主旋转，独立预览不互写。
// 默认封面、用户激活、抢占降级三条路径共享同一份有限几何，不解释任何模型指令。
import {createSlider} from '../ui/public.ts';
import {MAX_FENCE_TRIANGLES, parseModelText} from './model-parse.ts';
import {requestModelCover, modelSvg} from './model-render.ts';
import {acquireModelLease, createModelScene, type ModelScene, type ModelLease} from './model-scene.ts';
import {ensureThree} from './three-loader.ts';
import {widgetButton, widgetFrame, widgetPalette, type WidgetHost, type WidgetView} from './widget-host.ts';

export function parseInlineModel(code: string) {
    const format = /^\s*v\s+\S/m.test(code) ? 'obj' : 'stl';
    for (const line of code.split(/\r?\n/)) {
        const raw = line.trim();
        if (!raw || raw[0] === '#') continue;
        const [key, ...values] = raw.split(/\s+/);
        if (format === 'obj') {
            if (!['v', 'f','vn','vt','g','o','s'].includes(key)) throw new Error('OBJ 仅支持内联几何，不支持外部资源');
            if (key === 'v' && (values.length !== 3 || values.some(v => !Number.isFinite(Number(v))))) throw new Error('OBJ 顶点格式错误');
            if (key === 'f' && (values.length < 3 || values.some(v => !/^-?\d+(?:\/-?\d*)?(?:\/-?\d+)?$/.test(v)))) throw new Error('OBJ 面格式错误');
        } else if (!/^(?:solid|endsolid|facet|outer|vertex|endloop|endfacet)\b/i.test(raw)) {
            throw new Error('仅支持 ASCII STL 顶点和三角面');
        }
    }
    const positions = parseModelText(code, MAX_FENCE_TRIANGLES);
    if (positions.length % 9 || positions.some(n => !Number.isFinite(n))) throw new Error('顶点超出可表示范围');
    return Object.freeze({positions, format});
}

export function modelAngles(yaw: number, pitch: number) {
    return {yaw: ((Math.round(yaw) % 360) + 360) % 360, pitch: Math.min(90, Math.max(-90, Math.round(pitch)))};
}

function bindModelCanvas(canvas: HTMLCanvasElement, controls: {
    rotate(x: number, y: number): void; reset(): void; exit(): void;
}) {
    canvas.tabIndex = 0;
    canvas.setAttribute('aria-label', '拖动或方向键旋转，Home 复位，Esc 退出旋转');
    let drag: {x: number; y: number; id: number} | null = null;
    canvas.addEventListener('pointerdown', e => {
        if (e.button !== 0 || !e.isPrimary) return;
        drag = {x: e.clientX, y: e.clientY, id: e.pointerId};
        canvas.focus({preventScroll: true});
        if (canvas.hasPointerCapture(e.pointerId) || !e.isTrusted) return;
        canvas.setPointerCapture(e.pointerId);
    });
    canvas.addEventListener('pointermove', e => {
        if (!drag || drag.id !== e.pointerId) return;
        const dx = Math.round((e.clientX - drag.x) * .6), dy = Math.round((e.clientY - drag.y) * .6);
        drag.x += dx / .6; drag.y += dy / .6;
        controls.rotate(dx, dy);
    });
    const stop = () => { drag = null; };
    for (const name of ['pointercancel','pointerup','lostpointercapture','blur']) canvas.addEventListener(name, stop);
    canvas.addEventListener('dblclick', controls.reset);
    canvas.addEventListener('keydown', e => {
        const step = e.shiftKey ? 15 : 5;
        switch (e.key) {
        case 'ArrowLeft': controls.rotate(-step, 0); break;
        case 'ArrowRight': controls.rotate(step, 0); break;
        case 'ArrowUp': controls.rotate(0, -step); break;
        case 'ArrowDown': controls.rotate(0, step); break;
        case 'Home': controls.reset(); break;
        case 'Escape': controls.exit(); break;
        default: return;
        }
        e.preventDefault(); e.stopPropagation();
    });
}

export function mountInlineModel(host: WidgetHost, spec: ReturnType<typeof parseInlineModel>): WidgetView {
    const stage = document.createElement('div'), actions = document.createElement('div'), controls = document.createElement('div');
    const info = document.createElement('small');
    actions.className = controls.className = 'ai-widget-model-controls';
    stage.className = 'ai-widget-model-stage';
    const summary = spec.format.toUpperCase() + ' · ' + spec.positions.length / 9 + ' 个三角面';
    const image = document.createElement('img');
    image.alt = summary + ' · 默认视角';
    let angles = modelAngles(0, 0), cover = '', visible = false, disposed = false;
    let pending: AbortController | undefined, lease: ModelLease | null = null, scene: ModelScene | null = null;
    const pose = () => ({yaw: angles.yaw * Math.PI / 180, pitch: angles.pitch * Math.PI / 180, zoom: 1});
    const frame = widgetFrame(() => {
        if (visible && host.current() && lease?.valid() && scene) {
            try { scene.draw(stage.clientWidth, stage.clientHeight, pose()); }
            catch { deactivate('无法绘制，请重试'); }
        }
    });
    function slider(name: string, key: 'yaw' | 'pitch', min: number, max: number) {
        const label = document.createElement('label');
        const s = createSlider({min, max, step: 1, value: 0, format: (n: number) => n + '°',
            attrs: {'aria-label': name}, onInput: (n: number) => setAngles(key === 'yaw' ? n : angles.yaw, key === 'pitch' ? n : angles.pitch)});
        label.append(name, s.element);
        controls.append(label);
        return s;
    }
    const horizontal = host.interactive ? slider('水平旋转', 'yaw', 0, 359) : null;
    const vertical = host.interactive ? slider('垂直旋转', 'pitch', -90, 90) : null;
    function setAngles(yaw: number, pitch: number) {
        angles = modelAngles(yaw, pitch);
        horizontal?.setValue(angles.yaw); vertical?.setValue(angles.pitch);
        horizontal?.control.setAttribute('aria-valuetext', angles.yaw + ' 度');
        vertical?.control.setAttribute('aria-valuetext', angles.pitch + ' 度');
        if (scene) frame.request();
    }
    function reset() { setAngles(0, 0); }
    function exit() { deactivate(''); toggle.focus({preventScroll: true}); }
    const toggle = widgetButton('交互旋转', () => { if (lease) exit(); else void activate(); });
    const resetButton = widgetButton('复位', reset);
    controls.append(resetButton);
    actions.append(info);
    if (host.interactive) actions.append(toggle);
    function fallback(note = '') {
        stage.hidden = !cover;
        controls.hidden = true;
        if (cover) { image.src = cover; stage.replaceChildren(image); }
        else stage.replaceChildren();
        toggle.textContent = '交互旋转';
        info.textContent = summary + (cover ? ' · 默认视角' : '') + (note ? ' · ' + note : '');
        host.changed(!!cover);
    }
    function deactivate(note: string) {
        frame.cancel();
        pending?.abort(); pending = undefined;
        scene?.dispose(); scene = null;
        lease?.release(); lease = null;
        if (!disposed) fallback(note);
    }
    function requestCover() {
        if (cover || lease || pending || !visible) return;
        const token = pending = new AbortController();
        fallback('等待封面');
        requestModelCover(spec.positions, token.signal).then(png => {
            if (token.signal.aborted || !host.current() || !visible) return;
            cover = png;
            fallback();
        }, () => {
            if (!token.signal.aborted) fallback('封面不可用，可查看源码');
        }).finally(() => { if (pending === token) pending = undefined; });
    }
    async function activate() {
        if (!visible || !host.current()) return;
        const token = acquireModelLease('card', () => deactivate('已暂停'));
        if (!token) { fallback('独立预览正在使用 3D'); return; }
        pending?.abort(); pending = undefined;
        lease = token;
        toggle.textContent = '取消旋转';
        info.textContent = summary + ' · 加载中';
        try {
            const THREE = await ensureThree();
            if (!token.valid()) return;
            stage.hidden = false;
            if (!visible || !host.current() || document.hidden || !stage.clientWidth || !stage.clientHeight) {
                deactivate('等待可见布局'); return;
            }
            scene = createModelScene(THREE, spec.positions, () => deactivate('上下文已丢失，请重试'));
            if (!scene.draw(stage.clientWidth, stage.clientHeight, pose()) || !token.valid()) {
                deactivate('当前设备无法绘制'); return;
            }
            bindModelCanvas(scene.canvas, {rotate: (x, y) => setAngles(angles.yaw + x, angles.pitch + y), reset, exit});
            stage.replaceChildren(scene.canvas);
            scene.canvas.focus({preventScroll: true});
            controls.hidden = false;
            info.textContent = summary + ' · 方向键旋转 · Esc 退出';
            toggle.textContent = '退出旋转';
            host.changed(true);
        } catch { if (token.valid()) deactivate('WebGL 不可用，可查看源码'); }
    }
    host.body.replaceChildren(stage, actions, controls);
    fallback();
    return {
        read() { return {version:1, mode:'model', ...angles}; },
        restore(state) {
            if (state.mode === 'model' && Number.isInteger(state.yaw) && Number.isInteger(state.pitch) &&
                state.yaw >= 0 && state.yaw < 360 && Math.abs(state.pitch) <= 90) setAngles(state.yaw, state.pitch);
        },
        reset, resize: () => { if (scene) frame.request(); },
        theme() { if (scene) frame.request(); },
        visible(on) {
            visible = on;
            if (on) { requestCover(); return; }
            const hadFrame = !stage.hidden;
            deactivate('');
            // 留尺寸防止滚动锚点跳动；离屏只依靠有字节预算的窗口缓存，不额外持有 PNG。
            cover = ''; image.removeAttribute('src');
            stage.replaceChildren();
            stage.hidden = !hadFrame;
            host.changed(false);
        },
        snapshot() {
            if (scene && lease?.valid()) {
                frame.cancel();
                const w = stage.clientWidth, h = stage.clientHeight;
                return modelSvg(scene.capture(w, h, pose()), w, h, widgetPalette().bg);
            }
            return cover ? modelSvg(cover, undefined, undefined, widgetPalette().bg) : null;
        },
        dispose() { disposed = true; deactivate(''); cover = ''; image.removeAttribute('src'); },
    };
}
