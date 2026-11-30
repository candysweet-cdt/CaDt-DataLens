// @ts-check
// image-pick.js：取色器的纯函数层（docs/unfinished-plans/image-tools.md §4）。
//
// 坐标逆变换与色值格式化收在这里（core 是纯函数层既定归属，测试不依赖 DOM）：
//   · imagePickPoint —— 显示坐标 → 原图像素坐标（img 元素 getBoundingClientRect 已包含
//     fit 比例与用户缩放，逆变换只需矩形宽高比）；
//   · formatColorHex / formatColorRgb —— #RRGGBB 与 rgb(r, g, b) 输出口径。
// 离屏 canvas 采样（getImageData 单点）在 editor-split-preview.js 的取色模式里做。

/**
 * 显示坐标 → 原图像素坐标（钳制在图内）。rect 为 img 元素的 boundingClientRect
 * （已含缩放），返回值可直接喂 getImageData(x, y, 1, 1)。
 * @param {number} clientX
 * @param {number} clientY
 * @param {{left: number, top: number, width: number, height: number}} rect img 显示矩形
 * @param {number} naturalWidth
 * @param {number} naturalHeight
 * @returns {{x: number, y: number, inside: boolean}} inside=false 表示悬停在图外（放大镜隐藏）
 */
export function imagePickPoint(clientX: number, clientY: number, rect: { left: number; top: number; width: number; height: number; }, naturalWidth: number, naturalHeight: number): { x: number; y: number; inside: boolean; } {
    const w = Math.max(1, Math.round(Number(rect.width) || 0));
    const h = Math.max(1, Math.round(Number(rect.height) || 0));
    const nw = Math.max(1, Math.round(Number(naturalWidth) || 1));
    const nh = Math.max(1, Math.round(Number(naturalHeight) || 1));
    const fx = (clientX - rect.left) / w;
    const fy = (clientY - rect.top) / h;
    if (fx < 0 || fx >= 1 || fy < 0 || fy >= 1) {
        return {x: -1, y: -1, inside: false};
    }
    // 逆变换后钳制：亚像素边界（fx→1 处）保证不越界
    const x = Math.min(nw - 1, Math.max(0, Math.floor(fx * nw)));
    const y = Math.min(nh - 1, Math.max(0, Math.floor(fy * nh)));
    return {x, y, inside: true};
}

/**
 * #RRGGBB（大写）。
 * @param {number} r 0–255
 * @param {number} g 0–255
 * @param {number} b 0–255
 * @returns {string}
 */
export function formatColorHex(r: number, g: number, b: number): string {
    /** @param {number} v */
    const to2 = (v: number) => Math.min(255, Math.max(0, Math.round(Number(v) || 0)))
        .toString(16).padStart(2, '0').toUpperCase();
    return '#' + to2(r) + to2(g) + to2(b);
}

/**
 * rgb(r, g, b)（十进制）。
 * @param {number} r 0–255
 * @param {number} g 0–255
 * @param {number} b 0–255
 * @returns {string}
 */
export function formatColorRgb(r: number, g: number, b: number): string {
    /** @param {number} v */
    const clamp = (v: number) => Math.min(255, Math.max(0, Math.round(Number(v) || 0)));
    return `rgb(${clamp(r)}, ${clamp(g)}, ${clamp(b)})`;
}
