// terminal-ui.js：从 main.js 拆出的域模块（factory + 显式依赖注入）。
// 内置终端 / 侧栏与底部面板 / git 面板；运行接线与会话管理已拆到同目录兄弟模块。
//
// 依赖一律经 deps 延迟求值（调用方传 getter），不在创建期解构：
// 这样既不依赖 main.js 的声明顺序，也不会把 let 状态拍成快照。
import {iconSvg} from '../core/icons.ts';
import {createFileIcon} from '../core/fileicons.ts';
import {createCheckbox, createIconButton} from '../core/ui/public.ts';
import {createRunUI} from './run-ui.ts';
import {createTerminalSessions} from './terminal-sessions.ts';
import {createGitGraph} from '../git-graph/git-graph.ts';
import {buildGitPanelRows, gitListWindow, splitGitChanges} from './git/git-list-model.ts';
import type {GitPanelRow} from './git/git-list-model.ts';

// ===== 终端 UI 入口 =====
type TerminalUIDeps = {
    // 宿主实际传入、接口原先漏声明（按调用点对账补齐）
    selectLineInDoc?: any;
    textArea?: any;
    toolEnvFor?: any;
    saveDoc?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    rt?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    openVirtualDoc?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    openNameDialog?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    openDialogEl?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    openBrowserTab?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    openAIPanelWithDraft?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    findDocByPath?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    elsDialogs?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    effectiveToolEnv?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    editor?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    dirty?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    currentMode?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    closeTopDialog?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    activityLog?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    nextCmdSeq?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    samePathValue?: any; // 宿主实际传入，接口原先漏声明（2026-12 补）
    applySettings: () => void;
    backend: { [key: string]: (...args: any[]) => Promise<any> };
    copyText: (text: string, label?: string) => void;
    ctxMenu: { open: (items: unknown[], x: number, y: number, opts?: unknown) => void };
    els: Record<string, any>;
    file: Record<string, any>;
    flash: (msg: string, error?: boolean) => void;
    gitGroupCollapsed: Record<string, any>;
    gitRollbackPaths: (...args: any[]) => void;
    gitStateCache: Record<string, any>;
    gitUncheckedFiles: Record<string, any>;
    openConfirmDialog: (msg: string, action: () => void, okLabel?: string, title?: string, variant?: string) => void;
    // 调用点传入、本模块当前未读取（透传键）：漏声明会让调用方转 .ts 后报 TS2353
    openDocDirtyByPath?: any;
    openPathsHere: (...args: any[]) => void;
    refreshGitStatus: () => Promise<unknown>;
    renderAppPagesNav: () => void;
    renderDatabaseNav: () => void;
    renderMavenTree: () => void;
    setDragCursor: (...args: any[]) => void;
    settings: Record<string, any>;
    showGitDiff: (...args: any[]) => void;
    showGitFileHistory: (...args: any[]) => void;
    showGitRecentLog: (...args: any[]) => void;
    structurePanel: Record<string, any>;
    // 调用点传入、本模块当前未读取（透传键）：漏声明会让调用方转 .ts 后报 TS2353
    touchRunProfileRecency?: any;
    workspaceFolder: string;
};
export function createTerminalUI(deps: TerminalUIDeps) {

const terminalUI = {open: false, sessions: new Map(), order: [], activeId: null};
const TERM_SHELL_LABELS = {pwsh: 'PowerShell 7', powershell: 'Windows PowerShell', cmd: 'Command Prompt', gitbash: 'Git Bash'};
const cmdOutHandlers = new Map();
const cmdExitHandlers = new Map();
let cmdSeq = 0;
// Git 提交面板当前选中的行（JetBrains 式：单击选中、双击开 diff、右键菜单）；
// 轮询重渲染后据此恢复选中态。
let gitSelectedPath = '';

// 运行接线与会话管理经 Object.create 委托原 deps（getter 仍惰性），只补它们需要的宿主能力
const runDeps = Object.create(deps);
runDeps.toggleTerminalPanel = toggleTerminalPanel;
runDeps.toggleDockView = toggleDockView;
const runMod = createRunUI(runDeps);

const sessDeps = Object.create(deps);
sessDeps.terminalUI = terminalUI;
sessDeps.TERM_SHELL_LABELS = TERM_SHELL_LABELS;
sessDeps.termCwd = termCwd;
sessDeps.termTheme = termTheme;
sessDeps.toggleTerminalPanel = toggleTerminalPanel;
sessDeps.runGitCommit = runGitCommit;
const sessMod = createTerminalSessions(sessDeps);

let mockBgSeq = 0; // mock 后台作业编号
let mockSchedSeq = 0; // mock 定时任务编号



// ===== Git 面板操作 =====
// gitRelParentDir 返回 path 相对仓库根的父目录（JetBrains 式灰字，Windows 反斜杠显示）。
function gitRelParentDir(path: any) {
    const root = (deps.gitStateCache.dir || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const p = String(path || '').replace(/\\/g, '/');
    if (!root || !p.toLowerCase().startsWith(root.toLowerCase() + '/')) return '';
    const rel = p.slice(root.length + 1);
    const idx = rel.lastIndexOf('/');
    if (idx <= 0) return '';
    return rel.slice(0, idx).replace(/\//g, '\\');
}

// 选中提交面板的某一行（勾选框独立，点它不会选中整行）。
function selectGitRow(path: any) {
    gitSelectedPath = path || '';
    applyGitSelection();
}

// 把选中态同步到当前 DOM（轮询重渲染后调用以恢复高亮）。
function applyGitSelection() {
    if (!deps.els || !deps.els.gitChanges) return;
    for (const row of deps.els.gitChanges.querySelectorAll('.git-file-row')) {
        row.classList.toggle('selected', row.dataset.path === gitSelectedPath);
    }
}

// 「作为补丁复制到剪贴板」：读该文件 diff 原文进剪贴板。
async function copyGitPatch(path: any) {
    if (!deps.backend.GitDiffFor) {
        deps.flash('当前版本不支持读取差异', true);
        return;
    }
    try {
        const res = await deps.backend.GitDiffFor(deps.gitStateCache.dir, path);
        if (!res || !res.diff) {
            deps.flash('该文件暂无差异');
            return;
        }
        await deps.copyText(res.diff, '补丁');
    } catch (e) {
        deps.flash('复制补丁失败：' + e, true);
    }
}

// 提交面板文件行的右键菜单（对齐 JetBrains 常用项，按项目已有能力裁剪）。
function openGitFileMenu(path: any, state: any, x: any, y: any) {
    if (!deps.ctxMenu) return;
    const isUntracked = state === 'untracked' ||
        (deps.gitStateCache.untrackedSet && deps.gitStateCache.untrackedSet.has(path));
    deps.ctxMenu.open([
        {label: '显示差异', icon: 'diff', action: () => deps.showGitDiff(path)},
        {label: '跳转到源', icon: 'file', action: () => deps.openPathsHere([path])},
        {label: '文件历史', icon: 'history', action: () => deps.showGitFileHistory(path)},
        {sep: true},
        {label: '作为补丁复制到剪贴板', icon: 'copy', action: () => copyGitPatch(path)},
        {sep: true},
        {label: '回滚更改', icon: 'undo', danger: true, action: () => {
            const what = isUntracked ? '该文件未被版本管理，回滚将删除文件：' : '将丢弃该文件的全部未提交修改：';
            deps.openConfirmDialog(what + '\n' + path, () => deps.gitRollbackPaths([path], isUntracked ? [path] : []), '回滚', '回滚更改', 'danger');
        }},
        {sep: true},
        {label: '刷新', icon: 'refresh', action: () => deps.refreshGitStatus()},
    ], x, y);
}

// 回滚全部未提交更改：tracked 丢弃修改，untracked 删除文件。危险二次确认走统一弹窗。
function rollbackAllChanges() {
    const all: any[] = [];
    const untracked: any[] = [];
    for (const [path, state] of deps.gitStateCache.map) {
        all.push(path);
        if (state === 'untracked') untracked.push(path);
    }
    if (!all.length) {
        deps.flash('没有可回滚的更改');
        return;
    }
    deps.openConfirmDialog(
        '将丢弃全部 ' + all.length + ' 个文件的未提交修改（未跟踪文件将被删除）。',
        () => deps.gitRollbackPaths(all, untracked),
        '回滚', '回滚全部更改', 'danger');
}

// 标题栏「...」菜单：把危险的「回滚全部更改」收进来，避免和刷新并排时误触。
// 菜单走全局 ctxMenu 实例，定位在按钮下方（与 db-ui 的锚点菜单同款）。
function openGitMoreMenu(anchor: any) {
    if (!deps.ctxMenu) return;
    const rect = anchor.getBoundingClientRect();
    deps.ctxMenu.open([
        {label: '回滚全部更改', icon: 'undo', danger: true, action: rollbackAllChanges},
    ], rect.left, rect.bottom + 2);
}

// ===== Git 面板渲染（虚拟列表 + 事件委托 + 数据层勾选） =====
// 大量变更时逐文件建 DOM 行会把主线程卡死：扁平行模型见 git-list-model.ts，
// 这里只渲染视口附近的行，勾选 / 折叠状态全部留在数据层，跨刷新保留。

type GitPanelSource = {
    changes: Array<{path: string; state: string}>;
    untracked: string[];
    changesTotal: number;
    untrackedTotal: number;
    truncated: boolean;
};

let gitPanelSource: GitPanelSource | null = null;
let gitPanelRows: GitPanelRow[] = [];
let gitWindowRenderQueued = false;

function rebuildGitRows(): void {
    if (!gitPanelSource) {
        gitPanelRows = [];
        return;
    }
    const unchecked = deps.gitUncheckedFiles as unknown as ReadonlySet<string>;
    gitPanelRows = buildGitPanelRows({
        changes: gitPanelSource.changes,
        untracked: gitPanelSource.untracked,
        changesTotal: gitPanelSource.changesTotal,
        untrackedTotal: gitPanelSource.untrackedTotal,
        truncated: gitPanelSource.truncated,
        collapsed: {
            changes: !!deps.gitGroupCollapsed.changes,
            untracked: !!deps.gitGroupCollapsed.untracked,
        },
        unchecked,
    });
}

function createGitRowElement(row: GitPanelRow): HTMLElement {
    if (row.kind === 'group') {
        const head = document.createElement('div');
        head.className = 'git-group';
        head.dataset.group = row.key;
        // 箭头方向自明，去掉工厂默认的 data-tip；展开态与可访问名走原生属性
        const chev = createIconButton({
            icon: row.collapsed ? 'chevron-right' : 'chevron-down',
            accessibleName: row.title + '（展开或收起）',
            iconSize: 12,
            className: 'git-chev',
        });
        delete chev.dataset.tip;
        chev.setAttribute('aria-expanded', String(!row.collapsed));
        const gcb = createCheckbox({className: 'git-group-cb', checked: row.allChecked}).control as HTMLInputElement;
        gcb.indeterminate = row.someChecked;
        const label = document.createElement('span');
        label.className = 'git-group-label';
        label.textContent = row.title;
        head.append(chev, gcb, label);
        return head;
    }
    if (row.kind === 'notice') {
        const note = document.createElement('div');
        note.className = 'git-truncate-note';
        note.textContent = row.text;
        return note;
    }
    if (row.kind === 'gap') {
        // 组头前的留白：高度由 CSS 固定，必须与 git-list-model.ts 的 GIT_GROUP_GAP_HEIGHT 一致
        const gap = document.createElement('div');
        gap.className = 'git-gap';
        return gap;
    }
    const rowEl = document.createElement('div');
    rowEl.className = 'git-file-row' + (row.path === gitSelectedPath ? ' selected' : '');
    rowEl.dataset.path = row.path;
    rowEl.dataset.state = row.state;
    const cb = createCheckbox({checked: row.checked}).control as HTMLInputElement;
    cb.dataset.path = row.path;
    const fileName = row.path.replace(/^.*[\\/]/, '');
    const icon = createFileIcon(fileName, 'git-ficon');
    const name = document.createElement('span');
    name.className = 'git-fname git-st-' + (row.state || 'modified');
    name.textContent = fileName;
    rowEl.append(cb, icon, name);
    // JetBrains 式：文件名后跟一行淡灰小字 = 相对仓库根的父目录
    const relParent = gitRelParentDir(row.path);
    if (relParent) {
        const dirSpan = document.createElement('span');
        dirSpan.className = 'git-fpath';
        dirSpan.textContent = relParent;
        rowEl.append(dirSpan);
    }
    rowEl.dataset.tip = row.path;
    return rowEl;
}

// 只重建视口附近的行：上下用占位块撑出完整滚动高度，滚动条长度与真实列表一致。
function renderGitWindow(): void {
    const host = deps.els.gitChanges as HTMLElement | null | undefined;
    if (!host || !gitPanelRows.length) return;
    const scrollTop = host.scrollTop || 0;
    const viewportHeight = host.clientHeight || 480;
    const win = gitListWindow(scrollTop, viewportHeight, gitPanelRows);
    const frag = document.createDocumentFragment();
    if (win.topPad > 0) {
        const pad = document.createElement('div');
        pad.className = 'git-vspacer';
        pad.style.height = win.topPad + 'px';
        frag.appendChild(pad);
    }
    for (let i = win.start; i < win.end; i++) frag.appendChild(createGitRowElement(gitPanelRows[i]));
    if (win.bottomPad > 0) {
        const pad = document.createElement('div');
        pad.className = 'git-vspacer';
        pad.style.height = win.bottomPad + 'px';
        frag.appendChild(pad);
    }
    host.textContent = '';
    host.appendChild(frag);
    if (host.scrollTop !== scrollTop) host.scrollTop = scrollTop;
}

function queueGitWindowRender(): void {
    if (gitWindowRenderQueued) return;
    gitWindowRenderQueued = true;
    const run = (): void => {
        gitWindowRenderQueued = false;
        if (deps.els.gitChanges && gitPanelRows.length) renderGitWindow();
    };
    const raf = (globalThis as {requestAnimationFrame?: (cb: () => void) => number}).requestAnimationFrame;
    if (typeof raf === 'function') raf(run);
    else setTimeout(run, 16);
}

function gitRowElement(target: EventTarget | null, selector: string): HTMLElement | null {
    const el = target as HTMLElement | null;
    if (!el || typeof el.closest !== 'function') return null;
    return el.closest(selector) as HTMLElement | null;
}

function onGitListClick(e: MouseEvent): void {
    const chev = gitRowElement(e.target, '.git-chev');
    if (chev) {
        const group = chev.closest('.git-group') as HTMLElement | null;
        const key = group && group.dataset.group;
        if (key === 'changes' || key === 'untracked') {
            deps.gitGroupCollapsed[key] = !deps.gitGroupCollapsed[key];
            rebuildGitRows();
            renderGitWindow();
        }
        return;
    }
    const target = e.target as HTMLElement | null;
    if (target && typeof target.matches === 'function' && target.matches('input[type="checkbox"]')) return;
    const fileRow = gitRowElement(e.target, '.git-file-row');
    if (fileRow && fileRow.dataset.path) selectGitRow(fileRow.dataset.path);
}

function onGitListDblClick(e: MouseEvent): void {
    const target = e.target as HTMLElement | null;
    if (target && typeof target.matches === 'function' && target.matches('input[type="checkbox"], .git-chev, .git-group-cb')) return;
    if (gitRowElement(e.target, '.git-group')) return;
    const fileRow = gitRowElement(e.target, '.git-file-row');
    if (fileRow && fileRow.dataset.path) deps.showGitDiff(fileRow.dataset.path);
}

function onGitListContextMenu(e: MouseEvent): void {
    const fileRow = gitRowElement(e.target, '.git-file-row');
    if (!fileRow || !fileRow.dataset.path) return;
    e.preventDefault();
    e.stopPropagation();
    const path = fileRow.dataset.path;
    selectGitRow(path);
    openGitFileMenu(path, fileRow.dataset.state || '', e.clientX, e.clientY);
}

// 勾选状态只改数据层与组头态，不重建文件行（避免滚动位置跳动）。
function refreshGitGroupStates(): void {
    if (!gitPanelSource || !deps.els.gitChanges) return;
    rebuildGitRows();
    const host = deps.els.gitChanges as HTMLElement;
    const heads = host.querySelectorAll('.git-group') as NodeListOf<HTMLElement>;
    for (const head of heads) {
        const key = head.dataset.group;
        const row = gitPanelRows.find((r) => r.kind === 'group' && r.key === key);
        if (!row || row.kind !== 'group') continue;
        const gcb = head.querySelector('.git-group-cb') as HTMLInputElement | null;
        if (gcb) {
            gcb.checked = row.allChecked;
            gcb.indeterminate = row.someChecked;
        }
    }
}

function onGitListChange(e: Event): void {
    const el = e.target as HTMLInputElement | null;
    if (!el || typeof el.matches !== 'function') return;
    if (el.matches('.git-group-cb')) {
        const head = gitRowElement(el, '.git-group');
        const key = head && head.dataset.group;
        if ((key === 'changes' || key === 'untracked') && gitPanelSource) {
            const paths = key === 'changes'
                ? gitPanelSource.changes.map((c) => c.path)
                : gitPanelSource.untracked;
            for (const p of paths) {
                if (el.checked) deps.gitUncheckedFiles.delete(p);
                else deps.gitUncheckedFiles.add(p);
            }
            refreshGitGroupStates();
        }
        return;
    }
    if (el.matches('.git-file-row input[type="checkbox"]')) {
        const path = el.dataset.path;
        if (!path) return;
        if (el.checked) deps.gitUncheckedFiles.delete(path);
        else deps.gitUncheckedFiles.add(path);
        refreshGitGroupStates();
    }
}

function renderGitPanel() {
    if (!deps.els.gitChanges) return;
    const host = deps.els.gitChanges as HTMLElement;
    const available = deps.gitStateCache.available && deps.gitStateCache.dir;
    deps.els.gitBranch.textContent = deps.gitStateCache.branch ? '分支：' + deps.gitStateCache.branch : '';
    if (!available) {
        deps.els.gitHint.textContent = deps.gitStateCache.reason || '当前目录不在 git 仓库内';
        host.textContent = '';
        gitPanelSource = null;
        gitPanelRows = [];
        deps.els.gitCommitBtn.disabled = true;
        deps.els.gitCommitPushBtn.disabled = true;
        return;
    }
    // 状态没取到时界面保留着上一份结果（见 bridge-git.ts 的 stale）：说明白，别让它看着像现状
    const stale = !!deps.gitStateCache.stale;
    deps.els.gitHint.textContent = stale ? '状态暂时取不到，显示的是上一次的结果' : '';
    deps.els.gitCommitBtn.disabled = false;
    deps.els.gitCommitPushBtn.disabled = false;
    const split = splitGitChanges(deps.gitStateCache.map as Map<string, string>);
    gitPanelSource = {
        changes: split.changes,
        untracked: split.untracked,
        changesTotal: typeof deps.gitStateCache.changesTotal === 'number' ? deps.gitStateCache.changesTotal : split.changes.length,
        untrackedTotal: typeof deps.gitStateCache.untrackedTotal === 'number' ? deps.gitStateCache.untrackedTotal : split.untracked.length,
        truncated: !!deps.gitStateCache.truncated,
    };
    rebuildGitRows();
    if (!split.changes.length && !split.untracked.length) {
        host.textContent = '';
        const empty = document.createElement('div');
        empty.className = 'git-empty';
        empty.textContent = stale ? '（暂时取不到工作区状态，稍后自动重试）' : '（工作区干净，没有变更）';
        host.appendChild(empty);
        return;
    }
    renderGitWindow();
    // 轮询重渲染后恢复选中态（DOM 已重建，选中记忆在 gitSelectedPath）
    applyGitSelection();
}

// 滚动 / 点击 / 勾选 / 右键统一委托在容器上（不为每行挂监听）。
if (deps.els.gitChanges && typeof deps.els.gitChanges.addEventListener === 'function') {
    const host = deps.els.gitChanges as HTMLElement;
    host.addEventListener('scroll', () => {
        if (!gitPanelRows.length) return;
        queueGitWindowRender();
    });
    host.addEventListener('click', (e) => onGitListClick(e as MouseEvent));
    host.addEventListener('dblclick', (e) => onGitListDblClick(e as MouseEvent));
    host.addEventListener('contextmenu', (e) => onGitListContextMenu(e as MouseEvent));
    host.addEventListener('change', (e) => onGitListChange(e as Event));
}

// ===== 侧栏视图切换 =====
function currentSidebarView() {
    const view = deps.settings.sidebarView;
    if (view === 'git' || view === 'structure' || view === 'chats' || view === 'app-pages' || view === 'database' || view === 'maven') return view;
    return 'files';
}

function switchSidebarView(view: any) {
    if (!['files', 'git', 'structure', 'chats', 'app-pages', 'database', 'maven'].includes(view)) view = 'files';
    deps.settings.sidebarView = view;
    if (deps.structurePanel && view === 'structure') deps.structurePanel.setDoc(deps.file);
    deps.applySettings();
    if (view === 'git') {
        deps.refreshGitStatus().then(() => renderGitPanel()).catch(() => renderGitPanel());
    }
    // 应用页面面板：每次切进来重绘一次（列表是本地注册表，成本可忽略）
    if (view === 'app-pages' && typeof deps.renderAppPagesNav === 'function') {
        try { deps.renderAppPagesNav(); } catch (e) {}
    }
    // 数据库面板：每次切进来重绘（工作区注册表可能被别的窗口改过）
    if (view === 'database' && typeof deps.renderDatabaseNav === 'function') {
        try { deps.renderDatabaseNav(); } catch (e) {}
    }
    // Maven 面板：每次切进来重绘（触发判定 / 项目结构可能变过）
    if (view === 'maven' && typeof deps.renderMavenTree === 'function') {
        try { deps.renderMavenTree(); } catch (e) {}
    }
}

function toggleSidebarView(view: any) {
    if (deps.settings.showSidebar && currentSidebarView() === view) {
        deps.settings.showSidebar = false;
    } else {
        deps.settings.showSidebar = true;
        switchSidebarView(view);
    }
    deps.applySettings();
}

// ===== 终端面板与 dock =====
function termCwd() {
    return deps.workspaceFolder || (deps.file && deps.file.path ? deps.file.path.replace(/[\\/][^\\/]*$/, '') : '') || '';
}

function termTheme() {
    const cs = getComputedStyle(document.documentElement);
    return {
        background: cs.getPropertyValue('--bg').trim() || '#1e1f24',
        foreground: cs.getPropertyValue('--text').trim() || '#e0e0e0',
        cursor: cs.getPropertyValue('--accent').trim() || '#4f8cff',
        cursorAccent: cs.getPropertyValue('--bg').trim() || '#1e1f24',
        selectionBackground: '#88888855',
    };
}

function toggleTerminalPanel(force: any) {
    const panel = document.getElementById('terminal-panel');
    if (!panel) return;
    const show = force === undefined ? !terminalUI.open : force;
    if (show) {
        panel.classList.remove('hidden');
        terminalUI.open = true;
        if (dockView === 'terminal' && !terminalUI.sessions.size) sessMod.createTermSession();
        applyDockView();
    } else {
        panel.classList.add('hidden');
        terminalUI.open = false;
        applyDockView();
    }
}

let dockView = 'terminal'; // 底部面板当前内容：'terminal' | 'debug' | 'run' | 'graph'

// Git 图谱域模块（懒初始化：首次切到该视图才建实例并拉数据）
let gitGraphMod: any = null;
function getGitGraph() {
    if (!gitGraphMod) {
        // 注入宿主能力（关闭面板），与 runDeps / sessDeps 同款
        const graphDeps = Object.create(deps);
        graphDeps.toggleTerminalPanel = toggleTerminalPanel;
        gitGraphMod = createGitGraph(graphDeps);
    }
    return gitGraphMod;
}

// 应用底部面板视图：终端、调试控制台、运行面板与 Git 图谱共用同一个容器
function applyDockView() {
    const panel = document.getElementById('terminal-panel');
    if (!panel) return;
    const termOpen = terminalUI.open && dockView === 'terminal';
    const debugOpen = terminalUI.open && dockView === 'debug';
    const runOpen = terminalUI.open && dockView === 'run';
    const graphOpen = terminalUI.open && dockView === 'graph';
    const head = panel.querySelector('.term-head');
    if (head) head.classList.toggle('hidden', terminalUI.open && dockView !== 'terminal');
    const termBody = document.getElementById('term-body');
    if (termBody) termBody.classList.toggle('hidden', terminalUI.open && dockView !== 'terminal');
    const debugView = document.getElementById('debug-view');
    if (debugView) debugView.classList.toggle('hidden', !debugOpen);
    const runView = document.getElementById('run-view');
    if (runView) runView.classList.toggle('hidden', !runOpen);
    // 面板隐藏时布局盒为 0，输出流的 scrollTop 会被钳成 0；重开「运行」面板补一次置底。
    // pinned 守卫保证用户主动上滚过就不打扰（见 run.js shouldFollowOnReveal）。
    const runWithCtl = runMod as typeof runMod & { runController?: { followActiveOnReveal: () => void } };
    if (runOpen && runWithCtl.runController) runWithCtl.runController.followActiveOnReveal();
    const graphView = document.getElementById('git-graph-view');
    if (graphView) graphView.classList.toggle('hidden', !graphOpen);
    if (deps.els.abTerminal) {
        deps.els.abTerminal.classList.toggle('active', termOpen);
        deps.els.abTerminal.setAttribute('aria-pressed', String(termOpen));
    }
    if (deps.els.abDebug) {
        deps.els.abDebug.classList.toggle('active', debugOpen);
        deps.els.abDebug.setAttribute('aria-pressed', String(debugOpen));
    }
    if (deps.els.abGitGraph) {
        deps.els.abGitGraph.classList.toggle('active', graphOpen);
        deps.els.abGitGraph.setAttribute('aria-pressed', String(graphOpen));
    }
    // tb-run 是动作按钮（点击即运行），不随运行面板开关显示选中态
    if (termOpen) sessMod.fitActiveTerm();
    if (graphOpen) { try { getGitGraph().show(); } catch (e) { /* show 内部已兜错，防御性忽略 */ } }
}

// 左下活动栏 / 菜单 / F12 的统一入口：同一视图再点一次收起，不同视图则切换
function toggleDockView(view: any) {
    const target = view === 'debug' ? 'debug' : (view === 'run' ? 'run' : (view === 'graph' ? 'graph' : 'terminal'));
    const panel = document.getElementById('terminal-panel');
    if (!panel) return;
    if (!terminalUI.open) {
        dockView = target;
        toggleTerminalPanel(true);
        return;
    }
    if (dockView !== target) {
        dockView = target;
        if (target === 'terminal' && !terminalUI.sessions.size) sessMod.createTermSession();
        applyDockView();
        return;
    }
    if (target === 'run') {
        // 运行面板再次点击不收起：它承载的是运行结果，收起会让人以为结果丢了
        applyDockView();
        return;
    }
    toggleTerminalPanel(false);
}


// 标题栏三个工具按钮的图标统一由注册表注入（HTML 里留空，避免内联 svg 散落）。
deps.els.gitRefresh.innerHTML = iconSvg('refresh');
deps.els.gitMore.innerHTML = iconSvg('more');
deps.els.gitRecentLog.innerHTML = iconSvg('history');

deps.els.gitRecentLog.addEventListener('click', () => deps.showGitRecentLog());
deps.els.gitMore.addEventListener('click', () => openGitMoreMenu(deps.els.gitMore));
deps.els.gitCommitBtn.addEventListener('click', () => runGitCommit(false));
deps.els.gitCommitPushBtn.addEventListener('click', () => runGitCommit(true));

// ===== Git 提交 =====
// 勾选态在数据层（gitUncheckedFiles 存「取消勾选」），不从 DOM 收集——
// 虚拟列表下只有视口附近的行在 DOM 里，按 DOM 收集会漏掉没渲染的文件。
function collectCheckedPaths() {
    const unchecked = deps.gitUncheckedFiles as unknown as ReadonlySet<string>;
    const paths: string[] = [];
    for (const [path, state] of deps.gitStateCache.map as Map<string, string>) {
        if (state === 'ignored') continue;
        if (!unchecked.has(path)) paths.push(path);
    }
    return paths;
}

async function runGitCommit(push: any) {
    if (!deps.backend.GitCommitChanges) {
        deps.flash('当前版本不支持 git 提交', true);
        return;
    }
    const paths = collectCheckedPaths();
    const message = deps.els.gitMessage.value.trim();
    const amend = deps.els.gitAmend.checked;
    if (!amend && !message) {
        deps.flash('请填写提交消息', true);
        deps.els.gitMessage.focus();
        return;
    }
    if (!paths.length && !amend) {
        deps.flash('请勾选要提交的文件', true);
        return;
    }
    deps.els.gitCommitBtn.disabled = true;
    deps.els.gitCommitPushBtn.disabled = true;
    try {
        const res = await deps.backend.GitCommitChanges(deps.gitStateCache.dir, message, paths, amend, push);
        const tail = (res.output || '').trim().split('\n').slice(-4).join('\n');
        if (res.success) {
            deps.flash((push ? '提交并推送完成' : '提交完成') + (tail ? '：' + tail : ''));
            deps.els.gitMessage.value = '';
        } else {
            deps.flash('git 提交失败：' + (tail || '无输出'), true);
        }
    } catch (e) {
        deps.flash('git 提交失败：' + e, true);
    } finally {
        deps.els.gitCommitBtn.disabled = false;
        deps.els.gitCommitPushBtn.disabled = false;
        await deps.refreshGitStatus();
        renderGitPanel();
    }
}

if (deps.els.termNew) deps.els.termNew.addEventListener('click', () => sessMod.createTermSession());
if (deps.els.termShellMenu) deps.els.termShellMenu.addEventListener('click', () => sessMod.showTermShellMenu());



if (deps.els.terminalPanel && deps.settings.terminalHeight) {
    deps.els.terminalPanel.style.height = deps.settings.terminalHeight + 'px';
}
if (deps.els.sidebarResize) {
    let sidebarResizing = false;
    let sidebarStartX = 0;
    let sidebarStartW = 0;
    deps.els.sidebarResize.addEventListener('mousedown', (e: any) => {
        if (!deps.settings.showSidebar) return;
        sidebarResizing = true;
        sidebarStartX = e.clientX;
        sidebarStartW = deps.els.sidebar.offsetWidth;
        deps.setDragCursor('ew');
        document.body.style.userSelect = 'none';
        e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
        if (!sidebarResizing) return;
        const w = Math.min(500, Math.max(160, sidebarStartW + (e.clientX - sidebarStartX)));
        deps.els.sidebar.style.width = w + 'px';
    });
    window.addEventListener('mouseup', () => {
        if (!sidebarResizing) return;
        sidebarResizing = false;
        deps.setDragCursor(null);
        document.body.style.userSelect = '';
        deps.settings.sidebarWidth = Math.min(500, Math.max(160, deps.els.sidebar.offsetWidth));
        deps.applySettings();
    });
}

if (deps.els.terminalResize) {
    let termResizing = false;
    let termResizeStartY = 0;
    let termResizeStartH = 0;
    // 高度上限放开到窗口 85%（IDEA 式可铺很高），但至少给顶条留 240px
    // （AI 面板贴底堆叠区需要立足之地）；极小窗口兜底 120px
    const maxPanelH = () => Math.max(120, Math.min(window.innerHeight * 0.85, window.innerHeight - 240));
    deps.els.terminalResize.addEventListener('mousedown', (e: any) => {
        if (!terminalUI.open) return;
        termResizing = true;
        termResizeStartY = e.clientY;
        termResizeStartH = deps.els.terminalPanel.offsetHeight;
        deps.setDragCursor('ns');
        e.preventDefault();
    });
    window.addEventListener('mousemove', (e) => {
        if (!termResizing) return;
        const h = Math.min(maxPanelH(), Math.max(120, termResizeStartH + (termResizeStartY - e.clientY)));
        deps.els.terminalPanel.style.height = h + 'px';
        sessMod.fitActiveTerm();
    });
    window.addEventListener('mouseup', () => {
        if (!termResizing) return;
        termResizing = false;
        deps.setDragCursor(null);
        sessMod.fitActiveTerm();
        deps.settings.terminalHeight = Math.min(maxPanelH(), Math.max(120, deps.els.terminalPanel.offsetHeight));
        deps.applySettings();
    });
}

// ===== 工具与小序号生成器 =====
    function getDockView() { return dockView; }
    function setDockView(v: any) { dockView = v; }
    function nextCmdSeq() { return ++cmdSeq; }
    function nextMockBgSeq() { return ++mockBgSeq; }
    function nextMockSchedSeq() { return ++mockSchedSeq; }

    return {
        ...runMod, ...sessMod,
        applyDockView, renderGitPanel, cmdExitHandlers, cmdOutHandlers, currentSidebarView,
        switchSidebarView, termCwd, terminalUI, toggleDockView, toggleSidebarView, toggleTerminalPanel,
        getDockView, setDockView, nextCmdSeq, nextMockBgSeq, nextMockSchedSeq,
    };
}
