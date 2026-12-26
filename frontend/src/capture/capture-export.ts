// capture-export.ts：把冻结帧的选区与标注合成为导出用的位图（物理像素，1:1）。
//
// 导出不在遮罩画布上截，而是另建离屏画布按物理像素重画一遍：底图裁切 → 标注。这样
// 标注不受屏幕显示的影响，压暗层、边框、手柄、放大镜这些界面元素也绝不会进产物。
// 编码与转 data URL 走 core/image-clipboard（canvasToPngBlob / blobToDataURL）。

import {type Rect} from './capture-geometry.ts';
import {type Shape, drawShape} from './capture-shapes.ts';

/** 合成导出画布；选区没有面积或拿不到 2D 上下文时返回 null。scale 是标注绘制时的缩放比（箭头头部口径），
 * scratch 是遮罩（马赛克 / 模糊）的暂存画布（可省略，省略时每个遮罩自己临时建一张）。 */
export function composeCaptureCanvas(doc: Document, image: CanvasImageSource, selection: Rect, shapes: readonly Shape[], scale: number, scratch?: HTMLCanvasElement): HTMLCanvasElement | null {
	if (selection.w < 1 || selection.h < 1) return null;
	const canvas = doc.createElement('canvas');
	canvas.width = selection.w;
	canvas.height = selection.h;
	const ctx = canvas.getContext('2d');
	if (!ctx) return null;
	ctx.drawImage(image, selection.x, selection.y, selection.w, selection.h, 0, 0, selection.w, selection.h);
	// 与遮罩画布同一口径：圆头圆角，所见即所得。
	ctx.lineCap = 'round';
	ctx.lineJoin = 'round';
	for (const s of shapes) drawShape(ctx, s, scale, scratch);
	return canvas;
}

/** 默认文件名提示（Go 侧会清洗并补时间戳）：「截图 2026-12-20 153000 800×600」。 */
export function captureFileHint(now: Date, width: number, height: number): string {
	const pad = (n: number): string => String(n).padStart(2, '0');
	return '截图 ' + now.getFullYear() + '-' + pad(now.getMonth() + 1) + '-' + pad(now.getDate())
		+ ' ' + pad(now.getHours()) + pad(now.getMinutes()) + pad(now.getSeconds())
		+ ' ' + width + '×' + height;
}
