import test from 'node:test';
import assert from 'node:assert/strict';
import {createGitUiModule} from '../../src/ai/compose/tools-factory.ts';
import {publishWorkspaceProfiles, workspaceQuickGitMainOnlyHint} from '../../src/shell/workspace/workspace-profile-view.ts';
import type {WorkspaceProfile} from '../../src/core/workspace/workspace-profile-path.ts';

const major = 'D:/sample/web';
const attached = 'D:/sample/api';
const roots = [{id: 'r1', alias: 'web', path: major}, {id: 'r2', alias: 'api', path: attached}];
const windowsHint = (view: string, git: string) => workspaceQuickGitMainOnlyHint(view, git, true);
const profile: WorkspaceProfile = {
    id: 'sample', revision: 1, name: 'sample', icon: '', color: '', major: 'r1', roots, retiredAliases: [],
};

test('requires an active view matching the Git root and a real extra member', t => {
    t.after(() => publishWorkspaceProfiles([]));
    assert.equal(windowsHint(major, major), false);
    publishWorkspaceProfiles([profile]);
    assert.equal(windowsHint('d:\\sample\\web\\', major), true);
    assert.equal(workspaceQuickGitMainOnlyHint(major, major, false), false);
    for (const [view, git] of [
        ['', major], [major, ''], [attached, major], [major, attached], [major + '-other', major],
        [major + '/sub', major], [major, major + '/sub'],
    ]) assert.equal(windowsHint(view, git), false);
    publishWorkspaceProfiles([{...profile, roots: roots.slice(0, 1)}]);
    assert.equal(windowsHint(major, major), false);
});

test('does not fold case on POSIX or trust a case-folded profile collision; supports Windows UNC', t => {
    t.after(() => publishWorkspaceProfiles([]));
    const parent = '/work/Repo';
    const posix = {...profile, roots: [{...roots[0], path: parent}, roots[1]]};
    publishWorkspaceProfiles([posix]);
    assert.equal(workspaceQuickGitMainOnlyHint(parent, parent, false), true);
    assert.equal(workspaceQuickGitMainOnlyHint(parent, '/work/repo', false), false);
    assert.equal(workspaceQuickGitMainOnlyHint('/work/repo', '/work/repo', false), false);
    const unc = {...profile, roots: [{...roots[0], path: '//Server/Share/Repo'}, roots[1]]};
    publishWorkspaceProfiles([unc]);
    assert.equal(windowsHint('\\\\SERVER\\SHARE\\repo', '//server/share/Repo/'), true);
    assert.equal(windowsHint('//server/share/Repo', '//server/share/other'), false);
    assert.equal(workspaceQuickGitMainOnlyHint('//Server/Share/Repo', '//server/share/Repo', false), false);
});

test('the Git menu renders only a non-action heading and retains its exact existing actions', t => {
    t.after(() => publishWorkspaceProfiles([]));
    let view = major, root = major;
    let items: ReadonlyArray<{heading?: string; label?: string; action?: () => void}> = [];
    const failAction = () => assert.fail('rendering must not grant approval or launch actions');
    const gitBtn = {classList: {toggle() {}}, getBoundingClientRect: () => ({left: 100, bottom: 100})} as unknown as HTMLElement;
    const ui = createGitUiModule({
        el: {gitBtn}, getGitRepo: () => ({available: true, branch: 'test'}),
        sessionScopeRoot: () => root, currentSession: () => ({id: 'test'}),
        currentScopeOf: () => 'ask', compactOf: () => null, getSettings: () => null,
        ui: {
            syncStreamView: () => null, flash: failAction, ensureOpen: failAction, showNote: failAction,
            showContextMenu: (menu: typeof items) => { items = menu; },
            showGitMainOnlyHint: gitRoot => windowsHint(view, gitRoot),
        },
        sendAppMessage: async () => { failAction(); return false; }, gitFlowToken: failAction,
    });
    const labels = () => items.map(({heading, label}) => ({heading, label}));
    ui.showGitMenu();
    const legacy = labels();
    assert.ok(legacy[0]?.label);
    publishWorkspaceProfiles([profile]);
    ui.showGitMenu();
    assert.deepEqual(items[0], {heading: '仅主仓库'});
    assert.deepEqual(labels().slice(1), legacy);
    view = attached;
    ui.showGitMenu();
    assert.deepEqual(labels(), legacy);
    view = major;
    root = attached;
    ui.showGitMenu();
    assert.deepEqual(labels(), legacy);
});
