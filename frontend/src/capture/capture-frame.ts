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
}

function finite(v: unknown): v is number {
	return typeof v === 'number' && Number.isFinite(v);
}

/** 帧路由的形状：`/__capture/<十六进制 token>.png`（与 Go 侧 screencap.FramePrefix 一致）。只认这一种——
 * 协议相对地址（//host/…）、带查询串或上级目录的 URL 一律丢弃，页面不会拿着坏元数据去加载帧。 */
const FRAME_URL = /^\/__capture\/[0-9a-f]+\.png$/;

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
	return {
		sessionId: typeof p.sessionId === 'string' ? p.sessionId : '',
		target: p.target,
		url: p.url,
		x: Math.round(p.x),
		y: Math.round(p.y),
		width: Math.round(p.width),
		height: Math.round(p.height),
		scale: finite(p.scale) && p.scale > 0 ? p.scale : 1,
	};
}

/** Go 广播的选区持有者快照（screencap.CaptureOwnerInfo 的 json 形状）：全局只允许一个选区。 */
export interface CaptureOwnerPayload {
	sessionId: string;
	/** 持有选区的遮罩窗名；空串 = 本轮还没有选区，各屏都可起手。 */
	owner: string;
}

/** 解析选区持有者广播；形状不对或会话 id 缺失返回 null（事件载荷仍是不可信数据）。 */
export function parseCaptureOwner(payload: unknown): CaptureOwnerPayload | null {
	if (!payload || typeof payload !== 'object') return null;
	const p = payload as Record<string, unknown>;
	if (typeof p.sessionId !== 'string' || !p.sessionId) return null;
	if (typeof p.owner !== 'string') return null;
	return {sessionId: p.sessionId, owner: p.owner};
}
