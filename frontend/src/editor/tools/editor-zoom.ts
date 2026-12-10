// editor/tools/editor-zoom.ts：编辑区 Ctrl+滚轮缩放（2026-12 从 main.ts 下沉）。
//
// 分派顺序：表格视图 → 图片视图 → SVG 渲染视图 → 编辑器字号。前三个只在该视图确有内容时
// 接管，否则落到字号（9–24，到界不动）。preventDefault 永远先于命中判定：Ctrl+滚轮是浏览器
// 整页缩放的默认行为，指针不在编辑区也要拦掉，否则一次滚轮把整个界面缩没了。
//
// 字号分支走累积节流（2026-12-10 修「忽大忽小一抖一抖、无法连续调整」）：滚轮事件先按
// deltaMode 归一化累积成「格」数，攒满整数格才落一步字号；首格立即落步，60ms 窗口内的
// 高频事件合并成一次宿主调用；宿主侧只轻量生效（不落盘不广播），停手 300ms 后再由
// onZoomSettled 走一次全量同步。此前每格事件都全量 applySettings 并广播快照，高频滚轮下
// 广播回声（发送方自己也收）会把刚写入的新字号冲回旧值，于是字号在两格间反复横跳。

export type EditorZoomTarget =
    | {kind: 'table' | 'image' | 'svg'}
    | {kind: 'font'}
    | {kind: 'none'};

/** 字号可取范围（含两端）。 */
export const EDITOR_FONT_MIN = 9;
export const EDITOR_FONT_MAX = 24;

/** 字号累积节流：窗口内事件合并成一次落步；停手多久后全量同步。 */
export const EDITOR_FONT_FLUSH_MS = 60;
export const EDITOR_FONT_SETTLE_MS = 300;

/** 纯判定：这次 Ctrl+滚轮该缩放什么。isSvgDoc 只在渲染视图分支里求值（与原实现一致）。 */
export function decideEditorZoom(input: {
    mode: string;
    file: any;
    isSvgDoc: (doc: any) => boolean;
    deltaY: number;
}): EditorZoomTarget {
    const {mode, file, deltaY} = input;
    if (mode === 'table' && file && file.format.table) return {kind: 'table'};
    if (mode === 'image' && file && file.image) return {kind: 'image'};
    if (mode === 'render' && file && input.isSvgDoc(file)) return {kind: 'svg'};
    return deltaY === 0 ? {kind: 'none'} : {kind: 'font'};
}

/** 滚轮 deltaY 归一化成「格」数：像素模式 100px 一格、行模式 3 行一格、页模式整页一格。 */
export function wheelNotches(deltaY: number, deltaMode: number): number {
    if (deltaMode === 1) return deltaY / 3;
    if (deltaMode === 2) return deltaY;
    return deltaY / 100;
}

/** 累积格数取整成字号步数（向零取整，不足一格的余量原样带走）；滚轮向上（deltaY 为负）为正步（放大）。
 *  余量 round 到 1e-6 再带走：-1.6 的余量本应是 -0.6，浮点直算得 -0.6000000000000001，
 *  不收口会让「还差一丝满格」的边界判定被浮点尘左右。 */
export function takeFontSteps(acc: number): {steps: number; rest: number} {
    const steps = Math.trunc(-acc) || 0; // -0 归一成 0（深比较与后续 === 都认 0）
    return {steps, rest: Math.round((acc + steps) * 1e6) / 1e6};
}

/** 步数落到当前字号上并夹紧 9–24（steps>0 放大、<0 缩小）。 */
export function fontAfterSteps(editorFont: number, steps: number): number {
    return Math.min(EDITOR_FONT_MAX, Math.max(EDITOR_FONT_MIN, editorFont + steps));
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
    /** 宿主轻量写入口：只改内存值并即时生效（不落盘不广播），停手全量同步走 onZoomSettled。 */
    setEditorFont: (size: number) => void;
    /** 停手回调（可选）：宿主在此做一次全量同步（落盘 + 广播 + 设置页回填）。 */
    onZoomSettled?: () => void;
};

/** 安装全局捕获阶段的 Ctrl+滚轮监听，返回卸载函数（卸载时未落步的累积会补落并结算）。 */
export function installEditorZoom(deps: EditorZoomDeps): () => void {
    // 字号累积器（模块内状态，不写宿主）：滚轮格数先攒着，攒满整数格才落一步；
    // flush 合并节流窗口内的高频事件，settle 在停手后触发一次全量同步。
    let acc = 0;
    let flushTimer: ReturnType<typeof setTimeout> | 0 = 0;
    let settleTimer: ReturnType<typeof setTimeout> | 0 = 0;
    let dirty = false;

    function flushFont() {
        flushTimer = 0;
        const taken = takeFontSteps(acc);
        acc = taken.rest;
        if (!taken.steps) return;
        const cur = deps.getEditorFont();
        const next = fontAfterSteps(cur, taken.steps);
        if (next === cur) { acc = 0; return; } // 已到界：清空累积，反向滚动立即可响应
        deps.setEditorFont(next);
        dirty = true;
    }

    function settleFont() {
        settleTimer = 0;
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = 0; flushFont(); }
        if (!dirty) return;
        dirty = false;
        if (deps.onZoomSettled) deps.onZoomSettled();
    }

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
        });
        if (target.kind === 'table') { acc = 0; deps.zoomCsvTable(file, e.deltaY); }
        else if (target.kind === 'image') { acc = 0; deps.zoomImageBy(file, e.deltaY); }
        else if (target.kind === 'svg') { acc = 0; deps.zoomSvgRenderBy(file, e.deltaY); }
        else if (target.kind === 'font') {
            acc += wheelNotches(e.deltaY, e.deltaMode);
            if (!flushTimer) {
                flushFont(); // 首格立即落步，手感不迟滞
                flushTimer = setTimeout(flushFont, EDITOR_FONT_FLUSH_MS);
            }
            if (settleTimer) clearTimeout(settleTimer);
            settleTimer = setTimeout(settleFont, EDITOR_FONT_SETTLE_MS);
        }
    };
    window.addEventListener('wheel', onWheel, {passive: false, capture: true});
    return () => {
        window.removeEventListener('wheel', onWheel, true);
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = 0; }
        if (settleTimer) { clearTimeout(settleTimer); settleTimer = 0; }
        flushFont();
        settleFont();
    };
}
