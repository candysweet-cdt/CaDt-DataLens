// 围栏封面：按几何内容合并读者，相同几何只生成一次透明 PNG。
// 每名读者可独立撤销；最后一名离开后撤销排队，拿到租约后才创建渲染器。
import {parseModelText, MAX_FENCE_TRIANGLES} from './model-parse.ts';
import {ensureThree} from './three-loader.ts';
import {createModelScene, waitModelCover} from './model-scene.ts';
import {VISUAL_BUDGET, visualFigure} from './visual-spec.ts';

const WIDTH = 640, HEIGHT = 1080;
const cache = new Map<string, string>();
let bytes = 0;
type Job = {promise: Promise<string>; readers: number; cancel: AbortController};
const pending = new Map<string, Job>();
function geometryKey(positions: Float32Array) {
    const view = new Uint8Array(positions.buffer, positions.byteOffset, positions.byteLength);
    let key = '';
    for (let i = 0; i < view.length; i += 4096) key += String.fromCharCode(...view.subarray(i, i + 4096));
    return key;
}
function cacheCover(key: string, png: string) {
    cache.set(key, png);
    bytes += 2 * (key.length + png.length);
    while (cache.size > VISUAL_BUDGET.modelCovers || bytes > VISUAL_BUDGET.modelCoverBytes) {
        const [old, value] = cache.entries().next().value!;
        bytes -= 2 * (old.length + value.length);
        cache.delete(old);
    }
}
async function createCover(positions: Float32Array, signal: AbortSignal) {
    const THREE = await ensureThree();
    signal.throwIfAborted();
    const lease = await waitModelCover(signal);
    try {
        signal.throwIfAborted();
        if (!lease.valid() || document.hidden) throw new Error('封面等待可用的视图');
        const scene = createModelScene(THREE, positions, () => lease.release());
        try { return scene.capture(WIDTH, HEIGHT, {yaw: 0, pitch: 0, zoom: 1}, 1); }
        finally { scene.dispose(); }
    } finally { lease.release(); }
}
export function requestModelCover(positions: Float32Array, signal: AbortSignal): Promise<string> {
    if (signal.aborted) return Promise.reject(signal.reason);
    const key = geometryKey(positions);
    const hit = cache.get(key);
    if (hit) { cache.delete(key); cache.set(key, hit); return Promise.resolve(hit); }
    let job = pending.get(key);
    if (!job) {
        const cancel = new AbortController();
        const promise = createCover(positions, cancel.signal).then(png => {
            if (!cancel.signal.aborted) cacheCover(key, png);
            return png;
        }).finally(() => { if (pending.get(key)?.cancel === cancel) pending.delete(key); });
        job = {promise, cancel, readers: 0};
        pending.set(key, job);
    }
    const task = job;
    task.readers++;
    return new Promise((resolve, reject) => {
        const stop = () => {
            if (--task.readers === 0) { task.cancel.abort(); pending.delete(key); }
            reject(signal.reason);
        };
        signal.addEventListener('abort', stop, {once: true});
        task.promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
    });
}
export function modelSvg(png: string, width = WIDTH, height = HEIGHT, bg?: string) {
    const box = 'width="' + width + '" height="' + height + '"';
    return visualFigure(width, height,
        (bg ? '<rect ' + box + ' fill="' + bg + '"/>' : '') + '<image ' + box + ' href="' + png + '"/>');
}

// 旧静态 model 只在可见时进入队列；离屏撤销，回到视口再试。
export async function renderModelToSvg(code: unknown, _theme: unknown, signal = new AbortController().signal, node?: HTMLElement): Promise<string> {
    const positions = parseModelText(String(code || ''), MAX_FENCE_TRIANGLES);
    if (!node || typeof IntersectionObserver === 'undefined') return modelSvg(await requestModelCover(positions, signal));
    return new Promise((resolve, reject) => {
        let task: AbortController | undefined;
        let visible = false;
        const io = new IntersectionObserver(entries => { visible = !!entries.at(-1)?.isIntersecting; update(); });
        const finish = () => {
            task?.abort();
            io.disconnect();
            signal.removeEventListener('abort', stop);
            document.removeEventListener('visibilitychange', update);
        };
        const stop = () => { finish(); reject(signal.reason); };
        function update() {
            if (!visible || document.hidden || !node?.isConnected) { task?.abort(); task = undefined; return; }
            if (task || signal.aborted) return;
            const own = task = new AbortController();
            requestModelCover(positions, own.signal).then(png => {
                if (!own.signal.aborted) { finish(); resolve(modelSvg(png)); }
            }, error => {
                if (!own.signal.aborted) { finish(); reject(error); }
            });
        }
        signal.addEventListener('abort', stop, {once: true});
        document.addEventListener('visibilitychange', update);
        io.observe(node);
    });
}
