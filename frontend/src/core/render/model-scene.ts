// model-scene.ts：窗口级 WebGL 租约 + 编辑器、封面与交互卡共用的按需场景。
// 先清理旧上下文，再交给新所有者。只有被动的封面请求可以等候。
import {VISUAL_BUDGET} from './visual-spec.ts';

type Tier = 'cover' | 'card' | 'editor';
export type ModelLease = {valid(): boolean; release(): void};
const priority = {cover: 0, card: 1, editor: 2};
let active: {tier: Tier; revoke: () => void} | undefined;
const covers = new Set<() => void>();
function drain() {
    if (!active) covers.values().next().value?.();
}
export function acquireModelLease(tier: Tier, revoke: () => void): ModelLease | null {
    if (active && (tier === 'cover' || priority[active.tier] > priority[tier])) return null;
    const next = {tier, revoke};
    const previous = active;
    active = next;
    previous?.revoke();
    return {
        valid: () => active === next,
        release() { if (active === next) { active = undefined; queueMicrotask(drain); } },
    };
}

export function waitModelCover(signal: AbortSignal): Promise<ModelLease> {
    return new Promise((resolve, reject) => {
        const cancel = () => {
            covers.delete(start);
            reject(new DOMException('已撤销封面任务', 'AbortError'));
        };
        const start = () => {
            const lease = acquireModelLease('cover', () => { /* 仅同步绘制，不跨帧持有 */ });
            if (!lease) return;
            covers.delete(start);
            signal.removeEventListener('abort', cancel);
            resolve(lease);
        };
        if (signal.aborted) { cancel(); return; }
        signal.addEventListener('abort', cancel, {once: true});
        covers.add(start);
        queueMicrotask(drain);
    });
}

export function modelDistance(radius: number, width: number, height: number, zoom = 1): number {
    if (!(width > 0 && height > 0 && radius > 0 && zoom > 0)) throw new Error('等待模型布局');
    const vertical = Math.PI / 8;
    const horizontal = Math.atan(Math.tan(vertical) * width / height);
    return 1.15 * radius / Math.sin(Math.min(vertical, horizontal)) * zoom;
}
export function modelPixelRatio(width: number, height: number, dpr: number) {
    return Math.min(VISUAL_BUDGET.maxDpr, dpr || 1, Math.sqrt(VISUAL_BUDGET.canvasPixels / (width * height)));
}
export type ModelScene = ReturnType<typeof createModelScene>;
type Pose = {yaw: number; pitch: number; zoom: number};

export function createModelScene(THREE: any, positions: Float32Array, lost: () => void) {
    // BufferGeometry.translate 会原位写入 attribute，不能修改共享或待重建的顶点。
    const geometry = new THREE.BufferGeometry();
    let renderer: any, material: any, closed = false;
    function dispose() {
        if (closed) return;
        closed = true;
        const canvas = renderer?.domElement;
        canvas?.removeEventListener('webglcontextlost', onLoss);
        canvas?.remove();
        for (const free of [() => geometry.dispose(), () => material?.dispose(),
            () => renderer?.dispose(), () => renderer?.forceContextLoss()]) {
            try { free(); } catch { /* 已丢失的上下文可能抛错，继续释放余下资源。 */ }
        }
    }
    function onLoss() { if (!closed) { dispose(); lost(); } }
    try {
        geometry.setAttribute('position', new THREE.BufferAttribute(positions.slice(), 3));
        geometry.computeBoundingSphere();
        const sphereCenter = geometry.boundingSphere.center;
        geometry.translate(-sphereCenter.x, -sphereCenter.y, -sphereCenter.z);
        geometry.computeVertexNormals();
        geometry.computeBoundingSphere();
        const radius = Math.max(.001, geometry.boundingSphere.radius);
        if (!Number.isFinite(radius)) throw new Error('模型范围过大');
        material = new THREE.MeshStandardMaterial({
            color: 0x8fa4c8, metalness: .15, roughness: .75, flatShading: true, side: THREE.DoubleSide,
        });
        const mesh = new THREE.Mesh(geometry, material);
        const scene = new THREE.Scene();
        scene.add(mesh);
        scene.add(new THREE.AmbientLight(0xffffff, .55));
        const key = new THREE.DirectionalLight(0xffffff, 1.6);
        key.position.set(radius, radius * 1.6, radius * 2);
        scene.add(key);
        const fill = new THREE.DirectionalLight(0xffffff, .5);
        fill.position.set(-radius, -radius, -radius);
        scene.add(fill);
        const camera = new THREE.PerspectiveCamera(45, 1, radius / 100, radius * 100);
        renderer = new THREE.WebGLRenderer({antialias: true, alpha: true});
        const canvas: HTMLCanvasElement = renderer.domElement;
        canvas.addEventListener('webglcontextlost', onLoss);
        let lastWidth = 0, lastHeight = 0;
        function draw(width: number, height: number, pose: Pose, dpr = window.devicePixelRatio) {
            if (closed || width <= 0 || height <= 0 || renderer.getContext().isContextLost()) return false;
            const ratio = modelPixelRatio(width, height, dpr);
            const w = Math.max(1, Math.floor(width * ratio)), h = Math.max(1, Math.floor(height * ratio));
            if (lastWidth !== w || lastHeight !== h) {
                renderer.setSize(w, h, false);
                lastWidth = w; lastHeight = h;
            }
            const distance = modelDistance(radius, width, height, pose.zoom);
            mesh.rotation.y = pose.yaw;
            mesh.rotation.x = pose.pitch;
            camera.aspect = width / height;
            camera.far = Math.max(radius * 100, distance + radius * 2);
            camera.position.set(1, .6, 1).normalize().multiplyScalar(distance);
            camera.lookAt(0, 0, 0);
            camera.updateProjectionMatrix();
            renderer.render(scene, camera);
            return !renderer.getContext().isContextLost();
        }
        function capture(width: number, height: number, pose: Pose, dpr?: number) {
            if (!draw(width, height, pose, dpr)) throw new Error('没有可保存的模型画面');
            const image = canvas.toDataURL('image/png');
            if (!image.startsWith('data:image/png;base64,')) throw new Error('3D 渲染没有产生图片');
            return image;
        }
        return {canvas, renderer, draw, capture, dispose};
    } catch (err) { dispose(); throw err; }
}
