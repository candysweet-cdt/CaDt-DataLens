// 实时预览窗只读磁盘副本。渲染和文件变化跟随复用原视图，
// 关窗时由本窗生命周期停止轮询。
import 'katex/dist/katex.min.css';
import {launchReadOnlyWindow} from './read-only.ts';
import '../../../styles/windows/preview.css';
import {toPosixPath} from '../../../core/path-key.ts';
import {createPreviewWindowView, pickPreviewKind} from '../../../editor/views/preview-window-view.ts';
import {buildAuxWindowHead} from '../aux-window-head.ts';

launchReadOnlyWindow('实时预览', async ({backend, lifetime, rt}, close) => {
    const info = await backend.GetStartupPreview();
    const path = info?.path;
    if (typeof path !== 'string' || !path.trim()) throw Error('未收到预览文件路径');
    const kind = pickPreviewKind(path);
    if (!kind) throw Error('不支持此文件类型');
    const origin = info.origin;
    const head = buildAuxWindowHead({
        title: '实时预览', pill: toPosixPath(path).split('/').pop() || path, pillTitle: path,
        actions: [
            ...(origin ? [{
                icon: 'new-window', tip: '回到主窗口',
                onClick: () => void backend.WindowFocusByName(origin).catch(e => console.warn('返回主窗口失败', e)),
            }] : []),
            {icon: 'close', tip: '关闭', onClick: close},
        ],
    });
    const container = document.createElement('main');
    container.className = 'aux-window-body';
    const view = createPreviewWindowView({
        backend, path, kind, container,
        openExternalUrl: (url: string) => {
            if (rt && typeof rt.BrowserOpenURL === 'function') rt.BrowserOpenURL(url);
        },
    });
    lifetime.add(view.dispose);
    document.body.append(head, container);
    view.mount();
});
