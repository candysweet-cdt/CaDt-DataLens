// 独立调试台只创建远程日志读者，复用旧分派的菜单、导出和窗口级关闭。
// 首窗启动同样持有自己的退出回执和轮询生命周期。
import {launchReadOnlyWindow} from './read-only.ts';
import '../../../styles/windows/debug-console.css';
// 公共组件：操作菜单（.ctx-menu / .menu-item）。
import '../../../styles/components/overlays.css';
import {openActionMenu, type ActionMenuItem} from '../../../core/ui/public.ts';
import {createDebugConsole} from '../../../terminal/debugconsole.ts';
import {createDetachedConsoleMode} from '../dev-window-modes.ts';

launchReadOnlyWindow('调试控制台', ({backend, lifetime}) => {
    let menu: ReturnType<typeof openActionMenu> | undefined;
    function createContextMenu() {
        return {open(items: ActionMenuItem[], x: number, y: number, opts?: {variant?: 'compact' | 'command'}) {
            menu?.close();
            const className = opts?.variant === 'compact' ? 'ctx-menu ctx-command ctx-compact'
                : opts?.variant === 'command' ? 'ctx-menu ctx-command' : 'ctx-menu';
            menu = openActionMenu(document.body, {x, y}, items, {
                className, itemClass: 'menu-item', separatorClass: 'menu-sep',
                onClose: () => { menu = undefined; },
            });
        }};
    }
    lifetime.add(() => menu?.close());
    const mode = createDetachedConsoleMode({backend, createContextMenu, createDebugConsole});
    const consoleView = mode.startConsoleWindowMode();
    lifetime.add(consoleView.dispose);
});
