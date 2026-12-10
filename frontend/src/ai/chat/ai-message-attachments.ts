// ai-message-attachments.ts：用户消息里的三类附件渲染（AP-17c 自 ai-panel.js 拆出）——
// ① 图片条（走宿主的 buildImageStrip，与用户/应用消息共用同一套缩略图与预览）、
// ② 视频 chip（只渲染文件名，不做 <video> 预览：16 MB 级 blob 进 DOM 得不偿失，且气泡里
//    自动播放没有任何安全边界）、③ 文本类附件卡（文件 / 引用 / 技能 / 选区）——快照结构见
//    ai-inline-edit.ts，只有 label/path/content，没有 bytes/mime，所以「大小」一律按 kind
//    说清（文本 N 字符），不冒充文件体积；可预览的走 deps.openAttachmentDoc 开只读页。
// deps：buildImageStrip（宿主缩略图条）/ openAttachmentDoc（只读预览，惰性箭头——定义在宿主靠后）。
import {createFileIcon} from '../../core/fileicons.ts';
import {normalizeMessageAttachments} from './ai-inline-edit.ts';

type AttachmentItem = {
    kind?: string;
    label?: string;
    path?: string;
    content?: string;
    previewKind?: string;
    range?: {start?: {line?: number; column?: number}; end?: {line?: number; column?: number}};
    start?: {line?: number; column?: number};
    end?: {line?: number; column?: number};
    /** 元素附件的用户口径摘要（悬浮 / 只读预览用，content 只给模型）。 */
    preview?: string;
    /** 元素截图在 message.images 中的认领名（快照只存名字，本体在 images 里）。 */
    shotName?: string;
    /** 元素截图本体（编辑组装时认领回来的图片项，气泡卡直接显示缩略图）。 */
    shot?: {name?: string; mime?: string; data?: unknown} | null;
};
type AIUserAttachmentImage = {name?: string; mime?: string; data?: unknown};
type AIUserAttachmentVideo = {name?: string; mime?: string};
type AIMessageAttachmentsDeps = {
    buildImageStrip: (images: unknown[], stripClass: string, imgClass: string) => HTMLElement | null;
    openAttachmentDoc: (item: AttachmentItem) => void;
    /** 图片灯箱（元素卡缩略图单独可点开大图；未注入时缩略图只做展示）。 */
    showImagePreview?: (image: unknown) => void;
    /** 路径引用点击跳行列（主窗 openTargets；未注入时卡片只显示悬浮信息）。 */
    openTargets?: (targets: Array<{path: string; line: number; column: number}>) => void;
};

/**
 * deps
 */
export function createAIMessageAttachments(deps: AIMessageAttachmentsDeps) {
    /**
     * 用户气泡
     * 消息图片数组（image.data 为 dataURL）
     */
    function appendUserImages(wrap: HTMLElement, images: AIUserAttachmentImage[] | null | undefined): void {
        const strip = deps.buildImageStrip(images as unknown[], 'ai-user-images', 'ai-user-image');
        if (strip) wrap.appendChild(strip);
    }

    /**
     * 用户气泡
     * 消息视频数组
     */
    function appendUserVideos(wrap: HTMLElement, videos: AIUserAttachmentVideo[] | null | undefined): void {
        for (const video of videos || []) {
            if (!video) continue;
            const chip = document.createElement('div');
            chip.className = 'ai-user-video';
            const label = document.createElement('span');
            label.className = 'ai-user-video-name';
            label.textContent = (video.name || '视频') + ' · ' + video.mime;
            chip.appendChild(label);
            wrap.appendChild(chip);
        }
    }

    /**
     * 用户气泡
     * 消息（取 attachments）
     */
    function appendUserAttachmentCards(bubble: HTMLElement, message: {attachments?: unknown; images?: unknown} | null | undefined): void {
        const items = normalizeMessageAttachments(message && message.attachments) as AttachmentItem[];
        if (!items.length) return;
        // 元素截图本体在 message.images（外置落盘后回读水合）、快照只存认领名——按名回填 shot
        // 供缩略图渲染；编辑组装（inlineAttachmentsOf）走同一认领口径。
        const shotByName = new Map<string, {name?: string; mime?: string; data?: unknown}>();
        const rawImages = (message && Array.isArray(message.images)) ? message.images : [];
        for (const img of rawImages as Array<{name?: string; mime?: string; data?: unknown}>) {
            if (img && img.data && img.name) shotByName.set(String(img.name).slice(0, 32), img);
        }
        const list = document.createElement('div');
        list.className = 'ai-user-attach-list';
        for (const item of items) {
            const card = document.createElement('div');
            card.className = 'ai-user-attach-card';
            const name = item.label || (String(item.path || '').split(/[\\/]/).pop() || '附件');
            const ext = (String(item.path || name).split('.').pop() || '').toUpperCase();
            const type = ext && ext.length <= 6 ? ext : '文件';
            // 快照的 content 是「发给模型的文本」（上限 64KB），不是文件真实大小；UTF-16 字符数
            // 也不等于 UTF-8 字节数。按 kind 显示准确说明：引用/选区无 content，只显示类型；
            // 有 content 的显示「文本 N 字符」，不冒充文件大小（审查 Bug6 中等项）。
            const chars = (item.content || '').length;
            const detail = item.kind === 'reference' || item.kind === 'selection_reference'
                ? '引用'
                : (item.kind === 'skill' ? '技能'
                    : (item.kind === 'element' ? '元素'
                        : (chars > 0 ? '文本 ' + chars + ' 字符' : '文件')));
            // 元素卡带截图时左侧显示缩略图（与输入区元素卡同口径），没有截图才用文件类型图标
            const shot = item.kind === 'element'
                ? (item.shot && item.shot.data ? item.shot : (item.shotName ? shotByName.get(item.shotName) || null : null))
                : null;
            const icon = shot
                ? (() => {
                    const img = document.createElement('img');
                    img.className = 'ai-user-attach-thumb';
                    img.src = 'data:' + (shot.mime || 'image/png') + ';base64,' + String(shot.data);
                    img.alt = shot.name || '元素截图';
                    img.draggable = false;
                    // 缩略图单独可点开大图（与输入区元素卡 / 图片附件同一条灯箱链路）；
                    // stopPropagation 防止冒泡到卡片自身的「开拾取详情」
                    if (typeof deps.showImagePreview === 'function') {
                        img.classList.add('zoomable');
                        img.addEventListener('click', (event: Event) => {
                            event.preventDefault();
                            event.stopPropagation();
                            deps.showImagePreview!({...shot, mime: shot.mime || 'image/png'});
                        });
                    }
                    return img;
                })()
                : createFileIcon(name, 'ai-user-attach-icon');
            const meta = document.createElement('div');
            meta.className = 'ai-user-attach-meta';
            const nameEl = document.createElement('div');
            nameEl.className = 'ai-user-attach-name';
            nameEl.textContent = name;
            const subEl = document.createElement('div');
            subEl.className = 'ai-user-attach-sub';
            subEl.textContent = type + ' · ' + detail;
            meta.append(nameEl, subEl);
            card.append(icon, meta);
            // 悬浮信息：路径引用给 path:行列，其余给首行摘要（与输入区 chip 同口径）
            if (item.kind === 'reference' || item.kind === 'selection_reference') {
                const start = (item.range && item.range.start) || item.start;
                const end = (item.range && item.range.end) || item.end;
                card.dataset.tip = (item.path || name)
                    + (start && end ? '\n' + start.line + ':' + (start.column || 1) + '-' + end.line + ':' + (end.column || 1) : '');
            } else if (item.preview || item.content) {
                const text = item.preview || item.content || '';
                const first = text.split('\n').find((line: string) => line.trim()) || '';
                card.dataset.tip = text.length > 2000
                    ? first.trim().slice(0, 120) + '\n…（共 ' + text.length + ' 字）'
                    : text.slice(0, 2000);
            } else {
                card.dataset.tip = item.path || name;
            }
            card.dataset.tipDelay = '300';
            // 点击分派：路径引用跳源文件行列；文本类（file / selection / skill / element）开只读预览。
            if ((item.kind === 'reference' || item.kind === 'selection_reference') && item.path
                && typeof deps.openTargets === 'function') {
                card.classList.add('clickable');
                card.setAttribute('role', 'button');
                card.tabIndex = 0;
                const openRef = () => {
                    const start = (item.range && item.range.start) || item.start || {};
                    deps.openTargets!([{
                        path: item.path as string,
                        line: Number(start.line) || 0,
                        column: Number(start.column) || 0,
                    }]);
                };
                card.addEventListener('click', openRef);
                card.addEventListener('keydown', (e: KeyboardEvent) => {
                    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openRef(); }
                });
                list.appendChild(card);
                continue;
            }
            const previewable = item.kind === 'file' || item.kind === 'selection' || item.kind === 'skill'
                || item.kind === 'element' || item.previewKind === 'text';
            if (previewable && (item.content || item.path)) {
                card.classList.add('clickable');
                card.setAttribute('role', 'button');
                card.tabIndex = 0;
                const open = () => deps.openAttachmentDoc(item);
                card.addEventListener('click', open);
                card.addEventListener('keydown', (e: KeyboardEvent) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        open();
                    }
                });
            }
            list.appendChild(card);
        }
        bubble.appendChild(list);
    }

    return {appendUserImages, appendUserVideos, appendUserAttachmentCards};
}
