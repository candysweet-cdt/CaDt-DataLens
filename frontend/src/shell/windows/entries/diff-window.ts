// 文件对比独立入口。两条路径由调用窗口所属的启动信息提供，
// 比较、语义差异和防重入仍由同一个只读视图负责。
import {launchReadOnlyWindow} from './read-only.ts';
import '../../../styles/windows/diff.css';
import {toPosixPath} from '../../../core/path-key.ts';
import {createDiffWindowView} from '../../../editor/views/diff-window-view.ts';
import {buildAuxWindowHead} from '../aux-window-head.ts';

launchReadOnlyWindow('文件对比', async ({backend, rt}, close) => {
    const info = await backend.GetStartupDiff();
    const left = info?.left;
    const right = info?.right;
    if (!left?.trim() || !right?.trim()) throw Error('未收到两个对比文件的路径');
    const container = document.createElement('main');
    container.className = 'aux-window-body';
    const view = createDiffWindowView({
        backend, left, right, container,
        onTitle: text => {
            document.title = text + ' · 文件对比 · CaDt-DataLens';
            void Promise.resolve(rt.WindowSetTitle(document.title)).catch(e => console.warn('更新对比窗标题失败', e));
        },
    });
    const name = (path: string) => toPosixPath(path).split('/').pop() || path;
    const head = buildAuxWindowHead({
        title: '文件对比', pill: name(left) + ' ↔ ' + name(right), pillTitle: left + '\n' + right,
        actions: [
            {icon: 'refresh', tip: '重新比较', onClick: () => void view.run()},
            {icon: 'close', tip: '关闭', onClick: close},
        ],
    });
    document.body.append(head, container);
    view.mount();
});
