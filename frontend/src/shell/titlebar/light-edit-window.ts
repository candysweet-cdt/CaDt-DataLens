// 轻量编辑独立入口：复用主窗口的窗控及关闭确认，编辑器域不反向依赖 shell。
import {createIconButton} from '../../core/ui/public.ts';
import {startLightEditor} from '../../editor/light/light-edit.ts';
import {installTitlebarWindowControls} from './window-controls.ts';

startLightEditor(runtime => {
    const controls = document.getElementById('win-controls')!;
    for (const [id, icon, accessibleName] of [
        ['wc-min', 'minimize', '最小化'], ['wc-max', 'maximize', '最大化 / 还原'], ['wc-close', 'close', '关闭'],
    ]) {
        const button = createIconButton({icon, iconSize: 12, accessibleName, appearance: 'plain'});
        button.id = id;
        controls.appendChild(button);
    }
    installTitlebarWindowControls({rt: runtime, window, document});
});
