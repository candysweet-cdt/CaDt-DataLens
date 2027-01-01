// plot3d-scene.ts：正交相机、带色三角网格与实际网格上的射线拾取。
// 画面落到 2D 画布，WebGL 只在绘制时短借，模型预览抢占或设备不支持时保留可旋转线框。
import {acquireModelLease, modelPixelRatio, waitModelCover, type ModelLease} from './model-scene.ts';
import {samplePlotSurface, type PlotSurfaceSpec} from './plot-surface.ts';
import {plotValueLabel} from './plot-geometry.ts';
import {widgetPalette, type WidgetState} from './widget-host.ts';

type View = Extract<WidgetState, {mode: 'plot3d'}>;
type Surface = ReturnType<typeof samplePlotSurface>;
type Point = [number, number];
type Project = (x: number, y: number, z: number) => Point;

function axes(ctx: CanvasRenderingContext2D, project: Project, spec: PlotSurfaceSpec, z: Surface['z'], view: View) {
    const palette = widgetPalette();
    ctx.save();
    ctx.strokeStyle = palette.mute;
    ctx.fillStyle = palette.ink;
    ctx.lineWidth = 1;
    ctx.font = '12px Consolas, monospace';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    const line = (a: Point, b: Point) => {
        ctx.beginPath();
        ctx.moveTo(...a);
        ctx.lineTo(...b);
        ctx.stroke();
    };
    const base = view.pitch >= 0 ? -.6 : .6;
    ctx.globalAlpha = .24;
    for (let i = -5; i <= 5; i++) {
        line(project(i / 5, -1, base), project(i / 5, 1, base));
        line(project(-1, i / 5, base), project(1, i / 5, base));
    }
    const angle = view.yaw * Math.PI / 180;
    const x = Math.cos(angle) >= 0 ? 1 : -1, y = Math.sin(angle) >= 0 ? 1 : -1;
    ctx.globalAlpha = .78;
    line(project(-1, y, base), project(1, y, base));
    line(project(x, -1, base), project(x, 1, base));
    // 屏幕向右的单位向量为 (-sin(yaw), cos(yaw), 0)，高度轴始终贴在最左角。
    const zx = y, zy = -x;
    line(project(zx, zy, -.6), project(zx, zy, .6));
    ctx.globalAlpha = 1;
    const label = (v: number) => plotValueLabel(v, 4);
    for (const end of [-1, 1]) {
        const index = end < 0 ? 0 : 1;
        ctx.fillText(label(spec.x[index]), ...project(end * .88, y * 1.18, base));
        ctx.fillText(label(spec.y[index]), ...project(x * 1.18, end * .88, base));
        const [px, py] = project(zx, zy, end * .56);
        ctx.textAlign = 'right';
        ctx.fillText(label(z[index]), px - 4, py, 42);
        ctx.textAlign = 'center';
    }
    ctx.font = 'italic bold 14px sans-serif';
    ctx.fillText('x', ...project(0, y * 1.2, base));
    ctx.fillText('y', ...project(x * 1.2, 0, base));
    ctx.fillText('z', ...project(zx, zy, .75));
    ctx.restore();
}

export function createSurfaceScene(T: any, canvas: HTMLCanvasElement, spec: PlotSurfaceSpec, redraw: () => void) {
    const ctx = canvas.getContext('2d')!;
    const scene = new T.Scene();
    const camera = new T.OrthographicCamera(-2, 2, 2, -2, .01, 30);
    camera.up.set(0, 0, 1);
    const ray = new T.Raycaster();
    const mesh = new T.Mesh(new T.BufferGeometry(), new T.MeshLambertMaterial({
        vertexColors: true, side: T.DoubleSide, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    }));
    const lines = new T.LineSegments(new T.BufferGeometry(), new T.LineBasicMaterial({
        transparent: true, opacity: .25, color: 0x143568,
    }));
    const light = new T.DirectionalLight(0xffffff, 1.95);
    light.position.set(-2, -3, 5);
    scene.add(mesh, lines, light, new T.AmbientLight(0xffffff, 1.65));
    let renderer: any, lease: ModelLease | null = null, timer = 0, unavailable = false;
    let waiting: AbortController | undefined;
    let surface: Surface | undefined, lastValues: View['values'] | undefined;
    let initial: Surface['z'] | undefined;
    function release() {
        clearTimeout(timer);
        const old = renderer;
        renderer = null;
        try { old?.dispose(); old?.forceContextLoss(); }
        catch { /* 已丢失上下文时仍归还租约。 */ }
        lease?.release();
        lease = null;
    }
    function update(values: View['values']) {
        if (surface && values === lastValues) return surface;
        if (!initial && values.some((v, i) => v !== spec.sliders[i].value)) {
            initial = samplePlotSurface(spec, spec.sliders.map(s => s.value)).z;
        }
        const data = samplePlotSurface(spec, values, initial);
        initial ??= data.z;
        lastValues = values;
        surface = data;
        mesh.geometry.dispose();
        lines.geometry.dispose();
        mesh.geometry = new T.BufferGeometry();
        lines.geometry = new T.BufferGeometry();
        const xyz = new T.BufferAttribute(data.positions, 3);
        mesh.geometry.setAttribute('position', xyz);
        mesh.geometry.setAttribute('color', new T.BufferAttribute(data.colors, 3));
        mesh.geometry.setIndex(data.triangles);
        mesh.geometry.computeVertexNormals();
        lines.geometry.setAttribute('position', xyz);
        lines.geometry.setIndex(data.wires);
        return data;
    }
    function paintGPU(w: number, h: number, wire: boolean) {
        if (unavailable) return false;
        lease ??= acquireModelLease('cover', release);
        if (!lease) {
            // 同屏多张卡时先画线框。轮到本卡时交回排队令牌，同步重绘以取得带回收回调的租约。
            if (!waiting) {
                const task = waiting = new AbortController();
                void waitModelCover(task.signal).then(token => {
                    token.release();
                    if (task.signal.aborted) return;
                    waiting = undefined;
                    redraw();
                }).catch(error => {
                    if (!task.signal.aborted) console.warn('三维图重绘失败', error);
                });
            }
            return false;
        }
        waiting?.abort();
        waiting = undefined;
        try {
            renderer ??= new T.WebGLRenderer({alpha: true, antialias: true});
            if (renderer.getContext().isContextLost()) { release(); return false; }
            if (renderer.domElement.width !== canvas.width || renderer.domElement.height !== canvas.height) {
                renderer.setSize(canvas.width, canvas.height, false);
            }
            mesh.visible = !wire;
            lines.material.vertexColors = wire;
            lines.material.color.set(wire ? 0xffffff : 0x143568);
            lines.material.opacity = wire ? 1 : .24;
            if (!lines.geometry.getAttribute('color')) lines.geometry.setAttribute('color', mesh.geometry.getAttribute('color'));
            if (lines.userData.wire !== wire) { lines.material.needsUpdate = true; lines.userData.wire = wire; }
            renderer.render(scene, camera);
            ctx.drawImage(renderer.domElement, 0, 0, w, h);
            clearTimeout(timer);
            timer = window.setTimeout(release, 450);
            return true;
        } catch {
            unavailable = true;
            release();
            return false;
        }
    }
    function draw(view: View, w: number, h: number) {
        const data = update(view.values);
        const ratio = modelPixelRatio(w, h, window.devicePixelRatio);
        const pw = Math.max(1, Math.round(w * ratio)), ph = Math.max(1, Math.round(h * ratio));
        if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
        ctx.setTransform(pw / w, 0, 0, ph / h, 0, 0);
        ctx.clearRect(0, 0, w, h);
        const yaw = view.yaw * Math.PI / 180, tilt = view.pitch * Math.PI / 180;
        const radius = Math.max(1.52, 1.92 * h / w) / view.zoom;
        camera.top = radius; camera.bottom = -radius;
        camera.right = radius * w / h; camera.left = -camera.right;
        camera.position.set(Math.cos(yaw) * Math.cos(tilt), Math.sin(yaw) * Math.cos(tilt), Math.sin(tilt)).multiplyScalar(6);
        camera.lookAt(0, 0, 0);
        camera.updateProjectionMatrix();
        camera.updateMatrixWorld();
        const point = new T.Vector3();
        const project: Project = (x, y, z) => {
            point.set(x, y, z).project(camera);
            return [(point.x + 1) * w / 2, (1 - point.y) * h / 2];
        };
        if (!data.triangles.length) return {ready: false, note: '当前范围内没有可见曲面'};
        axes(ctx, project, spec, data.z, view);
        if (paintGPU(w, h, view.wire)) return {ready: true, note: ''};
        ctx.beginPath();
        data.wires.forEach((index, i) => {
            const k = index * 3, p = project(data.positions[k], data.positions[k + 1], data.positions[k + 2]);
            if (i % 2) ctx.lineTo(...p); else ctx.moveTo(...p);
        });
        ctx.strokeStyle = widgetPalette().accent;
        ctx.stroke();
        return {ready: true, note: '当前使用线框预览'};
    }
    function pick(u: number, v: number) {
        if (!surface?.triangles.length) return '';
        ray.setFromCamera({x: u * 2 - 1, y: 1 - v * 2}, camera);
        const p = ray.intersectObject(mesh, false)[0]?.point;
        if (!p) return '';
        const value = ([lo, hi]: readonly number[], t: number) => plotValueLabel(lo + t * (hi - lo));
        return 'x = ' + value(spec.x, (p.x + 1) / 2) + '   y = ' + value(spec.y, (p.y + 1) / 2)
            + '   z ≈ ' + value(surface.z, p.z / 1.2 + .5);
    }
    return {draw, pick, dispose() {
        waiting?.abort();
        release();
        mesh.geometry.dispose(); mesh.material.dispose();
        lines.geometry.dispose(); lines.material.dispose();
    }};
}
