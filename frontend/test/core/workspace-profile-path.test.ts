import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
    parseWorkspacePath, resolveWorkspaceReference, suggestWorkspaceAlias, missingWorkspaceAliasCode, workspaceCandidateFromCanonicalPath,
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
