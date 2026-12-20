// 辅助窗的无边框拖动区、标题和操作按钮。只依赖图标，
// 旧分派与独立入口共享同一份 DOM 和样式。
import {createIconButton} from '../../core/ui/public.ts';

type HeadOptions = {
    title: string;
    pill?: string;
    pillTitle?: string;
    actions: {icon: string; tip: string; onClick: (e: MouseEvent) => void}[];
};

export function buildAuxWindowHead({title, pill, pillTitle, actions}: HeadOptions) {
    const head = document.createElement('div');
    head.className = 'aux-window-head';
    const label = document.createElement('span');
    label.className = 'aux-window-title';
    label.textContent = title;
    head.appendChild(label);
    if (pill) {
        const pillEl = document.createElement('span');
        pillEl.className = 'aux-window-pill';
        pillEl.textContent = pill;
        if (pillTitle) pillEl.dataset.tip = pillTitle;
        head.appendChild(pillEl);
    }
    const spacer = document.createElement('div');
    spacer.className = 'aux-window-spacer';
    head.appendChild(spacer);
    for (const a of actions) {
        const btn = createIconButton({
            icon: a.icon, iconSize: 12, accessibleName: a.tip, className: 'aux-window-btn', appearance: 'plain',
            onClick: e => {
                e.stopPropagation();
                a.onClick(e);
            },
        });
        head.appendChild(btn);
    }
    return head;
}
