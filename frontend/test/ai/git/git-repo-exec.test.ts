// git-repo-exec.test.ts —— 宿主受控执行器语义（假端口；不碰真实仓库）。
// 覆盖：逐仓结果反馈、单仓失败停下剩余仓库、只重试推送不重复提交、
// 重试前先核实远端（回执丢了但远端已收到就不再推）、外部变化停下确认、
// 「提交并推送」只接受已核实的新提交、端口参数只来自冻结计划。

import test from 'node:test';
import assert from 'node:assert/strict';
import {executeGitRepoPlan, retryGitRepoPush, type GitRepoExecPort} from '../../../src/ai/git/git-repo-exec.ts';
import type {GitRepoPlan, GitRepoPlanEntry} from '../../../src/ai/git/git-repo-plan.ts';

type EntrySeed = {id: string; name: string; root: string; head?: string; paths?: string[]};

function planOf(action: GitRepoPlan['action'], seeds: EntrySeed[]): GitRepoPlan {
    const entries: GitRepoPlanEntry[] = seeds.map((seed) => ({
        candidateId: seed.id,
        name: seed.name,
        root: seed.root,
        branch: 'main',
        remote: 'origin',
        remoteBranch: 'main',
        upstream: 'origin/main',
        expectedHead: seed.head ?? 'aaa111',
        pending: 0,
        commitPaths: seed.paths ?? ['a.txt'],
    }));
    return {
        sessionId: 's1',
        workspaceId: 'ws1',
        configRevision: 3,
        action,
        styleRoot: 'D:/ws/web',
        createdAt: 1,
        entries,
    };
}

function makePort(options: {
    failPushFor?: string;
    branchOf?: (root: string) => string;
    headOf?: (root: string) => string;
    remoteHeadOf?: (root: string) => string;
    /** 模拟仓库当前 HEAD；提交成功后会跟着前进（真实仓库就是这样）。 */
    initialHead?: string;
} = {}) {
    const liveHeads: Record<string, string> = {};
    const headOfRoot = (root: string) => options.headOf
        ? options.headOf(root)
        : (liveHeads[root] ?? options.initialHead ?? 'aaa111');
    const calls = {
        inspect: [] as string[],
        commit: [] as Array<{root: string; message: string; paths: string[]}>,
        commitAndPush: [] as Array<{root: string; message: string; paths: string[]; remote: string; branch: string}>,
        push: [] as Array<{root: string; remote: string; branch: string}>,
        remoteHead: [] as Array<{root: string; remote: string; branch: string}>,
    };
    const port: GitRepoExecPort = {
        async inspect(root) {
            calls.inspect.push(root);
            return {
                branch: options.branchOf ? options.branchOf(root) : 'main',
                head: headOfRoot(root),
                upstream: 'origin/main',
            };
        },
        async commit(request) {
            calls.commit.push({root: request.root, message: request.message, paths: request.paths});
            const parent = headOfRoot(request.root);
            const sha = 'new' + calls.commit.length;
            if (!options.headOf) liveHeads[request.root] = sha;
            return {
                ok: true,
                success: true,
                committed: true,
                commitSha: sha,
                parentSha: parent,
                committedPaths: request.paths,
                uncommittedPaths: ['skipped.txt'],
            };
        },
        async commitAndPush(request) {
            calls.commitAndPush.push({
                root: request.root,
                message: request.message,
                paths: request.paths,
                remote: request.remote,
                branch: request.branch,
            });
            const failed = options.failPushFor === request.root;
            const parent = headOfRoot(request.root);
            const sha = 'new' + calls.commitAndPush.length;
            if (!options.headOf) liveHeads[request.root] = sha;
            return {
                ok: !failed,
                success: !failed,
                committed: true,
                commitSha: sha,
                parentSha: parent,
                committedPaths: request.paths,
                pushed: !failed,
                pushSucceeded: !failed,
                pushOutput: failed ? '网络中断' : 'pushed',
                remoteHeadKnown: !failed,
            };
        },
        async push(request) {
            calls.push.push({root: request.root, remote: request.remote, branch: request.branch});
            if (options.failPushFor === request.root) return {ok: false, success: false, pushOutput: '网络中断'};
            return {ok: true, success: true, pushed: true, pushSucceeded: true, pushOutput: 'pushed', remoteHeadKnown: true};
        },
        async remoteHead(request) {
            calls.remoteHead.push({root: request.root, remote: request.remote, branch: request.branch});
            const sha = options.remoteHeadOf ? options.remoteHeadOf(request.root) : '';
            return {sha, known: true};
        },
    };
    return {port, calls};
}

test('逐仓执行与逐仓反馈：web 成功，api 推送失败，第三个仓库不执行', async () => {
    const plan = planOf('commit-push', [
        {id: 'c1', name: 'web', root: 'D:/ws/web'},
        {id: 'c2', name: 'api', root: 'D:/ws/api'},
        {id: 'c3', name: 'docs', root: 'D:/ws/docs'},
    ]);
    const {port, calls} = makePort({failPushFor: 'D:/ws/api'});
    const result = await executeGitRepoPlan(plan, port, {messageFor: () => 'chore: 更新'});
    assert.equal(result.outcomes.length, 2, '失败后剩余仓库不再执行');
    assert.equal(result.outcomes[0].state, 'done');
    assert.equal(result.outcomes[0].commit.status, 'done');
    assert.equal(result.outcomes[0].push.status, 'done');
    assert.equal(result.outcomes[1].state, 'partial', '已提交但推送失败 = 部分完成');
    assert.equal(result.outcomes[1].commit.status, 'done');
    assert.equal(result.outcomes[1].push.status, 'failed');
    assert.equal(result.stopped, true);
    assert.deepEqual(calls.commitAndPush.map((item) => item.root), ['D:/ws/web', 'D:/ws/api']);
});

test('执行端口的参数只来自冻结计划（远端 / 目标分支 / 提交路径）', async () => {
    const plan = planOf('commit-push', [{id: 'c1', name: 'web', root: 'D:/ws/web', paths: ['src/a.ts']}]);
    plan.entries[0].remote = 'upstream';
    plan.entries[0].remoteBranch = 'release/1.0';
    const {port, calls} = makePort();
    await executeGitRepoPlan(plan, port, {messageFor: () => 'feat: x'});
    assert.equal(calls.commitAndPush.length, 1);
    assert.equal(calls.commitAndPush[0].remote, 'upstream');
    assert.equal(calls.commitAndPush[0].branch, 'release/1.0');
    assert.deepEqual(calls.commitAndPush[0].paths, ['src/a.ts']);
    assert.equal(calls.commitAndPush[0].message, 'feat: x');
});

test('外部变化（分支 / HEAD 变了）→ 停下要求确认，不执行任何写操作', async () => {
    const plan = planOf('commit-push', [{id: 'c1', name: 'web', root: 'D:/ws/web'}]);
    const {port, calls} = makePort({branchOf: () => 'feature/x'});
    const result = await executeGitRepoPlan(plan, port, {messageFor: () => 'chore: x'});
    assert.equal(result.outcomes[0].state, 'needs-confirmation');
    assert.equal(result.outcomes[0].commit.status, 'needs-confirmation');
    assert.equal(calls.commitAndPush.length, 0, '状态变了就不许提交');
});

test('HEAD 变了 → 停下要求确认', async () => {
    const plan = planOf('commit-push', [{id: 'c1', name: 'web', root: 'D:/ws/web', head: 'aaa111'}]);
    const {port, calls} = makePort({headOf: () => 'bbb222'});
    const result = await executeGitRepoPlan(plan, port, {messageFor: () => 'chore: x'});
    assert.equal(result.outcomes[0].state, 'needs-confirmation');
    assert.equal(calls.commitAndPush.length, 0);
});

test('没有提交信息 → 该仓失败并停下（不写盘）', async () => {
    const plan = planOf('commit', [{id: 'c1', name: 'web', root: 'D:/ws/web'}]);
    const {port, calls} = makePort();
    const result = await executeGitRepoPlan(plan, port, {messageFor: () => '  '});
    assert.equal(result.outcomes[0].state, 'failed');
    assert.equal(calls.commit.length, 0);
});

test('没有改动可提交 → 提交步骤跳过（不是失败）；「提交并推送」仍继续推送', async () => {
    const commitOnly = planOf('commit', [{id: 'c1', name: 'web', root: 'D:/ws/web', paths: []}]);
    const {port, calls} = makePort();
    const skipped = await executeGitRepoPlan(commitOnly, port, {messageFor: () => 'chore: x'});
    assert.equal(skipped.outcomes[0].state, 'skipped');
    assert.equal(calls.commit.length, 0);

    const both = planOf('commit-push', [{id: 'c1', name: 'web', root: 'D:/ws/web', paths: []}]);
    const second = makePort();
    const result = await executeGitRepoPlan(both, second.port, {messageFor: () => 'chore: x'});
    assert.equal(result.outcomes[0].push.status, 'done', '没有改动也要把已有提交推上去');
    assert.equal(second.calls.commitAndPush.length, 0, '没有路径就不去提交');
});

test('推送目标缺失 → 不推送，状态为待确认', async () => {
    const plan = planOf('push', [{id: 'c1', name: 'web', root: 'D:/ws/web'}]);
    plan.entries[0].remote = '';
    plan.entries[0].remoteBranch = '';
    const {port, calls} = makePort();
    const result = await executeGitRepoPlan(plan, port, {});
    assert.equal(result.outcomes[0].push.status, 'skipped');
    assert.equal(calls.push.length, 0, '目标不明不许推送');
});

test('只重试推送：绝不重复提交，也不回滚已成功的提交', async () => {
    const plan = planOf('commit-push', [{id: 'c1', name: 'web', root: 'D:/ws/web'}]);
    const {port, calls} = makePort({failPushFor: 'D:/ws/web'});
    const failed = await executeGitRepoPlan(plan, port, {messageFor: () => 'chore: x'});
    assert.equal(failed.outcomes[0].state, 'partial');
    const before = calls.commitAndPush.length;

    // 重试时仓库 HEAD 已经是本次提交产生的新提交（不是计划里的旧 HEAD）。
    const ok = makePort({initialHead: failed.outcomes[0].commit.head});
    const retried = await retryGitRepoPush(failed.outcomes[0], plan, ok.port);
    assert.equal(retried.state, 'done');
    assert.equal(ok.calls.commitAndPush.length, 0, '重试不得重复提交');
    assert.equal(ok.calls.commit.length, 0, '重试不得重复提交');
    assert.equal(ok.calls.push.length, 1, '只重试推送');
    assert.equal(ok.calls.push[0].remote, 'origin');
    assert.equal(ok.calls.push[0].branch, 'main');
    assert.ok(before >= 1);
});

test('网络中断后先核实远端：远端已经收到就不再重推', async () => {
    const plan = planOf('commit-push', [{id: 'c1', name: 'web', root: 'D:/ws/web'}]);
    const first = makePort({failPushFor: 'D:/ws/web'});
    const failed = await executeGitRepoPlan(plan, first.port, {messageFor: () => 'chore: x'});
    const commitSha = failed.outcomes[0].commit.sha;
    assert.ok(commitSha, '提交已经产生了');

    // 远端其实收到了（回执丢了）：核实到远端 SHA == 本次提交 SHA。
    const second = makePort({initialHead: commitSha, remoteHeadOf: () => commitSha});
    const retried = await retryGitRepoPush(failed.outcomes[0], plan, second.port);
    assert.equal(retried.state, 'done');
    assert.equal(second.calls.remoteHead.length, 1, '重试前必须先核实远端');
    assert.equal(second.calls.push.length, 0, '远端已收到就不再推');
});

test('远端核实不到（不可达）→ 标「远端结果待核实」，不盲目重推', async () => {
    const plan = planOf('commit-push', [{id: 'c1', name: 'web', root: 'D:/ws/web'}]);
    const first = makePort({failPushFor: 'D:/ws/web'});
    const failed = await executeGitRepoPlan(plan, first.port, {messageFor: () => 'chore: x'});

    const unreachable: GitRepoExecPort = {
        ...makePort({initialHead: failed.outcomes[0].commit.head}).port,
        async remoteHead() { return {sha: '', known: false, error: '远端不可达'}; },
        async push() { return {ok: true, success: true, pushed: true, pushSucceeded: true}; },
    };
    const retried = await retryGitRepoPush(failed.outcomes[0], plan, unreachable);
    assert.equal(retried.state, 'partial');
    assert.equal(retried.pendingVerification, true, '没核实到就要标待核实');
});

test('重试前分支变了 → 停下要求确认，不推', async () => {
    const plan = planOf('push', [{id: 'c1', name: 'web', root: 'D:/ws/web'}]);
    const {port, calls} = makePort({branchOf: () => 'feature/x'});
    const outcome = {
        candidateId: 'c1',
        name: 'web',
        root: 'D:/ws/web',
        commit: {status: 'skipped' as const},
        push: {status: 'failed' as const, output: '网络中断'},
        state: 'partial' as const,
        message: 'web 推送失败',
    };
    const retried = await retryGitRepoPush(outcome, plan, port);
    assert.equal(retried.state, 'needs-confirmation');
    assert.equal(calls.push.length, 0);
});