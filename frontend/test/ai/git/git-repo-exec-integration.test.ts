// git-repo-exec-integration.test.ts —— 真实 Git 集成：临时工作树 + 本地 bare 远端。
//
// 验证「提交并推送」在两个仓库上分别产生正确的提交与推送结果，且未选中的仓库零副作用。
// 全程只用一次性临时目录与**本地 bare 远端**，绝不连真实远端、不碰开发仓库。

import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {executeGitRepoPlan, retryGitRepoPush, type GitRepoExecPort} from '../../../src/ai/git/git-repo-exec.ts';
import type {GitRepoPlan} from '../../../src/ai/git/git-repo-plan.ts';

type Repo = {work: string; bare: string};

function git(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
    // stderr 收进管道：git 的进度输出不要混进 node --test 的结果帧。
    return execFileSync('git', args, {cwd, encoding: 'utf8', env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
}

function tryGit(cwd: string, args: string[], env: NodeJS.ProcessEnv): string {
    try {
        return git(cwd, args, env);
    } catch {
        return '';
    }
}

test('「提交并推送」在两个仓库上分别提交并推送；未选中的仓库零副作用', async (t) => {
    const base = mkdtempSync(join(tmpdir(), 'datalens-git-multi-'));
    const home = join(base, 'home');
    mkdirSync(home, {recursive: true});
    const env: NodeJS.ProcessEnv = {
        ...process.env,
        HOME: home,
        USERPROFILE: home,
        GIT_AUTHOR_NAME: 'CaDt Test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'CaDt Test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_NOSYSTEM: '1',
    };
    t.after(() => rmSync(base, {recursive: true, force: true}));

    function makeRepo(name: string): Repo {
        const bare = join(base, name + '.git');
        const work = join(base, name);
        mkdirSync(bare, {recursive: true});
        git(bare, ['init', '--bare', '-b', 'main'], env);
        git(base, ['clone', bare, work], env);
        writeFileSync(join(work, 'README.md'), name + '\n', 'utf8');
        git(work, ['add', 'README.md'], env);
        git(work, ['commit', '-m', 'init: ' + name], env);
        git(work, ['push', '-u', 'origin', 'main'], env);
        return {work, bare};
    }

    const web = makeRepo('web');
    const api = makeRepo('api');
    const docs = makeRepo('docs');

    // 端口回执与 Go 侧 GitRepoExecResult 同形；提交只暂存计划里给出的路径。
    const commitPaths = (root: string, paths: string[]) => {
        git(root, ['add', '--', ...paths], env);
        git(root, ['commit', '-m', 'test commit'], env);
        const head = git(root, ['rev-parse', 'HEAD'], env).trim();
        const parent = git(root, ['rev-parse', 'HEAD^'], env).trim();
        return {head, parent};
    };
    const pushExplicit = (root: string, remote: string, branch: string) => {
        git(root, ['push', remote, 'HEAD:refs/heads/' + branch], env);
        return git(root, ['rev-parse', 'HEAD'], env).trim();
    };
    const realPort: GitRepoExecPort = {
        async inspect(root) {
            // 一次调用拿全：分支 / HEAD / 上游（porcelain v2 的 branch 头）。
            const status = tryGit(root, ['status', '--porcelain=v2', '--branch'], env);
            const branch = (/# branch\.head (\S+)/.exec(status)?.[1] || '').trim();
            const head = (/# branch\.oid (\S+)/.exec(status)?.[1] || '').trim();
            const upstream = (/# branch\.upstream (\S+)/.exec(status)?.[1] || '').trim();
            return {branch, head, upstream};
        },
        async commit(request) {
            const {head, parent} = commitPaths(request.root, request.paths);
            return {
                ok: true, success: true, committed: true, commitSha: head, parentSha: parent,
                committedPaths: request.paths, uncommittedPaths: [],
            };
        },
        async commitAndPush(request) {
            const {head, parent} = commitPaths(request.root, request.paths);
            let pushOk = true;
            let pushOutput = 'pushed';
            try {
                pushExplicit(request.root, request.remote, request.branch);
            } catch (error) {
                pushOk = false;
                pushOutput = String((error as {stderr?: string}).stderr || '推送失败');
            }
            return {
                ok: pushOk, success: pushOk, committed: true, commitSha: head, parentSha: parent,
                committedPaths: request.paths, uncommittedPaths: [],
                pushed: pushOk, pushSucceeded: pushOk, pushOutput,
                remote: request.remote, branch: request.branch,
                remoteHeadSha: head, remoteHeadKnown: pushOk,
            };
        },
        async push(request) {
            const head = pushExplicit(request.root, request.remote, request.branch);
            return {
                ok: true, success: true, pushed: true, pushSucceeded: true, output: 'pushed',
                remote: request.remote, branch: request.branch, remoteHeadSha: head, remoteHeadKnown: true,
            };
        },
        async remoteHead(request) {
            const raw = tryGit(request.root, ['ls-remote', request.remote, 'refs/heads/' + request.branch], env);
            const line = raw.split(/\r?\n/).find((item) => item.trim().endsWith('refs/heads/' + request.branch));
            const sha = line ? line.trim().split(/\s+/)[0] : '';
            return {sha, known: true};
        },
    };

    const headOf = (repo: Repo) => git(repo.work, ['rev-parse', 'HEAD'], env).trim();
    const countOf = (repo: Repo) => Number(git(repo.work, ['rev-list', '--count', 'HEAD'], env).trim());
    const remoteHeadOf = (repo: Repo) => git(repo.bare, ['rev-parse', 'main'], env).trim();

    const webHead = headOf(web);
    const apiHead = headOf(api);
    const docsHead = headOf(docs);

    const plan: GitRepoPlan = {
        sessionId: 's1',
        workspaceId: '',
        configRevision: 0,
        action: 'commit-push',
        styleRoot: web.work,
        createdAt: Date.now(),
        entries: [
            {candidateId: 'c1', name: 'web', root: web.work, branch: 'main', remote: 'origin',
                remoteBranch: 'main', upstream: 'origin/main', expectedHead: webHead, pending: 0, commitPaths: ['web.txt']},
            {candidateId: 'c2', name: 'api', root: api.work, branch: 'main', remote: 'origin',
                remoteBranch: 'main', upstream: 'origin/main', expectedHead: apiHead, pending: 0, commitPaths: ['api.txt']},
        ],
    };

    // 每个仓库各改一个文件，再走同一条逐仓执行路径。
    writeFileSync(join(web.work, 'web.txt'), 'web change\n', 'utf8');
    writeFileSync(join(api.work, 'api.txt'), 'api change\n', 'utf8');

    const result = await executeGitRepoPlan(plan, realPort, {
        messageFor: (entry) => 'feat: ' + entry.name + ' 变更',
    });

    assert.equal(result.outcomes.length, 2);
    assert.equal(result.outcomes[0].state, 'done', 'web 应完成提交与推送');
    assert.equal(result.outcomes[1].state, 'done', 'api 应完成提交与推送');
    assert.equal(result.stopped, false);

    assert.equal(countOf(web), 2, 'web 应新增一个提交');
    assert.equal(countOf(api), 2, 'api 应新增一个提交');
    assert.notEqual(headOf(web), webHead, 'web 的 HEAD 应前进');
    assert.notEqual(headOf(api), apiHead, 'api 的 HEAD 应前进');
    assert.equal(remoteHeadOf(web), headOf(web), 'web 的提交应已推到本地 bare 远端');
    assert.equal(remoteHeadOf(api), headOf(api), 'api 的提交应已推到本地 bare 远端');

    // 未选中的仓库：零副作用。
    assert.equal(countOf(docs), 1, '未选中的仓库不得产生提交');
    assert.equal(headOf(docs), docsHead, '未选中的仓库 HEAD 不得变化');
    assert.equal(remoteHeadOf(docs), docsHead, '未选中的仓库不得被推送');

    // 单仓推送失败 → 只重试推送，不重复提交。
    let nextPushFails = true;
    const flakyPort: GitRepoExecPort = {
        ...realPort,
        async commitAndPush(request) {
            const {head, parent} = commitPaths(request.root, request.paths);
            if (nextPushFails) {
                nextPushFails = false;
                return {
                    ok: false, success: false, committed: true, commitSha: head, parentSha: parent,
                    committedPaths: request.paths, uncommittedPaths: [],
                    pushed: false, pushSucceeded: false, pushOutput: '网络中断',
                    remote: request.remote, branch: request.branch, remoteHeadKnown: false,
                };
            }
            return realPort.commitAndPush!(request);
        },
    };
    const secondPlan: GitRepoPlan = {
        ...plan,
        entries: [{
            candidateId: 'c1', name: 'web', root: web.work, branch: 'main', remote: 'origin',
            remoteBranch: 'main', upstream: 'origin/main', expectedHead: headOf(web), pending: 0, commitPaths: ['web2.txt'],
        }],
    };
    writeFileSync(join(web.work, 'web2.txt'), 'web change 2\n', 'utf8');
    const failedRun = await executeGitRepoPlan(secondPlan, flakyPort, {
        messageFor: (entry) => 'feat: ' + entry.name + ' 再变更',
    });
    assert.equal(failedRun.outcomes[0].state, 'partial',
        '提交成功但推送失败 = 部分完成：' + failedRun.outcomes[0].message + ' / ' + failedRun.outcomes[0].commit.output);
    assert.equal(countOf(web), 3, '失败那轮已经提交了');
    const retried = await retryGitRepoPush(failedRun.outcomes[0], secondPlan, flakyPort);
    assert.equal(retried.state, 'done');
    assert.equal(countOf(web), 3, '重试不得重复提交');
    assert.equal(remoteHeadOf(web), headOf(web), '重试后远端应与本地一致');
});
