// ai/git/git-repo-plan.ts：快捷 Git 的「本次执行计划」冻结与复核（纯函数，无 DOM、无后端）。
//
// 计划冻结用户本次确认的范围：工作区、配置版本、会话、动作、逐仓的工作树 / 分支 /
// 目标远端 / 目标分支 / 执行前 HEAD / 本次要提交的路径。
// 复核在执行前比对实时状态（分支 / HEAD / 上游），外部变化一律判为需要确认，不静默继续。
// 计划里的远端只有**远端名**（origin / upstream），没有地址，也就没有凭据。
//
// 计划是**宿主受控执行**的唯一事实来源：执行器只认计划里的仓库集合、分支与推送目标，
// 模型不参与决定目标（方案 §4.7.5 / §4.7.1）。

import type {GitRepoCandidate, GitShortcutAction} from './git-repo-candidates.ts';

export type GitRepoPlanEntry = {
    candidateId: string;
    name: string;
    /** 真实工作树顶层（提交与推送都在这里执行，不按文件夹拆分历史）。 */
    root: string;
    branch: string;
    /** 目标远端名（不是地址）。 */
    remote: string;
    /** 目标分支。 */
    remoteBranch: string;
    /** 冻结时的上游（remote/branch 形态）；空串 = 当时没有上游。 */
    upstream: string;
    /** 执行前的 HEAD；空串 = 尚无提交的新仓库。 */
    expectedHead: string;
    /** 待推提交数；null = 不可核实。 */
    pending: number | null;
    /** 本次要纳入提交的路径（仓库相对路径）；空数组 = 本次不提交（只推送）。 */
    commitPaths: string[];
};

export type GitRepoPlan = {
    sessionId: string;
    /** 工作区配置 ID（多源工作区）；单目录时为空串。 */
    workspaceId: string;
    /** 工作区配置修订号；配置变了本次计划作废。 */
    configRevision: number;
    action: GitShortcutAction;
    /** 通用偏好（提交风格等）只从主目录读一次。 */
    styleRoot: string;
    createdAt: number;
    entries: GitRepoPlanEntry[];
};

export type GitRepoConfirmedTarget = {remote: string; remoteBranch: string};

export type GitRepoPlanInput = {
    sessionId: string;
    workspaceId?: string;
    configRevision?: number;
    action: GitShortcutAction;
    styleRoot: string;
    candidates: GitRepoCandidate[];
    selectedIds: string[];
    /** 用户在本次流程里明确确认的远端 / 分支（按候选 ID）。 */
    confirmedTargets?: Record<string, GitRepoConfirmedTarget>;
    /** 探测到的执行前 HEAD（按候选 ID）；缺省视为空串（尚无提交）。 */
    heads?: Record<string, string>;
    /** 探测到的上游（按候选 ID）。 */
    upstreams?: Record<string, string>;
    /** 本次要提交的路径（按候选 ID，仓库相对路径）。 */
    commitPaths?: Record<string, string[]>;
    now?: number;
};

/** 冻结计划：只收本次勾选的候选，顺序按候选列表（主目录优先）。 */
export function freezeGitRepoPlan(input: GitRepoPlanInput): GitRepoPlan {
    const selected = new Set(input.selectedIds || []);
    const confirmed = input.confirmedTargets || {};
    const entries: GitRepoPlanEntry[] = [];
    for (const candidate of input.candidates || []) {
        if (!selected.has(candidate.id)) continue;
        const override = confirmed[candidate.id];
        const remote = (override && override.remote) || candidate.target.remote || '';
        const remoteBranch = (override && override.remoteBranch) || candidate.target.remoteBranch || '';
        entries.push({
            candidateId: candidate.id,
            name: candidate.name,
            root: candidate.root,
            branch: candidate.target.branch,
            remote,
            remoteBranch,
            upstream: String((input.upstreams || {})[candidate.id] || ''),
            expectedHead: String((input.heads || {})[candidate.id] || ''),
            pending: candidate.target.pending,
            commitPaths: [...((input.commitPaths || {})[candidate.id] || [])],
        });
    }
    return {
        sessionId: input.sessionId || '',
        workspaceId: input.workspaceId || '',
        configRevision: Number(input.configRevision) || 0,
        action: input.action,
        styleRoot: input.styleRoot || '',
        createdAt: input.now ?? Date.now(),
        entries,
    };
}

export type GitRepoLiveState = {branch?: string; head?: string; upstream?: string} | null;
export type GitRepoStateReader = (root: string) => Promise<GitRepoLiveState>;

export type GitRepoPlanVerification = {ok: boolean; problems: string[]};

/**
 * 执行前复核：当前分支、HEAD、上游必须与冻结时一致；不一致 = 外部变化，先停下确认。
 * 「提交并推送」允许 HEAD 在执行中按计划变化，但变化必须发生在计划之内（由执行器另行校验）。
 */
export async function verifyGitRepoPlan(plan: GitRepoPlan, read: GitRepoStateReader): Promise<GitRepoPlanVerification> {
    const problems: string[] = [];
    for (const entry of plan.entries) {
        const live = await read(entry.root);
        if (!live) {
            problems.push(entry.name + '：无法核验当前状态');
            continue;
        }
        const branch = String(live.branch || '').trim();
        if (branch !== entry.branch) {
            problems.push(entry.name + '：当前分支已变化（' + entry.branch + ' → ' + (branch || '未知') + '）');
        }
        const head = String(live.head || '').trim();
        if (entry.expectedHead && head && head !== entry.expectedHead) {
            problems.push(entry.name + '：HEAD 已变化（' + entry.expectedHead + ' → ' + head + '）');
        }
        if (entry.remote) {
            const upstream = String(live.upstream || '').trim();
            const want = entry.remoteBranch ? entry.remote + '/' + entry.remoteBranch : entry.remote;
            if (upstream && upstream !== want) {
                problems.push(entry.name + '：上游已变化（' + want + ' → ' + upstream + '）');
            }
        }
    }
    return {ok: problems.length === 0, problems};
}

/** 计划冻结时的会话 / 工作区 / 配置版本。 */
export type GitRepoPlanContext = {
    sessionId: string;
    workspaceId: string;
    configRevision: number;
};

/**
 * 上下文复核：会话换了、工作区配置改了 → 本次计划作废（范围约束已经变了）。
 *
 * 与 verifyGitRepoPlan 分开：那边问的是「仓库现在什么样」，这边问的是「这次操作
 * 还是不是用户确认的那一次」。两者都必须过。
 */
export function gitRepoPlanContextProblems(plan: GitRepoPlan, current: GitRepoPlanContext): string[] {
    const problems: string[] = [];
    if (plan.sessionId !== current.sessionId) {
        problems.push('会话已切换（' + plan.sessionId + ' → ' + current.sessionId + '）');
    }
    if (plan.workspaceId !== current.workspaceId) {
        problems.push('工作区已切换（' + plan.workspaceId + ' → ' + current.workspaceId + '）');
    }
    if (plan.configRevision !== current.configRevision) {
        problems.push('工作区配置已变化（修订号 ' + plan.configRevision + ' → ' + current.configRevision + '）');
    }
    return problems;
}
