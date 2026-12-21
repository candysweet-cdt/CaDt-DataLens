// shell/workspace-open.ts：工作区打开族（main.js 拆分 MB4）——文件夹对话框 / 工作区打开 /
// 关闭 / 侧边栏 UI / 会话根 / 重活去重。
// 从组合根拆出的 12 个函数，宿主状态经 deps getter/setter 延迟求值，函数类直接注入。
// 模块内函数互调直接调；switchRootLight（MB14）留在 main.js，不迁入本模块。

import {createLogger} from '../../core/logger.ts';
import {workspaceDataRoot} from '../../core/workspace/workspace-profile-path.ts';

const log = createLogger('workspace');

type AnyFn = (...args: any[]) => any;

type WorkspaceOpenDeps = {
  // 状态类：读写都走 deps 对象（main.js 传带 getter/setter 的对象，避免拍快照）
  workspaceFolder: string | null;
  file: any;
  backend: any;
  settings: any;
  els: any;
  explorer: any;
  editor: any;
  structurePanel: any;
  aiPanel: any;
  mavenUi: any;
  dbSidebarRenderHook: any;
  mavenSidebarRenderHook: any;
  wipeguardCtrl: any;
  gitStateCache: any;
  memoWorkspaceChanged: any;
  notifyAIGitEntry: AnyFn;
  refreshGitStatus: AnyFn;
  // 函数类：稳定引用（定义在接线点之前的直接注入；之后的经 getter）
  applyViewRoot: AnyFn;
  syncWorkspaceWatcher: AnyFn;
  unwatchWipeguardRoot: AnyFn;
  renderWorkspaceCrumbs: AnyFn;
  updateWindowTitle: AnyFn;
  flash: AnyFn;
  applySettings: AnyFn;
  activityLog: {log: AnyFn};
  baseNameOf: AnyFn;
  isMultiWorkspace: AnyFn;
  pathKey: AnyFn;
  normalizeWsKey: AnyFn;
  pluginHostWiring: any;
  getPluginHookBus: AnyFn;
  runWorkspaceInitializers?: (dir: string) => Promise<void>;
  workspaceHiddenCtl: any;
  toggleSidebarFilter: AnyFn;
  renderAppPagesNav: AnyFn;
  currentSidebarView: AnyFn;
  rememberRecentOpen: AnyFn;
  saveSessionNow: AnyFn;
  scheduleSessionSave: AnyFn;
  sessionPathKey: AnyFn;
  lifecycleHooksCtl: any;
};

export function createWorkspaceOpen(deps: WorkspaceOpenDeps) {

// 本窗口可匹配工作区登记（fire-and-forget；Go 侧浮窗/调试窗静默忽略，失败走日志）。
// seq 是**自增序号**：Go 侧只接受比已记录值更大的请求（`windowreg.State.SetWorkspaceSeq`），
// 换手瞬间在途的旧登记不会覆盖新值。seq 从 1 起，只增不减（重载也不回退）。
let windowRegSeq = 0;

function defaultFolderDir() {
    if (deps.workspaceFolder) return deps.workspaceFolder;
    if (deps.file && deps.file.path) {
        const s = String(deps.file.path).replace(/\\/g, '/');
        const i = s.lastIndexOf('/');
        if (i > 0) return s.slice(0, i);
    }
    return '';
}

async function openFolderDialog() {
    try {
        const dir = await deps.backend.OpenFolderDialog(defaultFolderDir());
        if (dir) await openFolderSmart(dir);
    } catch (e) {
        deps.flash('打开文件夹失败：' + e, true);
    }
}

function syncWindowRegRegistration(dir: string) {
    if (!deps.backend.WindowRegister) return;
    windowRegSeq += 1;
    // 序号必传第二参：Go 侧签名是 WindowRegister(ctx, workspace, seq)，少传会被绑定层拒绝。
    Promise.resolve(deps.backend.WindowRegister(dir || '', windowRegSeq))
        .catch((e: any) => console.error('window-register: 工作区登记失败', e));
}

function openFolderWorkspace(dir: string) {
    if (!dir) return;
    // 重新打开 = 取消关闭（清隐藏标记）。不放在 applyViewRoot 内部——那里也被会话跟随调用，会误清。
    deps.workspaceHiddenCtl.revealOnOpen(dir);
    // 多工作区：窗口**不绑定工作区**（见 currentRoot 的注释）——所有「打开文件夹」入口
    // 在这里统一退化为「切换视图根」：树 / 面包屑 / 标题 / git / 便签 / AI 列表跟随，
    // 但不写 workspaceFolder、不跑 open 钩子（与 switchRootLight 同语义：换根不重跑重活）。
    //
    // 为什么不逐处补调用点：入口不止一个（标题栏「打开…」、app_control 的 open_folder、
    // decideSessionOpen 的 current 分支、会话恢复…），实测已经漏了两个；漏掉的那个会把
    // workspaceFolder 写脏，而 currentRoot 之前优先读它 → 顶部徽标与文件树显示两个不同仓库。
    if (deps.isMultiWorkspace()) {
        deps.rememberRecentOpen(dir, deps.baseNameOf(dir) || dir, true);
        deps.applyViewRoot(dir); // onRootChanged 钩子会发插件 opened 事件
        // 空白的新对话跟着新根走：会话的 workspace 在创建那一刻固化，而多工作区换根只换视图、
        // 不碰会话（adoptWorkspaceSession 在多工作区早退）。不对齐的话，这张空对话仍绑老仓库，
        // 在它里面发第一条消息，工具根 / AGENTS.md / 记忆会全落在老仓库上（实测症状：新对话绑在老工作区下）。
        // 只改「完全没动过的空会话」，有内容的会话由用户显式选择归属。
        if (deps.aiPanel && deps.aiPanel.bridgeAdoptEmptySessionToRoot) deps.aiPanel.bridgeAdoptEmptySessionToRoot(dir);
        return;
    }
    if (deps.workspaceFolder && deps.sessionPathKey(dir) !== deps.sessionPathKey(deps.workspaceFolder)) {
        // 切换工作区前先落盘旧工作区环境（per-workspace 会话恢复需要）。
        deps.saveSessionNow();
        // 预指令：切走 = 旧工作区的 workspace-close 事件（fire-and-forget，不阻塞切换）
        Promise.resolve(deps.lifecycleHooksCtl.runForWorkspaceClose(deps.workspaceFolder))
            .catch((e: any) => console.error('lifecycle: 关闭执行失败', e));
    }
    deps.workspaceFolder = dir;
    // 工作区数据目录预热：草稿目录等同步视图依赖宿主的确认结果。未确认前这些入口
    // 显示为不可用，所以换根后立刻向宿主要一次（失败只影响入口显示，不阻断打开）。
    void workspaceDataRoot(deps.backend as any, dir).catch((e: any) => console.warn('workspace-data-root: 预热失败', e));
    // 窗口注册表：本窗口可匹配工作区更新（fire-and-forget；失败由日志吸收）
    syncWindowRegRegistration(dir);
    // 插件 opened：单工作区不走 applyViewRoot，这里显式发；多工作区由 onRootChanged 钩子发
    deps.pluginHostWiring.emitEvent(deps.getPluginHookBus(), 'opened', dir, null);
    // Maven 图标显隐随工作区重算（pom 探测 + 工具链惰性扫描在面板内做，见 maven-panel.js）
    if (deps.mavenUi) deps.mavenUi.syncTrigger();
    // 快捷便签：工作区变了，丢弃旧工作区的缓存并刷新打开中的面板
    if (deps.memoWorkspaceChanged) deps.memoWorkspaceChanged();
    deps.toggleSidebarFilter(false);
    deps.scheduleSessionSave();
    deps.rememberRecentOpen(dir, deps.baseNameOf(dir) || dir, true);
    deps.settings.sidebarMode = 'tree';
    deps.settings.showSidebar = true;
    deps.applySettings();
    if (deps.explorer) {
        deps.explorer.setMode('tree', false);
        deps.explorer.setRoot(dir);
    }
    deps.syncWorkspaceWatcher();
    applySidebarUI();
    deps.renderWorkspaceCrumbs();
    deps.updateWindowTitle();
    deps.refreshGitStatus();
    if (deps.aiPanel && deps.aiPanel.refreshSessionList) deps.aiPanel.refreshSessionList();
    if (deps.aiPanel && deps.aiPanel.refreshSessionBadge) deps.aiPanel.refreshSessionBadge();
    deps.activityLog.log('workspace.open', dir, {}, {noRel: true});
    deps.flash('已打开文件夹：' + (deps.baseNameOf(dir) || dir));
    // 预指令：打开（含启动恢复 / 切回）后自动执行该工作区的启用条目；单条失败在
    // runForWorkspace 内部消化，这里只兜底不让打开流程被预指令中断。
    // 进程级去重（§4.6 硬设计 2）：同一工作区在一次运行内 open 钩子只跑一次——
    // lifecycle-hooks 的 runningByWs 只防并发，不防「先后重复」（关掉再打开、两窗口各开一次）。
    workspaceMarkOpened(dir)
        .then((first) => (first ? deps.lifecycleHooksCtl.runForWorkspace(dir) : null))
        .catch((e: any) => console.error('lifecycle: 执行失败', e));
    // 插件工作区初始化器（registerWorkspaceInitializer）：打开工作区后跑脚手架动作，
    // fire-and-forget，单条失败在运行时内消化，不阻断打开流程
    if (typeof deps.runWorkspaceInitializers === 'function') {
        Promise.resolve(deps.runWorkspaceInitializers(dir))
            .catch((e: any) => console.error('plugin initializer: 执行失败', e));
    }
}

// 一目录一窗口：本窗口已有工作区目录时，新目录另开窗口；
// 当前窗口没有目录时才在本窗口打开。
async function openFolderSmart(dir: string) {
    if (!dir) return;
    // 多工作区：窗口**不绑定工作区**（currentRoot 的注释：写进 workspaceFolder 会连环出错）。
    // 「打开文件夹」在这里 = 切换视图根（树 / 面包屑 / git / 便签跟随），与本窗口无关。
    //
    // 之前没有这个分支，走了下面的 openFolderWorkspace：
    //   · 它 workspaceFolder = dir      → currentRoot() 第一行命中，顶部徽标显示新目录；
    //   · 它末尾 refreshSessionList() 触发 adoptWorkspaceSession，把树改回会话所属仓库；
    // 于是「徽标 = 新目录、树 = 旧仓库」两个值打架（实测 cadt-wipeguard-drill vs CaDt-DataLens）。
    if (deps.isMultiWorkspace()) {
        deps.workspaceHiddenCtl.revealOnOpen(dir);
        deps.applyViewRoot(dir);
        // 同 openFolderWorkspace 的多工作区分支：空对话跟着新根走，避免它在老仓库上继续对话。
        if (deps.aiPanel && deps.aiPanel.bridgeAdoptEmptySessionToRoot) deps.aiPanel.bridgeAdoptEmptySessionToRoot(dir);
        deps.flash('已切换到：' + (deps.baseNameOf(dir) || dir));
        return;
    }
    if (deps.workspaceFolder) {
        // 用全仓唯一的 pathKey 归一，别内联 replace：两套归一口径会让「同一个目录」在
        // 不同判定点得出不同结论（本轮已踩过）。
        if (deps.pathKey(dir) === deps.pathKey(deps.workspaceFolder)) {
            deps.flash('该目录已在当前窗口打开');
            return;
        }
        try {
            if (deps.backend.OpenDirInNewWindow) await deps.backend.OpenDirInNewWindow(dir);
            else await deps.backend.OpenInNewWindows([dir]);
            deps.flash('已在新窗口打开：' + (deps.baseNameOf(dir) || dir));
        } catch (e) {
            deps.flash('打开新窗口失败：' + e, true);
        }
        return;
    }
    openFolderWorkspace(dir);
}

function closeFolder() {
    if (!deps.workspaceFolder) return;
    const closedDir = deps.workspaceFolder;
    deps.saveSessionNow({allowEmpty: true});
    deps.workspaceFolder = null;
    // 窗口注册表：清掉本窗口的可匹配工作区（空串 = 退出匹配集合）
    syncWindowRegRegistration('');
    // Maven 图标显隐随工作区重算（关工作区后图标应隐藏）
    if (deps.mavenUi) deps.mavenUi.syncTrigger();
    if (deps.memoWorkspaceChanged) deps.memoWorkspaceChanged();
    // 工作区破坏防护：无工作区时停掉周期校准（诱饵与备份随工作区走）
    if (deps.wipeguardCtrl) deps.wipeguardCtrl.stopCalibrationLoop();
    if (deps.explorer) deps.explorer.setRoot(null);
    deps.syncWorkspaceWatcher();
    // 显式关工作区：刚被 syncWorkspaceWatcher 挂上的多根监听一并退订。关闭是「用户不想再
    // 盯着这个目录」，与切走不同（切走期间可能还在跑命令，那时才需要继续盯）。
    deps.unwatchWipeguardRoot(closedDir);
    deps.gitStateCache.available = false;
    deps.gitStateCache.branch = '';
    deps.renderWorkspaceCrumbs();
    deps.updateWindowTitle();
    deps.notifyAIGitEntry();
    deps.scheduleSessionSave();
    if (deps.aiPanel && deps.aiPanel.refreshSessionList) deps.aiPanel.refreshSessionList();
    if (deps.aiPanel && deps.aiPanel.refreshSessionBadge) deps.aiPanel.refreshSessionBadge();
    deps.flash('已关闭文件夹');
    // 预指令：显式关闭工作区触发 workspace-close 事件（fire-and-forget，不阻塞关闭流程；
    // 应用整体退出不走这里——退出路径没有可靠等待窗口，见方案 §6）
    Promise.resolve(deps.lifecycleHooksCtl.runForWorkspaceClose(closedDir))
        .catch((e: any) => console.error('lifecycle: 关闭执行失败', e));
}

function applySidebarUI() {
    if (!deps.els.sidebar) return;
    deps.els.sidebar.classList.toggle('hidden', !deps.settings.showSidebar);
    deps.els.sidebar.dataset.sidebarView = deps.currentSidebarView();
    if (deps.els.btnSidebar) {
        deps.els.btnSidebar.classList.toggle('active', !!deps.settings.showSidebar);
        deps.els.btnSidebar.setAttribute('aria-pressed', String(!!deps.settings.showSidebar));
    }
    if (deps.els.abFiles) {
        // 文件 icon 在文件侧边栏可见时保持选中，列表/树模式都算
        const filesActive = !!deps.settings.showSidebar && deps.settings.sidebarView === 'files';
        deps.els.abFiles.classList.toggle('active', filesActive);
        deps.els.abFiles.setAttribute('aria-pressed', String(filesActive));
    }
    if (deps.els.abGit) {
        const gitActive = !!deps.settings.showSidebar && deps.settings.sidebarView === 'git';
        deps.els.abGit.classList.toggle('active', gitActive);
        deps.els.abGit.setAttribute('aria-pressed', String(gitActive));
    }
    if (deps.els.abStructure) {
        const structureActive = !!deps.settings.showSidebar && deps.settings.sidebarView === 'structure';
        deps.els.abStructure.classList.toggle('active', structureActive);
        deps.els.abStructure.setAttribute('aria-pressed', String(structureActive));
    }
    if (deps.els.abChats) {
        const chatsActive = !!deps.settings.showSidebar && deps.settings.sidebarView === 'chats';
        deps.els.abChats.classList.toggle('active', chatsActive);
        deps.els.abChats.setAttribute('aria-pressed', String(chatsActive));
    }
    if (deps.els.abAppPages) {
        const appPagesActive = !!deps.settings.showSidebar && deps.settings.sidebarView === 'app-pages';
        deps.els.abAppPages.classList.toggle('active', appPagesActive);
        deps.els.abAppPages.setAttribute('aria-pressed', String(appPagesActive));
    }
    if (deps.els.abDatabase) {
        const dbActive = !!deps.settings.showSidebar && deps.settings.sidebarView === 'database';
        deps.els.abDatabase.classList.toggle('active', dbActive);
        deps.els.abDatabase.setAttribute('aria-pressed', String(dbActive));
    }
    if (deps.els.abMaven) {
        const mavenActive = !!deps.settings.showSidebar && deps.settings.sidebarView === 'maven';
        deps.els.abMaven.classList.toggle('active', mavenActive);
        deps.els.abMaven.setAttribute('aria-pressed', String(mavenActive));
    }
    // 切进应用页面面板时按需渲染（首次 / 注册表变动后）
    if (deps.els.sidebar.dataset.sidebarView === 'app-pages' && !document.querySelector('#app-pages-nav .app-pages-nav-item')) {
        try { deps.renderAppPagesNav(); } catch (e) {}
    }
    // 切进数据库面板时重绘（工作区清单可能被别的窗口改过）；dbUi 建得晚，经早期 hook 间接层
    if (deps.els.sidebar.dataset.sidebarView === 'database' && deps.dbSidebarRenderHook) {
        try { deps.dbSidebarRenderHook(); } catch (e) {}
    }
    // 切进 Maven 面板时重绘（触发判定 / 项目结构可能变过）
    if (deps.els.sidebar.dataset.sidebarView === 'maven' && deps.mavenSidebarRenderHook) {
        try { deps.mavenSidebarRenderHook(); } catch (e) {}
    }
    const filesVisible = !!deps.settings.showSidebar && deps.currentSidebarView() === 'files';
    if (deps.explorer) deps.explorer.setVisible(filesVisible);
    if (deps.structurePanel) deps.structurePanel.setVisible(!!deps.settings.showSidebar && deps.currentSidebarView() === 'structure');
    requestAnimationFrame(() => {
        if (!deps.editor) return;
        try {
            if (deps.editor.resize) deps.editor.resize();
            if (deps.editor.aceEditor) deps.editor.aceEditor.resize();
        } catch (e) {}
    });
}

function toggleSidebar(force?: boolean) {
    deps.settings.showSidebar = typeof force === 'boolean' ? force : !deps.settings.showSidebar;
    deps.applySettings();
    applySidebarUI();
}

function setSidebarMode(mode: string) {
    if (mode !== 'list' && mode !== 'tree') return;
    deps.settings.sidebarMode = mode;
    deps.settings.showSidebar = true;
    deps.applySettings();
    if (deps.explorer) deps.explorer.setMode(mode, false);
    deps.syncWorkspaceWatcher();
    applySidebarUI();
}

// 文件树跟随活动文件。opts.reveal=false（切换标签页走这条）：只更新高亮，
// 不展开目录、不滚动 —— 对齐 JetBrains，切标签不动文件树视图。
// 需要「把当前文件摆到眼前」时用侧栏的「定位当前文件」按钮（explorer.revealActiveFile）。
function syncExplorerActive(opts?: any) {
    if (deps.explorer) deps.explorer.setActive(deps.file && deps.file.path ? deps.file.path : null, opts);
    deps.syncWorkspaceWatcher();
}

// 当前会话根（可选调用：ai-panel 侧的会话根透出由并发改造新增，未就绪时为空）。
// 面板未初始化 / 方法不存在一律回落旧行为——监听同步发生在启动早期，不能因缺 API 而断。
function currentSessionScopeRoot() {
    if (!deps.aiPanel || typeof deps.aiPanel.currentSessionScopeRoot !== 'function') return '';
    try {
        const root = deps.aiPanel.currentSessionScopeRoot();
        return root ? String(root) : '';
    } catch (e) {
        log.debug('会话根读取失败，按窗口根处理', e);
        return '';
    }
}

// 重活去重（§4.6 硬设计 2）：同一工作区在一次**进程**运行内，open 钩子只跑一次。
// 权威表在 Go 侧（WorkspaceMarkOpened，多窗口共享）；绑定尚未就绪时退回本窗口集合——
// 多窗口下各算各的会重复跑钩子，属**临时兜底**（见 STATUS.md 与 TASKS.md 批次 F6）。
const openedWorkspaces = new Set<string>(); // wsKey（前端兜底表）
let workspaceMarkWarned = false;
async function workspaceMarkOpened(dir: string) {
    const key = deps.normalizeWsKey(dir);
    if (!key) return false;
    if (typeof deps.backend.WorkspaceMarkOpened === 'function') {
        try {
            return !!(await deps.backend.WorkspaceMarkOpened(dir));
        } catch (e) {
            console.warn('[workspace] WorkspaceMarkOpened 调用失败，退回本窗口去重表', e);
        }
    } else if (!workspaceMarkWarned) {
        workspaceMarkWarned = true;
        log.info('后端暂无 WorkspaceMarkOpened：重活去重回退为本窗口集合（多窗口下可能重复跑钩子）');
    }
    if (openedWorkspaces.has(key)) return false;
    openedWorkspaces.add(key);
    return true;
}

  return {defaultFolderDir, openFolderDialog, syncWindowRegRegistration, openFolderWorkspace,
          openFolderSmart, closeFolder, applySidebarUI, toggleSidebar, setSidebarMode,
          syncExplorerActive, currentSessionScopeRoot, workspaceMarkOpened};
}
