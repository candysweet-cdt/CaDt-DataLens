// ai-image-view.ts：AI 消息里的图片局部视图（B34 自 ai-panel.js 迁出）。
//
// 两件事：resolve——把 Markdown 里的本地图片引用换成后端读取的 data URL，并挂点击放大；strip——会话附图
// （用户消息 / 归档）的缩略图条。
//
// 越界图片的放行闸在这里收口：已批准读根（会话 / 父会话 / 全局）则放行展示——渲染时机没有轮次上下文，不弹审批；
// 敏感目录判定只在读取链路（resolveReadPathWithApproval）做，展示放行不产生读取面，不对称可接受。
//
// 原文件不在原位（工作区移动、.cadt/tmp / mcp-images 被清理）时，用会话附图的耐久副本兜底显示：同一张图模型多半已
// read_image 附过（真源在会话 images/，加载时已水合成 data），正文引用的临时路径没了不该连累已留档的画面。
// 只兜「读不到」；格式 / 体积问题（url 为空的分支）保持诚实报错。

import {archiveMediaReaders} from '../core/ai-archive-media.ts';
import {aiImageSrc, aiFindAttachedImageByRef} from '../core/ai-constants.ts';
import type {Backend} from '../../types/backend.d.ts';
import type {SessionLike} from '../core/ai-contract-types.ts';
import {normalizePath as aiNormalizePath} from '../session/ai-session-scope.ts';

/**
 * 会话对象在 `normalizeSession` 之外还挂一层**运行期派生字段**：`parentSessionId`（支线 / 子代理
 * 指回母会话）。它不该进 `SessionLike`（那不是读盘形状），在这里按需拓宽一次。
 */
type SessionWithParent = SessionLike & {parentSessionId?: string};

export type AIImageViewDeps = {
    /** Wails 绑定面（只用 ReadImageAsDataURL 一个口）。 */
    backend: Backend;
    /** 会话路径解析（越界抛 outOfWorkspace 标记的错误）。 */
    resolvePath: (value: string, session: SessionLike | null) => string;
    sessions: {
        current: () => SessionLike | null;
        byId: (id: string) => SessionLike | null;
    };
    /** 已批准读根覆盖判定（越界图片放行的唯一闸）。 */
    readRootCovers: (roots: unknown, raw: string) => boolean;
    readRootsOf: (session: SessionLike | null) => unknown;
    approvedReadRoots: () => unknown;
    /** Markdown 图片的点击放大。 */
    openMarkdownImage: (img: HTMLElement) => void;
    /** 会话附图的预览。 */
    showPreview: (image: unknown) => void;
};

// ---------- 重渲染保活（流式整段重建不销毁图片节点） ----------
// 流式正文每 80ms 整段 innerHTML 重建（ai-tool-cards 的 updateAssistantElement 在 mdSig
// 变化时全量重写）。<img> 随之销毁重建：本地图片的 src 被 URI 白名单剥掉后要重新走异步的
// ReadImageAsDataURL，读回之前图片高度塌成 0——肉眼就是图片一闪一闪、整块内容跟着上下跳，
// 已加载完的图片还会每帧重发一次后端读取。与 core/render/widget.ts 的 widget 保活同款做法：
// 重建前把 <img> 摘出，重建后按图片源键配对移植回新槽位。节点身份保留 → src / 加载状态 /
// 点击放大监听都还在，未完成的读取回调也仍指向这个节点（恢复后照常写 src）。
//
// 配对键优先 data-ai-src（markdown-it 图片钩子写入的原始本地路径，解析前后都稳定）；
// http(s) / data: 图片没有 data-ai-src，退回 src。取不到键的 <img> 不参与保活。
export type ParkedImage = {node: any; key: string};

function imageParkKey(img: any): string {
    if (!img || typeof img.getAttribute !== 'function') return '';
    return img.getAttribute('data-ai-src') || img.getAttribute('src') || '';
}

function syncParkedImageAttrs(kept: any, slot: any): void {
    for (const attr of ['alt', 'title', 'width', 'height']) {
        const value = typeof slot.getAttribute === 'function' ? slot.getAttribute(attr) : null;
        if (value == null) {
            if (typeof kept.removeAttribute === 'function') kept.removeAttribute(attr);
            continue;
        }
        if (typeof kept.getAttribute === 'function' && kept.getAttribute(attr) === value) continue;
        if (typeof kept.setAttribute === 'function') kept.setAttribute(attr, value);
    }
}

/** 重渲染前摘出容器里的全部 <img>（按文档顺序），返回可供 restoreParkedImages 配对的原节点。 */
export function parkImagesForRerender(root: any): ParkedImage[] {
    const parked: ParkedImage[] = [];
    if (!root || typeof root.querySelectorAll !== 'function') return parked;
    for (const node of root.querySelectorAll('img')) {
        if (!node) continue;
        const key = imageParkKey(node);
        if (!key) continue;
        parked.push({node, key});
        if (typeof node.remove === 'function') node.remove();
        else if (node.parentNode && typeof node.parentNode.removeChild === 'function') node.parentNode.removeChild(node);
    }
    return parked;
}

/** 把摘出的 <img> 按同源配对移植回新槽位（同源多张按文档顺序配对），返回移植数；多余旧节点自然淘汰。 */
export function restoreParkedImages(parked: ParkedImage[] | null | undefined, root: any): number {
    if (!parked || !parked.length || !root || typeof root.querySelectorAll !== 'function') return 0;
    const pool = new Map<string, any[]>();
    for (const entry of parked) {
        if (!entry || !entry.node || !entry.key) continue;
        const list = pool.get(entry.key);
        if (list) list.push(entry.node);
        else pool.set(entry.key, [entry.node]);
    }
    let moved = 0;
    for (const slot of root.querySelectorAll('img')) {
        if (!slot) continue;
        const key = imageParkKey(slot);
        if (!key) continue;
        const list = pool.get(key);
        if (!list || !list.length) continue;
        const kept = list.shift();
        if (!kept || kept === slot) continue;
        syncParkedImageAttrs(kept, slot);
        if (typeof slot.replaceWith === 'function') slot.replaceWith(kept);
        else if (slot.parentNode && typeof slot.parentNode.replaceChild === 'function') slot.parentNode.replaceChild(kept, slot);
        else continue;
        moved++;
    }
    return moved;
}

export function createAIImageView(deps: AIImageViewDeps) {
    /** 把 scopeEl 里待解析的本地图片引用换成 data URL（幂等：dataset.aiResolved 去重）。 */
    function resolve(scopeEl: any): void {
        if (!scopeEl) return;
        for (const img of scopeEl.querySelectorAll('img')) {
            if (img.dataset.aiZoomable !== '1') {
                img.dataset.aiZoomable = '1';
                img.addEventListener('click', () => deps.openMarkdownImage(img));
            }
            if (!deps.backend.ReadImageAsDataURL) continue;
            // data-ai-src 由 markdown-it 图片渲染钩子写入（本地路径可能被 DOMPurify 从 src 删掉）
            const raw = img.getAttribute('data-ai-src') || img.getAttribute('src') || '';
            if (!raw || img.dataset.aiResolved === '1') continue;
            if (/^(https?:|data:|blob:)/i.test(raw)) continue;
            img.dataset.aiResolved = '1';
            let abs: string;
            try {
                abs = deps.resolvePath(raw, deps.sessions.current());
            } catch (e: any) {
                const session = deps.sessions.current();
                const parent = session && (session as SessionWithParent).parentSessionId
                    ? deps.sessions.byId((session as SessionWithParent).parentSessionId as string)
                    : null;
                const covered = e && e.outOfWorkspace &&
                    (deps.readRootCovers(deps.readRootsOf(session), raw) ||
                        (parent ? deps.readRootCovers(deps.readRootsOf(parent), raw) : false) ||
                        deps.readRootCovers(deps.approvedReadRoots(), raw));
                if (!covered) {
                    img.classList.add('ai-img-broken');
                    img.dataset.tip = '图片无法加载：' + ((e && e.message) || e);
                    continue;
                }
                abs = aiNormalizePath(raw);
            }
            deps.backend.ReadImageAsDataURL(abs).then((url: any) => {
                if (url) {
                    img.src = url;
                    img.dataset.aiLocalName = String(abs).split(/[\\/]/).pop() || '';
                } else {
                    img.classList.add('ai-img-broken');
                    img.dataset.tip = '图片无法加载（格式不支持或超过 30MB）：' + abs;
                }
            }).catch(async (e: any) => {
                const session = deps.sessions.current();
                const fallback = session
                    ? aiFindAttachedImageByRef((session.messages || []).concat(session.archived || []), abs || raw)
                    : null;
                if (fallback && !fallback.data) await archiveMediaReaders.get(fallback)?.();
                if (fallback?.data) {
                    img.src = aiImageSrc(fallback);
                    img.dataset.aiLocalName = fallback.name || String(abs).split(/[\\/]/).pop() || '';
                    img.dataset.tip = '原文件已不在原位（' + abs + ((e && e.message) ? '：' + e.message : '') +
                        '），显示的是会话附图留档';
                    return;
                }
                img.classList.add('ai-img-broken');
                img.dataset.tip = '图片无法加载：' + abs + ((e && e.message) ? '（' + e.message + '）' : '');
            });
        }
    }

    /** 会话附图缩略图条：无 data 且已归档的槽位显示「图片已归档」占位。 */
    function strip(images: any, stripClass: string, imgClass: string): any {
        if (!Array.isArray(images) || !images.length) return null;
        const el = document.createElement('div');
        el.className = stripClass;
        for (const image of images) {
            const read = archiveMediaReaders.get(image);
            if (!image.data && !read) {
                if (!image.logFile) continue;
                const missing = document.createElement('div');
                missing.className = 'ai-user-image-missing';
                missing.textContent = '图片已归档';
                el.appendChild(missing);
                continue;
            }
            const img = document.createElement('img');
            img.className = imgClass;
            img.alt = image.name || '图片';
            img.loading = 'lazy';
            const load = async () => {
                if (!image.data && read) await read();
                if (image.data) {
                    img.src = aiImageSrc(image);
                    img.alt = image.name || '图片';
                } else img.alt = '图片读取失败，点击重试';
            };
            if (image.data || typeof IntersectionObserver !== 'function') void load();
            else {
                const observer = new IntersectionObserver(entries => {
                    if (!entries.some(entry => entry.isIntersecting)) return;
                    observer.disconnect();
                    void load();
                }, {rootMargin: '400px'});
                observer.observe(img);
            }
            img.addEventListener('click', async () => {
                if (!image.data) await load();
                if (image.data && img.isConnected !== false) deps.showPreview(image);
            });
            el.appendChild(img);
        }
        return el.childNodes.length ? el : null;
    }

    return {resolve, strip};
}
