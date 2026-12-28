// dialog-drag.js：对话框头部拖动——把原先埋在 writing-mode.js 的 startDialogDrag 抽成独立纯模块。
// 用 document 级事件委托，动态创建的弹窗（含 AI 弹窗）也自动获得拖动能力，不再依赖初始化时的
// querySelectorAll 静态快照。定位策略：首次按下时把目标归一到 fixed + 像素 left/top，其后用增量位移；
// 关闭后归位由各弹窗自己的 open 流程负责（.dialog 族在 openDialogEl，AI 弹窗在 openAIDialog）。
// 边界约束：拖动时按目标所在窗口的可视区夹紧 left/top，卡片整张不越过窗口四边
// （主窗口与各独立窗口共用同一套逻辑，视口取自安装时传入的窗口）。

/** 拖动可用的视口尺寸来源（测试桩只需 innerWidth/innerHeight；真实窗口优先取 clientWidth/Height 以避开滚动条）。 */
type ViewportWindow = {
    innerWidth?: number;
    innerHeight?: number;
    document?: { documentElement?: { clientWidth?: number; clientHeight?: number; } };
};

type DragRule = { handle: string; exclude?: string; targetOf?: Function; clearTransform?: boolean; };

/** 主窗口与各独立窗口共用的拖动规则。 */
export const DIALOG_DRAG_RULES: DragRule[] = [
    {handle: '.dialog-head:not([data-settings-caption])', exclude: '.dialog-close', clearTransform: true},
    {handle: '.ai-dialog-head', exclude: 'button'},
];

/**
 * 把位置夹紧在窗口可视区内——四条边都约束：
 * left ≥ 0、top ≥ 0、right = left + width ≤ 视口宽、bottom = top + height ≤ 视口高。
 * 卡片比窗口还大时右/下极限退化为 0，整张贴左上角，不出现负定位。
 */
function clampToViewport(left: number, top: number, width: number, height: number, win: ViewportWindow | null): {left: number; top: number} {
    if (!win) return {left, top};
    const docEl = win.document?.documentElement;
    const vw = Number(docEl?.clientWidth) || Number(win.innerWidth);
    const vh = Number(docEl?.clientHeight) || Number(win.innerHeight);
    if (!Number.isFinite(vw) || !Number.isFinite(vh) || vw <= 0 || vh <= 0) return {left, top};
    const maxLeft = Math.max(0, vw - width); // right 边极限
    const maxTop = Math.max(0, vh - height); // bottom 边极限
    return {
        left: Math.min(Math.max(0, left), maxLeft),
        top: Math.min(Math.max(0, top), maxTop),
    };
}

/**
 * 创建一组对话框拖动处理器。
 * @param {Array<{handle:string, exclude?:string, targetOf?:Function, clearTransform?:boolean}>} rules
 *        每个规则：handle=头部选择器（事件委托匹配）；exclude=头内不触发拖动的元素（如关闭按钮）；
 *        targetOf=从头部找可移动元素（默认 head.parentElement）；clearTransform=是否清掉居中 transform
 *        （.dialog 靠 translate(-50%,-50%) 居中需要清；靠 flex 居中的不需要）。
 * @returns {{onMouseDown:Function, onMouseMove:Function, onMouseUp:Function, install:Function}}
 */
export function createDialogDrag(rules: Array<{ handle: string; exclude?: string; targetOf?: Function; clearTransform?: boolean; }>): { onMouseDown: Function; onMouseMove: Function; onMouseUp: Function; install: Function; } {
    
    let drag: { target: HTMLElement; sx: number; sy: number; left: number; top: number; width: number; height: number; } | null = null;
    let hostWindow: ViewportWindow | null = null;

    /** 取目标所在窗口的视口尺寸：优先安装时传入的窗口，测试/直调时退回 ownerDocument.defaultView。 */
    function viewportWindowOf(target: HTMLElement): ViewportWindow | null {
        if (hostWindow) return hostWindow;
        const doc = (target as unknown as {ownerDocument?: {defaultView?: ViewportWindow | null}}).ownerDocument;
        return doc?.defaultView || null;
    }

    /** @param {EventTarget | null} target @returns {{handle: string, exclude?: string, targetOf?: Function, clearTransform?: boolean} | null} */
    function ruleFor(target: EventTarget | null): { handle: string; exclude?: string; targetOf?: Function; clearTransform?: boolean; } | null {
        const el =  (target) as (Element | null);
        if (!el || typeof el.closest !== 'function') return null;
        for (const rule of rules) {
            if (el.closest(rule.handle)) return rule;
        }
        return null;
    }

    /** @param {MouseEvent} e */
    function onMouseDown(e: MouseEvent) {
        if (e.button !== 0) return; // 只响应左键，右键菜单等不触发拖动
        const el =  (e.target) as (Element);
        const rule = ruleFor(el);
        if (!rule) return;
        if (rule.exclude && el.closest(rule.exclude)) return;
        const handle = el.closest(rule.handle);
        const target = rule.targetOf ? rule.targetOf(handle) : ( (handle) as (Element)).parentElement;
        if (!target || !target.style) return;
        // 首次按下：记录当前视觉位置，转成 fixed + 像素定位（清 transform 后视觉不跳）。
        // 之后重复按下是幂等的：读到的 rect 已是像素定位，再设一次值不变。
        const r = target.getBoundingClientRect();
        const width = (target as unknown as {offsetWidth?: number}).offsetWidth || r.width || 0;
        const height = (target as unknown as {offsetHeight?: number}).offsetHeight || r.height || 0;
        if (!target.style.position) target.style.position = 'fixed';
        if (rule.clearTransform) target.style.transform = 'none';
        // 归一到 left/top 定位：若卡片原先靠内联 right/bottom 定位，清掉它们，
        // 避免四条边同时生效把宽度拉伸（夹紧的 right/bottom 边就落空了）
        if (target.style.right && target.style.right !== 'auto') target.style.right = 'auto';
        if (target.style.bottom && target.style.bottom !== 'auto') target.style.bottom = 'auto';
        target.style.left = r.left + 'px';
        target.style.top = r.top + 'px';
        drag = {target, sx: e.clientX, sy: e.clientY, left: r.left, top: r.top, width, height};
        e.preventDefault();
    }

    /** @param {MouseEvent} e */
    function onMouseMove(e: MouseEvent) {
        if (!drag) return;
        const pos = clampToViewport(
            drag.left + e.clientX - drag.sx,
            drag.top + e.clientY - drag.sy,
            drag.width,
            drag.height,
            viewportWindowOf(drag.target),
        );
        drag.target.style.left = pos.left + 'px';
        drag.target.style.top = pos.top + 'px';
    }

    function onMouseUp() {
        drag = null;
    }

    /** @param {Window} win */
    function install(win: Window) {
        hostWindow = win as unknown as ViewportWindow;
        win.addEventListener('mousedown', onMouseDown);
        win.addEventListener('mousemove', onMouseMove);
        win.addEventListener('mouseup', onMouseUp);
    }

    return {onMouseDown, onMouseMove, onMouseUp, install};
}

/** 在指定窗口安装统一拖动（主窗口与独立窗口共用；事件委托，动态弹层自动生效）。 */
export function installDialogDrag(win: Window) {
    createDialogDrag(DIALOG_DRAG_RULES).install(win);
}
