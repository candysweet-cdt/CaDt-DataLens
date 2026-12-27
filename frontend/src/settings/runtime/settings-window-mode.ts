// settings-window-mode.ts：设置打开形态的临时运行时开关（独立设置窗 vs 主窗口内置设置弹窗）。
//
// 背景：在「设置表单弹层统一独立原生窗口宿主」方案落地并验收前，作者希望设置窗先暂时回退为
// 主窗口内置设置弹窗（非独立窗口），同时保留一个随时能切回独立设置窗的开关。
// 开关持久化在设置快照（localStorage + settings-changed 跨窗同步）里，不在 PER_WINDOW_LAYOUT_KEYS 中。
import {createSwitch} from '../../core/ui/public.ts';

export const SETTINGS_WINDOW_MODE_KEY = 'useSeparateSettingsWindow';

/** 是否使用独立设置窗口：缺省 false（过渡期默认主窗口内置设置弹窗），显式 true 才走独立窗。 */
export function useSeparateSettingsWindow(settings: Record<string, unknown> | null | undefined): boolean {
    return settings?.[SETTINGS_WINDOW_MODE_KEY] === true;
}

/** 挂载「使用独立设置窗口」开关，返回一个供 applySettings / 远端同步后重读勾选态的刷新函数。 */
export function mountSettingsWindowModeSwitch(opts: {
    host: HTMLElement | null;
    desc: HTMLElement | null;
    getSettings: () => Record<string, unknown>;
    save: () => void;
    flash: (message: string) => void;
    inSeparateWindow: () => boolean;
}): () => void {
    const {host, desc} = opts;
    let control: HTMLInputElement | null = null;
    if (host) {
        const sw = createSwitch({
            id: 'opt-use-separate-settings-window',
            checked: useSeparateSettingsWindow(opts.getSettings()),
            title: '开启后从独立窗口打开设置；关闭后在当前主窗口内打开设置弹窗',
            onChange: () => {
                const next = sw.control.checked;
                opts.getSettings()[SETTINGS_WINDOW_MODE_KEY] = next;
                opts.save();
                const message = next
                    ? '已开启独立设置窗口，下次打开设置生效'
                    : (opts.inSeparateWindow()
                        ? '已切回主窗口内置设置：关闭本窗口后从主窗口重新打开设置即可'
                        : '已切回主窗口内置设置，下次打开设置生效');
                opts.flash(message);
            },
        });
        host.replaceChildren(sw.element);
        control = sw.control;
    }
    return () => {
        const on = useSeparateSettingsWindow(opts.getSettings());
        if (control && control.checked !== on) control.checked = on;
        if (desc) {
            desc.textContent = on
                ? '当前：独立窗口打开设置。切换后下次打开设置生效。'
                : '当前：主窗口内置弹窗打开设置（过渡默认）。切换后下次打开设置生效。';
        }
    };
}
