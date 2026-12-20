// widget-dynamic.ts：AI 主回答内的受限动态卡。仅宿主动作能打开预览或另存，
// 数据解析器不接收回调，交互实例不接收原文。无稳定归属的展示面只渲染静态结果。
import {checkedSnapshot} from './widget-snapshot.ts';
import {createBlockToolbar, type BlockToolbarAction} from '../ui/public.ts';
import {VISUAL_BUDGET} from './visual-spec.ts';
import {mountAllocation, parseAllocation} from './widget-allocation.ts';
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
    saveAs?: (file: {workspace: string; valid: () => boolean; ext: string; content: string}) => Promise<void>;
    openFullscreen?: (svg: string, label: string) => void;
    openModelPreview?: (code: string, label: string) => void;
    notify?: (text: string, error: boolean) => void;
};
const labels = {allocation: '显存分配', model: '三维模型', echarts: '图表'};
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
};

export function mountDynamicWidget(node: HTMLElement, mode: Mode, code: string, opts: DynamicOptions, ticket: object): DynamicHandle {
    const owner = opts.owner;
    const interactive = !!owner && opts.modes?.[mode] !== false;
    const src = node.querySelector<HTMLElement>('.ai-widget-src')!;
    const body = document.createElement('div');
    body.className = 'ai-widget-body ai-widget-live';
    let view: WidgetView | null = null;
    let disposed = false, parked = false, intersecting = false, visible = false, resetNotice = false;
    let ext = 'txt', canSnapshot = false, modelValid = false;
    let revision = 0;
    const current = () => !disposed && !parked && node.isConnected && (!owner || owner.valid());
    const notify = (message: string) => opts.notify?.(message, true);
    const snapshot = () => {
        if (!current()) throw new Error('卡片已更换，请重新操作');
        const image = view?.snapshot();
        if (!image) throw new Error('当前画面尚未就绪');
        return checkedSnapshot(image, mode === 'model');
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
                try { opts.openFullscreen?.(snapshot(), labels[mode] + ' · 当前画面'); }
                catch (err) { notify((err as Error).message); }
            },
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
        if (mode === 'allocation') {
            const spec = parseAllocation(code);
            ext = 'json';
            view = mountAllocation(host, spec);
            canSnapshot = true;
        } else if (mode === 'echarts') {
            const chart = await import('./widget-chart.ts');
            if (disposed) return;
            const spec = chart.parseLiveChart(code);
            ext = 'json';
            view = await chart.mountLiveChart(host, spec);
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
        if (mode !== 'model') {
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
