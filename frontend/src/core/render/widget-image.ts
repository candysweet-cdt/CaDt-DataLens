// widget-image.ts：可视化卡片 → PNG（右键菜单「复制为图像」的取图口径）。
//
// 两条来路，按卡片拿不拿得到 SVG 分（widgetSvgSource）：
// - svg / mermaid / echarts / 关系图 / 词云 / 3D 静态卡与动态卡：画面就是一份 SVG，直接矢量光栅化。完整（卡内
//   内滚的长图也整张出）、清晰（按 2 倍出图）、跟主题走（svgStandalone 把当前主题的具体色值与卡片基础样式
//   写进图里），与灯箱「全屏」看到的是同一份图。
// - 活 HTML 卡 / 图集 / 静态 html 卡：没有单一的 SVG，活卡的画面更在跨源 iframe 里、页面脚本拿不到像素，只能让
//   后端截窗口（CaptureAppScreenshotRegion）。比可截带高的卡由 scroll-capture 滚动拼接。
import {canvasToPngBlob, loadImage} from '../image-clipboard.ts';
import {captureScrolled, type CaptureRect} from './scroll-capture.ts';
import {svgToDataUrl, widgetSvgSource} from './widget.ts';

export type WidgetImage = {blob: Blob; /** false = 区域截图没拼完，只交出拼到的部分。 */ complete: boolean};

export type WidgetImageDeps = {
    /** 窗口区域截图：入参物理像素、相对窗口左上角，返回 PNG（base64 或 data URL）。没有这个绑定的环境不传。 */
    captureRegion?: ((rect: CaptureRect) => Promise<string>) | null;
    /** 区域截图要的宿主信息（见 scroll-capture 的 ScrollCaptureDeps）：卡片所在的滚动容器、可截带、暂停与恢复。 */
    scroller?: HTMLElement | null;
    band?: () => {top: number; bottom: number};
    suspend?: () => void;
    resume?: () => void;
};

// 光栅化倍率：默认 2 倍（文字线条清晰），最长边与总像素都封顶——超长的竖向长图降到 1 倍甚至更小，
// 否则画布过大，PNG 编码要好几秒、剪贴板也未必吃得下。
export const RASTER_SCALE = 2;
export const RASTER_MAX_EDGE = 8192;
export const RASTER_MAX_PIXELS = 32e6;

export function rasterScale(width: number, height: number): number {
    return Math.min(RASTER_SCALE, RASTER_MAX_EDGE / Math.max(width, height, 1),
        Math.sqrt(RASTER_MAX_PIXELS / Math.max(1, width * height)));
}

// 往下垫的底色：SVG 自己不带底，暗色主题的图贴到白底文档里字会看不见。先铺白色（页面量不到背景时的浏览器
// 默认底），再从最外层祖先到卡片本身逐层铺各自的背景色——半透明的层按真实叠色顺序压上去，不用解析色值。
export function paintBackdrop(context: CanvasRenderingContext2D, node: HTMLElement, width: number, height: number): void {
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, width, height);
    const chain: HTMLElement[] = [];
    for (let cur: HTMLElement | null = node; cur; cur = cur.parentElement) chain.push(cur);
    for (const layer of chain.reverse()) {
        context.fillStyle = getComputedStyle(layer).backgroundColor;
        context.fillRect(0, 0, width, height);
    }
}

// SVG → PNG。与灯箱共用 svgToDataUrl（独立文档化 + 补固有尺寸 + 注入主题样式）。
export async function svgImageBlob(svg: string, backdrop?: HTMLElement): Promise<Blob | null> {
    const image = await loadImage(svgToDataUrl(svg));
    const width = image.naturalWidth, height = image.naturalHeight;
    // 没有固有尺寸的 SVG（只写了 100% 之类）画出来是个点
    if (!(width > 0 && height > 0)) throw new Error('图像没有固有尺寸');
    const scale = rasterScale(width, height);
    const canvas = document.createElement('canvas');
    const w = Math.max(1, Math.round(width * scale)), h = Math.max(1, Math.round(height * scale));
    canvas.width = w;
    canvas.height = h;
    const context = canvas.getContext('2d');
    if (!context) return null;
    if (backdrop) paintBackdrop(context, backdrop, w, h);
    context.drawImage(image, 0, 0, w, h);
    return canvasToPngBlob(canvas);
}

// 把卡片此刻的画面截成 PNG：拿得到 SVG 的走矢量光栅化（不依赖宿主），其余走窗口区域截图。
// 没有区域截图可用（非 Windows / 浏览器调试）或卡片没挂出来时返回 null。
export async function widgetImageBlob(node: HTMLElement, deps: WidgetImageDeps = {}): Promise<WidgetImage | null> {
    const svg = widgetSvgSource(node);
    if (svg) {
        const blob = await svgImageBlob(svg, node);
        return blob ? {blob, complete: true} : null;
    }
    const body = node.querySelector<HTMLElement>('.ai-widget-body');
    if (!body || !deps.captureRegion || !deps.scroller || !deps.band) return null;
    return captureScrolled(body, {
        scroller: deps.scroller, band: deps.band, capture: deps.captureRegion,
        suspend: deps.suspend, resume: deps.resume,
    });
}
