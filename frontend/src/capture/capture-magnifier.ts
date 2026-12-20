// capture-magnifier.ts：选区时的放大镜——以光标所在像素为中心的像素网格，外加光标处色值。
// 只读冻结帧（不读屏幕），所以放大镜里看到的就是将要被截到的内容。
// 屏边取不满网格时越界部分留空；色值取不到（取样画布被判跨源而污染）时只是不报色值。

import {type Point} from './capture-geometry.ts';

/** 放大倍数与网格边长（奇数：中心格就是光标所在的那个像素）。单位为 CSS px。 */
export const MAG_ZOOM = 8;
export const MAG_CELLS = 11;
export const MAG_SIZE_CSS = MAG_ZOOM * MAG_CELLS;

/**
 * 以光标像素为中心取 MAG_CELLS × MAG_CELLS 个像素画满画布，叠网格线并描出中心格。
 * 调用方已按 DPR 设好变换（画布 CSS 尺寸 = MAG_SIZE_CSS）。
 * @param {CanvasRenderingContext2D} ctx
 * @param {CanvasImageSource} image 冻结帧（物理像素）
 * @param {Point} at 光标（本屏本地物理像素）
 */
export function drawMagnifier(ctx: CanvasRenderingContext2D, image: CanvasImageSource, at: Point): void {
	const half = (MAG_CELLS - 1) / 2;
	const size = MAG_SIZE_CSS;
	ctx.imageSmoothingEnabled = false;
	ctx.clearRect(0, 0, size, size);
	ctx.drawImage(image, Math.floor(at.x) - half, Math.floor(at.y) - half, MAG_CELLS, MAG_CELLS, 0, 0, size, size);
	ctx.lineWidth = 1;
	ctx.strokeStyle = 'rgba(255, 255, 255, 0.35)';
	ctx.beginPath();
	for (let i = 1; i < MAG_CELLS; i += 1) {
		const p = i * MAG_ZOOM + 0.5;
		ctx.moveTo(p, 0);
		ctx.lineTo(p, size);
		ctx.moveTo(0, p);
		ctx.lineTo(size, p);
	}
	ctx.stroke();
	ctx.strokeStyle = '#FF3B30';
	ctx.strokeRect(half * MAG_ZOOM + 0.5, half * MAG_ZOOM + 0.5, MAG_ZOOM - 1, MAG_ZOOM - 1);
}

/**
 * 读光标所在像素的颜色：直接从冻结帧取样，不从放大镜画布上读——放大镜上叠着网格线与中心格
 * 的红框，从它上面读到的是画上去的框（此前取样点正好落在红框左上角那个像素，色值恒为红）。
 * @param {CanvasRenderingContext2D} scratch 调用方持有的 1×1 暂存画布（复用，免得指针每动一下建一张）
 * @param {CanvasImageSource} image 冻结帧（物理像素）
 * @param {Point} at 光标（本屏本地物理像素）
 * @returns {{r: number, g: number, b: number}|null}
 */
export function samplePixel(scratch: CanvasRenderingContext2D, image: CanvasImageSource, at: Point): {r: number, g: number, b: number} | null {
	try {
		scratch.clearRect(0, 0, 1, 1);
		scratch.drawImage(image, Math.floor(at.x), Math.floor(at.y), 1, 1, 0, 0, 1, 1);
		const data = scratch.getImageData(0, 0, 1, 1).data;
		if (data.length < 4) return null;
		return {r: data[0], g: data[1], b: data[2]};
	} catch {
		// 忽略原因：画布被标成跨源污染时 getImageData 抛错——放大镜照常显示，只是不报色值
		return null;
	}
}
