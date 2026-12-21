// ai/git/git-repo-exec.ts：宿主受控的逐仓执行器（纯引擎；Git 能力全部走注入端口）。
//
// 这是「快捷 Git 多仓库」的**生产执行路径**：实际 commit / push 由宿主调用后端绑定完成，
// 模型不参与决定「操作哪个仓库、推到哪里」（方案 §4.7.5 / §4.7.1）。
//
// 语义：
//   · 逐仓执行，任一仓失败即停下剩余仓库（可由调用方显式选择继续）；
//   · 每阶段执行前复核分支 / HEAD / 推送目标，外部变化先停下确认；
//   · 「提交并推送」只接受本次已核实的新提交作为预期 HEAD 变化（新提交的父提交必须是计划里的 HEAD）；
//   · 重试只重试失败的推送，不重复提交、不回滚已成功的提交；
//   · 重试前**先核实远端状态**：回执丢了但远端其实收到了，就不再重推；核实不到就不推（不盲目重推）；
//   · 结果按仓给出，不因一条退出信息把所有仓都标成成功。

import type {GitRepoPlan, GitRepoPlanEntry} from './git-repo-plan.ts';

export type GitRepoCommitRequest = {root: string; message: string; paths: string[]};
export type GitRepoPushRequest = {root: string; remote: string; branch: string};
export type GitRepoCommitPushRequest = GitRepoCommitRequest & {remote: string; branch: string};

/** 一次后端执行的口回执（字段与 Go 侧 GitRepoExecResult 同形）。 */
export type GitRepoExecReceipt = {
    ok?: boolean;
    success?: boolean;
    committed?: boolean;
    commitSha?: string;
    parentSha?: string;
    nothingToCommit?: boolean;
    committedPaths?: string[];
    uncommittedPaths?: string[];
    pushed?: boolean;
    pushSucceeded?: boolean;
    pushOutput?: string;
    remote?: string;
    branch?: string;
    remoteHeadSha?: string;
    remoteHeadKnown?: boolean;
    output?: string;
    error?: string;
};

/** 远端核实结果：known=false 表示**没核实到**（不可达），不能当「远端没有」用。 */
export type GitRepoRemoteHead = {sha: string; known: boolean; error?: string};

export type GitRepoExecPort = {
    /** 读取实时状态：分支 / HEAD / 上游。 */
    inspect: (root: string) => Promise<{branch?: string; head?: string; upstream?: string} | null>;
    /** 读取工作区待提交路径（仓库相对路径）。 */
    changedPaths?: (root: string) => Promise<string[]>;
    /** 提交 + 推送到**显式**目标（后端一次做完，回执里带两侧结果）。 */
    commitAndPush?: (request: GitRepoCommitPushRequest) => Promise<GitRepoExecReceipt>;
    /** 只提交。 */
    commit?: (request: GitRepoCommitRequest) => Promise<GitRepoExecReceipt>;
    /** 只推送到**显式**目标。 */
    push?: (request: GitRepoPushRequest) => Promise<GitRepoExecReceipt>;
    /** 只读核实远端分支 SHA。 */
    remoteHead?: (request: GitRepoPushRequest) => Promise<GitRepoRemoteHead>;
};

export type GitRepoStepStatus = 'skipped' | 'done' | 'failed' | 'unknown' | 'needs-confirmation';

export type GitRepoOutcome = {
    candidateId: string;
    name: string;
    root: string;
    commit: {status: GitRepoStepStatus; head?: string; sha?: string; output?: string; paths?: string[]; uncommitted?: string[]};
    push: {status: GitRepoStepStatus; output?: string; remote?: string; branch?: string; remoteHead?: string; remoteHeadKnown?: boolean};
    /** done = 目标步骤全成；partial = 已提交但推送失败；failed = 提交失败；needs-confirmation = 外部变化。 */
    state: 'done' | 'partial' | 'failed' | 'skipped' | 'needs-confirmation';
    message: string;
    /** 远端结果待核实（推送回执丢失 / 远端不可达）：此时**不能**盲目重推。 */
    pendingVerification?: boolean;
};

export type GitRepoExecOptions = {
    /** 提交信息：按仓库给一份；返回空串表示没有可提交的说明。 */
    messageFor?: (entry: GitRepoPlanEntry) => string;
    /** 某仓失败后是否继续剩余仓库（默认 false：停下让用户决定）。 */
    continueOnFailure?: boolean;
};

export type GitRepoExecResult = {outcomes: GitRepoOutcome[]; stopped: boolean};

function actionCommits(action: string): boolean {
    return action === 'commit' || action === 'commit-push';
};

function actionPushes(action: string): boolean {
    return action === 'push' || action === 'commit-push';
};

/** 复核实时状态与计划是否仍然吻合；不吻合时返回需要停下确认的原因。 */
function driftReason(entry: GitRepoPlanEntry, live: {branch?: string; head?: string} | null): string {
    if (!live) return '无法核验当前状态';
    const branch = String(live.branch || '').trim();
    if (branch !== entry.branch) return '当前分支已变化（' + entry.branch + ' → ' + (branch || '未知') + '）';
    const head = String(live.head || '').trim();
    if (entry.expectedHead && head && head !== entry.expectedHead) {
        return 'HEAD 已变化（' + entry.expectedHead + ' → ' + head + '）';
    }
    return '';
};

/** 回执里的成功标记：后端 success / ok 都认。 */
function receiptOk(receipt: GitRepoExecReceipt | null | undefined): boolean {
    if (!receipt) return false;
    return receipt.success === true || receipt.ok === true;
};

/** 提交这一步是否成功：提交产生了 / 没有可提交的（都不算失败）。 */
function commitSucceeded(receipt: GitRepoExecReceipt | null | undefined): boolean {
    if (!receipt) return false;
    if (receipt.committed === true) return true;
    if (receipt.nothingToCommit === true) return true;
    return receiptOk(receipt);
};

function receiptOutput(receipt: GitRepoExecReceipt | null | undefined, fallback: string): string {
    if (!receipt) return fallback;
    const text = String(receipt.pushOutput || receipt.output || receipt.error || '').trim();
    return text || fallback;
};

/** 汇总一句中文反馈（逐仓）。 */
export function gitRepoOutcomeMessage(outcome: GitRepoOutcome): string {
    const parts: string[] = [];
    if (outcome.commit.status === 'done') parts.push('已提交');
    else if (outcome.commit.status === 'failed') parts.push('提交失败');
    else if (outcome.commit.status === 'needs-confirmation') parts.push('提交前需要确认');
    if (outcome.push.status === 'done') parts.push('已推送');
    else if (outcome.push.status === 'failed') parts.push('推送失败');
    else if (outcome.push.status === 'needs-confirmation') parts.push('推送前需要确认');
    else if (outcome.push.status === 'skipped' && outcome.commit.status === 'done') parts.push('未推送');
    if (!parts.length) parts.push('未执行');
    return outcome.name + ' ' + parts.join('、');
};

/** 构造一个「什么都没做」的占位结果。 */
function blankOutcome(entry: GitRepoPlanEntry): GitRepoOutcome {
    return {
        candidateId: entry.candidateId,
        name: entry.name,
        root: entry.root,
        commit: {status: 'skipped'},
        push: {status: 'skipped'},
        state: 'skipped',
        message: '',
    };
};

/**
 * 按冻结计划逐仓执行；返回逐仓结果。
 *
 * 执行是**宿主受控**的：所有写操作都经 port 打到后端绑定，端口参数只来自计划
 * （root / 分支 / 远端 / 目标分支 / 提交路径），模型给的任何东西都不进这里。
 */
export async function executeGitRepoPlan(
    plan: GitRepoPlan,
    port: GitRepoExecPort,
    options: GitRepoExecOptions = {},
): Promise<GitRepoExecResult> {
    const outcomes: GitRepoOutcome[] = [];
    let stopped = false;
    for (const entry of plan.entries) {
        const live = await port.inspect(entry.root);
        const drift = driftReason(entry, live);
        if (drift) {
            outcomes.push({
                candidateId: entry.candidateId,
                name: entry.name,
                root: entry.root,
                commit: {status: 'needs-confirmation', output: drift},
                push: {status: 'needs-confirmation', output: drift},
                state: 'needs-confirmation',
                message: entry.name + '：' + drift,
            });
            stopped = true;
            break;
        }
        const outcome = blankOutcome(entry);
        const pushes = actionPushes(plan.action);
        // 推送目标必须先确认：目标不明时不提交也不推送。
        if (pushes && (!entry.remote || !entry.remoteBranch)) {
            outcome.push = {status: 'skipped', output: '推送目标未确认'};
            outcome.state = 'skipped';
            outcome.message = outcome.name + '：推送目标未确认';
            outcomes.push(outcome);
            stopped = true;
            break;
        }
        let combined: GitRepoExecReceipt | null = null;
        // 是否走了「提交 + 推送」组合口：只有组合口的回执才自带推送结果；
        // 走分离提交口时，下面仍须再执行一次推送（不能因为 combined 非空就跳过推送）。
        const combinedPort = plan.action === 'commit-push' && !!port.commitAndPush;
        if (actionCommits(plan.action)) {
            const message = options.messageFor ? String(options.messageFor(entry) || '') : '';
            if (!message.trim()) {
                outcome.commit = {status: 'failed', output: '没有提交信息'};
                outcome.state = 'failed';
                outcome.message = outcome.name + ' 提交失败：没有提交信息';
                outcomes.push(outcome);
                stopped = !options.continueOnFailure;
                if (stopped) break;
                continue;
            }
            // 本次没有待提交的路径 = 工作区没有改动：提交步骤跳过（不是失败），
            // 「提交并推送」仍继续推送已有提交。
            const noChanges = !entry.commitPaths || !entry.commitPaths.length;
            if (noChanges) {
                outcome.commit = {status: 'skipped', output: '没有改动可提交'};
                if (plan.action !== 'commit-push') {
                    outcome.state = 'skipped';
                    outcome.message = outcome.name + ' 没有改动可提交';
                    outcomes.push(outcome);
                    continue;
                }
            } else {
                combined = await runCommit(plan, entry, port, message);
                if (!commitSucceeded(combined)) {
                    outcome.commit = {status: 'failed', output: committedText(combined)};
                    outcome.state = 'failed';
                    outcome.message = outcome.name + ' 提交失败';
                    outcomes.push(outcome);
                    stopped = !options.continueOnFailure;
                    if (stopped) break;
                    continue;
                }
                const parent = String(combined?.parentSha || '').trim();
                if (entry.expectedHead && parent && parent !== entry.expectedHead) {
                    // 新提交的父提交不是计划里的 HEAD：说明提交前 HEAD 就变了。
                    outcome.commit = {status: 'needs-confirmation', sha: combined?.commitSha, output: '新提交的父提交与计划记录不一致'};
                    outcome.state = 'needs-confirmation';
                    outcome.message = outcome.name + '：新提交的父提交与计划记录不一致';
                    outcomes.push(outcome);
                    stopped = true;
                    break;
                }
                outcome.commit = {
                    status: 'done',
                    head: combined?.commitSha,
                    sha: combined?.commitSha,
                    paths: combined?.committedPaths,
                    uncommitted: combined?.uncommittedPaths,
                };
            }
        }
        if (pushes) {
            if (combined && combinedPort) {
                // 组合口（提交 + 推送）已经推过一次：结果直接取回执，不再推第二次。
                const pushed = combined.pushSucceeded === true;
                outcome.push = {
                    status: pushed ? 'done' : 'failed',
                    output: receiptOutput(combined, pushed ? '' : '推送失败'),
                    remote: entry.remote,
                    branch: entry.remoteBranch,
                    remoteHead: combined.remoteHeadSha,
                    remoteHeadKnown: combined.remoteHeadKnown,
                };
                if (!pushed) {
                    outcome.state = outcome.commit.status === 'done' ? 'partial' : 'failed';
                    outcome.pendingVerification = combined.remoteHeadKnown === false;
                    outcome.message = outcome.name + (outcome.commit.status === 'done' ? ' 已提交但推送失败' : ' 推送失败')
                        + (outcome.pendingVerification ? '（远端结果待核实）' : '');
                    outcomes.push(outcome);
                    stopped = !options.continueOnFailure;
                    if (stopped) break;
                    continue;
                }
            } else {
                const pushed = await runPush(entry, port);
                if (!pushed || !receiptOk(pushed)) {
                    outcome.push = {
                        status: 'failed',
                        output: receiptOutput(pushed, '推送失败'),
                        remote: entry.remote,
                        branch: entry.remoteBranch,
                        remoteHead: pushed?.remoteHeadSha,
                        remoteHeadKnown: pushed?.remoteHeadKnown,
                    };
                    outcome.state = outcome.commit.status === 'done' ? 'partial' : 'failed';
                    outcome.pendingVerification = pushed?.remoteHeadKnown === false;
                    outcome.message = outcome.name + (outcome.commit.status === 'done' ? ' 已提交但推送失败' : ' 推送失败')
                        + (outcome.pendingVerification ? '（远端结果待核实）' : '');
                    outcomes.push(outcome);
                    stopped = !options.continueOnFailure;
                    if (stopped) break;
                    continue;
                }
                outcome.push = {
                    status: 'done',
                    output: receiptOutput(pushed, ''),
                    remote: entry.remote,
                    branch: entry.remoteBranch,
                    remoteHead: pushed.remoteHeadSha,
                    remoteHeadKnown: pushed.remoteHeadKnown,
                };
            }
        }
        outcome.state = 'done';
        outcome.message = gitRepoOutcomeMessage(outcome);
        outcomes.push(outcome);
    }
    return {outcomes, stopped};
};

/** 提交一步：commit-push 走组合口（后端一次提交并推送到显式目标），其余走只提交口。 */
async function runCommit(
    plan: GitRepoPlan,
    entry: GitRepoPlanEntry,
    port: GitRepoExecPort,
    message: string,
): Promise<GitRepoExecReceipt | null> {
    try {
        if (plan.action === 'commit-push' && port.commitAndPush) {
            return await port.commitAndPush({
                root: entry.root,
                message,
                paths: entry.commitPaths,
                remote: entry.remote,
                branch: entry.remoteBranch,
            });
        }
        if (!port.commit) return null;
        return await port.commit({root: entry.root, message, paths: entry.commitPaths});
    } catch (error) {
        // 端口抛错 = 这次执行没成；按失败处理，原因带进回执文本。
        return {ok: false, success: false, error: errorText(error)};
    }
};

/** 推送一步：只推到计划里的显式目标。 */
async function runPush(entry: GitRepoPlanEntry, port: GitRepoExecPort): Promise<GitRepoExecReceipt | null> {
    if (!port.push) return null;
    try {
        return await port.push({root: entry.root, remote: entry.remote, branch: entry.remoteBranch});
    } catch (error) {
        return {ok: false, success: false, error: errorText(error)};
    }
};

function committedText(receipt: GitRepoExecReceipt | null): string {
    return receiptOutput(receipt, '提交失败');
};

function errorText(error: unknown): string {
    if (error && typeof error === 'object' && 'message' in error) {
        const message = (error as {message?: unknown}).message;
        if (message) return String(message);
    }
    return String(error || '');
};

/**
 * 只重试失败的推送：绝不重复提交，也不回滚已成功的提交。
 *
 * 重试前**先核实远端**：网络中断时常常是「推送其实成功了，只是回执丢了」。
 * 远端已经有这次提交就直接判成功，不再推一次；核实不到（远端不可达）就**不推**，
 * 保留「结果待核实」——宁可让用户再看一眼，也不盲目重推。
 */
export async function retryGitRepoPush(
    outcome: GitRepoOutcome,
    plan: GitRepoPlan,
    port: GitRepoExecPort,
): Promise<GitRepoOutcome> {
    const entry = plan.entries.find((item) => item.candidateId === outcome.candidateId);
    if (!entry) return {...outcome, state: 'failed', message: outcome.name + '：本次计划里没有这个仓库'};
    // 重试时以「本次已提交的新 HEAD」为基准：提交本身就是计划内的 HEAD 变化，
    // 不该被当成外部变化；分支 / 推送目标变了仍然要停下确认。
    const expectedHead = (outcome.commit.status === 'done' && outcome.commit.head) ? outcome.commit.head : entry.expectedHead;
    const live = await port.inspect(entry.root);
    const drift = driftReason({...entry, expectedHead}, live);
    if (drift) {
        return {
            ...outcome,
            push: {status: 'needs-confirmation', output: drift},
            state: 'needs-confirmation',
            message: outcome.name + '：' + drift,
        };
    }
    if (!entry.remote || !entry.remoteBranch) {
        return {...outcome, push: {status: 'skipped', output: '推送目标未确认'}, state: 'partial',
            message: outcome.name + '：推送目标未确认'};
    }
    // 先核实远端状态：远端已经收到就别再推；核实不到就不推。
    const head = await verifyRemoteHead(entry, port);
    if (!head.known) {
        return {
            ...outcome,
            push: {status: 'failed', output: '远端状态待核实（' + (head.error || '无法读取远端') + '）', remote: entry.remote, branch: entry.remoteBranch},
            state: 'partial',
            pendingVerification: true,
            message: outcome.name + ' 远端状态待核实，暂不重推',
        };
    }
    if (outcome.commit.sha && head.sha === outcome.commit.sha) {
        const done: GitRepoOutcome = {
            ...outcome,
            push: {
                status: 'done',
                output: '远端已确认收到该提交（未重复推送）',
                remote: entry.remote,
                branch: entry.remoteBranch,
                remoteHead: head.sha,
                remoteHeadKnown: true,
            },
            state: 'done',
            pendingVerification: false,
        };
        done.message = gitRepoOutcomeMessage(done);
        return done;
    }
    const pushed = await runPush(entry, port);
    if (!pushed || !receiptOk(pushed)) {
        return {
            ...outcome,
            push: {
                status: 'failed',
                output: receiptOutput(pushed, '推送失败'),
                remote: entry.remote,
                branch: entry.remoteBranch,
                remoteHead: head.sha,
                remoteHeadKnown: true,
            },
            state: 'partial',
            message: outcome.name + ' 推送仍然失败',
        };
    }
    const next: GitRepoOutcome = {
        ...outcome,
        push: {
            status: 'done',
            output: receiptOutput(pushed, ''),
            remote: entry.remote,
            branch: entry.remoteBranch,
            remoteHead: pushed.remoteHeadSha,
            remoteHeadKnown: pushed.remoteHeadKnown,
        },
        state: 'done',
        pendingVerification: false,
    };
    next.message = gitRepoOutcomeMessage(next);
    return next;
};

/** 只读核实远端目标分支；端口没提供时按「没核实到」处理（不当成远端没有）。 */
async function verifyRemoteHead(entry: GitRepoPlanEntry, port: GitRepoExecPort): Promise<GitRepoRemoteHead> {
    if (!port.remoteHead) return {sha: '', known: false, error: '后端不支持远端核实'};
    try {
        const result = await port.remoteHead({root: entry.root, remote: entry.remote, branch: entry.remoteBranch});
        return {sha: String(result?.sha || ''), known: result?.known === true, error: result?.error};
    } catch (error) {
        return {sha: '', known: false, error: errorText(error)};
    }
};