// 宿主与卡片只交换已验证数据、静态 SVG 和生命周期通知。
// 业务视图不持有会话、工作区、保存或导航权限。
import {createButton} from '../ui/public.ts';
import {resolveThemeColors} from './visual-spec.ts';

export type WidgetHost = {
    body: HTMLElement;
    interactive: boolean;
    current: () => boolean;
    changed: (ready?: boolean) => void;
    notify: (message: string) => void;
};
export type WidgetState =
    | {version: 1; mode: 'plot3d'; yaw: number; pitch: number; zoom: number; wire: boolean; values: readonly number[]}
    | {version: 1; mode: 'model'; yaw: number; pitch: number}
    | {version: 1; mode: 'plot'; x: readonly [number, number]; y: readonly [number, number]; values: readonly number[]; shown: readonly boolean[]}
    | {version: 1; mode: 'echarts'; from: number; to: number; shown: readonly boolean[]};
export type WidgetView = {
    read: () => WidgetState;
    restore: (state: WidgetState) => void;
    visible: (on: boolean) => void;
    resize?: () => void;
    theme: () => void;
    snapshot: (transparent?: boolean) => string | null;
    dispose: () => void;
    reset: () => void;
};
export function widgetButton(text: string, onClick: () => void) {
    return createButton({label:text, size:'sm', className:'ai-widget-control', onClick});
}
export function widgetFrame(draw: () => void) {
    let id = 0;
    function cancel() { if (id) cancelAnimationFrame(id); id = 0; }
    function flush() { if (id) { cancel(); draw(); } }
    return {request() { if (!id) id = requestAnimationFrame(flush); }, flush, cancel};
}
export function widgetPalette() {
    const raw = resolveThemeColors();
    function color(key: string, fallback: string) {
        const css = raw[key];
        return /^(?:#[0-9a-f]{3,8}|rgba?\([\d.,% /]+\))$/i.test(css) ? css : fallback;
    }
    return {bg: color('panel2', '#ffffff'), ink: color('text', '#1f2328'), mute: color('muted', '#586779'),
        line: color('panel', '#edf1f6'), accent: color('accent', '#327ad9')};
}
