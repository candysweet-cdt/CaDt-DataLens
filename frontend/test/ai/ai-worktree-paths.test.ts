// ai-worktree-paths.test.ts：隔离区路径解析与归属判定（工作区数据外置适配）。
// 断言的是**真实路径**与**真实判定**，不是常量回显：每条用例都给具体的根、数据根、
// slug，再核对拼出来的绝对路径与归属结论。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    WORKTREE_DATA_DIR_NAME,
    WORKTREE_PROJECT_REL_DIR,
    isolationPathCandidates,
    isolationPathOf,
    isolationWritePrefix,
    isIsolationPath,
    normalizeIsolationPath,
    resolveIsolationLayout,
    worktreeDirUnderDataRoot,
    worktreePathUnderDataRoot,
    worktreePathUnderProject,
    worktreeSlugValid,
} from '../../src/ai/tools/ai-worktree-paths.ts';
import {mainRootWriteVerdict, worktreeBlockText, worktreeModelPrefix} from '../../src/ai/tools/ai-worktree.ts';
import {invalidateWorkspaceDataRoots} from '../../src/core/workspace/workspace-profile-path.ts';

const PROJECT_ROOT = 'D:/code/skjy-web';
const APP_DATA_ROOT = 'C:/Users/admin/AppData/Roaming/CandySweet/CaDt-DataLens';
const APP_WORKSPACE_ID = 'ws-' + 'a1b2c3d4'.repeat(4);
const APP_DATA_ROOT_WORKSPACE = APP_DATA_ROOT + '/workspaces/' + APP_WORKSPACE_ID + '/.cadt';
const SLUG = 'feature-x-ab12cd34';

// 假宿主：按工作区返回宿主签发的数据根（location 决定 project / app）。
function fakeBackend(location: 'project' | 'app', workspace: string) {
    return {
        WorkspaceDataRoots: async (ws: string) => ({
            projectRoot: ws,
            workspaceDataRoot: location === 'app' ? APP_DATA_ROOT_WORKSPACE : ws + '/.cadt',
            memberRoot: ws,
            workspaceId: APP_WORKSPACE_ID,
            revision: 1,
            location,
            detached: false,
        }),
    };
}

test('项目模式：隔离区落在主根的 .cadt/worktree 下（与旧位置逐字一致）', () => {
    const dataRoot = PROJECT_ROOT + '/.cadt';
    assert.equal(worktreeDirUnderDataRoot(dataRoot), PROJECT_ROOT + '/.cadt/' + WORKTREE_DATA_DIR_NAME);
    assert.equal(worktreePathUnderDataRoot(dataRoot, SLUG), PROJECT_ROOT + '/.cadt/worktree/' + SLUG);
    // 旧的项目内位置与数据根口径重合——两种存放位置共用同一子目录布局
    assert.equal(worktreePathUnderProject(PROJECT_ROOT, SLUG), worktreePathUnderDataRoot(dataRoot, SLUG));
});

test('外置模式：隔离区落在数据根的 worktree 下，不在主根内', () => {
    const path = worktreePathUnderDataRoot(APP_DATA_ROOT_WORKSPACE, SLUG);
    assert.equal(path, APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG);
    assert.ok(!path.toLowerCase().startsWith(PROJECT_ROOT.toLowerCase() + '/'));
    // 跨盘：数据根在 C 盘、主根在 D 盘，拼接不能把盘符吃掉
    assert.ok(path.startsWith('C:/'));
    assert.ok(path.includes('/workspaces/' + APP_WORKSPACE_ID + '/'));
});

test('越界拒绝：非法 slug 一律拼不出路径', () => {
    for (const bad of ['../evil', 'a/b', '..', '.', '', 'A/B', 'x'.repeat(65), 'has space']) {
        assert.equal(worktreeSlugValid(bad), false, bad);
        assert.equal(worktreePathUnderDataRoot(APP_DATA_ROOT_WORKSPACE, bad), '', bad);
        assert.equal(worktreePathUnderProject(PROJECT_ROOT, bad), '', bad);
    }
    assert.equal(worktreeSlugValid(SLUG), true);
});

test('归属判定：数据根位置与旧的项目内位置都认，其它目录不认', () => {
    const candidates = isolationPathCandidates({
        root: PROJECT_ROOT,
        dataRoot: APP_DATA_ROOT_WORKSPACE,
        name: SLUG,
    });
    // 未登记真实位置时：数据根位置 + 旧的项目内位置（两个都要认）
    assert.equal(candidates.length, 2);
    assert.ok(candidates.includes(APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG));
    assert.ok(candidates.includes(PROJECT_ROOT + '/.cadt/worktree/' + SLUG));
    // 外置位置内的文件 → 属于隔离区
    assert.equal(isIsolationPath(candidates, APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG + '/src/a.ts'), true);
    assert.equal(isIsolationPath(candidates, APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG), true);
    // 历史隔离区（旧会话登记的位置）→ 仍要认，否则旧会话恢复不到
    assert.equal(isIsolationPath(candidates, PROJECT_ROOT + '/.cadt/worktree/' + SLUG + '/src/a.ts'), true);
    // 同名前缀目录不算隔离区（worktree-x 不是 worktree）
    assert.equal(isIsolationPath(candidates, PROJECT_ROOT + '/.cadt/worktree-x/a.ts'), false);
    // 主根普通文件、数据根的其它子树、应用数据根本身都不算
    assert.equal(isIsolationPath(candidates, PROJECT_ROOT + '/src/a.ts'), false);
    assert.equal(isIsolationPath(candidates, APP_DATA_ROOT_WORKSPACE + '/memory/note.md'), false);
    assert.equal(isIsolationPath(candidates, APP_DATA_ROOT), false);
    assert.equal(isIsolationPath(candidates, ''), false);
});

test('归属判定：宿主登记的真实位置优先，登记与数据根不一致时以登记为准', () => {
    const registered = APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG;
    const candidates = isolationPathCandidates({
        root: PROJECT_ROOT,
        dataRoot: APP_DATA_ROOT_WORKSPACE,
        name: SLUG,
        path: registered,
    });
    assert.equal(candidates[0], registered);
    assert.equal(isIsolationPath(candidates, registered + '/x.txt'), true);
});

test('模型可见前缀：隔离区在范围根内用相对路径，在范围根外用绝对路径', () => {
    // 项目模式 → 相对范围根（与旧行为一致）
    assert.equal(
        isolationWritePrefix({
            root: PROJECT_ROOT,
            name: SLUG,
            path: PROJECT_ROOT + '/.cadt/worktree/' + SLUG,
            location: 'project',
        }),
        WORKTREE_PROJECT_REL_DIR + '/' + SLUG,
    );
    // 外置模式 → 绝对路径（相对写法会落到主根，等于没隔离）
    assert.equal(
        isolationWritePrefix({
            root: PROJECT_ROOT,
            name: SLUG,
            path: APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG,
            location: 'app',
        }),
        APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG,
    );
    // 没有登记时按存放位置推：外置 → 数据根下的绝对路径
    assert.equal(
        isolationWritePrefix({
            root: PROJECT_ROOT,
            name: SLUG,
            dataRoot: APP_DATA_ROOT_WORKSPACE,
            location: 'app',
        }),
        APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG,
    );
    assert.equal(
        isolationWritePrefix({root: PROJECT_ROOT, name: SLUG, location: 'project'}),
        WORKTREE_PROJECT_REL_DIR + '/' + SLUG,
    );
});

test('布局解析：宿主签发的存放位置决定隔离区落在哪', async () => {
    invalidateWorkspaceDataRoots();
    const projectLayout = await resolveIsolationLayout(fakeBackend('project', PROJECT_ROOT), PROJECT_ROOT);
    assert.equal(projectLayout.location, 'project');
    assert.equal(projectLayout.dataRoot, PROJECT_ROOT + '/.cadt');
    assert.equal(projectLayout.dir, PROJECT_ROOT + '/.cadt/worktree');
    assert.equal(projectLayout.ok, true);

    invalidateWorkspaceDataRoots();
    const appLayout = await resolveIsolationLayout(fakeBackend('app', PROJECT_ROOT), PROJECT_ROOT);
    assert.equal(appLayout.location, 'app');
    assert.equal(appLayout.dataRoot, APP_DATA_ROOT_WORKSPACE);
    assert.equal(appLayout.dir, APP_DATA_ROOT_WORKSPACE + '/worktree');
});

test('布局解析：宿主回执损坏 / 报错时抛错，绝不回落项目目录', async () => {
    invalidateWorkspaceDataRoots();
    const broken = {
        WorkspaceDataRoots: async () => {
            throw new Error('收到无法识别的工作区数据目录回执');
        },
    };
    await assert.rejects(() => resolveIsolationLayout(broken, 'D:/code/other'), /无法识别|回执/);
    // 写路径解析失败同样抛错（fail-closed）：不能默默把隔离区建回主根 .cadt
    await assert.rejects(
        () => resolveIsolationLayout(broken, 'D:/code/other', {forWrite: true}),
        /无法识别|回执/,
    );
});

test('路径解析：逻辑前缀与真实绝对路径都归到真实位置，别的一律不认', () => {
    const wt = {name: SLUG, path: APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG};
    // ① 逻辑前缀（旧写法）：落到数据根下的真实位置
    assert.equal(isolationPathOf(wt, WORKTREE_PROJECT_REL_DIR + '/' + SLUG + '/src/a.ts'),
        APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG + '/src/a.ts');
    assert.equal(isolationPathOf(wt, WORKTREE_PROJECT_REL_DIR + '/' + SLUG),
        APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG);
    // 反斜杠与大小写也要认
    assert.equal(isolationPathOf(wt, '.CADT\\WORKTREE\\' + SLUG + '\\a.ts'),
        APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG + '/a.ts');
    // ② 真实绝对路径：原样归一（反斜杠 → 正斜杠）
    assert.equal(isolationPathOf(wt, 'C:\\Users\\admin\\AppData\\Roaming\\CandySweet\\CaDt-DataLens\\workspaces\\'
        + APP_WORKSPACE_ID + '\\.cadt\\worktree\\' + SLUG + '\\a.ts'),
        APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG + '/a.ts');
    // 同在应用数据目录、但不是本次隔离区 → 不认（不能顺带拿到整个应用数据目录）
    assert.equal(isolationPathOf(wt, APP_DATA_ROOT_WORKSPACE + '/memory/note.md'), '');
    assert.equal(isolationPathOf(wt, 'C:/Users/admin/AppData/Roaming/CandySweet/CaDt-DataLens/ai-config.json'), '');
    // ③ 别的一律不认：主根文件、别的隔离区、相对路径
    assert.equal(isolationPathOf(wt, 'src/a.ts'), '');
    assert.equal(isolationPathOf(wt, PROJECT_ROOT + '/src/a.ts'), '');
    assert.equal(isolationPathOf(wt, APP_DATA_ROOT_WORKSPACE + '/worktree/other/a.ts'), '');
    assert.equal(isolationPathOf(null, 'x'), '');
    assert.equal(isolationPathOf({name: SLUG}, 'x'), '');
});

test('主根只读闸：外置位置的隔离区写入放行，主根文件仍然拒绝', () => {
    const wt = {name: SLUG, path: APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG};
    // 隔离区内的文件（绝对路径）→ 放行
    assert.equal(mainRootWriteVerdict(wt, APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG + '/src/a.ts').verdict, 'allow');
    // 主根文件 → 拒绝（外置模式下主根仍然只读）
    const denied = mainRootWriteVerdict(wt, 'frontend/src/style.css');
    assert.equal(denied.verdict, 'deny');
    assert.ok(denied.message.includes('WORKTREE_MAIN_READONLY'));
    // 旧的项目内前缀仍然认（历史登记）
    assert.equal(mainRootWriteVerdict({name: SLUG}, '.cadt/worktree/' + SLUG + '/src/a.ts').verdict, 'allow');
});

test('提示词块：外置模式给的是隔离区的真实绝对路径', () => {
    const wt = {name: SLUG, branch: 'cadt/wt/' + SLUG, path: APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG};
    assert.equal(worktreeModelPrefix(wt, PROJECT_ROOT), APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG);
    const block = worktreeBlockText(wt, PROJECT_ROOT);
    assert.ok(block.includes(APP_DATA_ROOT_WORKSPACE + '/worktree/' + SLUG), '提示里要给真实位置');
    assert.ok(block.includes('（绝对路径，不在主根内）'));
    // 项目模式仍是相对范围根的写法
    const projectBlock = worktreeBlockText({name: SLUG, branch: 'cadt/wt/' + SLUG, path: PROJECT_ROOT + '/.cadt/worktree/' + SLUG}, PROJECT_ROOT);
    assert.ok(projectBlock.includes('.cadt/worktree/' + SLUG));
    assert.ok(projectBlock.includes('（相对范围根=主根）'));
});

test('归一：反斜杠与尾分隔符统一成正斜杠', () => {
    assert.equal(normalizeIsolationPath('C:\\Users\\x\\AppData\\.cadt\\'), 'C:/Users/x/AppData/.cadt');
    assert.equal(normalizeIsolationPath(''), '');
    assert.equal(normalizeIsolationPath(null), '');
});
