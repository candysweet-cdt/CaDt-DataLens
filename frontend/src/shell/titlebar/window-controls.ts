// shell/titlebar/window-controls.ts：绑定标题栏窗口按钮与双击行为。
// 窗口状态通过运行时读取，最大化状态同时控制图标、提示和边缘缩放。
import {iconSvg} from '../../core/icons.ts';

type TitlebarWindowRuntime = {
    WindowIsMaximised(): unknown;
    WindowToggleMaximise(): unknown;
    WindowMinimise(): unknown;
    WindowClose?(): unknown;
    Quit?(): unknown;
};

type TitlebarWindowControlsDeps = {
    rt: TitlebarWindowRuntime | null;
    window: Window;
    document: Document;
};

export function installTitlebarWindowControls(deps: TitlebarWindowControlsDeps) {
    const {rt, window, document} = deps;
    if (!rt) {
        document.getElementById('win-controls')!.style.display = 'none';
        return;
    }

    const maxButton = document.getElementById('wc-max')!;
    const syncMaxIcon = async () => {
        const maximised = await rt.WindowIsMaximised();
        maxButton.innerHTML = iconSvg(maximised ? 'restore' : 'maximize', 12);
        maxButton.dataset.tip = maximised ? '还原' : '最大化';
        // 无边框窗口最大化后关掉边缘缩放，系统还原时通过 resize 事件重新启用。
        try {
            const flags = window.wails?.flags;
            if (flags) flags.enableResize = !maximised;
        } catch (error) {
            console.warn('同步窗口边缘缩放状态失败', error);
        }
    };

    document.getElementById('wc-min')!.addEventListener('click', () => rt.WindowMinimise());
    maxButton.addEventListener('click', () => {
        rt.WindowToggleMaximise();
        window.setTimeout(syncMaxIcon, 100);
    });
    document.getElementById('wc-close')!.addEventListener('click', () => {
        // WindowClosing 负责关闭确认、托盘隐藏和最后一个窗口的收尾。
        if (rt.WindowClose) rt.WindowClose();
        else rt.Quit?.();
    });
    document.getElementById('toolbar')!.addEventListener('dblclick', (event) => {
        if ((event.target as Element | null)?.closest('button, input, select, textarea')) return;
        rt.WindowToggleMaximise();
        window.setTimeout(syncMaxIcon, 120);
    });
    window.addEventListener('resize', syncMaxIcon);
    syncMaxIcon();
}
