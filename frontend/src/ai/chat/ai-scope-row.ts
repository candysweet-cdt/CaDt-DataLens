// ai-scope-row.ts：空会话时 composer 下方的作用域行（本地 · 工作区 · 分支）。
//
// 为什么要有它：还没有消息的会话里统计行整行 `.hidden`（chat-factory 的 renderStats），
// 而 `#ai-ctx-btn` / `#ai-quota-pill` 都在这行里——于是那块空白不只是「没有数字」，
// 连点开上下文与额度都做不到。开始之前真正该确认的是「这个会话在哪儿干活」：
// 会话按工作区隔离（多工作区下尤其容易看错），分支决定写进哪条线。
//
// 三条边界：
//   ① 只在统计行隐藏时显示（可见性由宿主用同一个 show 取反给出，本模块不自己判「空会话」语义）；
//   ② 全同步渲染，唯一异步是分支名：同一会话根 5s 内只探测一次 Git + 序号校验（迟到的结果丢弃）
//      ——空会话里不该为一行灰字闪两下，也不该因为输入而每键打一次 Git；
//   ③ 「本地」暂时只读：当前只有本机执行，远端 / SSH 是后续能力，不给一个点了没反应的按钮。

import {el} from '../../core/dom.ts';
import {isChatSession, isNoWorkspaceSession} from '../session/ai-session-scope.ts';
import {isSnapshot} from '../tools/isolation-provider.ts';
import {iconSvg} from '../../core/icons.ts';

export type AIScopeRowDeps = {
    /** 容器（index.html 的 #ai-scope）。 */
    root: HTMLElement | null;
    /** 面板当前会话（活引用：切会话后要跟着变）。 */
    currentSession: () => any;
    /** 会话作用域根：工作区名与 Git 探测都按它算（多工作区下不能换成窗口根）。 */
    scopeRootOf: (session: any) => string;
    /** 按目录取 Git 状态（后端的 GitStatusFor）；缺失时分支整段不显示。 */
    gitStatusFor?: ((dir: string) => Promise<any> | any) | null;
    /** 点工作区：宿主弹工作区菜单（空路径时宿主应改走「打开文件夹」）。 */
    onWorkspaceClick: (anchor: HTMLElement, path: string) => void;
    /** 点分支：宿主弹分支弹层（切分支 / 新建 / 拉取）。 */
    onBranchClick: (anchor: HTMLElement, path: string) => void;
};

export type AIScopeRow = {
    /** visible = 统计行隐藏（即这个会话还没有可统计的内容）。 */
    render: (visible: boolean) => void;
};

/** 作用域行文案（纯函数，配 ai-scope-row.test.ts）。sandbox = 无工作区沙盒会话。 */
export function scopeRowText(path: any, branch: any, sandbox: boolean = false) {
    const full = String(path == null ? '' : path).replace(/[\\/]+$/, '');
    const name = full ? (full.split(/[\\/]/).pop() || full) : '';
    const br = String(branch == null ? '' : branch);
    if (sandbox) {
        return {
            workspace: '不设工作区',
            hasWorkspace: false,
            branch: br,
            showBranch: false,
        };
    }
    return {
        workspace: name || '未打开文件夹',
        hasWorkspace: !!full,
        branch: br,
        showBranch: !!br && !!full,
    };
}

const BRANCH_MIN_INTERVAL_MS = 5000;

export function createAIScopeRow(deps: AIScopeRowDeps): AIScopeRow {
    if (!deps.root) return {render: () => {}};
    const root = deps.root;

    // ---------- 结构（建一次，之后只改文本与显隐） ----------

    // 「本地」：只读。不挂 tooltip——这一行是元信息，指针扫过不该弹气泡；
    // 后续加 SSH 时这里换成可点项。
    const execItem = el('span', 'ai-scope-item ai-scope-exec');
    execItem.innerHTML = iconSvg('local', 12);
    execItem.appendChild(el('span', 'ai-scope-name', '本地'));

    const wsBtn = el('button', 'ai-scope-item ai-scope-btn ai-scope-workspace') as HTMLButtonElement;
    wsBtn.type = 'button';
    wsBtn.innerHTML = iconSvg('folder', 12);
    const wsName = el('span', 'ai-scope-name');
    wsBtn.appendChild(wsName);

    const brBtn = el('button', 'ai-scope-item ai-scope-btn ai-scope-branch') as HTMLButtonElement;
    brBtn.type = 'button';
    brBtn.innerHTML = iconSvg('git', 12);
    const brName = el('span', 'ai-scope-name');
    brBtn.appendChild(brName);

    root.append(execItem, wsBtn, brBtn);

    // ---------- 状态 ----------

    // 分支探测节流：输入时 renderStats 每键都会调到这里，同一根 5s 内只打一次 Git。
    let lastBranchAt = 0;
    // 上次渲染的会话根：同根就不重写文本（省掉每键一次 textContent 赋值）；null = 还没画过。
    let lastPath: string | null = null;
    // 序号：可见性翻转 / 切会话后，迟到的异步结果一律丢弃（不把上个会话的分支画到新的上）。
    let seq = 0;

    function rootNow(): string {
        const session = deps.currentSession();
        if (!session) return '';
        // 沙盒会话不绑工作区：对外仍按「无根」给空串（作用域行点击现由宿主弹选择器）
        if (session.noWorkspace === true) return '';
        return String(deps.scopeRootOf(session) || '');
    }

    function paintBranch(path: string, branch: string): void {
        const text = scopeRowText(path, branch);
        brName.textContent = text.branch;
        brBtn.classList.toggle('hidden', !text.showBranch);
    }

    function hideBranch(): void {
        paintBranch('', '');
    }

    function refreshBranch(path: string): void {
        const token = ++seq;
        if (!path || typeof deps.gitStatusFor !== 'function') {
            hideBranch();
            return;
        }
        let pending: Promise<any>;
        try {
            pending = Promise.resolve(deps.gitStatusFor(path));
        } catch (e) {
            // 忽略原因：探测同步抛错按「没有可用分支」处理，空会话这一行不该因此消失或报错
            hideBranch();
            return;
        }
        pending.then((status: any) => {
            if (token !== seq) return;
            const branch = status && status.available ? String(status.branch || '') : '';
            paintBranch(path, branch);
        }).catch(() => {
            // 忽略原因：Git 探测失败只会让分支段不显示（工作区仍是有效信息），不必弹错
            if (token === seq) hideBranch();
        });
    }

    function render(visible: boolean): void {
        const current = visible ? deps.currentSession() : null;
        const session = isChatSession(current) && isNoWorkspaceSession(current) && !current.workTools ? null : current;
        root.classList.toggle('hidden', !session);
        if (!session) {
            // 失效在飞的探测结果，下次显示重新取
            lastPath = null;
            seq += 1;
            return;
        }
        const sandbox = !!session.noWorkspace;
        const path = sandbox ? '' : String(deps.scopeRootOf(session) || '');
        // 沙盒会话与普通空根区分开：两态切换（改绑工作区 / 改绑沙盒）时都要重画工作区名
        const pathKey = sandbox ? '\u0000sandbox' : path;
        if (pathKey !== lastPath) {
            lastPath = pathKey;
            const text = scopeRowText(path, '', sandbox);
            wsName.textContent = text.workspace;
            wsBtn.classList.toggle('ai-scope-empty', !text.hasWorkspace);
            // 换了根先把上一个仓库的分支清掉（异步回来再补），换根必须重查
            hideBranch();
            lastBranchAt = 0;
        }
        if (isSnapshot(session.worktree) || sandbox) {
            // Invalidate a late Git status when switching within the same root.
            seq += 1;
            lastBranchAt = 0;
            hideBranch();
            return;
        }
        const now = Date.now();
        if (now - lastBranchAt >= BRANCH_MIN_INTERVAL_MS) {
            lastBranchAt = now;
            refreshBranch(path);
        }
    }

    wsBtn.addEventListener('click', () => deps.onWorkspaceClick(wsBtn, rootNow()));
    brBtn.addEventListener('click', () => deps.onBranchClick(brBtn, rootNow()));

    return {render};
}
