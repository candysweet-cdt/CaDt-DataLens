// 用户消息气泡下方的常驻脱敏提示（不依赖 hover）与「发送预览 ›」对照浮层。
// 浮层定位 / Esc / 外点关闭统一走 placePopover + attachDismissibleLayer（进 overlayStack）。

import {iconSvg} from '../../core/icons.ts';
import {createButton, createIconButton, attachDismissibleLayer, placePopover} from '../../core/ui/public.ts';
import {
    previewMaskedFromPairs, formatPrivacyByKindSummary, type MessagePrivacyInfo,
} from '../../core/ai-settings/privacy-redact.ts';
import {PRIVACY_NOTICE_BLOCK} from '../security/ai-privacy-gateway.ts';

export type PrivacyNoteViewModel = {
    text: string;
    suffix?: string;
    warn: boolean;
    clickable: boolean;
    tip: string;
};

export function buildPrivacyNoteViewModel(info: MessagePrivacyInfo): PrivacyNoteViewModel | null {
    if (!info || typeof info !== 'object') return null;
    const byTip = info.by === 'account' ? '由当前模型账号的隐私设置保护。' : info.by === 'both' ? '由账号隐私底线与本会话隐私保护共同保护。' : '由本会话隐私保护设置保护。';
    if (info.mode === 'raw') {
        return {
            text: '本条已原文发送（单次放行）· 下一条自动恢复脱敏',
            warn: true, clickable: false,
            tip: '本条内容中的敏感信息按你的单次授权原文发给模型；下一条消息自动恢复脱敏。',
        };
    }
    if (info.rotated) {
        return {
            text: `本条起初按单次放行原文，切换账号后已改为脱敏发送 · ${Number(info.count) || 0} 处`,
            warn: true, clickable: true, suffix: '发送预览 ›',
            tip: '检测到切换模型账号，为避免把只授权给原账号的原文发给新账号，已自动恢复脱敏。' + byTip,
        };
    }
    if ((Number(info.count) || 0) === 0 && (Number(info.omittedMedia) || 0) > 0) {
        return {
            text: '本条已省略图片/视频 · 未发送媒体内容',
            warn: false, clickable: true, suffix: '发送预览 ›', tip: byTip,
        };
    }
    const summary = formatPrivacyByKindSummary(info.byKind || {});
    return {
        text: summary ? `本条已脱敏发送 · ${summary}` : '本条已按隐私模式处理',
        warn: false, clickable: true, suffix: '发送预览 ›', tip: byTip + ' 界面与本地会话记录保留原文。',
    };
}

let closeActivePopover: (() => void) | null = null;

export function closePrivacyPreviewPopover(): void {
    if (closeActivePopover) closeActivePopover();
}

export function openPrivacyPreviewPopover(anchor: HTMLElement, info: MessagePrivacyInfo, originalContent: string): void {
    if (typeof document === 'undefined' || !document?.createElement || !info) return;
    if (closeActivePopover) closeActivePopover();

    const pop = document.createElement('div');
    pop.className = 'ai-privacy-popover';
    pop.setAttribute('role', 'group');
    pop.setAttribute('aria-label', '本条发给模型的实际内容');

    const head = document.createElement('div');
    head.className = 'ai-privacy-pop-head';
    const title = document.createElement('span');
    title.className = 'ai-privacy-pop-title';
    title.textContent = '本条发给模型的实际内容';
    head.append(title);
    let close: () => void = () => undefined;

    const previewBox = document.createElement('div');
    previewBox.className = 'ai-privacy-preview-box';
    previewBox.dataset.tip = '此处是按当时脱敏记录还原的模型可见正文预览';

    const exemptRaws = new Set<string>();
    const renderPreview = () => {
        const base = info.mode === 'raw'
            ? String(originalContent || '')
            : previewMaskedFromPairs(String(originalContent || ''), info.pairs || [], {exemptRaws});
        const omit = Number(info.omittedMedia) || 0;
        const text = base + (omit > 0 ? `\n[已省略 ${omit} 个图片/视频附件]` : '');
        previewBox.textContent = info.mode === 'raw' ? text + '\n\n（本条按原文发送，未做文本脱敏）' : text;
    };
    renderPreview();

    const pairsBox = document.createElement('div');
    pairsBox.className = 'ai-privacy-pairs';
    const pairs = Array.isArray(info.pairs) ? info.pairs : [];
    if (info.mode === 'masked' && pairs.length) {
        const pairTitle = document.createElement('div');
        pairTitle.className = 'ai-privacy-pairs-title';
        pairTitle.textContent = '替换对照（原文 → 模型所见）';
        pairsBox.appendChild(pairTitle);
        for (const pair of pairs.slice(0, 50)) {
            const row = document.createElement('div');
            row.className = 'ai-privacy-pair-row';
            const code = document.createElement('code');
            code.className = 'ai-privacy-pair-code';
            code.textContent = `${pair.raw} → ${pair.masked}`;
            const toggle = createButton({
                label: '本条不掩码', appearance: 'plain', size: 'sm',
                tip: '在预览里查看把这一项还原成原文的效果（仅调整本预览对照，不回溯已发出的请求）',
                onClick: () => {
                    if (exemptRaws.has(pair.raw)) exemptRaws.delete(pair.raw);
                    else exemptRaws.add(pair.raw);
                    code.textContent = exemptRaws.has(pair.raw)
                        ? `${pair.raw} → ${pair.raw}（预览不掩码）`
                        : `${pair.raw} → ${pair.masked}`;
                    renderPreview();
                },
            });
            toggle.classList.add('ai-privacy-pair-toggle');
            row.append(code, toggle);
            pairsBox.appendChild(row);
        }
        if (info.pairsTruncated || pairs.length > 50) {
            const more = document.createElement('div');
            more.className = 'ai-privacy-pairs-more';
            more.textContent = '… 其余同类命中已一并脱敏';
            pairsBox.appendChild(more);
        }
    }

    let noticeDetails: HTMLDetailsElement | null = null;
    if (info.mode === 'masked' && ((Number(info.count) || 0) > 0 || (Number(info.omittedMedia) || 0) > 0)) {
        noticeDetails = document.createElement('details');
        noticeDetails.className = 'ai-privacy-notice-detail';
        const summary = document.createElement('summary');
        summary.textContent = '随本条出站附带的脱敏说明';
        const pre = document.createElement('pre');
        pre.textContent = PRIVACY_NOTICE_BLOCK;
        noticeDetails.append(summary, pre);
    }

    const foot = document.createElement('div');
    foot.className = 'ai-privacy-pop-foot';
    foot.textContent = '界面气泡与本地会话记录始终保留原文；模型回复中的掩码值对应上方原文。';

    head.appendChild(createIconButton({
        icon: 'close', accessibleName: '关闭', onClick: () => close(),
    }));
    pop.append(head, previewBox, pairsBox, foot);
    if (noticeDetails) pop.appendChild(noticeDetails);

    document.body.appendChild(pop);
    placePopover(pop, anchor, {placement: 'top', align: 'right'});

    let closed = false;
    const ac = new AbortController();
    close = () => {
        if (closed) return;
        closed = true;
        pop.remove();
        ac.abort();
        if (closeActivePopover === close) closeActivePopover = null;
    };
    closeActivePopover = close;
    attachDismissibleLayer({
        id: 'ai-privacy-preview-popover', kind: 'popover', element: pop,
        anchor, outside: true, close,
    }, ac.signal);
}

/** 供 ai-message-render.ts 用户分支挂载：message.privacyInfo 不存在时调用方不调用本函数。 */
export function buildPrivacyNoteElement(info: MessagePrivacyInfo, originalContent: string): HTMLElement | null {
    const vm = buildPrivacyNoteViewModel(info);
    if (!vm) return null;

    if (vm.clickable) {
        const btn = createButton({
            label: vm.text, appearance: 'plain',
            className: 'ai-privacy-note is-clickable' + (vm.warn ? ' warn' : ''),
            tip: vm.tip,
            onClick: (e) => {
                e.stopPropagation();
                openPrivacyPreviewPopover(btn, info, originalContent);
            },
        });
        btn.setAttribute('aria-label', vm.text + '，查看发送预览');
        const iconWrap = document.createElement('span');
        iconWrap.className = 'ai-privacy-note-ic';
        iconWrap.innerHTML = iconSvg(vm.warn ? 'info' : 'shield', 12);
        const textSpan = document.createElement('span');
        textSpan.className = 'ai-privacy-note-text';
        textSpan.textContent = vm.text;
        const link = document.createElement('span');
        link.className = 'ai-privacy-note-link';
        link.textContent = vm.suffix || '发送预览 ›';
        btn.replaceChildren(iconWrap, textSpan, link);
        return btn;
    }

    const row = document.createElement('div');
    row.className = 'ai-privacy-note' + (vm.warn ? ' warn' : '');
    row.dataset.tip = vm.tip;
    const iconWrap = document.createElement('span');
    iconWrap.className = 'ai-privacy-note-ic';
    iconWrap.innerHTML = iconSvg('info', 12);
    const textSpan = document.createElement('span');
    textSpan.className = 'ai-privacy-note-text';
    textSpan.textContent = vm.text;
    row.append(iconWrap, textSpan);
    return row;
}
