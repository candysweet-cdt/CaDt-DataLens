// capture-popover.ts：截图窗口里的小浮层共用的骨架——建节点、摆位、登记进弹层栈。
//
// 两种用法：带外点关闭的菜单（调色板、贴图窗的右键菜单）贴着触发器摆，登记进弹层栈（Esc 与外点
// 由栈收口）；工具条的二级菜单是常驻的附属条——**不进弹层栈**：它不是一层「要退出的浮层」，Esc 直接
// 退出截图（按一次就走，和 QQ / 微信一样），收起它走右键逐级回退或再点一下工具按钮。这里与调用方
// 都不自挂 Esc / 外点监听（overlay-esc-guard、outside-click-guard 口径）。

import {attachDismissibleLayer} from '../../core/ui/public.ts';
import {el} from '../../core/dom.ts';
import {type Bounds, type Point, clampOrigin} from '../capture-geometry.ts';

export interface PopoverHandle {
	el: HTMLElement;
	close: () => void;
}

export interface PopoverHost {
	/** 当前开着的带外点关闭的菜单的 id（没有为 null）。 */
	openMenuId: () => string | null;
	/** 开一个贴着触发器的菜单：默认在触发器下方，下方放不下翻到上方；同一个 id 已开着就关掉（切换）。 */
	openMenu: (id: string, trigger: HTMLElement, className: string, viewport: Bounds, build: (node: HTMLElement) => void) => void;
	/** 开一个落在指定位置的菜单（贴图窗的右键菜单）：位置被钳在视口里。 */
	openMenuAt: (id: string, at: Point, className: string, viewport: Bounds, build: (node: HTMLElement) => void) => void;
	/** 关掉带外点关闭的菜单。 */
	closeMenu: () => void;
	/** 菜单是不是刚被关掉（毫秒内）。弹层栈在捕获阶段就把它关了，调用方后到的处理器据此只认这一件事。 */
	menuClosedRecently: (ms: number) => boolean;
	/** 开一个常驻的附属条（工具条二级菜单）：不进弹层栈，位置由调用方每次布局时给。 */
	openFlyout: (className: string, build: (node: HTMLElement) => void) => PopoverHandle;
	/** 把浮层摆进视口（左上角坐标，CSS px）。 */
	place: (node: HTMLElement, at: Point, viewport: Bounds) => void;
	/** 关掉全部浮层（窗口卸载 / 新一轮截图）。 */
	closeAll: () => void;
}

/** 浮层与触发器的间距（CSS px）。 */
const POPOVER_GAP = 6;
/** 浮层离屏幕边缘至少留的距离（CSS px）。 */
const POPOVER_MARGIN = 8;
/** 菜单被外点关掉之后，这么久之内到达的画面按下只算「关菜单」这一件事，不接着在画面上起手。
 *  弹层栈在 window 捕获阶段关菜单、画面的按下处理器在同一次派发里随后就到，两者只差亚毫秒；窗开大了会把
 *  用户紧接着「真的想在画面上点一下」的第二下也吞掉。 */
export const MENU_CLOSE_SWALLOW_MS = 80;

export function createPopoverHost(doc: Document, root: HTMLElement): PopoverHost {
	let menu: (PopoverHandle & {id: string; expanded: HTMLElement | null}) | null = null;
	let menuClosedAt = -Infinity;
	// closeMenu 正在收：这一下是程序发起的（选中一项 / 换工具 / 新一轮），不算「刚被外点关掉」。
	let closing = false;
	const flyouts: PopoverHandle[] = [];

	/** 建浮层节点（先隐藏着挂上去，量完尺寸、摆好位再显示）。 */
	function buildNode(className: string, build: (node: HTMLElement) => void): HTMLElement {
		const node = el('div', 'capture-popover ' + className);
		node.style.visibility = 'hidden';
		build(node);
		root.appendChild(node);
		return node;
	}

	/** 建一个登记进弹层栈的菜单：close 是唯一出口（栈的 Esc / 外点收口也走它）。 */
	function mountMenu(id: string, className: string, anchor: HTMLElement | undefined, build: (node: HTMLElement) => void): PopoverHandle {
		const node = buildNode(className, build);
		const abort = new AbortController();
		const handle: PopoverHandle = {
			el: node,
			close: () => {
				if (abort.signal.aborted) return;
				abort.abort(); // 中止信号一到就出栈
				node.remove();
				// 弹层栈关菜单（外点 / Esc）时直接调到这里、不经过 closeMenu：宿主的账要在这里平掉，否则 menu 还指着
				// 一扇已经没了的菜单（下次点触发器被当成「切换关闭」）、触发器的 aria-expanded 不复位、
				// menuClosedRecently 也认不出「刚被外点关掉」。
				if (menu && menu.el === node) {
					if (menu.expanded) menu.expanded.setAttribute('aria-expanded', 'false');
					menu = null;
				}
				if (!closing) menuClosedAt = Date.now();
			},
		};
		attachDismissibleLayer({id, kind: 'menu', element: node, anchor, outside: true, close: handle.close}, abort.signal);
		return handle;
	}

	function place(node: HTMLElement, at: Point, viewport: Bounds): void {
		const origin = clampOrigin(at, {w: node.offsetWidth, h: node.offsetHeight}, viewport.w, viewport.h);
		node.style.transform = 'translate(' + Math.round(origin.x) + 'px, ' + Math.round(origin.y) + 'px)';
		node.style.visibility = '';
	}

	return {
		openMenuId: () => menu?.id ?? null,
		openMenu(id, trigger, className, viewport, build) {
			if (menu && menu.id === id) {
				this.closeMenu();
				return;
			}
			this.closeMenu();
			const handle = mountMenu(id, className, trigger, build);
			const node = handle.el;
			const rect = trigger.getBoundingClientRect();
			const w = node.offsetWidth, h = node.offsetHeight;
			const x = rect.left + rect.width / 2 - w / 2;
			// 默认在触发器下方；贴着屏底放不下就翻到上方。
			const below = rect.bottom + POPOVER_GAP + h + POPOVER_MARGIN <= viewport.h;
			const y = below ? rect.bottom + POPOVER_GAP : rect.top - POPOVER_GAP - h;
			place(node, {x, y}, viewport);
			trigger.setAttribute('aria-expanded', 'true');
			menu = {...handle, id, expanded: trigger};
		},
		openMenuAt(id, at, className, viewport, build) {
			if (menu && menu.id === id) {
				this.closeMenu();
				return;
			}
			this.closeMenu();
			const handle = mountMenu(id, className, undefined, build);
			place(handle.el, at, viewport);
			menu = {...handle, id, expanded: null};
		},
		closeMenu() {
			if (!menu) return;
			const current = menu;
			menu = null;
			closing = true;
			try {
				if (current.expanded) current.expanded.setAttribute('aria-expanded', 'false');
				current.close();
			} finally {
				closing = false;
			}
		},
		menuClosedRecently: (ms) => Date.now() - menuClosedAt < ms,
		openFlyout(className, build) {
			const node = buildNode(className, build);
			const handle: PopoverHandle = {
				el: node,
				close: () => {
					const at = flyouts.indexOf(handle);
					if (at >= 0) flyouts.splice(at, 1);
					node.remove();
				},
			};
			flyouts.push(handle);
			return handle;
		},
		place,
		closeAll() {
			this.closeMenu();
			for (const flyout of flyouts.slice()) flyout.close();
		},
	};
}
