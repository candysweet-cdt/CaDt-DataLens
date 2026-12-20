// OpenLightView 专用只读入口。启动失败只提供本窗重试/关闭，
// 不从异常路径加载编辑器或主窗口组合根。
import {launchReadOnlyWindow} from './read-only.ts';
import '../../../styles/windows/light-view.css';
import {toPosixPath} from '../../../core/path-key.ts';
import {createLightView} from '../../../editor/views/light-view.ts';
import {buildAuxWindowHead} from '../aux-window-head.ts';

launchReadOnlyWindow('查看窗', async ({backend, rt}, close) => {
    const info = await backend.GetStartupLight();
    if (typeof info?.path !== 'string' || !info.path.trim()) throw Error('未收到文件路径');
    const path = info.path;
    const baseNameOf = (name: string) => toPosixPath(name).split('/').pop() || name;
    const label = baseNameOf(path);
    const head = buildAuxWindowHead({
        title: '查看', pill: label, pillTitle: path,
        actions: [{icon:'close', tip:'关闭', onClick: close}],
    });
    const container = document.createElement('main');
    container.className = 'aux-window-body';
    const view = createLightView({backend, path, baseNameOf, container});
    document.body.append(head, container);
    document.title = label + ' · 查看 · CaDt-DataLens';
    void Promise.resolve(rt.WindowSetTitle(document.title)).catch(e => console.warn('查看窗标题更新失败', e));
    await view.mount();
});
