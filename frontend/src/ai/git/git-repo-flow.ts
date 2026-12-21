// ai/git/git-repo-flow.ts：快捷 Git 的多仓库流程编排（探测 → 选择 → 冻结 → 复核 → **宿主受控执行** → 结果表）。
//
// 只在「当前会话的工作区还有附加目录」时启用；没有附加目录就零新增探测、沿用原单仓库流程。
// 探测是只读的：逐个登记目录查一次工作树顶层 / 分支 / 上游 / HEAD，不递归、不联网、不写盘。
// 远端只取**远端名**；远端地址（含凭据）从不进入界面、计划与提示词。
//
// 执行是宿主受控的：commit / push 全部走后端绑定（git-repo-exec.ts 的执行器）,
// 目标（仓库 / 分支 / 远端 / 目标分支）一律取自冻结计划，模型只提供提交信息文本。

import {
    buildGitRepoCandidates,
    defaultGitRepoSelection,
    gitRepoPathKey,
    type GitRepoCandidate,
    type GitRepoProbe,
    type GitRepoRootRef,
    type GitShortcutAction,
} from './git-repo-candidates.ts';
import {
    freezeGitRepoPlan,
    gitRepoPlanContextProblems,
    verifyGitRepoPlan,
    type GitRepoConfirmedTarget,
    type GitRepoPlan,
    type GitRepoPlanContext,
} from './git-repo-plan.ts';
import {
    executeGitRepoPlan,
    retryGitRepoPush,
    type GitRepoExecPort,
    type GitRepoExecReceipt,
    type GitRepoExecResult,
    type GitRepoOutcome,
} from './git-repo-exec.ts';
import {
    openGitRepoSelector,
    openGitRepoTargetPicker,
    type GitRepoSelection,
    type GitRepoSelectorOptions,
    type GitRepoTargetAnswer,
    type GitRepoTargetRequest,
} from './git-repo-select.ts';
import {resolveGitCommitMessages, type GitRepoCommitMessages} from './git-repo-msg.ts';
import {openGitRepoConfirmDialog, type GitRepoConfirmAnswer, type GitRepoConfirmOptions} from './git-repo-confirm.ts';
import {openGitRepoResultDialog, type GitRepoResultOptions} from './git-repo-result.ts';
import {el} from '../../core/dom.ts';
import {createButton, createModal} from '../../core/ui/public.ts';

export type GitRepoBackend = {
    WorkspaceProfiles?: () => Promise<unknown>;
    GitStatusFor?: (dir: string) => Promise<unknown>;
    GitBranchesFor?: (dir: string, includeRemote: boolean) => Promise<unknown>;
    /** 宿主受控执行：列出待提交路径（仓库相对路径）。 */
    GitChangedPathsFor?: (dir: string) => Promise<unknown>;
    /** 宿主签发短期执行票据（校验窗口 / 工作区 / 配置修订 / 仓库 / 分支 / HEAD / 文件集合 / 推送目标）。 */
    GitPrepareRepoExec?: (grant: unknown) => Promise<unknown>;
    /** 宿主受控执行：提交并推送到显式远端 / 分支（需票据）。 */
    GitCommitAndPushToFor?: (token: string, dir: string, message: string, paths: string[], remote: string, branch: string) => Promise<unknown>;
    /** 宿主受控执行：只提交（需票据）。 */
    GitCommitOnlyFor?: (token: string, dir: string, message: string, paths: string[]) => Promise<unknown>;
    /** 宿主受控执行：只推送到显式远端 / 分支（需票据）。 */
    GitPushToFor?: (token: string, dir: string, remote: string, branch: string) => Promise<unknown>;
    /** 宿主受控执行：只读核实远端分支 SHA（需票据）。 */
    GitRemoteBranchHead?: (token: string, dir: string, remote: string, branch: string) => Promise<unknown>;
};

type RawProfile = {
    id: string;
    revision: number;
    major: string;
    roots: {id: string; alias: string; path: string}[];
};

export type GitWorkspaceRoots = {
    workspaceId: string;
    revision: number;
    roots: GitRepoRootRef[];
};

export type GitShortcutFlowCtx = {
    action: GitShortcutAction;
    sessionId: string;
    sessionRoot: string;
    backend: GitRepoBackend | null;
    flash: (message: string, isError?: boolean) => void;
    /** 选择界面 / 目标确认的注入口（默认用真实弹窗；测试可替换）。 */
    openSelector?: (options: GitRepoSelectorOptions) => Promise<GitRepoSelection | null>;
    openTarget?: (request: GitRepoTargetRequest) => Promise<GitRepoTargetAnswer>;
    /** 执行前确认表（可改写提交信息）。 */
    openConfirm?: (options: GitRepoConfirmOptions) => Promise<GitRepoConfirmAnswer>;
    /** 执行后逐仓结果表。 */
    openResult?: (options: GitRepoResultOptions) => Promise<void>;
    /** 某仓失败后是否继续剩余仓库（用户明确选择）。 */
    openContinue?: (remaining: number) => Promise<boolean>;
    /** 模型给提交信息（拿不到就回落宿主草稿）。 */
    proposeMessages?: (plan: GitRepoPlan) => Promise<string>;
    /** 当前会话 ID（执行前复核用：会话换了本次计划作废）。 */
    currentSessionId?: () => string;
};

export type GitShortcutFlowOutcome =
    | 'legacy'
    | 'single-main'
    | 'executed'
    | 'cancelled'
    | 'no-repo'
    | 'failed';

function recordOf(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
};

function textOf(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
};

// 与候选模块共用同一路径比较键（分隔符归一 + Windows 大小写折叠）：
// 会话作用域根是正斜杠、后端档案路径是反斜杠，各写一份会在 Windows 上互相匹配不上。
const pathKey = gitRepoPathKey;;

/** 从后端回包里取出工作区登记目录（主目录 + 附加目录）。 */
export function parseWorkspaceProfiles(raw: unknown): RawProfile[] {
    if (!Array.isArray(raw)) return [];
    const out: RawProfile[] = [];
    for (const item of raw) {
        const profile = recordOf(item);
        if (!profile) continue;
        const id = textOf(profile.id);
        const major = textOf(profile.major);
        if (!id || !major || !Array.isArray(profile.roots)) continue;
        const roots: RawProfile['roots'] = [];
        for (const root of profile.roots) {
            const member = recordOf(root);
            if (!member) continue;
            const rootId = textOf(member.id);
            const alias = textOf(member.alias);
            const path = textOf(member.path);
            if (!rootId || !path) continue;
            roots.push({id: rootId, alias: alias || pathId(path), path});
        }
        if (!roots.some((root) => root.id === major)) continue;
        out.push({id, revision: Number(profile.revision) || 0, major, roots});
    }
    return out;
}

function pathId(path: string): string {
    const parts = String(path || '').replace(/[\\/]+$/, '').split(/[\\/]/);
    return parts[parts.length - 1] || path;
}

/**
 * 取当前会话工作区的登记目录；没有附加目录时返回 null（调用方据此走原单仓库流程，零新增探测）。
 */
export async function resolveWorkspaceRoots(backend: GitRepoBackend | null, sessionRoot: string): Promise<GitWorkspaceRoots | null> {
    if (!backend || typeof backend.WorkspaceProfiles !== 'function') return null;
    const root = textOf(sessionRoot);
    if (!root) return null;
    let raw: unknown;
    try {
        raw = await backend.WorkspaceProfiles();
    } catch {
        return null;
    }
    const profiles = parseWorkspaceProfiles(raw);
    const key = pathKey(root);
    for (const profile of profiles) {
        const major = profile.roots.find((item) => item.id === profile.major);
        if (!major || pathKey(major.path) !== key) continue;
        const roots = profile.roots.map((item) => ({
            id: item.id,
            alias: item.alias,
            path: item.path,
            major: item.id === profile.major,
        }));
        // 只有主目录 = 没有附加目录：不新增任何探测。
        if (roots.length <= 1) return null;
        return {workspaceId: profile.id, revision: profile.revision, roots};
    }
    return null;
}

/** 宿主绑定面：Wails v3 的 backend 代理挂在 window.__backend / window.go.main.App。 */
export function resolveGitRepoBackend(): GitRepoBackend | null {
    const scope = globalThis as unknown as {
        __backend?: GitRepoBackend;
        go?: {main?: {App?: GitRepoBackend}};
    };
    const direct = scope && typeof scope === 'object' ? scope.__backend : undefined;
    if (direct && typeof direct.WorkspaceProfiles === 'function') return direct;
    const app = scope && scope.go && scope.go.main ? scope.go.main.App : undefined;
    if (app && typeof app.WorkspaceProfiles === 'function') return app;
    return null;
}

/** 是否存在附加目录（用于快捷入口的显隐：主目录没 Git 也不能把入口藏掉）。 */
export async function hasAdditionalWorkspaceRoots(backend: GitRepoBackend | null, sessionRoot: string): Promise<boolean> {
    return !!(await resolveWorkspaceRoots(backend, sessionRoot));
}

/** 只读探测一个登记目录：工作树顶层 / 分支 / HEAD / 上游 / 待推数量 / 远端名。 */
export async function probeWorkspaceRepo(backend: GitRepoBackend, path: string, action: GitShortcutAction): Promise<GitRepoProbe> {
    const status = recordOf(await safeCall(() => backend.GitStatusFor?.(path)));
    const branches = recordOf(await safeCall(() => backend.GitBranchesFor?.(path, false)));
    const available = status?.available === true || branches?.available === true;
    if (!available) {
        // 统一成「未使用 Git」：界面与提示词里不暴露后端原始措辞，目录不可用等原因另行说明。
        const raw = textOf(status?.reason) || textOf(branches?.reason);
        const reason = !raw || raw.includes('不在 git 仓库') ? '未使用 Git' : raw;
        return {available: false, reason};
    }
    const local = Array.isArray(branches?.local) ? branches.local : [];
    const current = local.find((item) => {
        const entry = recordOf(item);
        return !!entry && entry.current === true;
    });
    const upstream = textOf(current && recordOf(current)?.upstream);
    const aheadRaw = current && recordOf(current)?.ahead;
    const ahead = typeof aheadRaw === 'number' && Number.isFinite(aheadRaw) ? aheadRaw : null;
    const branch = textOf(status?.branch) || textOf(branches?.current);
    const head = textOf(status?.head);
    const probe: GitRepoProbe = {
        available: true,
        root: textOf(status?.root) || textOf(branches?.root) || path,
        branch,
        head: head && head !== '(initial)' ? head : '',
        upstream,
        ahead,
        detached: branch === 'HEAD',
    };
    // 无上游且本次动作需要推送目标时，才多查一次远端名（默认不查，保持探测最小化）。
    if (!upstream && (action === 'push' || action === 'commit-push' || action === 'pull')) {
        const withRemote = recordOf(await safeCall(() => backend.GitBranchesFor?.(path, true)));
        const remotes = Array.isArray(withRemote?.remote) ? withRemote.remote : [];
        const names = new Set<string>();
        for (const item of remotes) {
            const name = textOf(recordOf(item)?.name);
            const slash = name.indexOf('/');
            if (slash > 0) names.add(name.slice(0, slash));
        }
        // 已配置的远端名（git remote）：没有抓过分支的远端也在列表里。
        const configured = Array.isArray(withRemote?.remotes) ? withRemote.remotes : [];
        for (const item of configured) {
            const name = textOf(item);
            if (name) names.add(name);
        }
        probe.remotes = [...names];
    }
    return probe;
}

async function safeCall(fn: () => Promise<unknown> | undefined): Promise<unknown> {
    try {
        return await fn();
    } catch {
        // 忽略原因：探测失败按「不可用」处理（不弹窗打断用户），失败详情由调用方按不可用展示。
        return undefined;
    }
}
function stringList(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const out: string[] = [];
    for (const item of value) {
        const text = textOf(item);
        if (text) out.push(text);
    }
    return out;
}

function errorText(error: unknown): string {
    if (error && typeof error === 'object' && 'message' in error) {
        const message = (error as {message?: unknown}).message;
        if (message) return String(message);
    }
    return String(error || '');
}

/** 后端回执 → 执行器回执（字段与 Go 侧 GitRepoExecResult 同形）。 */
export function parseGitExecReceipt(raw: unknown): GitRepoExecReceipt {
    const record = recordOf(raw);
    if (!record) return {ok: false, success: false, error: '后端没有返回执行回执'};
    const success = record.success === true;
    return {
        ok: success,
        success,
        output: textOf(record.output),
        committed: record.committed === true,
        commitSha: textOf(record.commitSha),
        parentSha: textOf(record.parentSha),
        nothingToCommit: record.nothingToCommit === true,
        committedPaths: stringList(record.committedPaths),
        uncommittedPaths: stringList(record.uncommittedPaths),
        pushed: record.pushSucceeded === true,
        pushSucceeded: record.pushSucceeded === true,
        pushOutput: textOf(record.pushOutput),
        remote: textOf(record.remote),
        branch: textOf(record.branch),
        remoteHeadSha: textOf(record.remoteHeadSha),
        remoteHeadKnown: record.remoteHeadKnown === true,
    };
}

/**
 * 执行端口：把后端绑定包成执行器要的形状。
 *
 * 端口参数只来自冻结计划（root / 分支 / 远端 / 目标分支 / 提交路径），
 * 模型给的任何东西都进不来这里——范围约束在这里被强制。
 */
export function createGitRepoExecPort(backend: GitRepoBackend, action: GitShortcutAction, token: string): GitRepoExecPort {
    return {
        inspect: async (root: string) => {
            const probe = await probeWorkspaceRepo(backend, root, action);
            if (!probe.available) return null;
            return {branch: probe.branch, head: probe.head, upstream: probe.upstream};
        },
        changedPaths: async (root: string) => changedPathsOf(backend, root),
        commitAndPush: async (request) => {
            if (!backend.GitCommitAndPushToFor) {
                throw new Error('当前后端不支持宿主受控提交推送（缺少 GitCommitAndPushToFor）');
            }
            return parseGitExecReceipt(await backend.GitCommitAndPushToFor(
                token, request.root, request.message, request.paths, request.remote, request.branch));
        },
        commit: async (request) => {
            if (!backend.GitCommitOnlyFor) {
                throw new Error('当前后端不支持宿主受控提交（缺少 GitCommitOnlyFor）');
            }
            return parseGitExecReceipt(await backend.GitCommitOnlyFor(token, request.root, request.message, request.paths));
        },
        push: async (request) => {
            if (!backend.GitPushToFor) {
                throw new Error('当前后端不支持宿主受控推送（缺少 GitPushToFor）');
            }
            return parseGitExecReceipt(await backend.GitPushToFor(token, request.root, request.remote, request.branch));
        },
        remoteHead: async (request) => {
            if (!backend.GitRemoteBranchHead) {
                return {sha: '', known: false, error: '当前后端不支持远端核实（缺少 GitRemoteBranchHead）'};
            }
            try {
                const sha = await backend.GitRemoteBranchHead(token, request.root, request.remote, request.branch);
                return {sha: textOf(sha), known: true};
            } catch (error) {
                // 没核实到就是「不知道」，不能当成「远端没有」。
                return {sha: '', known: false, error: errorText(error)};
            }
        },
    };
}

async function changedPathsOf(backend: GitRepoBackend, root: string): Promise<string[]> {
    if (!backend.GitChangedPathsFor) return [];
    try {
        return stringList(await backend.GitChangedPathsFor(root));
    } catch {
        return [];
    }
}

/** 分支候选：本地分支 + 远端分支（远端分支是 remote/branch 形态）。 */
export async function branchChoices(backend: GitRepoBackend, root: string): Promise<string[]> {
    const record = recordOf(await safeCall(() => backend.GitBranchesFor?.(root, true)));
    if (!record) return [];
    const out: string[] = [];
    const local = Array.isArray(record.local) ? record.local : [];
    for (const item of local) {
        const name = textOf(recordOf(item)?.name);
        if (name) out.push(name);
    }
    const remote = Array.isArray(record.remote) ? record.remote : [];
    for (const item of remote) {
        const name = textOf(recordOf(item)?.name);
        if (name) out.push(name);
    }
    return out;
}

/** 某仓失败后是否继续剩余仓库（用户明确选择，不自动继续）。 */
export function openGitRepoContinueDialog(remaining: number): Promise<boolean> {
    return new Promise((resolve) => {
        let settled = false;
        const finish = (value: boolean) => {
            if (settled) return;
            settled = true;
            resolve(value);
        };
        const body = el('div', 'ai-git-repo-continue');
        body.style.width = '420px';
        body.style.padding = '12px';
        body.append(el('p', '', '有仓库执行失败，剩余 ' + remaining + ' 个仓库尚未执行。是否继续执行剩余仓库？'));
        let closeModal: (() => void) | null = null;
        const stopButton = createButton({label: '停止', onClick: () => {
            finish(false);
            closeModal?.();
        }});
        const goButton = createButton({label: '继续执行剩余仓库', variant: 'primary', onClick: () => {
            finish(true);
            closeModal?.();
        }});
        const modal = createModal({
            id: 'ai-git-repo-continue',
            mask: 'auto',
            ariaLabel: '是否继续执行剩余仓库',
            restoreFocus: true,
            onClose: () => finish(false),
        });
        closeModal = () => modal.close();
        modal.open({title: '本次 Git 执行', body: [body], footer: [stopButton, goButton]});
    });
}

/** 执行 + 失败后由用户决定是否继续剩余仓库。 */
async function runWithContinuation(
    plan: GitRepoPlan,
    port: GitRepoExecPort,
    options: {messageFor: (entry: GitRepoPlan['entries'][number]) => string; continueOnFailure?: boolean},
    askContinue: (remaining: number) => Promise<boolean>,
): Promise<GitRepoExecResult> {
    let result = await executeGitRepoPlan(plan, port, options);
    while (result.stopped) {
        const last = result.outcomes[result.outcomes.length - 1];
        // 外部变化（needs-confirmation）不是「某仓失败」：本次计划作废，要重新确认，不在这里追问。
        if (!last || last.state === 'needs-confirmation') break;
        const done = new Set(result.outcomes.map((item) => item.candidateId));
        const remaining = plan.entries.filter((entry) => !done.has(entry.candidateId));
        if (!remaining.length) break;
        const go = await askContinue(remaining.length);
        if (!go) break;
        const sub = await executeGitRepoPlan({...plan, entries: remaining}, port, {...options, continueOnFailure: true});
        result = {outcomes: result.outcomes.concat(sub.outcomes), stopped: sub.stopped};
    }
    return result;
}
/** 候选 → 探测结果：可用候选按工作树顶层匹配，不可用候选按登记目录路径匹配。 */
function probeForCandidate(
    candidate: GitRepoCandidate,
    probes: Map<string, GitRepoProbe>,
): GitRepoProbe | undefined {
    const key = pathKey(candidate.root);
    for (const probe of probes.values()) {
        if (probe.available && pathKey(probe.root || '') === key) return probe;
    }
    return probes.get(key);
}

function actionCommits(action: GitShortcutAction): boolean {
    return action === 'commit' || action === 'commit-push';
}

/**
 * 快捷 Git 流程（多仓库）：
 *
 *   legacy      —— 没有附加目录，沿用原单仓库流程（零新增探测）；
 *   single-main —— 只有主仓库一个候选，沿用原流程（不多问一句）；
 *   cancelled   —— 用户取消 / 空选 / 外部变化，什么都不执行；
 *   executed    —— 宿主受控执行完成（结果在逐仓结果表里）；
 *   failed      —— 后端不支持受控执行等硬失败。
 */
export async function runGitShortcutFlow(ctx: GitShortcutFlowCtx): Promise<GitShortcutFlowOutcome> {
    const backend = ctx.backend;
    if (!backend) return 'legacy';
    // 拉取不在宿主受控票据范围内：沿用原单仓库流程（零新增探测）。
    if (ctx.action === 'pull') return 'legacy';
    const workspace = await resolveWorkspaceRoots(backend, ctx.sessionRoot);
    if (!workspace) return 'legacy';

    const probes = new Map<string, GitRepoProbe>();
    for (const root of workspace.roots) {
        probes.set(pathKey(root.path), await probeWorkspaceRepo(backend, root.path, ctx.action));
    }
    const candidates = buildGitRepoCandidates(workspace.roots, (ref) => probes.get(pathKey(ref.path)), ctx.action);
    const selectable = candidates.filter((item) => item.available);
    if (!selectable.length) return 'no-repo';
    // 只有主仓库时沿用原流程（不多问一句，也不新增探测）；已核实主仓库就是唯一候选。
    if (selectable.length === 1 && selectable[0].major) return 'single-main';

    const openSelector = ctx.openSelector || openGitRepoSelector;
    const selection = await openSelector({
        action: ctx.action,
        candidates,
        preselected: defaultGitRepoSelection(candidates),
    });
    if (!selection || !selection.candidateIds.length) return 'cancelled';

    // 目标不明的仓库：本次流程内单独确认远端与分支；取消 = 什么都不执行。
    const confirmed: Record<string, GitRepoConfirmedTarget> = {};
    for (const id of selection.candidateIds) {
        const candidate = candidates.find((item) => item.id === id);
        if (!candidate || candidate.target.state !== 'needs-target') continue;
        const openTarget = ctx.openTarget || openGitRepoTargetPicker;
        const probe = probeForCandidate(candidate, probes);
        const answer = await openTarget({
            name: candidate.name,
            branch: candidate.target.branch,
            remotes: probe?.remotes || [],
            branches: await branchChoices(backend, candidate.root),
        });
        if (!answer) return 'cancelled';
        confirmed[id] = answer;
    }

    // 本次要提交的路径由宿主自己算（模型不参与决定范围）。
    const heads: Record<string, string> = {};
    const upstreams: Record<string, string> = {};
    const commitPaths: Record<string, string[]> = {};
    for (const candidate of candidates) {
        const probe = probeForCandidate(candidate, probes);
        if (probe?.head) heads[candidate.id] = probe.head;
        if (probe?.upstream) upstreams[candidate.id] = probe.upstream;
    }
    if (actionCommits(ctx.action)) {
        if (typeof backend.GitChangedPathsFor !== 'function') {
            ctx.flash('当前后端不支持列出待提交路径，无法做宿主受控提交', true);
            return 'failed';
        }
        for (const id of selection.candidateIds) {
            const candidate = candidates.find((item) => item.id === id);
            if (!candidate) continue;
            commitPaths[id] = await changedPathsOf(backend, candidate.root);
        }
    }

    const plan = freezeGitRepoPlan({
        sessionId: ctx.sessionId,
        workspaceId: workspace.workspaceId,
        configRevision: workspace.revision,
        action: ctx.action,
        styleRoot: ctx.sessionRoot,
        candidates,
        selectedIds: selection.candidateIds,
        confirmedTargets: confirmed,
        heads,
        upstreams,
        commitPaths,
    });

    // 执行前复核：会话 / 工作区 / 配置版本 + 分支 / HEAD / 上游。
    // 工作区配置在这里**重新读一次**：配置被改过 / 被移除 → 本次计划作废。
    const liveWorkspace = await resolveWorkspaceRoots(backend, ctx.sessionRoot);
    const problems = gitRepoPlanContextProblems(plan, {
        sessionId: ctx.currentSessionId ? ctx.currentSessionId() : ctx.sessionId,
        workspaceId: liveWorkspace ? liveWorkspace.workspaceId : '',
        configRevision: liveWorkspace ? liveWorkspace.revision : 0,
    });
    const verification = await verifyGitRepoPlan(plan, async (root) => {
        const probe = await probeWorkspaceRepo(backend, root, ctx.action);
        return {branch: probe.branch, head: probe.head, upstream: probe.upstream};
    });
    problems.push(...verification.problems);
    if (problems.length) {
        ctx.flash('仓库状态已变化，请重新选择：' + problems.join('；'), true);
        return 'cancelled';
    }

    // 提交信息：模型协助，宿主兜底，用户在确认表里最终拍板。
    const proposals = await resolveGitCommitMessages(plan, {propose: ctx.proposeMessages});
    // 模型指认的文件子集已经按宿主持有的真实改动清单校验过，写回计划——
    // 计划是执行范围的事实来源。
    for (const entry of plan.entries) {
        const files = proposals.files[entry.candidateId];
        if (files && files.length) entry.commitPaths = files;
    }
    const openConfirm = ctx.openConfirm || openGitRepoConfirmDialog;
    const answer = await openConfirm({plan, messages: proposals.messages});
    if (!answer) return 'cancelled';

    // 宿主签发短期执行票据：把窗口 / 工作区 / 配置修订 / 勾选仓库 / 分支 / HEAD /
    // 文件集合 / 推送目标冻结在宿主侧；后续每个执行绑定都必须携带该票据。
    if (typeof backend.GitPrepareRepoExec !== 'function') {
        ctx.flash('当前后端不支持宿主受控执行（缺少 GitPrepareRepoExec）', true);
        return 'failed';
    }
    let token = '';
    try {
        token = textOf(await backend.GitPrepareRepoExec({
            sessionId: plan.sessionId,
            workspaceId: plan.workspaceId,
            configRevision: plan.configRevision,
            action: plan.action,
            styleRoot: plan.styleRoot,
            entries: plan.entries.map((entry) => ({
                candidateId: entry.candidateId,
                name: entry.name,
                root: entry.root,
                branch: entry.branch,
                remote: entry.remote,
                remoteBranch: entry.remoteBranch,
                upstream: entry.upstream,
                expectedHead: entry.expectedHead,
                commitPaths: [...entry.commitPaths],
            })),
        }));
    } catch (error) {
        ctx.flash('Git 执行授权失败：' + errorText(error), true);
        return 'failed';
    }
    if (!token) {
        ctx.flash('Git 执行授权失败：宿主没有签发执行票据', true);
        return 'failed';
    }
    // 宿主受控执行：commit / push 全部走后端绑定，参数取自冻结计划 + 宿主票据。
    const port = createGitRepoExecPort(backend, ctx.action, token);
    let result: GitRepoExecResult;
    try {
        result = await runWithContinuation(
            plan,
            port,
            // 确认框只回传用户改写的条目；未改写的沿用宿主草稿（模型提议 / 兜底文本），
            // 不能因确认回包缺项而当「没有提交信息」失败。
            {messageFor: (entry) => answer.messages[entry.candidateId] || proposals.messages[entry.candidateId] || ''},
            ctx.openContinue || openGitRepoContinueDialog,
        );
    } catch (error) {
        ctx.flash('Git 执行失败：' + errorText(error), true);
        return 'failed';
    }

    const openResult = ctx.openResult || openGitRepoResultDialog;
    await openResult({
        plan,
        outcomes: result.outcomes,
        candidates: candidates.map((item) => ({id: item.id, name: item.name})),
        onRetry: async (outcome: GitRepoOutcome) => {
            try {
                return await retryGitRepoPush(outcome, plan, port);
            } catch (error) {
                ctx.flash('重试推送失败：' + errorText(error), true);
                return null;
            }
        },
    });
    return 'executed';
}