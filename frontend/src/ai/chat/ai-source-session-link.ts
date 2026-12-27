// ai-source-session-link.ts：来源会话链接的解析与装饰（跨会话用户消息标签 + 应用消息卡片来源共用）。
// 纯逻辑与 DOM 装饰都不碰宿主状态：开关由 deps.openSession / deps.sessionInfo 是否注入决定，
// 二者缺省时调用方保持旧版纯文本外观（只有宿主接好线后来源才可点跳回原会话）。
import {iconSvg} from '../../core/icons.ts';
import {createButton} from '../../core/ui/public.ts';

export type SourceSessionInfo = {title?: string; archived?: boolean};

export type AISourceLinkDeps = {
    /** 切到来源会话（宿主接 switchSession）。缺省 = 不启用可点跳转。 */
    openSession?: (sessionId: string) => void;
    /** 查来源会话是否存在 / 归档（返回 null = 会话不存在）。缺省 = 不启用可点跳转。 */
    sessionInfo?: (sessionId: string) => SourceSessionInfo | null;
};

export type SourceLinkTarget = {
    state: 'open' | 'archived' | 'missing';
    id: string;
    title: string;
};

export function resolveSourceLink(
    deps: AISourceLinkDeps | null | undefined,
    id: unknown,
    fallbackTitle?: unknown,
): SourceLinkTarget | null {
    const cleanId = String(id == null ? '' : id).trim();
    if (!cleanId) return null;
    if (!deps || typeof deps.openSession !== 'function' || typeof deps.sessionInfo !== 'function') return null;
    let info: SourceSessionInfo | null = null;
    try {
        info = deps.sessionInfo(cleanId);
    } catch {
        // 忽略原因：来源查询失败按「找不到」处理（只是失去跳转，不影响消息渲染）
        info = null;
    }
    const lookedUp = info && typeof info.title === 'string' ? info.title.trim() : '';
    const title = lookedUp || String(fallbackTitle == null ? '' : fallbackTitle).trim();
    if (!info) return {state: 'missing', id: cleanId, title};
    if (info.archived) return {state: 'archived', id: cleanId, title};
    return {state: 'open', id: cleanId, title};
}

export function sourceLinkTip(target: SourceLinkTarget): string {
    if (target.state === 'open') return '打开来源会话' + (target.title ? '：' + target.title : '');
    if (target.state === 'archived') return '来源会话已归档，无法打开';
    return '来源会话已删除，无法打开';
}

// 来源可点时的尾随箭头（图标注册表 chevron-right；禁止用文字/emoji 代替图标）。
export function sourceLinkChevron(): HTMLElement {
    const chev = document.createElement('span');
    chev.className = 'ai-source-chev';
    chev.innerHTML = iconSvg('chevron-right', 12);
    return chev;
}

// 来源可点的按钮节点：走公共按钮工厂（appearance: 'plain' 不带对话框按钮样式），文字由调用方填子节点。
export function createSourceButton(className: string, label: string): HTMLButtonElement {
    const button = createButton({label, appearance: 'plain', className});
    button.textContent = '';
    return button;
}

// 共用交互接线：tooltip + 可点（click 跳转，stopPropagation 防引用块整行点击误展开）+ 禁用态。
export function wireSourceLink(el: HTMLElement, target: SourceLinkTarget, deps: AISourceLinkDeps): void {
    el.dataset.tip = sourceLinkTip(target);
    el.dataset.tipDelay = '200';
    if (target.state !== 'open') {
        el.classList.add('disabled');
        el.setAttribute('aria-disabled', 'true');
        return;
    }
    el.classList.add('clickable');
    el.addEventListener('click', (event: Event) => {
        if (event && typeof event.stopPropagation === 'function') event.stopPropagation();
        if (typeof deps.openSession === 'function') deps.openSession(target.id);
    });
}
