// editor/tools/editor-zoom.ts：编辑区 Ctrl+滚轮缩放（2026-12 从 main.ts 下沉）。
//
// 分派顺序：表格视图 → 图片视图 → SVG 渲染视图 → 编辑器字号。前三个只在该视图确有内容时
// 接管，否则落到字号（9–24，到界不动）。preventDefault 永远先于命中判定：Ctrl+滚轮是浏览器
// 整页缩放的默认行为，指针不在编辑区也要拦掉，否则一次滚轮把整个界面缩没了。

export type EditorZoomTarget =
    | {kind: 'table' | 'image' | 'svg'}
    | {kind: 'font'; next: number}
    | {kind: 'none'};

/** 字号可取范围（含两端）。 */
export const EDITOR_FONT_MIN = 9;
export const EDITOR_FONT_MAX = 24;

/** 纯判定：这次 Ctrl+滚轮该缩放什么。isSvgDoc 只在渲染视图分支里求值（与原实现一致）。 */
export function decideEditorZoom(input: {
    mode: string;
    file: any;
    isSvgDoc: (doc: any) => boolean;
    deltaY: number;
    editorFont: number;
}): EditorZoomTarget {
    const {mode, file, deltaY, editorFont} = input;
    if (mode === 'table' && file && file.format.table) return {kind: 'table'};
    if (mode === 'image' && file && file.image) return {kind: 'image'};
    if (mode === 'render' && file && input.isSvgDoc(file)) return {kind: 'svg'};
    const dir = deltaY < 0 ? 1 : -1;
    const next = Math.min(EDITOR_FONT_MAX, Math.max(EDITOR_FONT_MIN, editorFont + dir));
    return next === editorFont ? {kind: 'none'} : {kind: 'font', next};
}

type EditorZoomDeps = {
    /** 编辑区容器：只有指针落在里面才缩放。 */
    editorEl: () => HTMLElement | null | undefined;
    getMode: () => string;
    getFile: () => any;
    isSvgDoc: (doc: any) => boolean;
    zoomCsvTable: (file: any, dir: number) => void;
    zoomImageBy: (file: any, dir: number) => void;
    zoomSvgRenderBy: (file: any, dir: number) => void;
    getEditorFont: () => number;
    /** 宿主写入口：模块不直接改 settings，改完由宿主重绘并提示。 */
    setEditorFont: (size: number) => void;
};

/** 安装全局捕获阶段的 Ctrl+滚轮监听，返回卸载函数。 */
export function installEditorZoom(deps: EditorZoomDeps): () => void {
    const onWheel = (e: WheelEvent) => {
        if (!e.ctrlKey) return;
        e.preventDefault();
        const root = deps.editorEl();
        if (!root || !root.contains(e.target as Node)) return;
        const file = deps.getFile();
        const target = decideEditorZoom({
            mode: deps.getMode(),
            file,
            isSvgDoc: deps.isSvgDoc,
            deltaY: e.deltaY,
            editorFont: deps.getEditorFont(),
        });
        if (target.kind === 'table') deps.zoomCsvTable(file, e.deltaY);
        else if (target.kind === 'image') deps.zoomImageBy(file, e.deltaY);
        else if (target.kind === 'svg') deps.zoomSvgRenderBy(file, e.deltaY);
        else if (target.kind === 'font') deps.setEditorFont(target.next);
    };
    window.addEventListener('wheel', onWheel, {passive: false, capture: true});
    return () => window.removeEventListener('wheel', onWheel, true);
}
