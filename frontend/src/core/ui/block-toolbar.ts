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

// ===== 浮条悬停安全三角（hover-intent cone，与子菜单预测锥同思路）=====
// 浮条 absolute 在包层上边框之外（如 .ai-table-wrap 负 top），指针从表左侧斜向移向
// 右上角工具条时会先越过包层上沿、进入「包层外且工具条外」的过渡区——CSS :hover 在那里
// 立即失效、pointer-events 归 0，浮条瞬间消失永远点不到。
// 解法：指针离开包层（含其子元素）时，以「离开点 + 工具条矩形四角（外扩 pad）」的凸包
// 作为安全走廊（工具条底边与包层顶边贴合，单三角会以零高退化，凸包不会）；
// 走廊内保持显形并顺延收起计时；离开走廊立即收起。
export const BLOCK_TOOLBAR_CONE_DELAY_MS = 300;
export const BLOCK_TOOLBAR_OPEN_CLASS = 'block-toolbar-open';

type ConeRect = {left: number; top: number; right: number; bottom: number; width?: number; height?: number};
type ConePoint = {x: number; y: number};

// Andrew 单调链凸包（点集 ≤5 个，开销可忽略）。
function coneConvexHull(points: ConePoint[]): ConePoint[] {
    const pts = points.slice().sort((a, b) => a.x - b.x || a.y - b.y);
    const cross = (o: ConePoint, a: ConePoint, b: ConePoint) =>
        (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    const lower: ConePoint[] = [], upper: ConePoint[] = [];
    for (const p of pts) {
        while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
        lower.push(p);
    }
    for (let i = pts.length - 1; i >= 0; i--) {
        const p = pts[i];
        while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
        upper.push(p);
    }
    lower.pop();
    upper.pop();
    return lower.concat(upper);
}

// 叉积同号法判点在凸多边形内（含边界）；退化多边形（<3 顶点或共线）返回 false。
function inConePolygon(px: number, py: number, poly: ConePoint[]): boolean {
    if (poly.length < 3) return false;
    let hasNeg = false, hasPos = false;
    for (let i = 0; i < poly.length; i++) {
        const a = poly[i], b = poly[(i + 1) % poly.length];
        const s = (b.x - a.x) * (py - a.y) - (b.y - a.y) * (px - a.x);
        if (s < -1e-9) hasNeg = true;
        else if (s > 1e-9) hasPos = true;
        if (hasNeg && hasPos) return false;
    }
    return !(hasNeg === false && hasPos === false);
}

/** 纯函数：点 (px,py) 是否落在「离开点 (exitX,exitY) + 工具条外扩矩形四角」的安全凸包内。 */
export function inBlockToolbarCone(px: number, py: number, exitX: number, exitY: number, toolbarRect: ConeRect | null, pad = 6): boolean {
    if (!toolbarRect || (toolbarRect.right - toolbarRect.left) <= 0 || (toolbarRect.bottom - toolbarRect.top) <= 0) return false;
    const l = toolbarRect.left - pad, r = toolbarRect.right + pad;
    const t = toolbarRect.top - pad, b = toolbarRect.bottom + pad;
    return inConePolygon(px, py, coneConvexHull([
        {x: exitX, y: exitY},
        {x: l, y: t}, {x: r, y: t}, {x: r, y: b}, {x: l, y: b},
    ]));
}

/**
 * 给「包层 + 其子元素浮条」绑安全三角悬停：包层 DOM 内需已包含浮条（浮条绝对定位溢出包层外不影响）。
 * 显隐主体仍归 CSS :hover / :focus-within；本绑定只在离开包层的过渡区补一个 .block-toolbar-open 类。
 * 返回解绑函数；包层被 innerHTML 重建移除时也会在下一次移动/计时器到点时自清理监听。
 */
export function bindBlockToolbarSafeHover(
    wrap: HTMLElement,
    toolbar: HTMLElement,
    opts?: {delayMs?: number},
): () => void {
    const delayMs = opts && opts.delayMs != null ? opts.delayMs : BLOCK_TOOLBAR_CONE_DELAY_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let tracking = false;
    let exitX = 0, exitY = 0;

    const clearTimer = () => {
        if (timer !== null) { clearTimeout(timer); timer = null; }
    };
    const stopTracking = () => {
        clearTimer();
        if (tracking) {
            tracking = false;
            document.removeEventListener('pointermove', onDocPointerMove, true);
            window.removeEventListener('blur', onWindowBlur);
        }
    };
    const close = () => {
        stopTracking();
        wrap.classList.remove(BLOCK_TOOLBAR_OPEN_CLASS);
    };
    const armTimer = () => {
        clearTimer();
        timer = setTimeout(() => {
            timer = null;
            close();
        }, delayMs);
    };
    function onDocPointerMove(e: PointerEvent) {
        if (!wrap.isConnected) { close(); return; }
        if (inBlockToolbarCone(e.clientX, e.clientY, exitX, exitY, toolbar.getBoundingClientRect())) armTimer();
        else close();
    }
    function onWindowBlur() { close(); }

    const onWrapPointerEnter = () => { close(); };
    const onWrapPointerLeave = (e: PointerEvent) => {
        if (e.pointerType === 'touch') return;
        if (e.relatedTarget && toolbar.contains(e.relatedTarget as Node)) return;
        exitX = e.clientX;
        exitY = e.clientY;
        wrap.classList.add(BLOCK_TOOLBAR_OPEN_CLASS);
        if (!tracking) {
            tracking = true;
            document.addEventListener('pointermove', onDocPointerMove, true);
            window.addEventListener('blur', onWindowBlur);
        }
        armTimer();
    };
    const onToolbarPointerEnter = () => { close(); };

    wrap.addEventListener('pointerenter', onWrapPointerEnter);
    wrap.addEventListener('pointerleave', onWrapPointerLeave);
    toolbar.addEventListener('pointerenter', onToolbarPointerEnter);

    return () => {
        close();
        wrap.removeEventListener('pointerenter', onWrapPointerEnter);
        wrap.removeEventListener('pointerleave', onWrapPointerLeave);
        toolbar.removeEventListener('pointerenter', onToolbarPointerEnter);
    };
}
