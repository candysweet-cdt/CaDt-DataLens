// 窗口只拥有自己的订阅，不拥有底层 Wails 事件桥。特别不能整桥 dispose / EventsOff：
// 同名事件可能仍有域模块在用。pagehide 进入 bfcache 不是关窗，恢复时不重装。
import type {createAppEventBridge} from '../../core/app-events.ts';

type Events = Pick<ReturnType<typeof createAppEventBridge>,
    'onApp' | 'onWindow' | 'onWindowOrBroadcast' | 'onWorkspace'>;

export function createWindowLifetime(win: Window, bridge: Events) {
    const cleanup: Array<() => void> = [];
    let disposed = false;
    function add(off: () => void) {
        if (disposed) off();
        else cleanup.push(off);
    }
    function dispose() {
        if (disposed) return;
        disposed = true;
        win.removeEventListener('pagehide', onHide);
        for (const off of cleanup.splice(0).reverse()) {
            try { off(); } catch (e) { console.warn('窗口清理失败', e); }
        }
    }
    function onHide(event: PageTransitionEvent) {
        if (!event.persisted) dispose();
    }
    win.addEventListener('pagehide', onHide);
    // 仍由原桥判断 sender、workspace 与广播，作用域仅负责持有自己的解绑函数。
    const appEvents = {
        onApp: (name: string, cb: Handler) => add(bridge.onApp(name, cb)),
        onWindow: (name: string, cb: Handler) => add(bridge.onWindow(name, cb)),
        onWindowOrBroadcast: (name: string, cb: Handler) => add(bridge.onWindowOrBroadcast(name, cb)),
        onWorkspace: (name: string, root: () => string, cb: Handler) => add(bridge.onWorkspace(name, root, cb)),
    };
    return {appEvents, add, dispose};
}

type Handler = (payload: any) => unknown;
export type WindowLifetime = ReturnType<typeof createWindowLifetime>;
export type WindowEvents = WindowLifetime['appEvents'];
