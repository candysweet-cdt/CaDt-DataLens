// @ts-check
// diagram-view.ts：AI 卡片和 Markdown 共用的阅读尺寸与导出菜单。
// 宽度下限只加到屏幕 DOM，导出和全屏读取的 SVG 保留原始坐标与尺寸。

import {createButton} from '../ui/public.ts';

export function diagramReadingWidth(width: number, height: number) {
    if (!(width > 0 && height > 0 && Number.isFinite(width + height))) return 0;
    return Math.floor(width * (width > 900 || height > 900 ? .85 : .75));
}

export function prepareDiagramView(root: ParentNode) {
    const svg = root.querySelector<SVGSVGElement>('svg');
    if (!svg?.viewBox?.baseVal || svg.style.minWidth) return;
    const {width, height} = svg.viewBox.baseVal;
    // 手写图可以用很大的 viewBox 绘制小图标。作者已指定显示宽度时，不能按坐标范围放大它。
    const declared = (svg.style.width || svg.getAttribute('width') || '').trim();
    const auto = !declared || declared === 'auto' || declared === '100%';
    const min = auto || (/^[\d.]+(?:px)?$/.test(declared) && parseFloat(declared) >= width)
        ? diagramReadingWidth(width, height) : 0;
    if (min > 0 && (width >= 480 || height > 900)) {
        svg.style.minWidth = min + 'px';
        if (!svg.style.maxHeight) svg.style.maxHeight = 'none';
    }
    if (!svg.style.display) svg.style.display = 'block';
    if (!svg.style.marginInline && !svg.style.margin) svg.style.marginInline = 'auto';
}

export type DiagramExport = {svg: string; format: 'svg' | 'png'; transparent: boolean; node: HTMLElement};

export function diagramExportMenu(anchor: HTMLButtonElement, choose: (format: DiagramExport['format'], transparent: boolean) => void) {
    const menu = document.createElement('div');
    menu.className = 'diagram-export-menu';
    menu.setAttribute('popover', 'auto');
    menu.setAttribute('role', 'group');
    menu.setAttribute('aria-label', '导出图表');
    for (const format of ['svg', 'png'] as const) {
        for (const transparent of [false, true]) {
            const label = (format === 'png' ? '高清 PNG' : '矢量 SVG') + (transparent ? ' · 透明背景' : ' · 主题背景');
            const button = createButton({label, appearance: 'plain'});
            button.addEventListener('click', event => {
                event.stopPropagation();
                menu.hidePopover();
                anchor.focus({preventScroll: true});
                choose(format, transparent);
            });
            menu.append(button);
        }
    }
    document.body.append(menu);
    menu.addEventListener('toggle', () => {
        if (!menu.matches(':popover-open')) menu.remove();
    });
    menu.showPopover();
    const rect = anchor.getBoundingClientRect();
    menu.style.left = Math.max(6, Math.min(innerWidth - menu.offsetWidth - 6, rect.right - menu.offsetWidth)) + 'px';
    const below = rect.bottom + 5;
    menu.style.top = Math.max(6, below + menu.offsetHeight < innerHeight ? below : rect.top - menu.offsetHeight - 5) + 'px';
    menu.querySelector('button')?.focus({preventScroll: true});
}
