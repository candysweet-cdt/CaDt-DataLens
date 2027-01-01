// capture-frame.ts：Go 投给遮罩页的帧元数据契约（screencap.CaptureFrameInfo 的 json 形状）与解析。
// 事件载荷一律当不可信数据：字段缺失或类型不对就丢弃，页面不会拿着坏元数据去加载帧。
// 载荷只有元数据——帧字节走 /__capture/<token>.png 这条资产路由，不进全窗口广播的事件。

export interface CaptureFramePayload {
	sessionId: string;
	/** 本事件发给哪扇遮罩窗：页面只认 target 等于自己窗口名的那一条。 */
	target: string;
	url: string;
	/** 本屏在虚拟桌面里的原点（物理像素，副屏在主屏左侧 / 上方时为负）。 */
	x: number;
	y: number;
	width: number;
	height: number;
	scale: number;
	/** 本轮要恢复的上次选区（本屏本地的物理像素）：设置里开了「记住上次选区」且记下的正是这块屏时才有。 */
	restore: CaptureRestore | null;
}

/** 随帧下发的「上次选区」（screencap.CaptureRestore 的 json 形状）。 */
export interface CaptureRestore {
	x: number;
	y: number;
	width: number;
	height: number;
}

function finite(v: unknown): v is number {
	return typeof v === 'number' && Number.isFinite(v);
}

/** 帧路由的形状：`/__capture/<十六进制 token>.png`（与 Go 侧 screencap.FramePrefix 一致）。只认这一种——
 * 协议相对地址（//host/…）、带查询串或上级目录的 URL 一律丢弃，页面不会拿着坏元数据去加载帧。 */
const FRAME_URL = /^\/__capture\/[0-9a-f]+\.png$/;

/** 贴图 token 的形状：`pin<十六进制>`（与 Go 侧 screencap.PinTokenPrefix 一致）。它出现在贴图窗的 URL
 * 查询串里，同样当不可信数据：形状不对就不取图。 */
const PIN_TOKEN = /^pin[0-9a-f]+$/;

/** 从贴图窗的查询串（`?t=<token>`）里取 token；形状不对返回 null。 */
export function pinTokenFromSearch(search: string): string | null {
	const raw = new URLSearchParams(search).get('t') ?? '';
	return PIN_TOKEN.test(raw) ? raw : null;
}

/** 贴图的路由地址（与帧同一条路由）；token 形状不对返回 null，不拼出别处的地址。 */
export function pinImageURL(token: string): string | null {
	return PIN_TOKEN.test(token) ? '/__capture/' + token + '.png' : null;
}

/** 文字识别结果 token 的形状：`ocr<十六进制>`（与 Go 侧 screencap.OCRTokenPrefix 一致）。 */
const OCR_TOKEN = /^ocr[0-9a-f]+$/;

/** 从文字识别结果窗的查询串（`?t=<token>`）里取 token；形状不对返回 null。 */
export function ocrTokenFromSearch(search: string): string | null {
	const raw = new URLSearchParams(search).get('t') ?? '';
	return OCR_TOKEN.test(raw) ? raw : null;
}

/** 贴图窗滚轮缩放一格的倍率（操作条上的缩小 / 放大按钮也是它）。 */
export const PIN_ZOOM_STEP = 1.1;

/**
 * 贴图窗一次滚轮事件的缩放倍率：向上放大。按 delta 连续算——鼠标一格（像素模式下约 100）是 1.1 倍，
 * 触控板一次只滚几个像素就只缩一点点。以前只看正负号：触控板上每来一个事件都跳 10%，一秒能翻十几倍。
 */
export function zoomFactor(deltaY: number, deltaMode = 0): number {
	if (!Number.isFinite(deltaY) || deltaY === 0) return 1;
	// 像素模式按 100 算一格；行模式 3 行一格；页模式一页算三格。
	const perStep = deltaMode === 1 ? 3 : deltaMode === 2 ? 1 / 3 : 100;
	return Math.pow(PIN_ZOOM_STEP, -deltaY / perStep);
}

/** 帧画好后的进度串：带 sessionId，防止上一轮迟到的 painted 把新一轮没画好的窗口标成已画好。 */
export function paintedStage(sessionId: string): string {
	return 'painted:' + sessionId;
}

/** 帧加载 / 解码重试后仍失败的进度串：Go 收到后清会话、隐藏遮罩并立即通知用户，不干等看护超时。 */
export function failedStage(sessionId: string): string {
	return 'failed:' + sessionId;
}

/** 解析帧元数据；形状不对返回 null。 */
export function parseCaptureFrame(payload: unknown): CaptureFramePayload | null {
	if (!payload || typeof payload !== 'object') return null;
	const p = payload as Record<string, unknown>;
	if (typeof p.target !== 'string' || !p.target || typeof p.url !== 'string' || !FRAME_URL.test(p.url)) return null;
	if (!finite(p.x) || !finite(p.y) || !finite(p.width) || !finite(p.height)) return null;
	if (p.width < 1 || p.height < 1) return null;
	const width = Math.round(p.width), height = Math.round(p.height);
	return {
		sessionId: typeof p.sessionId === 'string' ? p.sessionId : '',
		target: p.target,
		url: p.url,
		x: Math.round(p.x),
		y: Math.round(p.y),
		width,
		height,
		scale: finite(p.scale) && p.scale > 0 ? p.scale : 1,
		restore: parseRestore(p.restore, width, height),
	};
}

/** 解析「要恢复的上次选区」：只认落在帧范围内的正整数矩形；形状不对返回 null（不做钳制——Go 已经钳过）。 */
function parseRestore(raw: unknown, width: number, height: number): CaptureRestore | null {
	if (!raw || typeof raw !== 'object') return null;
	const r = raw as Record<string, unknown>;
	const px = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v);
	if (!px(r.x) || !px(r.y) || !px(r.width) || !px(r.height)) return null;
	if (r.x < 0 || r.y < 0 || r.width < 1 || r.height < 1 || r.x + r.width > width || r.y + r.height > height) return null;
	return {x: r.x, y: r.y, width: r.width, height: r.height};
}

/** Go 广播的选区持有者快照（screencap.CaptureOwnerInfo 的 json 形状）：全局只允许一个选区。 */
export interface CaptureOwnerPayload {
	sessionId: string;
	/** 本轮结束，未操作的屏也要清空画面。 */
	ended?: boolean;
	/** 持有选区的遮罩窗名；空串 = 本轮还没有选区，各屏都可起手。 */
	owner: string;
}

/** 解析选区持有者广播；形状不对或会话 id 缺失返回 null（事件载荷仍是不可信数据）。 */
export function parseCaptureOwner(payload: unknown): CaptureOwnerPayload | null {
	if (!payload || typeof payload !== 'object') return null;
	const p = payload as Record<string, unknown>;
	if (typeof p.sessionId !== 'string' || !p.sessionId) return null;
	if (typeof p.owner !== 'string') return null;
	return {sessionId: p.sessionId, owner: p.owner, ...(p.ended === true ? {ended: true} : {})};
}
