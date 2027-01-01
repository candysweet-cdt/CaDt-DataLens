// shell/dev-window-modes.ts：独立调试控制台 / 终端窗口的启动编排（main.js 拆分 MB5）。
// 两类独立窗口跳过正常启动流程、全屏渲染单一视图；宿主能力经 deps 注入。
type AnyFn = (...args: any[]) => any;
type DevWindowModesDeps = {
  backend: any;
  createContextMenu: AnyFn;
  createDebugConsole: AnyFn;
  applySettings: AnyFn;
  iconSvg: AnyFn;
  terminalMod: any;
  toggleTerminalPanel: AnyFn;
};

type DetachedConsoleDeps = Pick<DevWindowModesDeps, 'backend' | 'createContextMenu' | 'createDebugConsole'>;

export function createDetachedConsoleMode(deps: DetachedConsoleDeps) {
function notifyConsoleWindow(message: string) {
    try {
        const base = '调试控制台 · CaDt-DataLens';
        document.title = message + ' · ' + base;
        setTimeout(() => { document.title = base; }, 2500);
    } catch (e) {}
}

function startConsoleWindowMode() {
    window.__consoleWindowMode = true;
    document.documentElement.classList.remove('app-booting');
    document.body.classList.add('console-only');
    document.title = '调试控制台 · CaDt-DataLens';
    // 独立控制台窗口没有编辑器初始化，全局 ctxMenu 不会创建：给调试台自建一个菜单实例
    const consoleMenu = deps.createContextMenu();
    const dc = deps.createDebugConsole({
        detached: true,
        showContextMenu: (...args: Parameters<typeof consoleMenu.open>) => consoleMenu.open(...args),
        remote: (offset: any) => deps.backend.DebugConsoleRead(offset),
        onExport: async (name: string, text: string) => {
            try {
                if (!deps.backend.ExportDebugConsoleLog) return;
                const path = await deps.backend.ExportDebugConsoleLog(name, text);
                if (path) notifyConsoleWindow('日志已导出');
            } catch (e) {
                notifyConsoleWindow('导出失败');
            }
        },
        onClose: async () => {
            try {
                // ForceClose 按调用窗口归属关闭，不能在独立控制台退出整个进程。
                if (deps.backend.ForceClose) await deps.backend.ForceClose();
                else await window.runtime?.WindowClose?.();
            } catch (e) {
                notifyConsoleWindow('关闭失败，请按 Alt+F4 关闭');
            }
        },
    });
    window.__debugConsole = dc;
    dc.open();
    return dc;
}
  return {notifyConsoleWindow, startConsoleWindowMode};
}

export function createDevWindowModes(deps: DevWindowModesDeps) {
  const {notifyConsoleWindow, startConsoleWindowMode} = createDetachedConsoleMode(deps);

async function startTerminalWindowMode() {
    window.__terminalWindowMode = true;
    document.documentElement.classList.remove('app-booting');
    document.body.classList.add('terminal-only');
    try { deps.applySettings(); } catch (e) {}
    let termId = '';
    try {
        termId = String((deps.backend.GetStartupTermID && await deps.backend.GetStartupTermID()) || '');
    } catch (e) {}
    if (!termId) {
        try { if (window.runtime && window.runtime.WindowClose) window.runtime.WindowClose(); } catch (e) {}
        return;
    }
    let shell = '';
    let cwdBase = '';
    try {
        const infos = deps.backend.TermList ? await deps.backend.TermList() : [];
        const info = infos.find((x: any) => x && x.id === termId);
        if (info) {
            shell = info.shell || '';
            cwdBase = String(info.cwd || '');
            {
                const cutAt = Math.max(cwdBase.lastIndexOf('\\'), cwdBase.lastIndexOf('/'));
                cwdBase = cwdBase.slice(cutAt + 1);
            }
        }
    } catch (e) {}
    const s = await deps.terminalMod.attachResumedTermSession(termId, shell);
    deps.toggleTerminalPanel(true);

    // 窗口头：标题（终端 + 工作区 + Shell 胶囊）+ 收回主窗口（关窗交还会话）+
    // 关闭会话（TermClose 后关窗）。无边框窗口，头部即拖动区（body.terminal-only CSS）。
    const panel = document.getElementById('terminal-panel');
    const head = document.createElement('div');
    head.id = 'term-window-head';
    const title = document.createElement('span');
    title.className = 'term-window-title';
    title.textContent = '终端';
    const actions = document.createElement('div');
    actions.className = 'term-window-actions';
    const redock = document.createElement('button');
    redock.type = 'button';
    redock.className = 'term-btn';
    redock.dataset.tip = '收回主窗口';
    redock.setAttribute('aria-label', '收回主窗口');
    redock.innerHTML = deps.iconSvg('new-window', 12);
    redock.addEventListener('click', () => {
        try { if (window.runtime && window.runtime.WindowClose) window.runtime.WindowClose(); } catch (e) {}
    });
    const closeBtn = document.createElement('button');
    closeBtn.type = 'button';
    closeBtn.className = 'term-btn';
    closeBtn.dataset.tip = '关闭会话';
    closeBtn.setAttribute('aria-label', '关闭会话');
    closeBtn.innerHTML = deps.iconSvg('close', 12);
    closeBtn.addEventListener('click', async () => {
        try { if (deps.backend.TermClose) await deps.backend.TermClose(termId); } catch (e) {}
        try { if (window.runtime && window.runtime.WindowClose) window.runtime.WindowClose(); } catch (e) {}
    });
    const shellPill = document.createElement('span');
    shellPill.className = 'term-window-pill';
    shellPill.textContent = deps.terminalMod.termShellLabel(shell);
    const cwdPill = document.createElement('span');
    cwdPill.className = 'term-window-pill';
    cwdPill.dataset.tip = '会话启动目录';
    cwdPill.textContent = cwdBase;
    const spacer = document.createElement('span');
    spacer.style.flex = '1';
    actions.append(redock, closeBtn);
    head.append(title);
    if (cwdBase) head.append(cwdPill);
    head.append(shellPill, spacer, actions);
    if (panel) panel.insertBefore(head, panel.firstChild);
    // OS 窗口标题（任务栏/Alt+Tab 可见）：终端 · 工作区 · Shell
    try {
        if (window.runtime && window.runtime.WindowSetTitle) {
            window.runtime.WindowSetTitle('终端 · ' + (cwdBase || '无工作区') + ' · ' + deps.terminalMod.termShellLabel(shell));
        }
    } catch (e) {}
    if (s) {
        try { s.term.focus(); } catch (e) {}
    }
}
  return {notifyConsoleWindow, startConsoleWindowMode, startTerminalWindowMode};
}
