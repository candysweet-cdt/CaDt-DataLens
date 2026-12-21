// ai-git-ui.js：Git 快捷操作 UI（标题栏入口按钮 + 动作菜单 + 派发发送）。
// 从 ai-panel.js 拆出（docs/unfinished-plans/structure-cleanup.md 阶段 3），函数体逐字搬移。
// gitEntryState 为本域私有 let，随域迁入模块；其余依赖引用稳定，经 ctx 注入。
import {GIT_ACTIONS, OTHER_ACTIONS, buildGitActionPrompt, buildGitRepoMessagePrompt} from './ai-git.ts';
import {hasAdditionalWorkspaceRoots, resolveGitRepoBackend, runGitShortcutFlow} from '../git/git-repo-flow.ts';
import {waitForAssistantMessage} from '../git/git-repo-msg.ts';
import type {GitShortcutAction} from '../git/git-repo-candidates.ts';
import type {GitRepoPlan} from '../git/git-repo-plan.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import {createSessionBusyProbe} from '../session/ai-session-scope.ts';

// 多仓库流程里等待模型给出提交信息的上限（模型不回复就回落宿主草稿）。
const GIT_REPO_MESSAGE_TIMEOUT_MS = 120000;

// 会话对象的最小面（ai-session-store 的会话数据）。
type GitUiSession = {
    id?: string;
    archivedAt?: unknown;
    planMode?: boolean;
};
// 流镜像的最小面（syncStreamView 的活引用产物）。
type GitUiStreamView = {
    sessionId: string;
};
// Git 仓库探测结果的最小面。
type GitUiRepo = {
    available?: unknown;
    branch?: unknown;
};
// 动作元数据（ai-git.js 的 GIT_ACTIONS / OTHER_ACTIONS 条目子集）。
type GitUiActionMeta = {
    id: string;
    label: string;
    icon?: string;
    isGit?: boolean;
    requiresCognition?: boolean;
    msgIcon?: string;
};
// 右键菜单项（git 菜单的条目形状，含分组标题 / 分隔线）。
type GitUiMenuItem = {
    label?: string;
    icon?: string;
    action?: () => void;
    sep?: boolean;
    heading?: string;
};
type AIGitUiCtx = {
    el: { gitBtn: HTMLElement | null; };
    getGitRepo?: () => GitUiRepo | null;
    scopeRoot: () => string;
    currentScopeOf: (session: GitUiSession | null | undefined) => string;
    syncStreamView: () => GitUiStreamView | null;
    compactOf: (session: GitUiSession | null | undefined) => unknown;
    currentSession: () => GitUiSession | null;
    flash: (message: string, isError?: boolean) => void;
    ensureOpen: () => void;
    showNote: (note: string, isError?: boolean) => void;
    sendAppMessage: (msg: { kind: string; icon?: string; label: string; content: string; }) => Promise<boolean>;
    showContextMenu?: (items: ReadonlyArray<GitUiMenuItem>, x: number, y: number, gitRoot: string) => void;
    setGitFlowToken?: (sessionId: string | null | undefined, root: string) => void;
    getSettings?: () => Record<string, unknown> | null;
};

// 错误文本：catch 变量在严格模式下是 unknown，取 message 前先收窄。
function gitUiErrorText(error: unknown): string {
    if (error && typeof error === 'object' && 'message' in error) {
        const message = (error as {message?: unknown}).message;
        if (message) return String(message);
    }
    return String(error || '');
}

export function createAIGitUi(ctx: AIGitUiCtx) {
    const el = ctx.el;
    const getGitRepo = ctx.getGitRepo;
    const scopeRoot = ctx.scopeRoot;
    const currentScopeOf = ctx.currentScopeOf;
    const syncStreamView = ctx.syncStreamView;
    const compactOf = ctx.compactOf;
    const currentSession = ctx.currentSession;
    const flash = ctx.flash;
    const ensureOpen = ctx.ensureOpen;
    const showNote = ctx.showNote;
    const sendAppMessage = ctx.sendAppMessage;
    const showContextMenu = ctx.showContextMenu;
    const setGitFlowToken = ctx.setGitFlowToken;
    const getSettings = ctx.getSettings;
    // 「忙」判定与面板同源（ai-session-scope.js 的探针）：git-ui 只服务当前查看会话，
    // 流镜像即当前会话的流，按 id 比对避免误判。
    const isSessionBusy = createSessionBusyProbe({
        streamOf: (id: string) => {
            const live = syncStreamView();
            return live && live.sessionId === id ? live : null;
        },
        compactOf,
    });

    // ---------- Git 快捷操作 ----------

    let gitEntryState = {available: false, root: '', branch: '', multiRoot: false};
    // 附加目录判定只查工作区登记（不探测仓库），短缓存避免每次刷新都打后端。
    let multiRootCheckedAt = 0;

    // 主目录没有 Git 时也不能把入口藏掉：附加目录里可能有独立仓库（选择弹窗里会灰显说明）。
    function applyGitEntryVisibility() {
        if (!el.gitBtn) return;
        el.gitBtn.classList.toggle('hidden', !(gitEntryState.available || gitEntryState.multiRoot));
    }

    // 工作区变化（打开/关闭目录、仓库探测完成）后由 main.js 调用，决定 Git 图标是否出现。
    function refreshGitEntry() {
        if (!el.gitBtn) return;
        let repo = null;
        try {
            repo = getGitRepo ? getGitRepo() : null;
        } catch (e) {
            repo = null;
        }
        const root = scopeRoot();
        const available = !!(repo && repo.available && root);
        gitEntryState = {
            available,
            root,
            branch: aiTextOf(repo && repo.branch),
            multiRoot: gitEntryState.multiRoot,
        };
        applyGitEntryVisibility();
        void refreshMultiRootState(root);
    }

    // 有没有附加目录 = 有没有多仓库可选项；没有附加目录时零新增探测、沿用原单仓库流程。
    async function refreshMultiRootState(root: string) {
        const now = Date.now();
        if (now - multiRootCheckedAt < 5000) return;
        multiRootCheckedAt = now;
        const backend = resolveGitRepoBackend();
        if (!backend || !root) return;
        let has = false;
        try {
            has = await hasAdditionalWorkspaceRoots(backend, root);
        } catch (e) {
            // 忽略原因：附加目录判定失败时按「没有附加目录」处理，不打断用户。
            has = false;
        }
        if (has === gitEntryState.multiRoot) return;
        gitEntryState = {...gitEntryState, multiRoot: has};
        applyGitEntryVisibility();
    }

    function gitActionBlockedReason(session: GitUiSession | null | undefined): string {
        if (!session) return '没有可用的会话';
        if (session.archivedAt) return '当前会话已归档，请先取消归档再执行 Git 操作';
        if (session.planMode) return '计划模式下不能执行 Git 操作，请先退出计划模式';
        if (currentScopeOf(session) === 'read') return 'Git 操作需要写权限：请把底部权限切到「每次询问」或更高';
        return '';
    }

    // 所有快捷操作共用的门禁 + 发送：git 动作与「其他操作」只差 meta（图标 / 令牌 / 标签前缀）。
    function runAction(action: string, meta: GitUiActionMeta | null | undefined) {
        if (!meta) return;
        const active = currentSession();
        if (isSessionBusy(active ? active.id : undefined)) {
            flash('AI 正在生成，请等本轮结束后再执行快捷操作', true);
            return;
        }
        const session = currentSession();
        const blocked = gitActionBlockedReason(session);
        if (blocked) {
            ensureOpen();
            showNote(blocked, true);
            flash(blocked, true);
            return;
        }
        // 只有真正的 git 动作需要仓库；「其他操作」（维护认知索引 / 更新日志 / 维护文件大纲）
        // 中除更新日志外都不依赖 git，非 Git 工作区也应可用——只给 isGit 动作强制仓库检查。
        if (meta.isGit && !gitEntryState.available) {
            // 主目录没有 Git 时不隐藏入口：附加目录里可能有独立仓库。真正的仓库判定在多仓库
            // 流程里（没有附加目录 → 沿用原单仓库流程；一个仓库都没有 → 说明原因）。
            refreshGitEntry();
        }
        // Git 动作：工作区有附加目录时先问「本次要操作哪些仓库」，逐仓执行；否则沿用原单仓库流程。
        if (meta.isGit) {
            void runGitShortcut(action, meta, session as GitUiSession).catch((e) => {
                flash('Git 快捷操作失败：' + gitUiErrorText(e), true);
            });
            return;
        }
        // 「其他操作」（维护认知索引 / 更新日志 / 维护文件大纲）不依赖 git，原流程不变。
        const prompt = buildGitActionPrompt(action, {
            root: gitEntryState.root || scopeRoot(),
            branch: gitEntryState.branch,
        });
        if (!prompt) return;
        ensureOpen();
        sendAppMessage({
            kind: 'git',
            icon: meta.msgIcon,
            label: '快捷操作 · ' + meta.label,
            content: prompt,
        }).then((sent) => {
            if (!sent) flash('快捷操作未能发送，请检查模型配置或当前会话状态', true);
        }).catch((e) => flash('快捷操作发送失败：' + ((e && e.message) || e), true));
    }

    // Git 快捷动作：有多仓库候选时先弹选择界面，确认后由**宿主受控执行**逐仓提交 / 推送。
    async function runGitShortcut(action: string, meta: GitUiActionMeta, session: GitUiSession) {
        const outcome = await runGitShortcutFlow({
            action: action as GitShortcutAction,
            sessionId: String((session as GitUiSession).id || ''),
            sessionRoot: gitEntryState.root || scopeRoot(),
            backend: resolveGitRepoBackend(),
            flash,
            proposeMessages: (plan: GitRepoPlan) => requestGitCommitMessages(plan),
            currentSessionId: () => String((currentSession() || {}).id || ''),
        });
        if (outcome === 'executed' || outcome === 'cancelled' || outcome === 'failed') return;
        if (outcome === 'no-repo') {
            flash('当前工作区的主目录与附加目录里都没有 Git 仓库', true);
            return;
        }
        // legacy / single-main：沿用原单仓库流程（单目录体验不变，不多问一句）。
        // 先刷新一次入口状态：分支等字段要与刚探测到的仓库一致。
        if (outcome === 'single-main') refreshGitEntry();
        await sendLegacyGitPrompt(action, meta, session, outcome !== 'single-main');
    }

    // 多仓库流程里模型的唯一职责：产出提交信息（可选指认要提交哪些文件）。
    // 目标（仓库 / 分支 / 远端 / 目标分支）由宿主冻结并执行，模型不碰。
    async function requestGitCommitMessages(plan: GitRepoPlan): Promise<string> {
        const session = currentSession();
        if (!session) return '';
        const history = (session as unknown as {messages?: unknown}).messages;
        const from = Array.isArray(history) ? history.length : 0;
        const prompt = buildGitRepoMessagePrompt(plan);
        if (!prompt) return '';
        ensureOpen();
        let sent = false;
        try {
            sent = await sendAppMessage({
                kind: 'git',
                icon: 'git-commit',
                label: 'Git 快捷操作 · 生成提交信息',
                content: prompt,
            });
        } catch (e) {
            // 忽略原因：模型这一轮没跑起来不是致命错误——宿主草稿兜底，用户还能改写。
            sent = false;
        }
        if (!sent) return '';
        return waitForAssistantMessage(session, from, GIT_REPO_MESSAGE_TIMEOUT_MS);
    }

    // 原单仓库流程：保留「不在 Git 仓库内」的检查与一次性窄豁免令牌。
    async function sendLegacyGitPrompt(action: string, meta: GitUiActionMeta, session: GitUiSession, requireAvailable: boolean) {
        if (requireAvailable && !gitEntryState.available) {
            refreshGitEntry();
            if (!gitEntryState.available) {
                flash('当前工作区不在 Git 仓库内', true);
                return false;
            }
        }
        const prompt = buildGitActionPrompt(action, {
            root: gitEntryState.root || scopeRoot(),
            branch: gitEntryState.branch,
        });
        if (!prompt) return false;
        // 一次性窄豁免：auto 档下常规 git 写命令（add/commit/push/pull）免逐条审批。
        // 令牌按会话归属、15 分钟过期；危险变体与项目规则仍照常拦截（见 ai-panel.js approveCommandForRun）。
        // blocked 门禁已保证 session 非空（无会话时 gitActionBlockedReason 返回提示并提前返回）
        if (setGitFlowToken) setGitFlowToken((session as GitUiSession).id, gitEntryState.root);
        ensureOpen();
        try {
            const sent = await sendAppMessage({
                kind: 'git',
                icon: meta.msgIcon,
                label: 'Git 快捷操作 · ' + meta.label,
                content: prompt,
            });
            if (!sent) flash('快捷操作未能发送，请检查模型配置或当前会话状态', true);
            return sent;
        } catch (e) {
            flash('快捷操作发送失败：' + gitUiErrorText(e), true);
            return false;
        }
    }


    function runGitAction(action: string) {
        runAction(action, GIT_ACTIONS.find((item) => item.id === action));
    }

    function runOtherAction(action: string) {
        runAction(action, OTHER_ACTIONS.find((item) => item.id === action));
    }

    function cognitionEnabled() {
        try {
            const settings = getSettings ? getSettings() : null;
            return !!(settings && settings.aiCognition === true);
        } catch (e) {
            return false;
        }
    }

    function showGitMenu() {
        if (!el.gitBtn || !showContextMenu) return;
        refreshGitEntry();
        // 主目录没 Git 但附加目录里有仓库时不拦：附加目录判定由 refreshGitEntry 异步预热，
        // 入口按钮的显隐也已经用同一份状态（见 applyGitEntryVisibility）。
        if (!gitEntryState.available && !gitEntryState.multiRoot) {
            flash('当前工作区不在 Git 仓库内', true);
            return;
        }
        
        const items: Array<{ label: string; icon: string; action: () => void; } | { sep: boolean; } | { heading: string; }> = GIT_ACTIONS.map((action) => ({
            label: action.label,
            icon: action.icon,
            action: () => runGitAction(action.id),
        }));
        // 「其他操作」分组：只在该组有可见项时显示标题（维护认知索引随开关显隐）。
        const others = OTHER_ACTIONS.filter((action) => !action.requiresCognition || cognitionEnabled());
        if (others.length) {
            items.push({sep: true});
            items.push({heading: '其他操作'});
            for (const action of others) {
                items.push({
                    label: action.label,
                    icon: action.icon,
                    action: () => runOtherAction(action.id),
                });
            }
        }
        const rect = el.gitBtn.getBoundingClientRect();
        showContextMenu(items, rect.left - 40, rect.bottom + 4, gitEntryState.root);
    }
    return {refreshGitEntry, gitActionBlockedReason, runGitAction, showGitMenu};
}
