// capture-pin-model.ts：贴图页的纯逻辑——不透明度的档位与微调、还原实际大小要乘的倍率。不碰 DOM。
//
// 不透明度在页面上做（整张贴图一起变透明，窗口还在这儿接着鼠标），不碰窗口的合成方式；
// 缩放与「实际大小」都走同一条 ScreenCapturePinZoom（宿主按物理像素以光标为锚重摆窗口）。

/** 不透明度的上下限与微调步长：最透明留两成，再低就看不出这儿有张图了。 */
export const OPACITY_MIN = 0.2;
export const OPACITY_MAX = 1;
export const OPACITY_STEP = 0.1;

/** 不透明度按钮循环的档位：从全不透明起逐档变透明，到头回到最上面。 */
export const OPACITY_PRESETS: readonly number[] = [1, 0.8, 0.6, 0.4];

/** 与 Go 侧 screencap 的 PinZoomMin / PinZoomMax 一致（接线测试对账）。 */
export const PIN_ZOOM_MIN = 0.2;
export const PIN_ZOOM_MAX = 5;

/** 把不透明度收进合法范围，并按 5% 取整——免得连按几次之后停在 0.7000000001 这种数上。 */
export function clampOpacity(v: number): number {
	if (!Number.isFinite(v)) return OPACITY_MAX;
	return Math.min(OPACITY_MAX, Math.max(OPACITY_MIN, Math.round(v * 20) / 20));
}

/**
 * 按一下不透明度按钮之后的取值：正落在某一档上就走到下一档；落在两档之间（Ctrl + 滚轮调过）
 * 就先跳到比它更透明的最近一档；已经比最透明的一档还透明则回到全不透明。
 */
export function nextOpacityPreset(current: number): number {
	const index = OPACITY_PRESETS.findIndex((preset) => Math.abs(preset - current) < 0.025);
	if (index >= 0) return OPACITY_PRESETS[(index + 1) % OPACITY_PRESETS.length];
	return OPACITY_PRESETS.find((preset) => preset < current) ?? OPACITY_PRESETS[0];
}

/**
 * 还原实际大小（图像的一个像素 = 屏幕的一个物理像素）要乘的倍率：图像原宽 ÷ 窗口当前的物理宽度。
 * 已经差不多是 1:1 就返回 1（不用再劳烦宿主）；超出缩放范围的按范围收。
 */
export function actualSizeFactor(naturalWidth: number, windowCssWidth: number, dpr: number): number {
	const physical = Math.round(windowCssWidth * dpr);
	if (!(naturalWidth > 0) || !(physical > 0)) return 1;
	const factor = naturalWidth / physical;
	if (Math.abs(factor - 1) < 0.005) return 1;
	return Math.min(PIN_ZOOM_MAX, Math.max(PIN_ZOOM_MIN, factor));
}

/** 不透明度的百分比文案（提示里用）。 */
export function opacityPercent(opacity: number): string {
	return Math.round(opacity * 100) + '%';
}
