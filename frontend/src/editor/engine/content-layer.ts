// editor/engine/content-layer.ts：内容区层主人。
//
// #layer-host 下现在有四层叠放（都 position:absolute; inset:0）：
//   #tabs-host（标签页宿主） / #welcome（欢迎页） / #reading-view（阅读模式） / #home-view（预留）
// 同一时刻只该有一层可见。过去这件事没有owner：
//   · #tabs-host ⇔ #welcome 由 updateDocChrome / showWelcome 成对 classList 加删，勉强互斥；
//   · #reading-view 只给自己去 hidden，靠 z-index + 不透明底色"盖住"编辑器——DOM 上两层都可见，
//     编辑器仍持有焦点、仍收键盘事件，可访问性树里也是两份。
// 这里把它收成一条不变量：任何一层要上屏，都必须经过 set()，由本模块保证其余的都被 hidden。
//
// 语义约定（改之前先读）：
//   · base —— 除阅读模式之外"最近一次要显示的那层"。阅读模式是临时覆盖，关闭后回到 base。
//   · 阅读进行中收到 tabs / welcome / home 的请求 → 只改 base，不动可见性（不跟阅读抢屏）。
//   · 还原用 set('restore')，不要自己猜该显示哪层。

export type ContentLayerName = 'tabs' | 'welcome' | 'reading' | 'home';
export type ContentLayerCommand = ContentLayerName | 'restore';

export type ContentLayerDeps = {
    /** #tabs-host：标签页宿主，装的是所有标签页（浏览器 / 终端 / 数据库表格 / 编排…），不只是文本编辑器 */
    tabs: HTMLElement | null;
    welcome: HTMLElement | null;
    reading?: HTMLElement | null;
    home?: HTMLElement | null;
};

export function createContentLayer(deps: ContentLayerDeps) {
    const pairs: Array<[ContentLayerName, HTMLElement | null | undefined]> = [
        ['tabs', deps.tabs],
        ['welcome', deps.welcome],
        ['reading', deps.reading],
        ['home', deps.home],
    ];

    // 初始值从 DOM 反推：index.html 里 #tabs-host 带 hidden、#welcome 可见。
    let current: ContentLayerName = (deps.tabs && !deps.tabs.classList.contains('hidden')) ? 'tabs' : 'welcome';
    let base: Exclude<ContentLayerName, 'reading'> = current === 'tabs' ? 'tabs' : 'welcome';

    function apply(layer: ContentLayerName): void {
        for (const [name, el] of pairs) {
            if (el) el.classList.toggle('hidden', name !== layer);
        }
        current = layer;
    }

    /**
     * 切到某一层（或还原到 base）。
     * @param layer 目标层；'restore' 表示退出临时覆盖、回到 base
     * @returns 实际生效的层
     */
    function set(layer: ContentLayerCommand): ContentLayerName {
        if (layer === 'restore') {
            apply(base);
            return base;
        }
        if (layer !== 'reading') {
            base = layer;
            // 阅读模式进行中：只记账，不抢屏（关闭时统一 restore）
            if (current === 'reading') return current;
        }
        apply(layer);
        return layer;
    }

    return {
        set,
        /** 当前可见层。 */
        current: () => current,
        /** 除阅读模式外最近一次要显示的层。 */
        base: () => base,
    };
}
