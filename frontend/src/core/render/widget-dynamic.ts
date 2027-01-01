// widget-dynamic.ts：AI 主回答内的受限动态卡。仅宿主动作能打开预览或另存，
// 数据解析器不接收回调，交互实例不接收原文。无稳定归属的展示面只渲染静态结果。
import {checkedSnapshot} from './widget-snapshot.ts';
import {diagramExportMenu, type DiagramExport} from './diagram-view.ts';
import {createBlockToolbar, type BlockToolbarAction} from '../ui/public.ts';
import {VISUAL_BUDGET} from './visual-spec.ts';
import type {WidgetHost, WidgetView, WidgetState} from './widget-host.ts';
import type {WidgetMode} from './widget-fence.ts';

// html 活卡有自己的挂载入口（widget-live.ts 的 mountLiveHtml），不进这里的 if/else 链。
type Mode = Exclude<WidgetMode, 'static' | 'html'>;
export type WidgetOwner = {
    key: string;
    workspace: string;
    message: object;
    valid: () => boolean;
};
type DynamicOptions = {
    owner?: WidgetOwner;
    modes?: Partial<Record<Mode, boolean>>;
    copyText?: (text: string, label: string) => void;
    saveAs?: (file: {workspace: string; valid: () => boolean; ext: string; content: string; diagramExport?: DiagramExport}) => Promise<void>;
    openFullscreen?: (svg: string, label: string, origin:HTMLElement) => void;
    openModelPreview?: (code: string, label: string) => void;
    notify?: (text: string, error: boolean) => void;
};
const labels = {model: '三维模型', echarts: '图表', plot: '函数图', plot3d: '三维函数图'};
// key 为宿主签发的对象令牌，内容修订/归属改变后即失效。状态表不保存 DOM、原文或实例。
const offscreen = new Map<object, WidgetState>();
const evicted = new WeakSet<object>();
function remember(key: object, state: WidgetState) {
    offscreen.delete(key);
    offscreen.set(key, state);
    if (offscreen.size <= VISUAL_BUDGET.parkedStates) return;
    const oldest = offscreen.keys().next().value!;
    evicted.add(oldest);
    offscreen.delete(oldest);
}

export type DynamicHandle = {
    theme: () => void;
    dispose: () => void;
    park: (parked: boolean) => void;
    /** 当前画面的静态 SVG（已过 checkedSnapshot）；没就绪 / 已停用 / 已释放时为 null。 */
    snapshot?: () => string | null;
};

export function mountDynamicWidget(node: HTMLElement, mode: Mode, code: string, opts: DynamicOptions, ticket: object): DynamicHandle {
    const owner = opts.owner;
    const interactive = !!owner && opts.modes?.[mode === 'plot' || mode === 'plot3d' ? 'echarts' : mode] !== false;
    const src = node.querySelector<HTMLElement>('.ai-widget-src')!;
    const body = document.createElement('div');
    body.className = 'ai-widget-body ai-widget-live';
    let view: WidgetView | null = null;
    let disposed = false, parked = false, intersecting = false, visible = false, resetNotice = false;
    let ext = 'txt', canSnapshot = false, modelValid = false;
    let revision = 0;
    const current = () => !disposed && !parked && node.isConnected && (!owner || owner.valid());
    const notify = (message: string) => opts.notify?.(message, true);
    const snapshot = (transparent = false) => {
        if (!current()) throw new Error('卡片已更换，请重新操作');
        const image = view?.snapshot(transparent);
        if (!image) throw new Error('当前画面尚未就绪');
        return checkedSnapshot(image, mode === 'model' || mode === 'plot3d');
    };
    async function save(source: boolean) {
        try {
            if (!owner?.workspace || !opts.saveAs) throw new Error('请先打开工作区');
            const version = revision;
            const valid = () => current() && version === revision;
            if (!valid()) throw new Error('当前工作区或卡片已变化');
            const content = source ? code : snapshot();
            await opts.saveAs({workspace: owner.workspace, valid, ext: source ? ext : 'svg', content});
        } catch (err) { notify('未保存：' + (err as Error).message); }
    }
    const actions: BlockToolbarAction[] = [
        {icon: 'code', tip: '查看 / 收起源码', className: 'ai-widget-src-btn', onClick: () => {
            src.hidden = !src.hidden;
            node.classList.toggle('show-src', !src.hidden);
        }},
        {icon: 'copy', tip: '复制原始声明', onClick: () => opts.copyText?.(code, labels[mode])},
    ];
    if (owner) {
        if (mode === 'model' && opts.openModelPreview) actions.push({
            icon: 'eye', tip: '独立预览 · 不同步卡片角度', className: 'ai-widget-preview-btn',
            onClick: () => { if (modelValid && current()) opts.openModelPreview?.(code, '三维模型 · 独立预览'); },
        });
        if (opts.openFullscreen) actions.push({
            icon: 'expand-diagonal', tip: '全屏查看当前画面', className: 'ai-widget-fullscreen-btn',
            onClick: () => {
                try { opts.openFullscreen?.(snapshot(), labels[mode] + ' · 当前画面',node); }
                catch (err) { notify((err as Error).message); }
            },
        });
        if (opts.saveAs && (mode === 'echarts' || mode === 'plot' || mode === 'plot3d')) actions.push({
            icon: 'export', tip: '导出 SVG / 高清 PNG', className: 'ai-widget-export-btn',
            onClick: button => diagramExportMenu(button, async (format, transparent) => {
                const version = revision;
                const valid = () => current() && version === revision;
                try {
                    const svg = snapshot(transparent);
                    await opts.saveAs?.({workspace: owner.workspace, valid, ext: format, content: svg,
                        diagramExport: {svg, format, transparent, node}});
                } catch (err) { notify('未导出 · ' + (err as Error).message); }
            }),
        });
        if (opts.saveAs) actions.push(
            {icon: 'save', tip: '保存当前画面 · SVG', className: 'ai-widget-save-btn', onClick: () => void save(false)},
            {icon: 'download', tip: '另存源码 · 在 DataLens 内重新渲染，不含运行时', className: 'ai-widget-decl-btn', onClick: () => void save(true)},
        );
    }
    const toolbar = createBlockToolbar(actions, {className: 'ai-widget-actions'});
    node.prepend(toolbar, body);
    function changed() {
        const control = (name: string, reason: string) => {
            const button = toolbar.querySelector<HTMLButtonElement>('.ai-widget-' + name + '-btn');
            if (!button) return;
            button.disabled = !!reason;
            button.dataset.tip = reason || button.getAttribute('aria-label')!;
        };
        const noFile = owner?.workspace ? '' : '没有可用工作区';
        const noImage = canSnapshot ? '' : '当前画面尚未就绪';
        control('preview', modelValid ? '' : '模型尚未通过校验');
        control('save', noFile || noImage);
        control('fullscreen', noImage);
        control('export', noImage);
        control('decl', noFile);
    }
    function updateVisibility() {
        if (!view || disposed || parked) return;
        const next = intersecting && current() && !document.hidden && body.clientWidth > 0 && body.clientHeight > 0;
        if (next === visible) { if (next) view.resize?.(); return; }
        visible = next;
        if (next && interactive && evicted.delete(ticket)) { view.reset(); resetNotice = true; }
        if (!next && interactive) remember(ticket, view.read());
        if (next) offscreen.delete(ticket);
        view.visible(next);
        if (next && resetNotice) { resetNotice = false; opts.notify?.('离屏卡片较多，已恢复初始值', false); }
    }
    const io = new IntersectionObserver(entries => { intersecting = !!entries.at(-1)?.isIntersecting; updateVisibility(); });
    const ro = new ResizeObserver(updateVisibility);
    const host: WidgetHost = {body, interactive, current, notify, changed(ready = true) {
        if (disposed) return;
        canSnapshot = ready; changed();
    }};
    async function mount() {
        if (mode === 'echarts') {
            const chart = await import('./widget-chart.ts');
            if (disposed) return;
            const spec = chart.parseLiveChart(code);
            ext = 'json';
            view = await chart.mountLiveChart(host, spec);
        } else if (mode === 'plot3d') {
            const surface = await import('./widget-plot3d.ts');
            if (disposed) return;
            view = surface.mountPlot3D(host, surface.parsePlot3D(code));
        } else if (mode === 'plot') {
            const plot = await import('./widget-plot.ts');
            if (disposed) return;
            view = plot.mountFunctionPlot(host, plot.parsePlotFence(code));
        } else {
            const model = await import('./widget-model.ts');
            if (disposed) return;
            const spec = model.parseInlineModel(code);
            ext = spec.format;
            modelValid = true;
            view = model.mountInlineModel(host, spec);
        }
        if (disposed) { view.dispose(); return; }
        const state = offscreen.get(ticket);
        if (interactive && state?.version === 1 && state.mode === mode) view.restore(state);
        node.dataset.widgetReady = '1';
        node.dataset.widgetStatus = 'ready';
        changed();
        io.observe(body); ro.observe(body);
        document.addEventListener('visibilitychange', updateVisibility);
    }
    changed();
    node.dataset.widgetStatus = 'mounting';
    void mount().catch(error => {
        if (disposed) return;
        if (mode === 'echarts') {
            try { JSON.parse(code); ext = 'json'; } catch { ext = 'txt'; }
        }
        node.dataset.widgetStatus = 'fallback';
        node.classList.add('ai-widget-error');
        src.hidden = false;
        body.textContent = '无法显示，已保留源码：' + (error as Error).message;
        changed();
    });
    return {
        theme() { if (!disposed) view?.theme(); },
        park(value) { parked = value; if (!parked) updateVisibility(); },
        // 「复制为图像」取当前画面：与全屏 / 另存同一份快照口径。取不到时不抛——调用方退回窗口区域截图。
        snapshot() { try { return canSnapshot ? snapshot() : null; } catch { return null; } },
        dispose() {
            if (disposed) return;
            disposed = true; revision++;
            if (view && interactive && !evicted.has(ticket) && !offscreen.has(ticket)) remember(ticket, view.read());
            io.disconnect(); ro.disconnect();
            document.removeEventListener('visibilitychange', updateVisibility);
            view?.dispose(); view = null;
        },
    };
}
