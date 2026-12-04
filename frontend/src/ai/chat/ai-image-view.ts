// ai-image-view.ts：AI 消息里的图片局部视图（B34 自 ai-panel.js 迁出）。
//
// 两件事：
//   · resolve —— 把 Markdown 里的本地图片引用换成后端读取的 data URL，并挂点击放大。
//   · strip   —— 会话附图（用户消息 / 归档）的缩略图条。
//
// 越界图片的放行闸在这里收口：已批准读根（会话 / 父会话 / 全局）则放行展示——
// 渲染时机没有轮次上下文，不弹审批；敏感目录判定只在读取链路
// （resolveReadPathWithApproval）做，展示放行不产生读取面，不对称可接受。
//
// 原文件不在原位（工作区移动、.cadt/tmp / mcp-images 被清理）时，用会话附图的耐久副本
// 兜底显示：同一张图模型多半已 read_image 附过（真源在会话 images/，加载时已水合成 data），
// 正文引用的临时路径没了不该连累已留档的画面。只兜「读不到」；格式 / 体积问题
// （url 为空的分支）保持诚实报错。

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
            }).catch((e: any) => {
                const session = deps.sessions.current();
                const fallback = session
                    ? aiFindAttachedImageByRef((session.messages || []).concat(session.archived || []), abs || raw)
                    : null;
                if (fallback) {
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
            if (!image.data) {
                if (!image.logFile) continue;
                const missing = document.createElement('div');
                missing.className = 'ai-user-image-missing';
                missing.textContent = '图片已归档';
                el.appendChild(missing);
                continue;
            }
            const img = document.createElement('img');
            img.className = imgClass;
            img.src = aiImageSrc(image);
            img.alt = image.name || '图片';
            img.loading = 'lazy';
            img.addEventListener('click', () => deps.showPreview(image));
            el.appendChild(img);
        }
        return el.childNodes.length ? el : null;
    }

    return {resolve, strip};
}
