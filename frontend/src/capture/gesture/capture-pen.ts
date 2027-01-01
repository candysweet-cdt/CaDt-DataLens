// capture-pen.ts：截图画笔的指针采样、系统笔尖和增量草稿。
// 草稿层只管当前一笔，松手后的完整路径与导出都交给 drawShape。
import {penCursorIcon} from '../../core/icons.ts';
import {type Point, toPhysical} from '../capture-geometry.ts';
import {type Shape, drawShape, HIGHLIGHT_ALPHA} from '../capture-shapes.ts';

/** 浏览器可能把多次移动合在一帧里。保留中途转向和折返，最终事件坐标由调用方另传。 */
export function capturePenSamples(event: PointerEvent, scale: number): Point[] | undefined {
	const samples = event.getCoalescedEvents?.();
	if (!samples?.length) return undefined;
	return samples.map((s) => toPhysical(s.clientX, s.clientY, scale));
}

/** 系统负责移动光标，避免用 DOM 圆圈追赶鼠标。奇数边长让中心像素正好是热点。 */
export function capturePenCursor(diameter: number): string {
	const {svg, hot} = penCursorIcon(diameter);
	return 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '") ' + hot + ' ' + hot + ', crosshair';
}

/** 工具、颜色、宽度在同一笔内固定。每次只从上一批的终点连到新点，不清空整幅选区。 */
export function createCaptureInk(ink: HTMLCanvasElement) {
	let last: Extract<Shape, {type: 'pen'}> | null = null;
	return (draft: Shape | null, scale: number): void => {
		if (!draft) {
			last = null;
			return;
		}
		if (last === draft) return;
		const ctx = ink.getContext('2d');
		if (!ctx) return;
		const pen = draft.type === 'pen' ? draft : null;
		const from = pen && last && pen.points.length > last.points.length ? last.points.length - 2 : null;
		if (from === null) {
			ctx.clearRect(0, 0, ink.width, ink.height);
			ctx.lineCap = ctx.lineJoin = 'round';
			// 荧光笔按整笔叠底一次，两段交接处和自交点不会逐段变深。
			ink.style.mixBlendMode = pen?.highlight ? 'multiply' : 'normal';
			ink.style.opacity = pen?.highlight ? String(HIGHLIGHT_ALPHA) : '1';
		}
		last = pen;
		if (pen) drawShape(ctx, {...pen, highlight: false, points: from ? pen.points.slice(from) : pen.points}, scale);
		else drawShape(ctx, draft, scale);
	};
}
