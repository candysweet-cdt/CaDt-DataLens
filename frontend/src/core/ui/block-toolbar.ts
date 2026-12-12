// block-toolbar.ts：块浮动工具条——浮在内容块右上角上方的一排图标钮。
// 纯渲染组件：调用方只传一份动作列表（图标名 + 提示 + 点击回调），
// 组件负责建钮、挂 tooltip、拦截点击冒泡；复制什么、打开什么、成功后换不换图标
// 全部由调用方在回调里决定，组件不持有任何业务状态。
// 样式在 styles/app.css 的 .block-toolbar 段（全站唯一一套视觉）；
// 浮动定位（贴在块上方）由宿主包层 CSS 决定，组件本身只是行内胶囊条。
import {iconSvg} from '../icons.ts';
import {el} from '../dom.ts';

export type BlockToolbarAction = {
    /** core/icons.ts 注册表里的图标名；未注册的图标钮渲染为空（iconSvg 返回空串，不报错）。 */
    icon: string;
    /** tooltip 文案 + aria-label；缺省时用 icon 名兜底。 */
    tip?: string;
    /** 点击回调；参数为该钮元素本身，调用方需要时可自行换图标/加状态类。 */
    onClick?: (button: HTMLButtonElement, event: MouseEvent) => void;
    /** 额外类名（宿主需要单独命中的钮可借此挂样式）。 */
    className?: string;
};

/**
 * 建一条浮动工具条。actions 为空返回空条（调用方据此决定要不要挂载）。
 * @param actions 图标钮列表，顺序即渲染顺序
 * @param opts.className 条的额外类名
 */
export function createBlockToolbar(
    actions: BlockToolbarAction[],
    opts?: {className?: string},
): HTMLElement {
    const bar = el('div', 'block-toolbar' + (opts && opts.className ? ' ' + opts.className : ''));
    for (const action of actions || []) {
        if (!action || !action.icon) continue;
        const button = el('button', 'block-toolbar-btn' + (action.className ? ' ' + action.className : '')) as HTMLButtonElement;
        button.type = 'button';
        const tip = action.tip || action.icon;
        button.dataset.tip = tip;
        button.setAttribute('aria-label', tip);
        button.innerHTML = iconSvg(action.icon, 14);
        if (typeof action.onClick === 'function') {
            const onClick = action.onClick;
            button.addEventListener('click', (event: MouseEvent) => {
                event.preventDefault();
                event.stopPropagation();
                onClick(button, event);
            });
        }
        bar.appendChild(button);
    }
    return bar;
}
