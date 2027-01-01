// ai-widget-menu.ts：识别消息区可视化卡片，为块菜单提供源码、图像与来源节点。
//
// 右键落在卡片上（静态卡的 shadow 宿主、卡头工具条、源码面板）时由 chat-factory 的 showAIMessageContextMenu
// 调用。活 HTML 卡的右键先经 widget-live 换算成 iframe 元素上的合成 contextmenu，走的是同一条菜单通道。
//
// 取图口径在 core/render/widget-image.ts（拿得到 SVG 的矢量光栅化，其余走窗口区域截图），这里只补宿主侧的
// 三样：窗口区域截图的绑定、消息区的可截带、拼接期间要暂停的东西。暂停有两处，都会跟程序滚动「对着干」：
//   · 贴底跟随：非手势的向下滚动会被判成「贴底态被挤离底部」而拽回底部，截不全；
//   · 滚到顶加载更早消息：往消息区前面同步插入内容，后面的片整体错位。
import {copyImageBlobToClipboard} from '../../core/image-clipboard.ts';
import {widgetImageBlob} from '../../core/render/widget-image.ts';
import {widgetSvgSource} from '../../core/render/widget.ts';
import {conversationScrollState} from '../../core/conversation/conversation-scroll-state.ts';

export type AIWidgetMenuDeps = {
    /** 消息区：卡片的滚动容器（拼接截图时滚动它）。 */
    messages: () => HTMLElement | null;
    /** 底部堆叠区（输入区等浮层）：盖住的那一截截不到，可截带到它的上沿为止。 */
    bottomStack: () => HTMLElement | null;
    /** 消息区所在的容器：拼接期间挂 CAPTURING_CLASS，藏掉会盖进画面的悬停浮层。 */
    panel: () => HTMLElement | null;
    /** 窗口区域截图（物理像素、相对窗口左上角 → PNG base64）；没有这个绑定的环境为 null。 */
    captureRegion: ((rect: {x: number; y: number; w: number; h: number}) => Promise<string>) | null;
    copyText: (text: string, label?: string) => unknown;
    flash: (text: string, error?: boolean) => void;
};

export type AIWidgetMenuItem = {label: string; icon: string; action: () => void | Promise<void>};
export type AIWidgetMenuItems = {
    node: HTMLElement;
    source: string;
    lang: string;
    image: () => Promise<Blob>;
    copyCode: AIWidgetMenuItem;
    /** 拿得到图才有这一项：卡片未就绪，或拿不到 SVG 的卡在没有区域截图的环境里。 */
    copyImage: AIWidgetMenuItem | null;
};

/** 拼接截图期间挂在消息区所在容器上的类（样式在 styles/ai.css：藏掉卡片工具条 / 消息操作栏 / 回底钮）。 */
export const CAPTURING_CLASS = 'ai-capturing';

export function createAIWidgetMenu(deps: AIWidgetMenuDeps): {forTarget: (target: any) => AIWidgetMenuItems | null} {
    // 可截带：消息区里此刻没被盖住、也没出窗口的那一截。上沿取消息区自己的上沿，下沿到不了底部堆叠区。
    function band(): {top: number; bottom: number} {
        const rect = (deps.messages() || document.body).getBoundingClientRect();
        const stack = deps.bottomStack()?.getBoundingClientRect();
        return {
            top: Math.max(0, rect.top),
            bottom: Math.min(window.innerHeight, rect.bottom, stack ? stack.top : Infinity),
        };
    }

    // 每次程序滚动之前都重设一遍：滚动监听在两片之间可能把贴底意图重新置上（非手势滚动落到近底就恢复贴底）。
    const {stickBottomOn,setStickBottom,setScrollHeld}=conversationScrollState(deps.messages());
    let releaseStick: (() => void) | null = null;
    const suspend = () => {
        if (!releaseStick) {
            const was = stickBottomOn();
            releaseStick = () => setStickBottom(was);
        }
        setStickBottom(false);
        setScrollHeld(true);
    };
    const resume = () => {
        setScrollHeld(false);
        releaseStick?.();
        releaseStick = null;
    };

    async function renderImage(widget: HTMLElement, requireComplete: boolean): Promise<Blob> {
        const panel = deps.panel();
        // 拼接期间指针不动而内容在滚：悬停显形的浮层哪一帧显出来全看运气，先藏起来
        panel?.classList.add(CAPTURING_CLASS);
        try {
            const image = await widgetImageBlob(widget, {
                captureRegion: deps.captureRegion, scroller: deps.messages(), band, suspend, resume,
            });
            if (!image) throw new Error('当前画面截不成图像');
            if (!image.complete && requireComplete) throw new Error('未能截取完整卡片，请放大窗口再试');
            if (!image.complete) console.warn('[ai-widget] 可视化卡片只截到一部分（窗口太矮或卡片底部被遮住）');
            return image.blob;
        } finally {
            panel?.classList.remove(CAPTURING_CLASS);
        }
    }

    async function copyImage(widget: HTMLElement): Promise<void> {
        try {
            const ok = await copyImageBlobToClipboard(await renderImage(widget, false));
            deps.flash(ok ? '已复制图像' : '剪贴板不支持图像', !ok);
        } catch (err) {
            deps.flash('复制为图像失败：' + ((err as Error)?.message || err), true);
        }
    }

    // target 是右键事件的 target：静态卡是 shadow 宿主、活卡是 iframe、源码面板是 code，也可能是卡外的任何节点
    function forTarget(target: any): AIWidgetMenuItems | null {
        const widget: HTMLElement | null = target && typeof target.closest === 'function' ? target.closest('.ai-widget') : null;
        if (!widget) return null;
        const code = String(widget.querySelector('.ai-widget-src code')?.textContent || '');
        if (!code.trim()) return null;
        const canImage = widget.dataset.widgetReady === '1' && (widgetSvgSource(widget) !== null || !!deps.captureRegion);
        return {
            node: widget, source: code, lang: widget.dataset.widgetLang || '',
            image: () => renderImage(widget, true),
            copyCode: {label: '复制代码', icon: 'copy', action: () => { deps.copyText(code, '代码'); }},
            // action 返回 Promise：copyImage 自己兜住全部错误、永不 reject，菜单调用方照旧不等；测试能等到结束
            copyImage: canImage ? {label: '复制为图像', icon: 'image', action: () => copyImage(widget)} : null,
        };
    }

    return {forTarget};
}
