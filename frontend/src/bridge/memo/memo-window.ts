// 可写便签组合根。默认原生 ModeMemo 仍走旧入口；只有显式路由开关的隔离候选
// 才装配 /memo.html。本入口持有自己的真实便签 store、租约与关闭预检协议。
import '../../styles/tokens.css';
import '../../styles/base.css';
// 公共组件：便签窗用 createButton / createInput / createTextarea / createModal /
// openActionMenu，与主窗口共用同一份底子。此前只引 overlay.css，组件底子留在
// app.css / settings.css 里没进来，按钮与输入框退回了浏览器原生外观。
import '../../styles/components/buttons.css';
import '../../styles/components/inputs.css';
import '../../styles/components/dialogs.css';
import '../../styles/components/overlays.css';
import '../../styles/windows/aux-window.css';
import '../../styles/windows/memo-view.css';
import '../../styles/windows/memo.css';
import {createBridgeMemoView} from './bridge-memo-view.ts';
import {memoWorkspaceChange} from './memo-workspace-watch-event.ts';
import {buildAuxWindowHead} from '../../core/window/aux-window-head.ts';
import {startWindowHost} from '../../settings/runtime/window-kit.ts';
import {installWindowShutdown} from '../../core/window/window-shutdown.ts';
import {createButton, createModal, openActionMenu, type ActionMenuItem} from '../../core/ui/public.ts';
import {copyTextToClipboard} from '../../core/clipboard.ts';
import {createMarkdownRenderer} from '../../core/render/markdown.ts';
import {normalizeTermText} from '../../core/text/terminal-text.ts';
import {prepareImagePayload} from '../../core/image/encode.ts';

function confirmAction(message: string, action: () => void, label = '确定', title = '确认') {
    const p = document.createElement('p');
    p.textContent = message;
    const modal = createModal({id: 'memo-window-confirm', mask: 'auto', initialFocus: '.memo-confirm-cancel', restoreFocus: true});
    const cancel = createButton({label: '取消', className: 'memo-confirm-cancel', onClick: () => modal.close()});
    const accept = createButton({label, onClick: () => { modal.close(); action(); }});
    modal.open({title, body: p, footer: [cancel, accept]});
}

async function boot() {
    const start = document.querySelector<HTMLElement>('#view-start')!;
    const {backend, rt, lifetime, settings, windowName, bridge} = await startWindowHost(runtime => {
        const close = createButton({label: '关闭', onClick: () => { void runtime.WindowClose(); }});
        start.append(close);
    }, false, () => import('../../dev/mock-backend.ts'));
    let port: ReturnType<typeof createBridgeMemoView>['memoApi'] | null = null;
    let canCloseEmpty = true; // parsing failed before a write-capable view exists
    const notice = document.createElement('div');
    notice.className = 'memo-window-notice';
    notice.setAttribute('role', 'status');
    notice.hidden = true;
    document.body.append(notice);
    let timer = 0;
    const flash = (text: string, error = false) => {
        notice.textContent = text;
        notice.hidden = false;
        notice.classList.toggle('error', error);
        clearTimeout(timer);
        if (!error) timer = window.setTimeout(() => { notice.hidden = true; }, 2800);
    };
    lifetime.add(() => clearTimeout(timer));
    installWindowShutdown({
        lifetime, backend, clock: window, flushCsvCellEditor: () => {}, panel: () => null,
        flushMemo: async () => {
            if (!port) { if (!canCloseEmpty) throw Error('便签视图尚未完成装配'); return; }
            await port.prepareClose('quit');
            await port.finishClose();
        },
        memoReview: {
            port: async () => {
                if (!port && !canCloseEmpty) throw Error('便签视图尚未完成装配');
                return port;
            },
            vote: (id, status) => backend.MemoCloseVote(id, status),
            notify: (text, discard) => discard ? confirmAction(text, discard, '舍弃未保存便签并关闭', '便签未保存') : flash(text, true),
        },
    });

    const info = await backend.GetStartupMemo();
    if (!info || !['global', 'workspace'].includes(info.scope) ||
        (info.scope === 'workspace' && !info.workspace)) throw Error('便签作用域不可用');
    const workspace = String(info.workspace || '');
    const scope = info.scope;
    const renderer = createMarkdownRenderer();
    const head = buildAuxWindowHead({
        title: '便签', pill: scope === 'global' ? '全局' : workspace.split(/[\\/]/).at(-1) || '工作区',
        pillTitle: scope === 'global' ? '全局便签' : workspace,
        actions: [{icon: 'close', tip: '关闭', onClick: () => { void rt.WindowClose(); }}],
    });
    const host = document.createElement('main');
    host.className = 'aux-window-body';
    host.dataset.memoWatch = workspace ? 'pending' : 'not-needed';
    document.body.insertBefore(head, notice);
    document.body.insertBefore(host, notice);
    let menu: ReturnType<typeof openActionMenu> | undefined;
    lifetime.add(() => menu?.close());
    const ctxMenu = {open(items: ActionMenuItem[], x: number, y: number) {
        menu?.close();
        menu = openActionMenu(document.body, {x, y}, items, {
            className: 'ctx-menu', itemClass: 'menu-item', separatorClass: 'menu-sep', onClose: () => { menu = undefined; },
        });
    }};
    const view = createBridgeMemoView({
        standaloneMemo: true, backend, rt, settings, flash, docs: [],
        els: {editor: host, tabsHost: host}, ctxMenu,
        workspaceFolder: workspace, initialScope: () => scope,
        renderMarkdownHtml: renderer.renderMarkdownHtml,
        copyText: (text: string) => copyTextToClipboard(text, {goCopy: text => backend.CopyText(text)}),
        openConfirmDialog: confirmAction, prepareImagePayload, normalizeTermText,
        // Choose and run any converter in the matching editor. This window
        // exposes neither plugin execution nor a converter context.
        openCompatibleExport: () => backend.PopOutMemo('plugin-export', ''),
        strictTermOwnership: {windowName, appEvents: bridge},
    });
    port = view.memoApi;
    canCloseEmpty = false;
    view.createMemoView({memo: true});
    lifetime.appEvents.onApp('resource-changed', payload => view.memoOnResourceEvent(payload));
    // 只有本实际窗口、其本次成功注册代号，才能触发固定工作区的重读。
    // 宿主只发变化标志；窗口名与代号不作为其它命令或文件权限。
    let watchEpoch = '';
    let watchPending: Promise<void> | null = null;
    let disposed = false;
    function refreshWorkspace(doc: boolean, images: boolean) {
        view.memoOnWorkspaceEvent({paths: [
            ...(doc ? ['/.cadt/memo/memo.json'] : []),
            ...(images ? ['/.cadt/memo/img'] : []),
        ]});
    }
    const watchWorkspace = () => {
        if (!workspace || disposed || watchEpoch || watchPending) return watchPending;
        watchPending = backend.MemoWatch('workspace', workspace).then(epoch => {
            if (disposed || !/^[1-9][0-9]*$/.test(epoch)) return;
            watchEpoch = epoch;
            host.dataset.memoWatch = 'active';
            head.removeAttribute('title');
            refreshWorkspace(true, true); // close the load-to-Windows-ready event gap
        }).catch(() => {
            if (disposed) return;
            host.dataset.memoWatch = 'unavailable';
            head.title = '便签目录自动刷新未启动，重新聚焦时重试';
            // First use may not yet have a memo directory; re-attempt on focus,
            // never poll or watch the whole workspace as a fallback.
        }).finally(() => { watchPending = null; });
        return watchPending;
    };
    lifetime.appEvents.onWindow('memo-workspace-changed', data => {
        const change = disposed ? null : memoWorkspaceChange(data, windowName, watchEpoch);
        if (change) refreshWorkspace(change.document, change.images);
    });
    void watchWorkspace();
    const focus = () => { view.memoOnWindowFocus(); void watchWorkspace(); };
    lifetime.add(() => { disposed = true; watchEpoch = ''; });
    window.addEventListener('focus', focus);
    lifetime.add(() => window.removeEventListener('focus', focus));
    lifetime.add(() => {
        void view.memoApi.finishClose().catch(error => console.warn('卸载时便签运行仍未确认停止', error));
    });
    start.remove();
}

void boot().catch(error => {
    const status = document.querySelector('#view-start p');
    if (status) status.textContent = '便签启动失败，可重试或关闭。' + String(error);
    console.warn('便签启动失败', error);
});
