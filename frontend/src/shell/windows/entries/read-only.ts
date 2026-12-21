// 只读独立入口的公共启动与失败界面。载荷、视图和事件由各入口装配。
// 仅销毁启动提示，保留套件附加在 body 上的提示层和菜单。
import '../../../styles/base.css';
import '../../../styles/tokens.css';
// 公共组件：失败页的「关闭」钮由 core/ui 的 createButton 造出，走同一份按钮底子。
import '../../../styles/components/buttons.css';
import '../../../styles/windows/aux-window.css';
import '../../../styles/windows/read-only.css';
import {createButton} from '../../../core/ui/public.ts';
import {startReadOnlyWindow} from '../window-kit.ts';

type Host = Awaited<ReturnType<typeof startReadOnlyWindow>>;
type Mount = (host: Host, close: () => void) => void | Promise<void>;

export function launchReadOnlyWindow(label: string, mount: Mount) {
    const start = document.querySelector<HTMLElement>('#view-start')!;
    function fail(error: unknown) {
        start.querySelector('p')!.textContent = label + '启动失败，按 Alt+F4 可关闭。' +
            (error instanceof Error ? error.message : String(error));
        document.body.replaceChildren(start);
    }
    async function boot() {
        const host = await startReadOnlyWindow(runtime => {
            start.appendChild(createButton({label: '关闭', onClick: () => void requestClose(runtime)}));
        });
        await mount(host, () => void requestClose(host.rt));
        start.remove();
    }
    async function requestClose(runtime: Host['rt']) {
        try { await runtime.WindowClose(); }
        catch (error) { fail(error); }
    }
    void boot().catch(fail);
}
