// shell/workspace-crumbs.ts：标题栏工作区面包屑（main.js 拆分 MB3）——显示根 / 聚焦会话工作区 / 渲染面包屑。
// 从组合根拆出的 3 个函数，宿主状态经 deps getter 延迟求值，函数类直接注入。
// 面包屑族之间在模块内直接互调；renderWorkspaceCrumbs 被 view-root 模块当回调注入。

type AnyFn = (...args: any[]) => any;

type WorkspaceCrumbsDeps = {
  // 状态类：读写都走 deps 对象（main.js 传带 getter 的对象，避免拍快照）
  aiPanel: any;
  els: any;
  gitStateCache: any;
  // 函数类：稳定引用
  currentRoot: AnyFn;
  baseNameOf: AnyFn;
  projectBadgeText: AnyFn;
  isMultiWorkspace: AnyFn;
  viewRootMod: any;
};

/** 项目徽标：取目录名前两个词的首字母（CaDt-DataLens → CD）。只有一个词取首字母，空名给「?」。 */
export function projectBadgeText(name: any): string {
    const words = String(name || '')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .split(/[^A-Za-z0-9\u4e00-\u9fa5]+/)
        .filter(Boolean);
    if (!words.length) return '?';
    if (words.length === 1) return words[0].slice(0, 1).toUpperCase();
    return (words[0][0] + words[1][0]).toUpperCase();
}

export function createWorkspaceCrumbs(deps: WorkspaceCrumbsDeps) {
const displayRoot = () => {
    return deps.currentRoot();
}

// 面板里当前聚焦会话的 workspace。
// 返回 null 表示「问不到」（面板未初始化 / 旧宿主）——调用方据此回落到状态位。
// 返回 '' 表示「确实没有工作区」（沙盒 / 临时 / 未关联）。
const focusedSessionWorkspace = () => {
    try {
        if (!deps.aiPanel || typeof deps.aiPanel.bridgeListSessions !== 'function') return null;
        const list = deps.aiPanel.bridgeListSessions() || [];
        const active = list.find((s: any) => s && s.active);
        if (!active) return null;
        return String(active.workspace || '');
    } catch (e) {
        return null;
    }
}

const renderWorkspaceCrumbs = () => {
    const root = displayRoot();
    const hasWorkspace = !!root;
    if (deps.els.filename) deps.els.filename.classList.toggle('hidden', hasWorkspace);
    if (!deps.els.wsCrumbs) return;
    deps.els.wsCrumbs.classList.toggle('hidden', !hasWorkspace);
    if (!hasWorkspace) return;
    const name = deps.baseNameOf(root) || root;
    deps.els.wsProjectName.textContent = name;
    deps.els.wsProjectBadge.textContent = deps.projectBadgeText(name);
    // 「借来的根」：多工作区下聚焦会话本身没有工作区（沙盒 / 临时会话），文件树保留了上一次
    // 的目录（清空更糟，实测像「什么都没了」）。但名字照旧显示会让人以为会话绑在这个仓库上，
    // 所以标一句提示——树能用，但它不是当前会话的根。
    //
    // 判定以**面板当前会话的 workspace** 为准，而不是只看 viewRootOrphan 状态位：
    // 那个位要在每条 applyViewRoot 路径上维护，漏一处就长期挂错提示（实测：从无工作区会话
    // 切回同根的普通会话时，同根短路提前返回，标记停在旧值，标题一直显示「会话无工作区」）。
    // 状态位保留作「面板未就绪时」的兜底。
    const focused = focusedSessionWorkspace();
    const orphan = !!deps.isMultiWorkspace()
        && (focused === null ? deps.viewRootMod.viewRootOrphan : !focused);
    deps.els.wsProject.classList.toggle('is-orphan', orphan);
    // 提示必须写进 **data-tip**：core/tooltip.js 只读这个属性（它没有 tip2 消费者）。
    // 我一度写成 dataset.tip2 —— 提示从来没显示过，等于这个功能没做（且当时还顺手删掉了
    // index.html 里原有的 data-tip，把原来的「工作区」提示也弄丢了）。
    // 非 orphan 时恢复默认文案，否则切回普通会话后仍挂着旧说明。
    deps.els.wsProject.dataset.tip = orphan
        ? '当前会话没有工作区（会话沙盒 / 临时会话）；文件树保留上次浏览的目录，AI 的工作范围按会话自身解析'
        : '工作区';
    let branch = '';
    try { branch = (deps.gitStateCache.available && deps.gitStateCache.branch) || ''; } catch (e) {}
    deps.els.wsBranch.classList.toggle('hidden', !branch);
    deps.els.wsBranchName.textContent = branch;
}

  return {displayRoot, focusedSessionWorkspace, renderWorkspaceCrumbs};
}
