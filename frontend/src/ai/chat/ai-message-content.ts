import {createAIImageView, type AIImageViewDeps} from './ai-image-view.ts';
import {createAIImagePreview} from './ai-image-preview.ts';
import {createAIFileRefEnhance} from '../tools/ai-file-ref-enhance.ts';
import {createAIMessageAttachments} from './ai-message-attachments.ts';
import {openComposerReference} from './composer-entity-open.ts';
import {createAIMessageRender} from './ai-message-render.ts';
import {createAIAppMessageRender} from './ai-app-message-render.ts';
import {readRootCoversAny} from '../security/ai-read-roots.ts';

type Preview = Parameters<typeof createAIImagePreview>[0];
type Files = Parameters<typeof createAIFileRefEnhance>[0];
type Attachments = Parameters<typeof createAIMessageAttachments>[0];
type Message = Parameters<typeof createAIMessageRender>[0];

export type AIMessageContentDeps = {
    images: Pick<AIImageViewDeps, 'sessions' | 'readRootsOf' | 'approvedReadRoots'> & {
        backend: AIImageViewDeps['backend'] & ReturnType<Files['backend']>;
    };
    files: Pick<Files, 'getWorkspaceContext' | 'aiResolveScopePath' | 'scopeRootOf'>;
    preview: Omit<Preview, 'backend'>;
    documents: Pick<Attachments, 'openAttachmentDoc' | 'openTargets'>;
    cards: Omit<Message, 'renderAppMessage' | 'appendUserImages' | 'appendUserVideos' | 'appendUserAttachmentCards'>;
};

// 一份消息视图共享图片预览、文件检查和附件管线；应用卡与普通消息不再各自绑定预览或解析来源。
export function createAIMessageContent(deps: AIMessageContentDeps) {
    const {images, files} = deps;
    const backend = () => images.backend;
    const imagePreviewMod = createAIImagePreview({...deps.preview, backend});
    const showImagePreview = (...args: Parameters<typeof imagePreviewMod.showImagePreview>) => imagePreviewMod.showImagePreview(...args);
    const openWidgetFullscreen = (...args: Parameters<typeof imagePreviewMod.openWidgetFullscreen>) => imagePreviewMod.openWidgetFullscreen(...args);
    const openMarkdownImage = (...args: Parameters<typeof imagePreviewMod.openMarkdownImage>) => imagePreviewMod.openMarkdownImage(...args);
    const closeHostLightbox = (...args: Parameters<typeof imagePreviewMod.closeHostLightbox>) => imagePreviewMod.closeHostLightbox(...args);

    // 解析文件引用和本地图片时只取现有读授权，绝不借绘制创建授权。
    const imageViews = createAIImageView({
        ...images, resolvePath: files.aiResolveScopePath, readRootCovers: (roots, raw) => readRootCoversAny(roots as string[] | null | undefined, raw),
        openMarkdownImage: img => openMarkdownImage(img as HTMLImageElement),
        showPreview: item => showImagePreview(item as Parameters<typeof showImagePreview>[0]),
    });
    const fileRefEnhanceMod = createAIFileRefEnhance({...files, currentSession: images.sessions.current, backend});
    const enhanceAIFileRefs = (...args: Parameters<typeof fileRefEnhanceMod.enhanceAIFileRefs>) => fileRefEnhanceMod.enhanceAIFileRefs(...args);

    const buildImageStrip = imageViews.strip;
    const messageAttachMod = createAIMessageAttachments({
        ...deps.documents, buildImageStrip,
        showImagePreview: item => showImagePreview(item as Parameters<typeof showImagePreview>[0]),
    });
    // 历史消息的媒体来自松散持久化格式，仍由原附件渲染器负责检查缺失值。
    type Media = Parameters<typeof messageAttachMod.appendUserImages>[1];
    type Videos = Parameters<typeof messageAttachMod.appendUserVideos>[1];
    function appendUserImages(bubble: HTMLElement, images: unknown[] | null | undefined) {
        const payload = images as Media;
        messageAttachMod.appendUserImages(bubble, payload);
    }
    function appendUserVideos(bubble: HTMLElement, videos: unknown[] | null | undefined) {
        const payload = videos as Videos;
        messageAttachMod.appendUserVideos(bubble, payload);
    }
    const appendUserAttachmentCards = (...args: Parameters<typeof messageAttachMod.appendUserAttachmentCards>) => messageAttachMod.appendUserAttachmentCards(...args);

    const appMessageRenderMod = createAIAppMessageRender({
        appendUserVideos, buildImageStrip,
        openSession: deps.cards.openSession, sessionInfo: deps.cards.sessionInfo,
    });
    const renderAppMessage = (...args: Parameters<typeof appMessageRenderMod.renderAppMessage>) => appMessageRenderMod.renderAppMessage(...args);

    const messageRenderMod = createAIMessageRender({
        ...deps.cards, renderAppMessage, appendUserImages, appendUserVideos, appendUserAttachmentCards,
        openInlineItem:item=>{
            if(item.kind==='image') return showImagePreview(item as Parameters<typeof showImagePreview>[0]);
            if(item.path && (item.kind==='reference' || item.kind==='selection_reference')) {
                return openComposerReference(deps.documents.openTargets,item);
            }
            deps.documents.openAttachmentDoc(item);
        },
    });
    const renderMessage = (...args: Parameters<typeof messageRenderMod.renderMessage>) => messageRenderMod.renderMessage(...args);

    return {
        renderMessage, showImagePreview, openWidgetFullscreen, closeHostLightbox,
        enhanceAIFileRefs, resolveAIImages: imageViews.resolve,
        forgetAppMessages: appMessageRenderMod.forgetAppMessages,
        clearAppMessages: appMessageRenderMod.clearAppMessages,
    };
}
