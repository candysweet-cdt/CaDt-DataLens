// ai-desktop-screenshot.ts：截图直达模型（desktop-mcp-performance 三期）。
//
// 内置桌面 MCP 的 Screenshot / Snapshot 返回的图原先只在结果文本里给路径，模型要自己再调一轮
// read_image 才看得到画面——那一轮是纯等待。三期让这次调用的结构化结果直接带上落了地的图
// （internal/mcp 的 CallResult.Image），这里把它走 read_image 同一条授权与归一化链附进对话。
//
// 三条口径（方案第 4 节，screenshotAttachDecision 的测试逐条钉住）：
//   · 审批不省：截图那一张审批卡在调用链上照旧；附图前读的是工作区外的临时文件，read / edit 档
//     仍弹读取授权卡（用户记住目录后不再弹），被拒绝就只留文本路径。
//   · 带 save_path 的调用不附图：那是存文件，不是看画面。
//   · 多模态门从严格：只有模型条目明确启用图像输入（modalities.image === true）才附。
//     read_image 的「明确不支持才拒绝」适用于模型主动看图，这里不沿用。
//
// 落点与 read_image 一致：排到工具批次结束再落盘（queueSessionImage），挂在本次调用的会话
// （ctx.session）的下一次模型请求上——会话取自调用上下文，不会附到别的会话。
// 任何一步没成（拒绝 / 读不了 / 超预算 / 生成已停止）都只保留文本路径，模型仍可按需 read_image。

import {AI_IMAGE_MAX_BASE64, aiNormalizeImage} from '../core/ai-constants.ts';
import {normalizeAppMessage} from '../security/ai-app-message.ts';
import {isDesktopToolName} from './ai-desktop-control.ts';
import {humanSizeBytes} from './ai-file-tools.ts';
import {desktopDigest} from './desktop-coach.ts';

/** 可以返回画面的工具。Observe 另需显式请求视觉兜底。 */
export const DESKTOP_SCREENSHOT_TOOLS: ReadonlySet<string> = new Set(['Screenshot', 'Snapshot', 'Observe']);

/** 宿主放行的一张结果图（Go 侧 mcp.ImageRef 经绑定过来的形状）。 */
export type McpImageRef = {path: string; mime: string; bytes: number; note: string};

/** 一次 MCP 调用的结构化结果：text 是给模型的文本，image 是宿主放行的结果图（没有则 null）。 */
export type McpCallDetail = {text: string; isError: boolean; image: McpImageRef | null;
    desktopReview?: import('../desktop/app-approval.ts').DesktopReview;
    appStatus?: string; appSaved?: boolean;
};

/** 附不附图的结论。ok 以外的每一种都对应「只保留文本路径」的一个原因。 */
export type ScreenshotAttachReason =
    | 'ok' | 'no-session' | 'no-image' | 'not-desktop' | 'save-path' | 'text-model';

/** 未附上时接在结果后面说明原因的前缀（文本里的路径提示原样保留）。 */
export const SCREENSHOT_NOT_ATTACHED = '[画面未自动附加：';

function attachedNote(image: McpImageRef): string {
    return '[画面已随本条结果附在对话里：直接看图回答，不必再调 read_image。截图文件：' + image.path
        + '（' + (image.mime || 'image/png') + '，' + humanSizeBytes(image.bytes) + '）]';
}

/**
 * 按图指点位的说明：模型收到的是归一化之后的图（大屏会被缩小），image_loc 必须按这张图计。
 * 不把尺寸告诉模型，它只能拿原图尺寸去猜，点会偏出去（三个模型实测里点偏 11–17 像素的来源之一）。
 * 结果第一行还写着原始尺寸，实机里模型照样拿它去换算——这里把话说死：只认这张图的尺寸。
 * 纯函数：尺寸拿不到（0 / 缺省）时返回空串，不编造。
 */
export function imagePointNote(width: unknown, height: unknown): string {
    const w = Math.round(Number(width) || 0);
    const h = Math.round(Number(height) || 0);
    if (!(w > 0 && h > 0)) return '';
    return '[这张图发给你时是 ' + w + '×' + h + '：在图上指哪就按这张图量，传 image_loc=[x,y] 与 image_size=[' + w + ',' + h
        + ']；不要拿结果第一行的原始尺寸自己换算，缩放与原点由执行器处理。]';
}

/**
 * 附不附图的纯判定（前端这一侧的复核；Go 侧已经按「内置桌面行 + Screenshot/Snapshot + 无 save_path」
 * 筛过一遍，这里不依赖那次筛选是对的）。
 */
export function screenshotAttachDecision(input: {
    hasSession: boolean;
    image?: McpImageRef | null;
    /** 公开工具名（mcp__windows__Screenshot）。 */
    toolName?: unknown;
    /** 路由到的原始工具名（Screenshot / Snapshot）。 */
    rawName?: unknown;
    /** 这次调用的原始参数。 */
    args?: unknown;
    /** 会话的聊天模型条目。 */
    entry?: unknown;
}): ScreenshotAttachReason {
    if (!input.hasSession) return 'no-session';
    const image = input.image;
    if (!image || typeof image.path !== 'string' || !image.path) return 'no-image';
    const args = (input.args && typeof input.args === 'object' ? input.args : {}) as Record<string, unknown>;
    const raw = String(input.rawName || '');
    const after = typeof args.after === 'object' && args.after ? (args.after as {observe?: unknown}).observe : args.after;
    const feedback = after === 'vision' && ['App','Find','Click','Type','Scroll','Move','Shortcut','MultiEdit','MultiSelect','Act','Batch'].includes(raw);
    if (!isDesktopToolName(input.toolName) || (!DESKTOP_SCREENSHOT_TOOLS.has(raw) && !feedback)) return 'not-desktop';
    if (input.rawName === 'Observe' && (args.intent !== 'adaptive' || args.vision_if_empty !== true)) return 'not-desktop';
    if (typeof args.save_path === 'string' && args.save_path.trim()) return 'save-path';
    const entry = (input.entry && typeof input.entry === 'object' ? input.entry : {}) as {modalities?: {image?: unknown}};
    if (!entry.modalities || entry.modalities.image !== true) return 'text-model';
    return 'ok';
}

export type DesktopScreenshotAttachDeps = {
    /** 会话的聊天模型条目（多模态门）。 */
    entryOf: (session: unknown) => unknown;
    /** 工作区外读授权链，与 read_image 同一条。 */
    readPathWithApproval: (ctx: any, toolName: string, path: unknown) => Promise<{ok: boolean; path?: string; message?: string}>;
    /** 后端绑定（ReadImageAsDataURL）。 */
    backend: any;
    /** 图片上限策略：返回策略对象，宿主侧常量替换后仍读最新。 */
    imageLimits: () => {maxNormalizedDimension: number; maxImagePixels: number; maxImageDimension: number};
    /** 图片归一化（ai-image-encode.ts 的 prepareImagePayload；走 canvas，Node 测试里要能替换）。 */
    prepareImagePayload: (source: any, opts: any) => Promise<any>;
    /** 工具批次结束时落盘的图片消息队列（read_image 同一个）。 */
    queueSessionImage: (session: any, message: unknown) => void;
    /** 生成已停止（用户按了停止）：不再附图。 */
    toolHalted: (toolMessage: any) => boolean;
};

export function createDesktopScreenshotAttach(deps: DesktopScreenshotAttachDeps) {
    /**
     * 把一次 MCP 调用的结构化结果变成最终给模型的文本。
     * 附上了图：结果文本里那条「用 read_image 查看这张图」换成「画面已附上」，画面排到工具批次之后；
     * 没附上：文本原样返回（或追加一行原因），模型照旧走 read_image。
     */
    async function attachScreenshot(
        result: McpCallDetail, toolName: string, route: {rawName?: unknown} | null | undefined, input: unknown, ctx: any,
    ): Promise<string> {
        const text = String((result && result.text) || '');
        const image = (result && result.image) || null;
        const session = ctx && ctx.session;
        const decision = screenshotAttachDecision({
            hasSession: !!session, image, toolName, rawName: route ? route.rawName : '', args: input,
            entry: session ? deps.entryOf(session) : null,
        });
        if (decision !== 'ok' || !image || !session) return text;
        const withNote = (extra: string) => (text ? text + '\n' + extra : extra);
        const toolMessage = ctx.toolMessage;
        // 授权卡可能等很久：前后各看一次生成是否已停止，停了就不往会话里挂图。
        if (deps.toolHalted(toolMessage)) {
            return withNote(SCREENSHOT_NOT_ATTACHED + '生成已停止；需要时用 read_image 打开上面给出的路径。]');
        }
        // 与 read_image 同一条路径授权链（工作区外 read/edit 档弹卡、auto/full 直读、点名直读）
        const resolved = await deps.readPathWithApproval(ctx, 'read_image', image.path);
        if (!resolved || !resolved.ok || !resolved.path) {
            return withNote(SCREENSHOT_NOT_ATTACHED + ((resolved && resolved.message) || '读取未被允许') + ']');
        }
        if (deps.toolHalted(toolMessage)) {
            return withNote(SCREENSHOT_NOT_ATTACHED + '生成已停止；需要时用 read_image 打开上面给出的路径。]');
        }
        let payload: {mime?: unknown; width?: unknown; height?: unknown; bytes?: unknown} | null = null;
        try {
            const dataURL = await deps.backend.ReadImageAsDataURL(resolved.path);
            const limits = deps.imageLimits();
            payload = await deps.prepareImagePayload(dataURL, {
                maxDim: limits.maxNormalizedDimension,
                maxPixels: limits.maxImagePixels,
                maxDimension: limits.maxImageDimension,
                maxBase64: AI_IMAGE_MAX_BASE64,
                name: '桌面截图',
            });
        } catch (e) {
            // 读不了 / 超预算：有意跳过，不是失败——文本里的路径还在，模型仍可按需 read_image。
            const reason = (e && (e as {message?: unknown}).message) || String(e || '');
            return withNote(SCREENSHOT_NOT_ATTACHED + reason + ']');
        }
        const normalized = aiNormalizeImage(payload);
        if (!normalized) return withNote(SCREENSHOT_NOT_ATTACHED + '图片数据无法解析或压缩后仍然过大。]');
        deps.queueSessionImage(session, {
            role: 'user',
            content: '[桌面截图画面（' + toolName + ' 自动附加）]',
            images: [normalized],
            app: normalizeAppMessage({kind: 'read-image', label: '桌面截图', icon: 'image'}),
            ts: Date.now(),
        });
        if (ctx.desktopImageDigest && normalized.data) ctx.desktopImageDigest(desktopDigest(normalized.data));
        const scoped = route?.rawName === 'Snapshot' && typeof input === 'object' && input && typeof (input as {scope?: unknown}).scope === 'string';
        const point = scoped ? '[分区图只接受当前有效编号。不按画面坐标或区域中心点击；没有编号时先用 Observe 或请用户接管。]'
            : imagePointNote(normalized.width, normalized.height);
        const note = attachedNote(image) + (point ? '\n' + point : '');
        // 用函数做替换值：路径里可能带 $，直接传字符串会被当成 $& 一类的替换模式。
        return image.note && text.includes(image.note) ? text.replace(image.note, () => note) : withNote(note);
    }

    return {attachScreenshot};
}
