// modal-shell.ts：模态卡片外壳——把「外壳怎么造、DOM 怎么挂、遮罩怎么收」收成一处。
// 与 overlay-stack 的分工：外壳 owning DOM 与遮罩装配，并把所有关闭路径（X / 点遮罩 / Esc）
// 收敛到一套 onClose；Esc 栈序与 z-index 档位仍归 overlay-stack（外壳不自挂 Esc，
// overlay-esc-guard 因此天然绿）。
//
// 三种遮罩形态（见方案 D9）：
//   ① 容器即遮罩（root 包住 card）：动态新建时 root = .modal-mask；静态复用给 root（#dialog-mask / #ai-dialog）
//   ② 兄弟遮罩：复用给 maskEl（#dlg-model-editor-mask 这类，走 overlay-stack 的 underEl）
//   ③ 无遮罩：mask:'none'
// 点遮罩一律用 pointerdown 而不是 click：click 的事件目标是 mousedown/mouseup 的共同祖先，
// 「按住卡片头部拖到遮罩上松手」会被判成点遮罩→误关（方案 D9 的实测结论）。
//
// 方案与验收标准：docs/unfinished-plans/modal-shell.md。
import {el} from '../dom.ts';
import {iconSvg} from '../icons.ts';
import {overlayStack} from './overlay-stack.ts';

/** 动态建遮罩的类名（样式见 styles/overlay.css 的 .modal-mask）。 */
const MASK_CLASS = 'modal-mask';

/** 静态复用的 DOM 引用（给 = 复用，不给 = 每次新建并销毁）。 */
export type ModalEls = {
    /** 最外层容器。'auto' 且无 maskEl 时它就是遮罩容器（card 在其内）；省略 = 等于 card。 */
    root?: HTMLElement;
    /** 独立遮罩（与 card 兄弟，走 overlay-stack 的 underEl）。给了就按兄弟形态装配。 */
    maskEl?: HTMLElement;
    /** 卡片。必填。 */
    card: HTMLElement;
    /** 头部（拖动命中在 `.dialog-head` 上）。省略 = 无 head。 */
    head?: HTMLElement;
    /** 标题文本节点。省略 = 不填标题（此时 open 传 title 会抛错）。 */
    title?: HTMLElement;
    /** 主体。必填。 */
    body: HTMLElement;
    /** 脚部。省略 = open 传 footer 会抛错（不建空节点，方案 D6）。 */
    foot?: HTMLElement;
};

/** Entry pages without the full shell still need the shared Escape handler. */
export function installModalStack(target: Window) {
    overlayStack.install(target);
}

export type ModalOptions = {
    /** Opt-in accessible name for modal surfaces that manage background inertness. */
    ariaLabel?: string;
    id: string;
    /** 遮罩。'auto' = 按 root/maskEl 形态装配；'none' = 不要遮罩。必填。 */
    mask: 'auto' | 'none';
    /** 静态复用（模块顶层建一次）。不给 = open 时新建、close 时销毁。 */
    reuseEl?: ModalEls;
    /**
     * 点遮罩关闭。**默认关，且当前没有任何调用点启用**（方案 D19：点遮罩一律不关，
     * 只走 X / 取消 / Esc）——参数保留作逃生口：某个新弹窗确实需要「点外面就关」时再显式开。
     * 'none' 时传了会抛错（fail-fast）。
     */
    closeOnMaskClick?: boolean;
    /** 外点关闭（透传 overlay-stack）。与 closeOnMaskClick 互斥。 */
    closeOnOutsideClick?: boolean;
    /** 开前钩子（如展开被折叠的宿主面板）。 */
    beforeOpen?: () => void;
    /**
     * 复用外壳自带静态内容：true = open 不清空 title / body / foot，也不重建（模型编辑器 /
     * 环境变量编辑器这类 DOM 写死在 index.html 里的编辑器）。默认 false = 每轮清空重填。
     */
    keepContent?: boolean;
    /**
     * 关闭回调。所有由 UI 触发的关闭路径都先走它：
     * 返回 false = Esc 让路下层、X 按钮不关；点遮罩不放行（照关，与外点语义一致，方案 D7）。
     */
    onClose?: () => boolean | void;
    /** open 后聚焦的元素（字符串按 card 内的选择器查）。 */
    initialFocus?: HTMLElement | string;
    /** Opt-in: return keyboard focus to the invoker, unless another surface took focus. */
    restoreFocus?: boolean;
    /** 弹层档位。默认 'modal'。 */
    tier?: 'modal' | 'dialog';
    /** 卡片额外类名，作用在 card 上而非 root。 */
    cardClass?: string[];
    /**
     * root（外壳容器 / 遮罩）的额外类名。DB 族 / devtools 用它把自家遮罩类叠上来，
     * 让家族 CSS（后加载）覆盖 .modal-mask 的底色与对齐。
     */
    extraClass?: string[];
};

/** 具名插槽：每个字段对应 head / body / foot 里的一个位置，不给 = 该位置为空。 */
export type ModalOpenArgs = {
    /** 标题文本。不给 = 不填标题节点。 */
    title?: string;
    /**
     * head 的 close 位（默认 true = 外壳建 .dialog-close）。false = 调用方自带关闭按钮
     * （orchestration 的 .orch-icon-btn 就是这种：视觉归它自己管）。
     */
    showClose?: boolean;
    /** 标题前图标（iconSvg 注册表名）。 */
    icon?: string;
    /** 主体节点；必填。 */
    body: HTMLElement[] | HTMLElement;
    /** 脚部按钮（右对齐）。不传 = 不建 foot 节点。 */
    footer?: HTMLElement[];
};

export type ModalShell = {
    open: (args: ModalOpenArgs) => ModalEls;
    close: () => void;
    el: ModalEls;
};

export type ModalInstance = {
    close: () => void;
    el: ModalEls;
};

/** @param {HTMLElement[] | HTMLElement} body @returns {HTMLElement[]} */
function toArray(body: HTMLElement[] | HTMLElement): HTMLElement[] {
    return Array.isArray(body) ? body : [body];
}

/** 动态装配：card + head/headMain/body（root 视遮罩形态而定）。 */
/** @param {ModalOptions} opts @returns {{els: ModalEls, headMain: HTMLElement}} */
function buildEls(opts: ModalOptions): { els: ModalEls; headMain: HTMLElement } {
    const card = el('div', 'dialog');
    if (opts.ariaLabel) {
        card.setAttribute('role', 'dialog');
        card.setAttribute('aria-modal', 'true');
        card.setAttribute('aria-label', opts.ariaLabel);
    }
    if (opts.cardClass && opts.cardClass.length) card.classList.add(...opts.cardClass);
    const head = el('div', 'dialog-head');
    // 头部主轴：图标 / 标题 / 追加位都落在这里，关闭按钮留在主轴之外（与既有 .dialog 同构）
    const headMain = el('div', 'dialog-head-main');
    head.appendChild(headMain);
    const body = el('div', 'dialog-body');
    card.append(head, body);

    let root = card;
    if (opts.mask === 'auto') {
        // 容器即遮罩：card 居中在遮罩内（与 #dialog-mask / .gg-modal-overlay 同构）
        const mask = el('div', MASK_CLASS);
        mask.appendChild(card);
        root = mask;
    }
    if (opts.extraClass && opts.extraClass.length) root.classList.add(...opts.extraClass);
    return {els: {root, card, head, body}, headMain};
}

/** 复用校验：必填位缺失就抛（错误信息指向方案条目，便于对照）。 */
/** @param {ModalEls} reuse @returns {ModalEls} */
function adoptEls(reuse: ModalEls): ModalEls {
    if (!reuse || !reuse.card || !reuse.body) {
        throw new Error('[modal-shell] reuseEl 需要 card 与 body');
    }
    return reuse;
}

/** @param {ModalOptions} opts */
export function createModal(opts: ModalOptions): ModalShell {
    if (!opts || !opts.id) throw new Error('[modal-shell] 需要 id');
    if (opts.mask !== 'auto' && opts.mask !== 'none') {
        throw new Error('[modal-shell] mask 必须显式传 \'auto\'|\'none\'');
    }
    if (opts.mask === 'none' && opts.closeOnMaskClick) {
        throw new Error('[modal-shell] mask:\'none\' 不支持 closeOnMaskClick');
    }
    if (opts.closeOnMaskClick && opts.closeOnOutsideClick) {
        throw new Error('[modal-shell] closeOnMaskClick 与 closeOnOutsideClick 互斥');
    }

    const reuse = !!opts.reuseEl;
    const built = reuse ? null : buildEls(opts);
    const els: ModalEls = reuse ? adoptEls(opts.reuseEl as ModalEls) : (built as { els: ModalEls; }).els;
    // 复用模式不动既有 head 骨架（类名 / id / 子节点原样保留），只把主轴记下来备用
    const headMain: HTMLElement | null = reuse
        ? (els.head ? (els.head.querySelector('.dialog-head-main') || els.head) : null)
        : (built as { headMain: HTMLElement; }).headMain;

    let isOpen = false;
    let mounted = false;
    let invoker: HTMLElement | null = null;
    function restoreInvoker() {
        const target = invoker;
        invoker = null;
        if (target?.isConnected && (document.activeElement === document.body || els.card.contains(document.activeElement))) {
            target.focus({preventScroll: true});
        }
    }
    let stackHandle: ReturnType<typeof overlayStack.open> | null = null;
    let closeBtn: HTMLElement | null = null;

    // 遮罩元素：兄弟形态给 maskEl；嵌套形态 root 与 card 不同才是遮罩；'none' 没有
    /** @returns {HTMLElement | null} */
    function maskTarget(): HTMLElement | null {
        if (opts.mask === 'none') return null;
        if (els.maskEl) return els.maskEl;
        const root = els.root;
        return root && root !== els.card ? root : null;
    }

    /**
     * 关闭请求（唯一入口）：UI 触发的三条路径都过这里。
     * @param {'button'|'mask'|'esc'} src
     * @returns {boolean} Esc 让路返回 false（overlay-stack 据此透传下层）
     */
    function requestClose(src: 'button' | 'mask' | 'esc'): boolean {
        let allow = true;
        if (typeof opts.onClose === 'function') {
            try {
                allow = opts.onClose() !== false;
            } catch (err) {
                // 回调异常按「允许关闭」处理：卡在半开状态比多关一层更难排查
                console.error('[modal-shell] onClose 执行失败', err);
                allow = true;
            }
        }
        if (!allow && src === 'esc') return false;
        if (!allow && src === 'button') return true; // 不关，但事件已消费（batch-convert 运行期）
        closeNow();
        return true;
    }

    // 点遮罩：只认 pointerdown（D9）；嵌套形态要排除卡片子树
    /** @param {Event} e */
    function onMaskPointerDown(e: Event) {
        if (!opts.closeOnMaskClick) return;
        const target = (e.target) as (Node | null);
        if (!target) return;
        if (els.maskEl) {
            requestClose('mask');
            return;
        }
        if (!els.card.contains(target)) requestClose('mask');
    }

    function closeNow() {
        if (!isOpen) return;
        isOpen = false;
        if (stackHandle) {
            stackHandle.dispose();
            stackHandle = null;
        }
        if (reuse) {
            const rootEl = els.root || els.card;
            rootEl.classList.add('hidden');
            if (rootEl !== els.card) els.card.classList.add('hidden');
            if (els.maskEl) els.maskEl.classList.add('hidden');
            restoreInvoker();
            return;
        }
        // 动态建的一次性外壳：整棵摘掉（含遮罩）。mounted 必须复位 —— 否则同一外壳再次 open
        // 时不会再挂载，变成「栈里有这层、文档里没这个节点」的幽灵弹窗（重开只能看到半截）
        (els.root || els.card).remove();
        mounted = false;
        restoreInvoker();
    }

    // 键盘焦点约束：模态打开期间 Tab / Shift+Tab 在卡片内循环，不逃到浏览器壳或后台控件。
    let trapBound = false;
    const FOCUSABLE_SELECTOR = 'button:not([disabled]), [href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';
    function onModalTrapKeydown(event: KeyboardEvent) {
        if (event.key !== 'Tab' || event.defaultPrevented || event.isComposing || !isOpen) return;
        const candidates = Array.from(els.card.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
            .filter((node) => {
                if (node.hasAttribute('hidden') || node.getAttribute('aria-hidden') === 'true') return false;
                return typeof node.getClientRects !== 'function' || node.getClientRects().length > 0;
            });
        if (!candidates.length) return;
        const first = candidates[0];
        const last = candidates[candidates.length - 1];
        const active = document.activeElement as HTMLElement | null;
        const inside = !!active && els.card.contains(active);
        if (event.shiftKey) {
            if (!inside || active === first || active === els.card) {
                event.preventDefault();
                last.focus();
            }
        } else if (!inside || active === last) {
            event.preventDefault();
            first.focus();
        }
    }

    /** @param {ModalOpenArgs} args @returns {ModalEls} */
    function open(args: ModalOpenArgs): ModalEls {
        if (isOpen) closeNow();
        if (opts.restoreFocus && document.activeElement instanceof HTMLElement) invoker = document.activeElement;
        if (!trapBound) {
            els.card.addEventListener('keydown', onModalTrapKeydown as EventListener);
            trapBound = true;
        }
        if (typeof opts.beforeOpen === 'function') opts.beforeOpen();

        // 动态建的外壳挂到 body；复用外壳的 DOM 位置归调用方（index.html / 宿主面板），
        // 外壳不动它——否则会把静态节点搬到 body 末尾，连带打断兄弟遮罩与既有顺序。
        if (!reuse && !mounted) {
            document.body.append(els.root || els.card);
            mounted = true;
        }

        // 清空上一轮：标题 / 主体 / 脚部。head 骨架在复用模式保持原样（方案 §3.4 的复用约定）。
        // keepContent = 静态内容归调用方（index.html 里的表单），外壳一个节点都不动。
        if (!opts.keepContent) {
            if (els.title) {
                els.title.textContent = '';
                els.title.classList.add('hidden');
            }
            els.body.replaceChildren();
            if (els.foot) els.foot.replaceChildren();
        }

        if (!reuse) {
            // 动态建的外壳由自己拥有 head：每一轮重建图标 / 标题 / 追加位与关闭按钮，不留空节点
            if (headMain) headMain.replaceChildren();
            if (closeBtn) {
                closeBtn.remove();
                closeBtn = null;
            }
            if (args.icon && headMain) {
                const icon = el('span', 'dialog-icon');
                icon.innerHTML = iconSvg(args.icon, 16);
                headMain.appendChild(icon);
            }
            if (typeof args.title === 'string' && headMain && els.head) {
                const title = el('span', 'dialog-title');
                title.textContent = args.title;
                headMain.appendChild(title);
                els.title = title;
            }
            if (args.showClose !== false && els.head) {
                closeBtn = el('button', 'dialog-close');
                const btn = closeBtn as HTMLButtonElement;
                btn.type = 'button';
                btn.setAttribute('aria-label', '关闭');
                btn.innerHTML = iconSvg('close', 12);
                btn.addEventListener('click', () => {
                    requestClose('button');
                });
                els.head.appendChild(btn);
            }
            els.card.setAttribute('role', 'dialog');
            els.card.setAttribute('aria-modal', 'true');
            if (typeof args.title === 'string') els.card.setAttribute('aria-label', args.title);
        } else if (typeof args.title === 'string') {
            // 复用：只填文本，不替调用方决定要不要标题节点
            if (!els.title) throw new Error('[modal-shell] 复用外壳没有 title 节点，不能传 title');
            els.title.textContent = args.title;
            els.title.classList.remove('hidden');
        }

        els.body.append(...toArray(args.body));

        if (args.footer && args.footer.length) {
            if (!els.foot) {
                if (reuse) throw new Error('[modal-shell] 复用外壳没有 foot 节点，不能传 footer');
                const foot = el('div', 'dialog-footer');
                els.card.appendChild(foot);
                els.foot = foot;
            }
            els.foot.append(...args.footer);
        } else if (!reuse && els.foot) {
            // 上一轮建过 foot、这一轮没给按钮：整块摘掉，不留空行（D6）
            els.foot.remove();
            els.foot = undefined;
        }

        // 复用外壳：清掉上次拖拽留下的内联定位（createDialogDrag 会写 position/left/top/transform），
        // 否则开场动画结束后会跳回上次拖到的位置（方案 §八 的存量问题，外壳内化）。
        // position 也要清：拖拽首按会把卡片转成 fixed，留着下次打开就脱离宿主容器（.ai-dialog 的 absolute）。
        if (reuse && els.card.style) {
            els.card.style.position = '';
            els.card.style.left = '';
            els.card.style.top = '';
            els.card.style.right = '';
            els.card.style.bottom = '';
            els.card.style.transform = '';
        }

        const rootEl = els.root || els.card;
        rootEl.classList.remove('hidden');
        els.card.classList.remove('hidden');
        if (els.maskEl) els.maskEl.classList.remove('hidden');

        stackHandle = overlayStack.open({
            id: opts.id,
            kind: opts.tier || 'modal',
            el: els.card,
            underEl: maskTarget() || undefined,
            closeOnOutsideClick: !!opts.closeOnOutsideClick,
            onClose: () => requestClose('esc'),
        });
        isOpen = true;

        if (opts.initialFocus) {
            const focusOpt = opts.initialFocus;
            const target = typeof focusOpt === 'string'
                ? els.card.querySelector<HTMLElement>(focusOpt)
                : focusOpt;
            if (target) {
                // 与各域原先的 setTimeout(…, 50|0) 同一时序：等挂载与入场动画开帧后再聚焦
                setTimeout(() => {
                    if (isOpen && target.isConnected !== false) target.focus();
                }, 0);
            }
        }
        return els;
    }

    // 点遮罩监听在装配时绑一次（静态复用不会重复叠监听）
    const mask = maskTarget();
    if (opts.closeOnMaskClick && mask) {
        mask.addEventListener('pointerdown', onMaskPointerDown);
    }

    return {open, close: closeNow, el: els};
}

/** @param {ModalOptions} opts @param {ModalOpenArgs} args @returns {ModalInstance} */
export function openModal(opts: ModalOptions, args: ModalOpenArgs): ModalInstance {
    const shell = createModal(opts);
    shell.open(args);
    return {close: shell.close, el: shell.el};
}
