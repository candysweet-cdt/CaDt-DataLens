// capture-globals.ts：给「窗口区域截图」链路的 node 测试装一组最小全局桩——window（视口与缩放比）与
// document.createElement('canvas')。画布只记录尺寸、垫底与 drawImage 调用、toBlob 交出一个空 Blob；
// 真实的像素、滚动吸附与栅格化时机只能实机验收，这里钉的是几何与状态机。用完务必 restore()。
export class StubCanvas {
    width = 300;
    height = 150;
    readonly fills: Array<{style: string; rect: number[]}> = [];
    /** 每次 drawImage 的参数：[image, ...rest]，同 canvas 的 drawImage(image, dx, dy, dw, dh) 一致。 */
    readonly drawn: Array<{image: unknown; args: number[]}> = [];
    readonly encoded: string[] = [];
    private context: StubContext | null = null;
    getContext(kind: string): StubContext | null {
        if (kind !== '2d') return null;
        if (!this.context) {
            const canvas = this;
            this.context = {
                canvas, fillStyle: '#000000',
                fillRect(x: number, y: number, w: number, h: number) { canvas.fills.push({style: this.fillStyle, rect: [x, y, w, h]}); },
                drawImage(image: unknown, ...args: number[]) { canvas.drawn.push({image, args}); },
            };
        }
        return this.context;
    }
    toBlob(callback: (blob: Blob) => void, type?: string): void {
        this.encoded.push(type || '');
        callback(new Blob(['png'], {type: 'image/png'}));
    }
}
type StubContext = {
    canvas: StubCanvas; fillStyle: string;
    fillRect: (x: number, y: number, w: number, h: number) => void;
    drawImage: (image: unknown, ...args: number[]) => void;
};

export function installCaptureGlobals(opts: {dpr?: number; width?: number; height?: number} = {}): {
    /** 按创建顺序排列的画布：captureScrolled 的第 0 张是整图，第 1 张（如果有）是没拼完时的裁剪产物。 */
    canvases: StubCanvas[]; restore: () => void;
} {
    const saved = {window: (globalThis as any).window, document: (globalThis as any).document};
    const canvases: StubCanvas[] = [];
    (globalThis as any).window = {devicePixelRatio: opts.dpr ?? 1, innerWidth: opts.width ?? 800, innerHeight: opts.height ?? 1000};
    (globalThis as any).document = {createElement: (tag: string) => {
        if (tag !== 'canvas') throw new Error('测试桩只有 canvas，收到 ' + tag);
        const canvas = new StubCanvas();
        canvases.push(canvas);
        return canvas;
    }};
    return {canvases, restore: () => {
        (globalThis as any).window = saved.window;
        (globalThis as any).document = saved.document;
    }};
}
