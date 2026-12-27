// scroll-capture.ts：比可截带还高的元素按滚动拼接截成整图（右键「复制为图像」里活 HTML 卡的来路）。
//
// 活 HTML 卡的画面在跨源 iframe 里，页面脚本拿不到像素，只能让后端截窗口；而窗口截图只截得到此刻画出来的部分，
// 高卡必有看不见的段落。这里滚动它的滚动容器，让每一段轮流进入可截带，逐片截下来画进同一张画布。
//
// 几何全用物理像素（窗口截图的口径），只有滚动位置用 CSS px。片的上下沿取整到物理像素行，目标左上角按浏览器
// 实际绘制的对齐行（round）取：分数缩放比（125% / 150%）下片与片之间才不重不漏。
import {canvasToPngBlob, loadImage} from '../image-clipboard.ts';

export type CaptureRect = {x: number; y: number; w: number; h: number};
/** rect：视口里该截的那一块（物理像素）；at：它在整图里的落点。 */
export type SlicePlan = {rect: CaptureRect; at: {x: number; y: number}};
type Box = {w: number; h: number};
type Point = {x: number; y: number};
type Band = {top: number; bottom: number};

export type ScrolledImage = {blob: Blob; /** false = 没拼完，只交出拼到的部分。 */ complete: boolean};

// 可截带至少要有这么高（物理像素）才值得拼接：窗口被压得很矮时每片只有一两行，几十片也拼不完。
export const MIN_BAND_ROWS = 24;
// 片数上限：到了还没拼完就交出已拼好的部分（活卡外部不设高度上限，超长卡靠这个片数兜底）。
export const MAX_SLICES = 80;
// 滚动落位留的余量（物理像素）：让「已画到的下一行」落在可截带上沿之下这么多，而不是正好贴着上沿。
// 滚动位置会被浏览器吸附到物理像素网格上，贴着上沿落位时半像素的偏差就可能把这一行顶到带外——
// 片与片之间于是缺一行（分数缩放比 125% / 150% 下必现）。留了余量，每片都精确地从已画到的行起。
export const SLICE_LEAD_ROWS = 2;

// 这一片的几何。入参全是物理像素：size 是目标整图，origin 是目标此刻在视口里的左上角（已对齐物理像素行），
// band 是可截带在视口里的上下沿，covered 是已经画进画布的目标行数，view 是视口尺寸。
// 返回该截的视口矩形与它在整图里的落点；带内已经没有没画过的行（或目标横向整个出了视口）时返回 null。
export function nextSlice(size: Box, origin: Point, band: Band, covered: number, view: Box): SlicePlan | null {
    const left = Math.max(0, origin.x), right = Math.min(view.w, origin.x + size.w);
    const from = Math.max(covered, band.top - origin.y), to = Math.min(size.h, band.bottom - origin.y);
    if (right - left < 1 || to - from < 1) return null;
    return {rect: {x: left, y: origin.y + from, w: right - left, h: to - from}, at: {x: left - origin.x, y: from}};
}

// 要让目标的第 coveredCss 行贴到可截带上沿，滚动容器该停在哪（CSS px）。由「目标此刻的视口位置 + 当前滚动位置」
// 算出，与滚动容器自身的边框、位置无关。
export function scrollTopFor(targetTop: number, scrollTop: number, coveredCss: number, bandTop: number): number {
    return targetTop + scrollTop + coveredCss - bandTop;
}

// 滚动落位后等画面稳定：两帧保证滚动事件已经派发、布局已经提交；再加一小段宽限——新露出的内容（尤其跨进程的
// iframe）栅格化是异步的，截早了会拿到空白片。
export async function settlePaint(): Promise<void> {
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()));
    await new Promise<void>(resolve => setTimeout(resolve, 60));
}

export type ScrollCaptureDeps = {
    /** 目标所在的滚动容器：滚动它让各段轮流进入可截带。 */
    scroller: HTMLElement;
    /** 可截带（视口 CSS px 的上下沿）：目标所在区域里没被浮层盖住的那一截。 */
    band: () => {top: number; bottom: number};
    /** 窗口区域截图：入参物理像素、相对窗口左上角，返回 PNG（base64 或 data URL）。 */
    capture: (rect: CaptureRect) => Promise<string>;
    /** 滚动落位后等画面稳定（缺省 settlePaint）。 */
    settle?: () => Promise<void>;
    /** PNG → 可绘制对象（缺省 loadImage）；只给测试替换。 */
    decode?: (png: string) => Promise<CanvasImageSource>;
    /** 每次程序滚动之前调一次：暂停会跟滚动「对着干」的宿主逻辑（贴底跟随、滚到顶加载历史）。 */
    suspend?: () => void;
    /** 滚动位置还原、画面稳定之后调：恢复 suspend 暂停的东西。 */
    resume?: () => void;
};

const pngUrl = (png: string) => /^data:/.test(png) ? png : 'data:image/png;base64,' + png;

// 把 target 此刻的画面整张截成 PNG。整卡就在可截带里时不滚动；否则从头按滚动拼接，结束时把滚动位置还原。
// 拼不完（片数用尽、滚到底也够不着）时只交出拼到的部分；目标量不到尺寸或可截带太矮时返回 null。
// 任何一步抛错都先还原滚动位置再把错误抛给调用方。
export async function captureScrolled(target: HTMLElement, deps: ScrollCaptureDeps): Promise<ScrolledImage | null> {
    const scroller = deps.scroller;
    const dpr = window.devicePixelRatio || 1;
    const box = target.getBoundingClientRect();
    const size = {w: Math.round(box.width * dpr), h: Math.round(box.height * dpr)};
    if (!(size.w > 0 && size.h > 0)) return null;
    const canvas = document.createElement('canvas');
    canvas.width = size.w;
    canvas.height = size.h;
    const context = canvas.getContext('2d');
    if (!context) return null;
    const view = {w: Math.round(window.innerWidth * dpr), h: Math.round(window.innerHeight * dpr)};
    const settle = deps.settle || settlePaint;
    const decode = deps.decode || loadImage;
    // 此刻的几何：目标左上角按对齐行取整；可截带夹进窗口，上下沿向内取整（不压到浮层上）。
    const measure = () => {
        const rect = target.getBoundingClientRect();
        const band = deps.band();
        return {
            cssTop: rect.top,
            origin: {x: Math.round(rect.left * dpr), y: Math.round(rect.top * dpr)},
            band: {top: Math.ceil(Math.max(0, band.top) * dpr),
                bottom: Math.floor(Math.min(window.innerHeight, band.bottom) * dpr)},
        };
    };
    const paint = async (plan: SlicePlan) => {
        const image = await decode(pngUrl(await deps.capture(plan.rect)));
        context.drawImage(image, plan.at.x, plan.at.y, plan.rect.w, plan.rect.h);
    };
    const savedTop = scroller.scrollTop;
    let scrolled = false, suspended = false;
    try {
        let covered = 0;
        // 第一片实际从哪一行画起：滚到顶也够不着的顶部段落会留空，交图时连同底部空白一起裁掉。
        let start = 0;
        let current = measure();
        const whole = nextSlice(size, current.origin, current.band, 0, view);
        if (whole && whole.at.y === 0 && whole.rect.h >= size.h) {
            await paint(whole);
            covered = size.h;
        } else {
            if (current.band.bottom - current.band.top < MIN_BAND_ROWS) return null;
            for (let slice = 0; covered < size.h; slice++) {
                if (slice >= MAX_SLICES) break;
                scrolled = true;
                suspended = true;
                deps.suspend?.();
                scroller.scrollTo({top: scrollTopFor(current.cssTop, scroller.scrollTop, covered / dpr,
                    (current.band.top + SLICE_LEAD_ROWS) / dpr), behavior: 'instant'});
                await settle();
                current = measure();
                const plan = nextSlice(size, current.origin, current.band, covered, view);
                // 滚到头也带不进新的一行：后面都没法截了
                if (!plan) break;
                await paint(plan);
                if (!slice) start = plan.at.y;
                const end = plan.at.y + plan.rect.h;
                if (end <= covered) break;
                covered = end;
            }
        }
        if (start === 0 && covered >= size.h) return {blob: await canvasToPngBlob(canvas), complete: true};
        // 没拼完：只交出拼到的部分，不留空白
        const rows = covered - start;
        if (rows < 1) return null;
        const part = document.createElement('canvas');
        part.width = size.w;
        part.height = rows;
        const partContext = part.getContext('2d');
        if (!partContext) return null;
        partContext.drawImage(canvas, 0, start, size.w, rows, 0, 0, size.w, rows);
        return {blob: await canvasToPngBlob(part), complete: false};
    } finally {
        try {
            if (scrolled) {
                scroller.scrollTo({top: savedTop, behavior: 'instant'});
                await settle();
            }
        } finally {
            // 没滚动过就没暂停过宿主：不调 resume（它按「成对出现」恢复）
            if (suspended) deps.resume?.();
        }
    }
}
