// Only the existing PTY moves here. Storage and the PTY itself stay in the Go process.
import {launchReadOnlyWindow} from './read-only.ts';
import {copyTextToClipboard} from '../../../core/clipboard.ts';
import {createButton, createModal, openActionMenu, type ActionMenuItem} from '../../../core/ui/public.ts';
import {buildAuxWindowHead} from '../aux-window-head.ts';
import {closeReasonsText} from '../window-close.ts';
import {createTerminalSessions} from '../../../terminal/terminal-sessions.ts';
import {termTheme, TERM_SHELL_LABELS} from '../../../terminal/session/terminal-appearance.ts';
import '../../../styles/windows/terminal-window.css';
// 公共组件：确认框外壳（.modal-mask / .dialog）与操作菜单（.ctx-menu）。
import '../../../styles/components/dialogs.css';
import '../../../styles/components/overlays.css';

async function loadVendor(path: '/vendor/xterm/xterm.js' | '/vendor/xterm/addon-fit.js') {
    await new Promise<void>((accept, reject) => {
        const script = document.createElement('script');
        script.onload = () => accept();
        script.onerror = () => reject(Error('加载终端组件失败：' + path));
        script.src = path;
        document.head.appendChild(script);
    });
}

launchReadOnlyWindow('终端', async ({backend, rt, lifetime}, closeWindow) => {
    const shell = document.querySelector<HTMLElement>('#term-shell')!;
    const startup = document.querySelector<HTMLElement>('#view-start')!;
    let menu: ReturnType<typeof openActionMenu> | undefined;
    let dismissConfirmation: (() => void) | undefined;
    function confirmAction(label: string, message: string, action: () => Promise<void>) {
        if (dismissConfirmation) return;
        menu?.close();
        const detail = document.createElement('p');
        detail.textContent = message;
        const dismiss = () => {
            if (dismissConfirmation !== dismiss) return;
            dismissConfirmation = undefined;
            shell.inert = startup.inert = false;
            modal.close();
        };
        const cancel = createButton({label: '取消', onClick: dismiss});
        const proceed = createButton({label, variant: 'danger', onClick: () => {
            dismiss();
            void action().catch(e => notice(String(e)));
        }});
        const modal = createModal({
            id: 'terminal-confirmation', mask: 'auto', onClose: dismiss,
            initialFocus: cancel, restoreFocus: true,
        });
        modal.open({title: label, body: detail, footer: [cancel, proceed], showClose: false});
        dismissConfirmation = dismiss;
        shell.inert = startup.inert = true;
    }
    lifetime.add(() => dismissConfirmation?.());

    const notice = (message: string) => {
        const el = document.querySelector<HTMLElement>('#term-notice')!;
        el.hidden = false; el.textContent = message;
    };
    lifetime.appEvents.onWindow('confirm-close', r => confirmAction('关闭',
        closeReasonsText(r || {}, '关闭') || '确定关闭窗口？', () => backend.ForceClose()));
    lifetime.appEvents.onWindow('app-quit-request', r => confirmAction('退出应用',
        closeReasonsText(r || {}, '退出') || '确定退出应用？', () => backend.ForceQuitAll()));
    await loadVendor('/vendor/xterm/xterm.js');
    await loadVendor('/vendor/xterm/addon-fit.js');
    const id = await backend.GetStartupTermID();
    if (!id) throw Error('没有可接管的终端。关闭本窗后可在原窗口重试。');
    const terminalUI = {open:true, activeId:'', order:[] as string[], sessions:new Map()};
    const sessions = createTerminalSessions({terminalUI, detached:true, backend, rt, els:{}, settings:{},
        TERM_SHELL_LABELS, termTheme, toggleTerminalPanel: open => { if (open === false) closeWindow(); },
        flash: notice, copyText: text => {
            void copyTextToClipboard(text, {goCopy: value => backend.CopyText(value)})
                .then(ok => { if (!ok) notice('复制失败，请重试。'); });
        },
        ctxMenu: {open(items, x, y, opts) {
            menu?.close();
            const variant = (opts as {variant?: string} | undefined)?.variant;
            const className = variant === 'compact' ? 'ctx-menu ctx-command ctx-compact'
                : variant === 'command' ? 'ctx-menu ctx-command' : 'ctx-menu';
            menu = openActionMenu(document.body, {x, y}, items as ActionMenuItem[], {
                className, itemClass:'menu-item', separatorClass:'menu-sep', onClose: () => {menu = undefined;},
            });
        }},
    });
    lifetime.add(() => { sessions.disposeDetached(); menu?.close(); });
    lifetime.appEvents.onWindowOrBroadcast('term-out', e => { if (e?.id === id) sessions.writeTermOut(e); });
    lifetime.appEvents.onWindowOrBroadcast('term-exit', e => { if (e?.id === id) sessions.noteTermExit(id, Number(e.code), Number(e.end), e.tailIncomplete === true); });
    shell.hidden = false;
    const session = await sessions.attachResumedTermSession(id, '');
    const shellName = sessions.termShellLabel(session.shell);
    const cwd = String(session.cwd || '');
    const cwdBase = cwd.split(/[\\/]/).filter(Boolean).at(-1) || '';
    shell.prepend(buildAuxWindowHead({title:'终端', pill:[cwdBase,shellName].filter(Boolean).join(' · '), pillTitle:cwd, actions:[
        {icon:'new-window',tip:'收回主窗口',onClick:closeWindow},
        {icon:'close',tip:'结束终端会话',onClick:() => confirmAction('结束会话','结束此会话会终止其进程。仅收回窗口请选「收回主窗口」。', () => sessions.closeTermSession(id))},
    ]}));
    const change = new MutationObserver(() => sessions.syncTerminalTheme());
    change.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme','data-code-style']});
    lifetime.add(() => change.disconnect());
    const handleTerminalKey = (e: KeyboardEvent) => {
        if (!e.defaultPrevented && !e.isComposing && !e.repeat && e.key === 'Escape' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && !dismissConfirmation) {
            e.preventDefault(); e.stopPropagation(); closeWindow();
        }
    };
    shell.addEventListener('keydown', handleTerminalKey, true);
    lifetime.add(() => shell.removeEventListener('keydown', handleTerminalKey, true));
    let pendingFrame = 0;
    const resize = new ResizeObserver(() => {
        if (pendingFrame) return;
        pendingFrame = requestAnimationFrame(() => { pendingFrame = 0; sessions.fitActiveTerm(); });
    });
    resize.observe(document.querySelector('#term-body')!);
    lifetime.add(() => { resize.disconnect(); cancelAnimationFrame(pendingFrame); });
    await rt.WindowSetTitle('终端 · ' + (cwdBase || '无工作区') + ' · ' + shellName);
    sessions.fitActiveTerm(); session.term.focus();
});
