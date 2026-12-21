// git-repo-candidates.test.ts —— 快捷 Git 仓库候选模型与选择规则（纯逻辑）。
// 覆盖：候选探测与去重、默认只勾主仓库、主目录无 Git 时仍需显式选择、
// 9 个以上仓库全部保留、推送目标解析、待推数量未知、凭据脱敏、计划冻结与复核。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    buildGitRepoCandidates,
    defaultGitRepoSelection,
    gitRepoCandidateId,
    gitRepoTargetOf,
    redactGitCredentials,
    type GitRepoProbe,
    type GitRepoRootRef,
} from '../../../src/ai/git/git-repo-candidates.ts';
import {freezeGitRepoPlan, verifyGitRepoPlan} from '../../../src/ai/git/git-repo-plan.ts';

function root(id: string, alias: string, path: string, major = false): GitRepoRootRef {
    return {id, alias, path, major};
}

function probe(over: Partial<GitRepoProbe> = {}): GitRepoProbe {
    return {available: true, root: 'D:/ws/repo', branch: 'main', head: 'aaa111', upstream: 'origin/main', ahead: 0, ...over};
}

test('候选探测与去重：同一工作树的多个登记目录合并为一行', () => {
    const roots = [root('r1', 'web', 'D:/ws/web', true), root('r2', 'web-sub', 'D:/ws/web/sub')];
    const candidates = buildGitRepoCandidates(roots, () => probe({root: 'D:/ws/web'}), 'push');
    assert.equal(candidates.length, 1, '同一工作树只应出现一行');
    assert.equal(candidates[0].name, 'web');
    assert.deepEqual(candidates[0].aliases, ['web', 'web-sub']);
    assert.equal(candidates[0].major, true, '合并后仍要标出主目录');
    assert.equal(candidates[0].root, 'D:/ws/web', '仓库根取真实工作树顶层');
    assert.ok(candidates[0].note.includes('同一工作树'), '要说明这是同一工作树的多个登记目录');
});

test('不同工作树各占一行；非仓库目录不可选并说明原因', () => {
    const roots = [root('r1', 'web', 'D:/ws/web', true), root('r2', 'api', 'D:/ws/api'), root('r3', 'docs', 'D:/ws/docs')];
    const candidates = buildGitRepoCandidates(roots, (ref) => {
        if (ref.id === 'r2') return probe({root: 'D:/ws/api', upstream: 'origin/main', ahead: 3});
        return {available: false, reason: '未使用 Git'};
    }, 'push');
    assert.equal(candidates.length, 3);
    assert.equal(candidates.filter((item) => item.available).length, 1, '只有 api 是仓库');
    const docs = candidates.find((item) => item.name === 'docs');
    assert.ok(docs);
    assert.equal(docs.available, false, '非仓库目录不可选');
    assert.ok(docs.note.includes('未使用 Git'), '不可选原因要写清楚');
});

test('默认只勾主仓库', () => {
    const roots = [root('r1', 'web', 'D:/ws/web', true), root('r2', 'api', 'D:/ws/api')];
    const candidates = buildGitRepoCandidates(roots, (ref) => probe({root: 'D:/ws/' + ref.alias}), 'push');
    const picked = defaultGitRepoSelection(candidates);
    assert.equal(picked.length, 1);
    assert.equal(picked[0], candidates.find((item) => item.major)!.id);
});

test('主目录没有 Git 时不能自动选中附加仓库，必须显式选择', () => {
    const roots = [root('r1', 'web', 'D:/ws/web', true), root('r2', 'api', 'D:/ws/api')];
    const candidates = buildGitRepoCandidates(roots, (ref) => {
        if (ref.id === 'r2') return probe({root: 'D:/ws/api'});
        return {available: false, reason: '未使用 Git'};
    }, 'push');
    assert.deepEqual(defaultGitRepoSelection(candidates), [], '主目录没 Git 时默认必须是空选');
    const api = candidates.find((item) => item.name === 'api');
    assert.ok(api && api.available, '附加仓库仍要可选');
});

test('9 个以上仓库全部保留，不截断', () => {
    const roots: GitRepoRootRef[] = [];
    for (let i = 0; i < 12; i++) roots.push(root('r' + i, 'repo-' + i, 'D:/ws/repo-' + i, i === 0));
    const candidates = buildGitRepoCandidates(roots, (ref) => probe({root: 'D:/ws/' + ref.alias}), 'push');
    assert.equal(candidates.length, 12, '12 个仓库必须全部出现在候选里');
    assert.equal(candidates.filter((item) => item.available).length, 12);
    assert.equal(defaultGitRepoSelection(candidates).length, 1, '默认仍然只勾主仓库');
});

test('推送目标解析：上游明确 / 无上游 / 多远端 / 待推数量未知', () => {
    const ready = gitRepoTargetOf(probe({upstream: 'origin/main', ahead: 4}), 'push');
    assert.equal(ready.state, 'ready');
    assert.equal(ready.remote, 'origin');
    assert.equal(ready.remoteBranch, 'main');
    assert.equal(ready.pending, 4);

    const unknown = gitRepoTargetOf(probe({upstream: '', ahead: null}), 'push');
    assert.equal(unknown.state, 'needs-target');
    assert.equal(unknown.pending, null, '待推数量不可核实时是未知，不能当 0');
    assert.ok(unknown.reason.includes('推送目标'));

    const many = gitRepoTargetOf(probe({upstream: '', remotes: ['origin', 'upstream']}), 'push');
    assert.equal(many.state, 'needs-target');
    assert.ok(many.reason.includes('多个候选远端'));

    const commitOnly = gitRepoTargetOf(probe({upstream: ''}), 'commit');
    assert.equal(commitOnly.state, 'ready', '仅提交不要求远端');

    const detached = gitRepoTargetOf(probe({branch: 'HEAD'}), 'push');
    assert.equal(detached.state, 'detached');
});

test('远端只出现远端名，凭据一律脱敏', () => {
    const text = 'remote https://user:secret@github.com/acme/repo.git token=abcd1234';
    const safe = redactGitCredentials(text);
    assert.ok(!safe.includes('secret'), 'URL 里的口令不能出现');
    assert.ok(!safe.includes('abcd1234'), 'token 不能出现');
    assert.ok(safe.includes('***'));
});

test('候选 ID 稳定且按路径而非显示名', () => {
    const first = gitRepoCandidateId('D:/ws/web');
    const second = gitRepoCandidateId('d:/ws/web/');
    assert.equal(first, second, '同一路径（大小写 / 尾斜杠差异）恒得同一 ID');
    assert.notEqual(first, gitRepoCandidateId('D:/ws/api'));
});

test('计划冻结只收本次勾选的仓库；复核发现外部变化即不通过', async () => {
    const roots = [root('r1', 'web', 'D:/ws/web', true), root('r2', 'api', 'D:/ws/api')];
    const candidates = buildGitRepoCandidates(roots, (ref) => probe({root: 'D:/ws/' + ref.alias}), 'commit-push');
    const picked = defaultGitRepoSelection(candidates);
    const plan = freezeGitRepoPlan({
        sessionId: 's1',
        action: 'commit-push',
        styleRoot: 'D:/ws/web',
        candidates,
        selectedIds: picked,
        heads: {[candidates[0].id]: 'aaa111'},
    });
    assert.equal(plan.entries.length, 1, '只冻结勾选的仓库');
    assert.equal(plan.entries[0].root, 'D:/ws/web');
    assert.equal(plan.entries[0].expectedHead, 'aaa111');

    const ok = await verifyGitRepoPlan(plan, async () => ({branch: 'main', head: 'aaa111', upstream: 'origin/main'}));
    assert.equal(ok.ok, true);

    const drift = await verifyGitRepoPlan(plan, async () => ({branch: 'dev', head: 'bbb222', upstream: 'origin/main'}));
    assert.equal(drift.ok, false);
    assert.ok(drift.problems.some((item) => item.includes('分支')), '要指出分支变了');
    assert.ok(drift.problems.some((item) => item.includes('HEAD')), '要指出 HEAD 变了');
});

test('gitRepoPathKey：Windows 反斜杠 / 正斜杠路径视为同一个键（会话根与后端档案混用两种分隔符）', async () => {
    const {gitRepoPathKey} = await import('../../../src/ai/git/git-repo-candidates.ts');
    const bs = String.fromCharCode(92);
    const back = gitRepoPathKey(['C:', 'Users', 'demo', 'mall', 'web', ''].join(bs));
    const forward = gitRepoPathKey('C:/Users/demo/mall/web');
    assert.equal(back, forward, '同一路径的反斜杠/正斜杠写法必须得到同一个比较键');
});
