// editor/engine/content-layer.ts：内容区层主人。
//
// #layer-host 同一时刻只有一层可见。向导优先于阅读模式，阅读模式优先于文档和欢迎页。
// 文档恢复等事件仍可在后台更新底层，等临时视图关闭时再将它显示出来。

export type ContentLayerName = 'tabs' | 'welcome' | 'reading' | 'home' | 'onboarding';
export type ContentLayerCommand = Exclude<ContentLayerName, 'onboarding'> | 'restore';

export type ContentLayerDeps = {
    /** #tabs-host：标签页宿主，装的是所有标签页（浏览器 / 终端 / 数据库表格 / 编排…），不只是文本编辑器 */
    tabs: HTMLElement | null;
    welcome: HTMLElement | null;
    reading?: HTMLElement | null;
    home?: HTMLElement | null;
    /** #onboarding-view：置于工作区外，显示时由样式收起工作区和浮层。 */
    onboarding?: HTMLElement | null;
};

export function createContentLayer(deps: ContentLayerDeps) {
    const pairs: Array<[ContentLayerName, HTMLElement | null | undefined]> = [
        ['tabs', deps.tabs],
        ['welcome', deps.welcome],
        ['reading', deps.reading],
        ['home', deps.home],
        ['onboarding', deps.onboarding],
    ];

    // 初始值从 DOM 反推：index.html 里 #tabs-host 带 hidden、#welcome 可见。
    let base: Exclude<ContentLayerCommand, 'reading' | 'restore'> =
        (deps.tabs && !deps.tabs.classList.contains('hidden')) ? 'tabs' : 'welcome';
    let reading = false;
    let onboarding = false;

    function current(): ContentLayerName {
        return onboarding ? 'onboarding' : (reading ? 'reading' : base);
    }

    function apply(): ContentLayerName {
        const layer = current();
        for (const [name, el] of pairs) {
            if (el) el.classList.toggle('hidden', name !== layer);
        }
        return layer;
    }

    /**
     * 切到某一层（或还原到 base）。
     * @param layer 目标层；'restore' 表示退出临时覆盖、回到 base
     * @returns 实际生效的层
     */
    function set(layer: ContentLayerCommand): ContentLayerName {
        if (layer === 'restore') reading = false;
        else if (layer === 'reading') reading = true;
        else base = layer;
        return apply();
    }

    return {
        set,
        setOnboarding(open: boolean) {
            onboarding = open;
            return apply();
        },
        /** 当前可见层。 */
        current,
        /** 排在临时视图下面，最近一次要显示的内容层。 */
        base: () => base,
    };
}
