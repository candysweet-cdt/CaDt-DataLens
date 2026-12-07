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
};
type AIUserAttachmentImage = {name?: string; mime?: string; data?: unknown};
type AIUserAttachmentVideo = {name?: string; mime?: string};
type AIMessageAttachmentsDeps = {
    buildImageStrip: (images: unknown[], stripClass: string, imgClass: string) => HTMLElement | null;
    openAttachmentDoc: (item: AttachmentItem) => void;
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
    function appendUserAttachmentCards(bubble: HTMLElement, message: {attachments?: unknown} | null | undefined): void {
        const items = normalizeMessageAttachments(message && message.attachments) as AttachmentItem[];
        if (!items.length) return;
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
            const icon = createFileIcon(name, 'ai-user-attach-icon');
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
            card.dataset.tip = item.path || name;
            // 文本类附件可点开只读预览：粘贴文本直接看 content，落盘附件按 path 读全文。
            // 引用 / 技能附件的 content 只是说明片段，不给预览（避免误导）。
            const previewable = item.kind === 'file' || item.previewKind === 'text';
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
