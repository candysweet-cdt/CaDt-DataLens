import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
    parseWorkspacePath, resolveWorkspaceReference, suggestWorkspaceAlias, missingWorkspaceAliasCode, workspaceCandidateFromCanonicalPath,
    workspaceDataRoot, workspaceDataSubPath, invalidateWorkspaceDataRoots, workspaceDataRootSync,
    workspaceDataRootState, workspaceDataRootForWrite,
    type WorkspaceProfile, type WorkspacePathPurpose,
} from '../../src/core/workspace/workspace-profile-path.ts';

type Vectors = {
    profile: WorkspaceProfile;
    paths: {
        raw: string; purpose: WorkspacePathPurpose; supported: boolean; code: string;
        rootId?: string; relativePath?: string;
    }[];
    alias: {name: string; occupied: string[]; expected: string}[];
};
const vectors = JSON.parse(readFileSync(new URL('../../../testdata/workspace-profile-vectors.json', import.meta.url), 'utf8')) as Vectors;
for (const v of vectors.paths) {
    test('member path: ' + JSON.stringify(v.raw), () => {
        const result = parseWorkspacePath(vectors.profile, v.raw, v.purpose, v.supported);
        assert.equal(result.code, v.code);
        if (result.code === 'OK') {
            const {workspaceId, rootId, relativePath} = result.target;
            assert.equal(rootId, v.rootId);
            assert.equal(relativePath, v.relativePath);
            assert.equal(result.target.projectRoot, 'D:/code/web');
            assert.equal(result.target.isMajor, rootId === 'r1');
            const path = result.target.actualRoot + '/' + relativePath;
            assert.deepEqual(workspaceCandidateFromCanonicalPath(vectors.profile, path, v.purpose), result);
            const reordered = {...vectors.profile, roots: [...vectors.profile.roots].reverse()};
            assert.deepEqual(resolveWorkspaceReference(reordered, {workspaceId, rootId, relativePath}, v.purpose), result);
        }
    });
}
for (const v of vectors.alias) {
    test('member name: ' + v.name, () => assert.equal(suggestWorkspaceAlias(v.name, v.occupied), v.expected));
}
test('removed and re-added members cannot retarget history', () => {
    const initial = parseWorkspacePath(vectors.profile, 'api::src/config.json', 'file', true);
    assert.equal(initial.code, 'OK');
    if (initial.code !== 'OK') return;
    const {workspaceId, rootId, relativePath} = initial.target;
    const replaced = {...vectors.profile, roots: vectors.profile.roots.map(root => root.id === rootId ? {...root, id: 'new-id', alias: 'api-2'} : root)};
    assert.deepEqual(resolveWorkspaceReference(replaced, {workspaceId, rootId, relativePath}, 'file'), {code: 'STALE_REFERENCE'});
});

test('owner diagnostics distinguish unknown and retired without changing generic Parse', () => {
    assert.equal(missingWorkspaceAliasCode(vectors.profile, 'OLD'), 'RETIRED_ALIAS');
    assert.equal(missingWorkspaceAliasCode(vectors.profile, 'not-saved'), 'UNKNOWN_ALIAS');
});

test('workspace data root resolves through host, caches by workspace and rejects malformed receipts', async () => {
    invalidateWorkspaceDataRoots();
    // 未解析不等于「在主目录里」：同步视图必须留空，状态单独表达。
    assert.equal(workspaceDataRootSync('D:/code/web'), '');
    assert.equal(workspaceDataRootState('D:/code/web'), 'unresolved');
    let calls = 0;
    const backend = {
        async WorkspaceDataRoots(workspace: string) {
            calls++;
            return {
                projectRoot: workspace, memberRoot: workspace,
                workspaceDataRoot: 'C:/App/workspaces/ws-1/.cadt',
                workspaceId: 'ws-1', revision: 2, location: 'app', detached: false,
            };
        },
    };
    assert.equal(await workspaceDataRoot(backend, 'D:/code/web'), 'C:/App/workspaces/ws-1/.cadt');
    assert.equal(await workspaceDataRoot(backend, 'D:/code/web'), 'C:/App/workspaces/ws-1/.cadt');
    assert.equal(calls, 1);
    assert.equal(workspaceDataRootSync('D:/code/web'), 'C:/App/workspaces/ws-1/.cadt');
    assert.equal(workspaceDataRootState('D:/code/web'), 'app');
    assert.equal(await workspaceDataSubPath(backend, 'D:/code/web', 'memory'), 'C:/App/workspaces/ws-1/.cadt/memory');
    invalidateWorkspaceDataRoots();
    await assert.rejects(() => workspaceDataRoot({WorkspaceDataRoots: async () => ({workspaceDataRoot: 1})}, 'D:/code/web'), /无法识别/);
    // 旧宿主没有该绑定时无法保存外置数据，项目目录是唯一可能的位置。
    assert.equal(await workspaceDataRoot({}, 'D:/code/web'), 'D:/code/web/.cadt');
});

test('writes never fall back to the project directory while the location is unresolved', async () => {
    invalidateWorkspaceDataRoots();
    const damaged = {WorkspaceDataRoots: async () => { throw new Error('配置损坏'); }};
    await assert.rejects(() => workspaceDataRootForWrite(damaged, 'D:/code/web'), /配置损坏/);
    // 传统单目录（宿主没有该绑定）：项目目录仍然是唯一可能的位置。
    assert.equal(await workspaceDataRootForWrite({}, 'D:/code/web'), 'D:/code/web/.cadt');
    const external = {
        async WorkspaceDataRoots(workspace: string) {
            return {
                projectRoot: workspace, memberRoot: workspace,
                workspaceDataRoot: 'C:/App/workspaces/ws-9/.cadt',
                workspaceId: 'ws-9', revision: 1, location: 'app', detached: false,
            };
        },
    };
    assert.equal(await workspaceDataRootForWrite(external, 'D:/code/web'), 'C:/App/workspaces/ws-9/.cadt');
});

test('a lookup that started before a configuration change must not publish its answer', async () => {
    invalidateWorkspaceDataRoots();
    let release: (value: unknown) => void = () => {};
    const backend = {
        WorkspaceDataRoots: async () => new Promise(resolve => { release = resolve; }),
    };
    const pending = workspaceDataRoot(backend, 'D:/code/web');
    invalidateWorkspaceDataRoots();
    release({
        projectRoot: 'D:/code/web', memberRoot: 'D:/code/web',
        workspaceDataRoot: 'D:/code/web/.cadt', workspaceId: '', revision: 1, location: 'project', detached: false,
    });
    await assert.rejects(() => pending, /已变更/);
    assert.equal(workspaceDataRootSync('D:/code/web'), '');
    assert.equal(workspaceDataRootState('D:/code/web'), 'unresolved');
});
