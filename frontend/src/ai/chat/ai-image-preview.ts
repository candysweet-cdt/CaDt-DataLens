// ai-image-preview.ts：图片预览 / 全屏灯箱 / 右键菜单（AP-17e 自 ai-panel.js 拆出）——
// ① 预览对话框（modal 档）：点图进全屏前先收掉对话框，否则对话框盖在灯箱上挡住大图；
// ② 宿主内全屏查看层：每个宿主只建一个实例（查看层挂了 window 级 Esc/resize 监听且不解绑，
//    重复创建会泄漏）；③ 右键「复制图片 / 另存为」；④ 可视化卡片的 SVG 也走同一灯箱
//    （矢量放大不失真，适合看长流程图）；⑤ 正文 Markdown 图片按宿主定位到子代理详情页或面板。
// 两份内存态（imagePreviewMenu 单例、hostLightboxes WeakMap）只服务本模块，随迁。
// deps：panel（宿主容器）/ flash / backend（存图两个方法）/ 对话框三件（modal 档）。
import {conversationOverlayHost,ownConversationPreview} from '../../core/conversation/conversation-lifecycle.ts';
import {copyImageUrlToClipboard} from '../../core/image-clipboard.ts';
import {createImageLightbox} from '../../core/ui/image-lightbox.ts';
import {createContextMenu} from '../../core/ui/contextmenu.ts';
import {svgToDataUrl} from '../../core/render/widget.ts';
import {aiImageFromSrc, aiImageSrc, aiSafeFileStem, aiImageExt} from '../core/ai-constants.ts';

type PreviewImage = {
    data?: unknown;
    name?: string;
    mime?: string;
    width?: number;
    height?: number;
} | null;
type PreviewBackend = {
    SaveFileDialog?: ((name: string) => Promise<string>) | null;
    SaveDataURL?: ((dest: string, src: string) => Promise<void>) | null;
};
type ImageLightboxHandle = {
    open: (image: PreviewImage, src: string, label: string, openOptions?: {
        fitMaxScale?: number;
        /** 来源缩略图：灯箱从原位展开 / 关闭时缩回 */
        origin?: HTMLElement | null;
    }) => void;
    close: () => void;
    dismiss:()=>void;
};
type AIImagePreviewDeps = {
    panel: () => HTMLElement;
    flash: (message: string, isError?: boolean) => void;
    backend: () => PreviewBackend;
    openAIDialog: (title: string, nodes: Node[], buttons: unknown[]) => void;
    closeAIDialog: () => void;
    dialogButton: (label: string, className: string, onClick: () => void) => unknown;
};

/**
 * deps
 */
export function createAIImagePreview(deps: AIImagePreviewDeps) {
    // 图片预览：复制到剪贴板 / 另存为；右键图片也弹同一组操作
    let imagePreviewMenu: ReturnType<typeof createContextMenu> | null = null;

    /**
     * 图片对象（data 为 dataURL）
     */
    async function copyPreviewImage(image: PreviewImage): Promise<boolean> {
        const ok = await copyImageUrlToClipboard(aiImageSrc(image));
        deps.flash(ok ? '已复制图片' : '剪贴板不支持图片', !ok);
        return ok;
    }

    /**
     * 图片对象
     */
    async function savePreviewImage(image: PreviewImage): Promise<void> {
        const backend = deps.backend();
        if (!backend.SaveFileDialog || !backend.SaveDataURL) {
            deps.flash('当前版本不支持保存图片', true);
            return;
        }
        const src = aiImageSrc(image);
        if (!src) return;
        const name = aiSafeFileStem((image && image.name) || '图片') + '.' + aiImageExt(image && image.mime);
        let dest = '';
        try {
            dest = await backend.SaveFileDialog(name);
        } catch (e) {
            return;
        }
        if (!dest) return;
        try {
            await backend.SaveDataURL(dest, src);
            deps.flash('已保存图片：' + String(dest).replace(/^.*[\\/]/, ''));
        } catch (e) {
            const reason = (e as {message?: string});
            deps.flash('保存图片失败：' + ((reason && reason.message) || e), true);
        }
    }

    /**
     * 图片对象
     * 视口坐标
     * 视口坐标
     */
    function showImagePreviewMenu(image: PreviewImage, x: number, y: number): void {
        if (!image || !image.data) return;
        if (!imagePreviewMenu) imagePreviewMenu = createContextMenu();
        imagePreviewMenu.open([
            {label: '复制图片', icon: 'copy', action: () => { void copyPreviewImage(image); }},
            {label: '另存为…', icon: 'save', action: () => { void savePreviewImage(image); }},
        ], x, y, {variant: 'compact'});
    }

    /**
     * 图片对象
     */
    function showImagePreview(image: PreviewImage): void {
        if (!image || !image.data) return;
        const img = document.createElement('img');
        img.className = 'ai-image-preview';
        img.src = aiImageSrc(image);
        img.alt = (image && image.name) || '图片';
        img.addEventListener('click', () => {
            // 预览对话框是 modal 档（z 3100），灯箱是 lightbox 档（z 1100）：两者同时开着时
            // 对话框会盖在灯箱上、挡住大图。点图进全屏就先收掉这个中间态对话框，只留灯箱。
            deps.closeAIDialog();
            showImageFullscreen(image, img);
        });
        img.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            showImagePreviewMenu(image, e.clientX, e.clientY);
        });
        deps.openAIDialog('图片预览 · ' + ((image && image.name) || '图片'), [img], [
            deps.dialogButton('复制', 'dlg-btn', () => { void copyPreviewImage(image); }),
            deps.dialogButton('关闭', 'dlg-btn primary', deps.closeAIDialog),
        ]);
    }

    // 面板内全屏看图：查看层铺满图片所在容器（AI 面板 / 子代理详情标签页），不覆盖窗口其他区域。
    // 每个宿主只建一个实例——查看层挂了 window 级 Esc/resize 监听且不会解绑，重复创建会泄漏。
    const releases=new WeakMap<HTMLElement,()=>void>();
    const hostLightboxes = new WeakMap<HTMLElement, ImageLightboxHandle>();

    /**
     * 宿主容器
     */
    function lightboxForHost(host: HTMLElement): ImageLightboxHandle {
        let box = hostLightboxes.get(host);
        if (!box) {
            box = createImageLightbox(host, {
                onClosed:()=>releases.get(host)?.(),
                onContextMenu: (target: PreviewImage, x: number, y: number) => showImagePreviewMenu(target, x, y),
            }) as ImageLightboxHandle;
            hostLightboxes.set(host, box);
        }
        releases.set(host,ownConversationPreview(host,box.dismiss));
        return box;
    }

    /**
     * 宿主容器
     */
    function closeHostLightbox(host: HTMLElement | null | undefined): void {
        if (!host) return;
        const box = hostLightboxes.get(host);
        if (box) box.close();
    }

    /**
     * 图片对象
     */
    function showImageFullscreen(image: PreviewImage, origin?: HTMLElement | null): void {
        if (!image || !image.data) return;
        lightboxForHost(conversationOverlayHost(origin) || deps.panel()).open(image, aiImageSrc(image), ((image && image.name) || '图片') +
            (image.width && image.height ? ' · ' + image.width + '×' + image.height : ''),
            origin ? {origin} : {});
    }

    // 可视化卡片「全屏」：把渲染后的静态 SVG 编成 data URL 交给图片灯箱。
    // SVG 是矢量，放大不失真；灯箱已有滚轮缩放 / 拖拽平移 / 适应窗口 / Esc。
    // 不传 image 对象 → 灯箱右键菜单拿不到 .data 会静默跳过，无副作用。
    /**
     * 静态 SVG 元素
     * 灯箱标题
     */
    function openWidgetFullscreen(svg: unknown, label: string,origin?:HTMLElement): void {
        if (!svg) return;
        // 矢量放大不失真：fitMaxScale 放开到灯箱上限（8），否则小图在全屏里缩在框中央
        lightboxForHost(conversationOverlayHost(origin) || deps.panel()).open(null, svgToDataUrl(svg), label || '可视化', {fitMaxScale: 8});
    }

    // 正文 Markdown 图片限高展示，点击进查看层看原图；本地图片仍可右键复制 / 另存为。
    /**
     * Markdown 里的 img 节点
     */
    function openMarkdownImage(img: HTMLImageElement): void {
        const src = img.src || '';
        if (!src || img.classList.contains('ai-img-broken')) return;
        const image = aiImageFromSrc(src, img.dataset.aiLocalName || img.alt);
        const size = img.naturalWidth && img.naturalHeight ? ' · ' + img.naturalWidth + '×' + img.naturalHeight : '';
        const host = conversationOverlayHost(img) || deps.panel();
        lightboxForHost(host).open(image, src, ((image && image.name) || '图片') + size, {origin: img});
    }

    // copyPreviewImage / savePreviewImage 也导出：右鍵菜单与预览对话框之外，
    // 宿主以后要加「保存这张图」之类入口时不必再走菜单。
    return {
        showImagePreview, showImagePreviewMenu, showImageFullscreen,
        openWidgetFullscreen, openMarkdownImage, closeHostLightbox,
        copyPreviewImage, savePreviewImage,
    };
}
