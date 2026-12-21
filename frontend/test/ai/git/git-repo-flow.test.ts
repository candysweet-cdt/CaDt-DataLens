// git-repo-flow.test.ts —— 多仓库流程编排（假后端 + 注入的选择 / 确认界面；不碰真实仓库）。
// 覆盖：没有附加目录时零新增探测并沿用原流程、只有主仓库时不弹选择界面、
// 主目录没有 Git 时必须显式选择、取消 / 空选不执行任何仓库操作、
// 确认后由**宿主受控执行**（后端绑定被调用、目标取自冻结计划）、
// 目标不明时先确认远端与分支、确认后会话变了则计划作废。

import test from 'node:test';
import assert from 'node:assert/strict';
import {runGitShortcutFlow, type GitRepoBackend} from '../../../src/ai/git/git-repo-flow.ts';
import type {GitRepoCandidate} from '../../../src/ai/git/git-repo-candidates.ts';
import type {GitRepoPlan} from '../../../src/ai/git/git-repo-plan.ts';

const PROFILE = {
    id: 'ws1',
    revision: 3,
    major: 'r1',
    roots: [
        {id: 'r1', alias: 'web', path: 'D:/ws/web'},
        {id: 'r2', alias: 'api', path: 'D:/ws/api'},
    ],
};

function statusOf(root: string, branch: string, head: string) {
    return {available: true, branch, root, head};
}

function branchesOf(root: string, upstream: string, ahead: number) {
    return {
        available: true,
        root,
        current: 'main',
        local: [{name: 'main', current: true, upstream, ahead}],
        remote: [{name: 'origin/main'}],
        remotes: ['origin'],
    };
}

type FakeOptions = {
    profiles?: unknown[];
    status?: Record<string, unknown>;
    branches?: Record<string, unknown>;
};

function makeBackend(options: FakeOptions = {}) {
    const calls = {
        profiles: 0,
        status: [] as string[],
        branches: [] as string[],
        changedPaths: [] as string[],
        prepare: [] as Array<Record<string, unknown>>,
        commitAndPush: [] as Array<{token: string; root: string; message: string; paths: string[]; remote: string; branch: string}>,
        commit: [] as Array<{token: string; root: string; message: string; paths: string[]}>,
        push: [] as Array<{token: string; root: string; remote: string; branch: string}>,
        remoteHead: [] as Array<{token: string; root: string; remote: string; branch: string}>,
    };
    const backend: GitRepoBackend = {
        async WorkspaceProfiles() {
            calls.profiles += 1;
            return options.profiles ?? [PROFILE];
        },
        async GitStatusFor(dir: string) {
            calls.status.push(dir);
            return (options.status || {})[dir];
        },
        async GitBranchesFor(dir: string) {
            calls.branches.push(dir);
            return (options.branches || {})[dir];
        },
        async GitChangedPathsFor(dir: string) {
            calls.changedPaths.push(dir);
            return ['src/a.ts'];
        },
        async GitPrepareRepoExec(grant: any) {
            calls.prepare.push(grant);
            return 'ticket-1';
        },
        async GitCommitAndPushToFor(token: string, dir: string, message: string, paths: string[], remote: string, branch: string) {
            calls.commitAndPush.push({token, root: dir, message, paths, remote, branch});
            return {
                success: true, output: 'ok', committed: true, commitSha: 'sha-' + dir,
                parentSha: dir.endsWith('/api') ? 'bbb' : 'aaa', committedPaths: paths, pushSucceeded: true,
                remote, branch, remoteHeadKnown: true, remoteHeadSha: 'sha-' + dir,
            };
        },
        async GitCommitOnlyFor(token: string, dir: string, message: string, paths: string[]) {
            calls.commit.push({token, root: dir, message, paths});
            return {success: true, output: 'ok', committed: true, commitSha: 'sha-' + dir,
                parentSha: dir.endsWith('/api') ? 'bbb' : 'aaa', committedPaths: paths};
        },
        async GitPushToFor(token: string, dir: string, remote: string, branch: string) {
            calls.push.push({token, root: dir, remote, branch});
            return {success: true, output: 'ok', pushSucceeded: true, remote, branch, remoteHeadKnown: true};
        },
        async GitRemoteBranchHead(token: string, dir: string, remote: string, branch: string) {
            calls.remoteHead.push({token, root: dir, remote, branch});
            return 'sha-' + dir;
        },
    };
    return {backend, calls};
}

function ctxOf(backend: GitRepoBackend, extra: Record<string, unknown> = {}) {
    const opened: GitRepoCandidate[][] = [];
    const confirmedPlans: GitRepoPlan[] = [];
    const results: any[] = [];
    const flashed: string[] = [];
    return {
        opened,
        confirmedPlans,
        results,
        flashed,
        ctx: {
            action: 'commit-push' as const,
            sessionId: 's1',
            sessionRoot: 'D:/ws/web',
            backend,
            flash: (message: string) => { flashed.push(message); },
            openSelector: async (options: {candidates: GitRepoCandidate[]}) => {
                opened.push(options.candidates);
                return null;
            },
            openConfirm: async (options: {plan: GitRepoPlan}) => {
                confirmedPlans.push(options.plan);
                return {messages: {}};
            },
            openResult: async (options: any) => {
                results.push(options);
            },
            ...extra,
        },
    };
}

test('没有附加目录：零新增探测，沿用原单仓库流程', async () => {
    const {backend, calls} = makeBackend({
        profiles: [{...PROFILE, roots: [PROFILE.roots[0]]}],
    });
    const {ctx, opened} = ctxOf(backend);
    const outcome = await runGitShortcutFlow(ctx);
    assert.equal(outcome, 'legacy');
    assert.deepEqual(calls.status, [], '没有附加目录时不得新增任何仓库探测');
    assert.equal(opened.length, 0, '不弹选择界面');
});

test('只有主仓库可用：沿用原流程，不弹选择界面', async () => {
    const {backend, calls} = makeBackend({
        status: {'D:/ws/web': statusOf('D:/ws/web', 'main', 'aaa')},
        branches: {'D:/ws/web': branchesOf('D:/ws/web', 'origin/main', 1)},
    });
    const {ctx, opened} = ctxOf(backend);
    const outcome = await runGitShortcutFlow(ctx);
    assert.equal(outcome, 'single-main');
    assert.equal(opened.length, 0, '只有主仓库时不多问一句');
    assert.ok(calls.status.length > 0, '只读探测主目录');
    assert.equal(calls.commitAndPush.length, 0, '单仓库仍走原模型流程，不在这里执行');
});

test('主目录没有 Git、只有一个附加仓库：必须显式选择', async () => {
    const {backend} = makeBackend({
        status: {
            'D:/ws/web': {available: false, reason: '不在 git 仓库内'},
            'D:/ws/api': statusOf('D:/ws/api', 'main', 'bbb'),
        },
        branches: {'D:/ws/api': branchesOf('D:/ws/api', 'origin/main', 0)},
    });
    const {ctx, opened} = ctxOf(backend);
    const outcome = await runGitShortcutFlow(ctx);
    assert.equal(outcome, 'cancelled', '选择被取消时什么都不做');
    assert.equal(opened.length, 1, '必须弹选择界面让用户显式选');
    assert.equal(opened[0].length, 2, '主目录（不可选）与附加仓库都要列出来');
    assert.equal(opened[0].find((item) => item.major)!.available, false, '主目录没 Git 时灰显不可选');
});

test('取消 / 空选：不执行任何仓库操作', async () => {
    const {backend, calls} = makeBackend({
        status: {
            'D:/ws/web': statusOf('D:/ws/web', 'main', 'aaa'),
            'D:/ws/api': statusOf('D:/ws/api', 'main', 'bbb'),
        },
        branches: {
            'D:/ws/web': branchesOf('D:/ws/web', 'origin/main', 1),
            'D:/ws/api': branchesOf('D:/ws/api', 'origin/main', 2),
        },
    });
    const cancelled = ctxOf(backend, {
        openSelector: async () => null,
    });
    assert.equal(await runGitShortcutFlow(cancelled.ctx), 'cancelled');
    assert.equal(calls.commitAndPush.length, 0, '取消不得执行任何仓库操作');

    const empty = ctxOf(backend, {
        openSelector: async () => ({candidateIds: []}),
    });
    assert.equal(await runGitShortcutFlow(empty.ctx), 'cancelled');
    assert.equal(calls.commitAndPush.length, 0, '空选不得执行任何仓库操作');
});

test('确认后由宿主受控执行：后端绑定被调用，目标取自冻结计划', async () => {
    const {backend, calls} = makeBackend({
        status: {
            'D:/ws/web': statusOf('D:/ws/web', 'main', 'aaa'),
            'D:/ws/api': statusOf('D:/ws/api', 'main', 'bbb'),
        },
        branches: {
            'D:/ws/web': branchesOf('D:/ws/web', 'origin/main', 1),
            'D:/ws/api': branchesOf('D:/ws/api', 'origin/main', 2),
        },
    });
    const {ctx, confirmedPlans, results} = ctxOf(backend, {
        openSelector: async (options: {candidates: GitRepoCandidate[]}) => ({
            candidateIds: options.candidates.filter((item) => item.major).map((item) => item.id),
        }),
    });
    const outcome = await runGitShortcutFlow(ctx);
    assert.equal(outcome, 'executed');
    assert.equal(confirmedPlans.length, 1, '执行前有一次确认');
    assert.equal(confirmedPlans[0].entries.length, 1, '计划里只有勾选的仓库');
    assert.equal(confirmedPlans[0].entries[0].name, 'web');
    assert.equal(confirmedPlans[0].entries[0].expectedHead, 'aaa', '计划冻结执行前的 HEAD');
    assert.equal(confirmedPlans[0].workspaceId, 'ws1', '计划绑定工作区');
    assert.equal(confirmedPlans[0].configRevision, 3, '计划绑定配置版本');
    assert.equal(confirmedPlans[0].styleRoot, 'D:/ws/web', '通用偏好仍从主目录读一次');
    // 宿主受控执行：后端绑定被调用，参数来自冻结计划。
    assert.equal(calls.prepare.length, 1, '执行前向宿主申请票据');
    assert.deepEqual((calls.prepare[0].entries as Array<{root: string}>).map((item) => item.root), ['D:/ws/web'], '票据只包含勾选的仓库');
    assert.equal(calls.commitAndPush.length, 1, '提交并推送走后端绑定');
    assert.equal(calls.commitAndPush[0].token, 'ticket-1', '执行绑定必须携带宿主票据');
    assert.equal(calls.commitAndPush[0].root, 'D:/ws/web');
    assert.equal(calls.commitAndPush[0].remote, 'origin');
    assert.equal(calls.commitAndPush[0].branch, 'main');
    assert.deepEqual(calls.commitAndPush[0].paths, ['src/a.ts'], '提交范围由宿主算出');
    // 未选中的仓库零写入。
    assert.equal(calls.commitAndPush.filter((item) => item.root === 'D:/ws/api').length, 0, '未选中的仓库不得被写');
    assert.equal(results.length, 1, '执行后展示逐仓结果表');
});

test('目标不明：先确认远端与分支；目标确认取消则什么都不执行', async () => {
    const {backend, calls} = makeBackend({
        status: {
            'D:/ws/web': statusOf('D:/ws/web', 'main', 'aaa'),
            'D:/ws/api': statusOf('D:/ws/api', 'main', 'bbb'),
        },
        branches: {
            'D:/ws/web': branchesOf('D:/ws/web', 'origin/main', 1),
            'D:/ws/api': branchesOf('D:/ws/api', '', 0),
        },
    });
    const cancelled = ctxOf(backend, {
        openSelector: async (options: {candidates: GitRepoCandidate[]}) => ({
            candidateIds: options.candidates.map((item) => item.id),
        }),
        openTarget: async () => null,
    });
    assert.equal(await runGitShortcutFlow(cancelled.ctx), 'cancelled');
    assert.equal(calls.commitAndPush.length, 0, '目标没确认不得执行');

    const confirmed = ctxOf(backend, {
        openSelector: async (options: {candidates: GitRepoCandidate[]}) => ({
            candidateIds: options.candidates.map((item) => item.id),
        }),
        openTarget: async () => ({remote: 'origin', remoteBranch: 'main'}),
    });
    assert.equal(await runGitShortcutFlow(confirmed.ctx), 'executed');
    const api = confirmed.confirmedPlans[0].entries.find((entry) => entry.name === 'api');
    assert.equal(api.remote, 'origin');
    assert.equal(api.remoteBranch, 'main');
    const apiCall = calls.commitAndPush.find((item) => item.root === 'D:/ws/api');
    assert.ok(apiCall, 'api 也要执行');
    assert.equal(apiCall.remote, 'origin');
    assert.equal(apiCall.branch, 'main');
});

test('确认后会话被切换 → 计划作废，什么都不执行', async () => {
    const {backend, calls} = makeBackend({
        status: {
            'D:/ws/web': statusOf('D:/ws/web', 'main', 'aaa'),
            'D:/ws/api': statusOf('D:/ws/api', 'main', 'bbb'),
        },
        branches: {
            'D:/ws/web': branchesOf('D:/ws/web', 'origin/main', 1),
            'D:/ws/api': branchesOf('D:/ws/api', 'origin/main', 2),
        },
    });
    const {ctx, flashed} = ctxOf(backend, {
        openSelector: async (options: {candidates: GitRepoCandidate[]}) => ({
            candidateIds: options.candidates.map((item) => item.id),
        }),
        currentSessionId: () => 's2',
    });
    const outcome = await runGitShortcutFlow(ctx);
    assert.equal(outcome, 'cancelled');
    assert.equal(calls.commitAndPush.length, 0, '会话变了不得执行');
    assert.ok(flashed.some((text) => text.includes('会话已切换')), '要说明会话变了');
});

test('确认后 HEAD 变了 → 计划作废，什么都不执行', async () => {
    const heads: Record<string, string> = {'D:/ws/web': 'aaa', 'D:/ws/api': 'bbb'};
    const {backend, calls} = makeBackend({
        status: {
            'D:/ws/web': statusOf('D:/ws/web', 'main', 'aaa'),
            'D:/ws/api': statusOf('D:/ws/api', 'main', 'bbb'),
        },
        branches: {
            'D:/ws/web': branchesOf('D:/ws/web', 'origin/main', 1),
            'D:/ws/api': branchesOf('D:/ws/api', 'origin/main', 2),
        },
    });
    const original = backend.GitStatusFor;
    const seen: Record<string, number> = {};
    backend.GitStatusFor = async (dir: string) => {
        const value = await original(dir);
        const record = value as Record<string, unknown>;
        seen[dir] = (seen[dir] || 0) + 1;
        // 冻结计划后、执行前复核阶段 HEAD 变了（模拟确认期间外部产生了新提交）。
        const changed = seen[dir] >= 2 && dir === 'D:/ws/web';
        return {...record, head: changed ? 'ccc' : record.head};
    };
    const {ctx, flashed} = ctxOf(backend, {
        openSelector: async (options: {candidates: GitRepoCandidate[]}) => ({
            candidateIds: options.candidates.map((item) => item.id),
        }),
    });
    const outcome = await runGitShortcutFlow(ctx);
    assert.equal(outcome, 'cancelled');
    assert.equal(calls.commitAndPush.length, 0, 'HEAD 变了不得执行');
    assert.ok(flashed.some((text) => text.includes('HEAD 已变化')), '要说明 HEAD 变了');
});