// workspace-data-path.test.ts：工作区数据目录（.cadt）相对路径与真实落点的映射。
//
// 口径：模型与工具用 '.cadt/tmp/x' 表达「写进工作区私有数据目录」；真实落点由宿主
// 确认的数据根决定（项目内模式 = <项目>/.cadt，外置模式 = <应用数据>/workspaces/<id>/.cadt）。
// 映射做错的后果是外置工作区在主目录里长出一个 .cadt（项目目录被污染）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    classifyWorkspaceDataPath,
    workspaceDataAbsolutePath,
    workspaceDataRelativePath,
    workspaceDataRoot,
    workspaceDataRootForWrite,
    workspaceDataRootState,
    workspaceDataRootSync,
    invalidateWorkspaceDataRoots,
} from '../../src/core/workspace/workspace-profile-path.ts';

test('classify: 只有 .cadt 前缀算数据目录路径，普通相对路径不是', () => {
    assert.deepEqual(classifyWorkspaceDataPath('.cadt'), {kind: 'root', sub: ''});
    assert.deepEqual(classifyWorkspaceDataPath('.cadt/'), {kind: 'root', sub: ''});
    assert.deepEqual(classifyWorkspaceDataPath('.cadt/tmp/paste'), {kind: 'sub', sub: 'tmp/paste'});
    assert.deepEqual(classifyWorkspaceDataPath('.cadt/tmp/paste/'), {kind: 'sub', sub: 'tmp/paste'});
    assert.deepEqual(classifyWorkspaceDataPath('./.cadt/tmp'), {kind: 'sub', sub: 'tmp'});
    // Windows 写法 '.cadt\\tmp' 才是数据目录；'.\\cadt\\tmp' 指的是名为 cadt 的目录（不是数据目录）。
    assert.deepEqual(classifyWorkspaceDataPath('.cadt\\tmp'), {kind: 'sub', sub: 'tmp'});
    assert.deepEqual(classifyWorkspaceDataPath('.\\cadt\\tmp'), {kind: 'none', sub: ''});
    assert.deepEqual(classifyWorkspaceDataPath('src/main.ts'), {kind: 'none', sub: ''});
    assert.deepEqual(classifyWorkspaceDataPath('cadt/tmp'), {kind: 'none', sub: ''});
    assert.deepEqual(classifyWorkspaceDataPath(''), {kind: 'none', sub: ''});
});

test('classify: 越界片段一律判无效（.cadt/../x 不能逃出数据目录）', () => {
    assert.deepEqual(classifyWorkspaceDataPath('.cadt/../secret'), {kind: 'invalid', sub: ''});
    assert.deepEqual(classifyWorkspaceDataPath('.cadt/tmp/../../x'), {kind: 'invalid', sub: ''});
    assert.deepEqual(classifyWorkspaceDataPath('.cadt//tmp'), {kind: 'invalid', sub: ''});
    assert.deepEqual(classifyWorkspaceDataPath('.cadt/./tmp'), {kind: 'invalid', sub: ''});
});

test('绝对路径映射：.cadt/... 落到已确认的数据根下，数据根未知时不猜', () => {
    assert.equal(workspaceDataAbsolutePath('.cadt/tmp/paste', 'D:\\p\\.cadt'), 'D:\\p\\.cadt/tmp/paste');
    assert.equal(workspaceDataAbsolutePath('.cadt', 'D:\\p\\.cadt'), 'D:\\p\\.cadt');
    assert.equal(workspaceDataAbsolutePath('.cadt/tmp', 'C:\\app\\workspaces\\ws-1\\.cadt'),
        'C:\\app\\workspaces\\ws-1\\.cadt/tmp');
    assert.equal(workspaceDataAbsolutePath('src/main.ts', 'D:\\p\\.cadt'), '');
    assert.equal(workspaceDataAbsolutePath('.cadt/tmp', ''), '');
});

test('反向映射：数据根内的绝对路径折算成 .cadt/...，同目录兄弟不算命中', () => {
    const root = 'D:\\p\\.cadt';
    assert.equal(workspaceDataRelativePath('D:\\p\\.cadt\\tmp\\paste.txt', root), '.cadt/tmp/paste.txt');
    assert.equal(workspaceDataRelativePath('D:\\p\\.cadt', root), '.cadt');
    assert.equal(workspaceDataRelativePath('d:\\P\\.CADT\\tmp', root), '.cadt/tmp');
    assert.equal(workspaceDataRelativePath('D:\\p\\.cadtX\\tmp', root), '');
    assert.equal(workspaceDataRelativePath('D:\\p\\other', root), '');
    assert.equal(workspaceDataRelativePath('D:\\p\\.cadt', ''), '');
});

test('宿主没有数据目录绑定时回落项目内目录，并把它记进缓存（未确认 ≠ project）', async () => {
    invalidateWorkspaceDataRoots();
    const root = 'D:\\工作\\代码';
    assert.equal(workspaceDataRootState(root), 'unresolved');
    assert.equal(workspaceDataRootSync(root), '');
    const resolved = await workspaceDataRoot({}, root);
    assert.equal(resolved, root + '/.cadt');
    assert.equal(workspaceDataRootState(root), 'project');
    assert.equal(workspaceDataRootSync(root), root + '/.cadt');
    invalidateWorkspaceDataRoots();
    assert.equal(workspaceDataRootState(root), 'unresolved');
});
test('临时产物指引：.cadt/tmp 在 project 模式落项目内、app 模式落应用数据目录', async () => {
    invalidateWorkspaceDataRoots();
    const project = 'D:/work/proj';
    // project 模式：.cadt/tmp/x -> <project>/.cadt/tmp/x
    const projectBackend = {
        WorkspaceDataRoots: async () => ({
            projectRoot: project, workspaceDataRoot: project + '/.cadt', memberRoot: project,
            workspaceId: 'ws-p', revision: 1, location: 'project', detached: false,
        }),
    } as any;
    const projectRoot = await workspaceDataRootForWrite(projectBackend, project);
    const projectTarget = workspaceDataAbsolutePath('.cadt/tmp/x.log', projectRoot);
    assert.equal(projectTarget, project + '/.cadt/tmp/x.log');
    // app 模式：同一条 .cadt/tmp/x 改指应用数据目录，项目内不出现落点
    const app = 'C:/appdata/workspaces/ws-a/.cadt';
    const appBackend = {
        WorkspaceDataRoots: async () => ({
            projectRoot: project, workspaceDataRoot: app, memberRoot: project,
            workspaceId: 'ws-a', revision: 1, location: 'app', detached: false,
        }),
    } as any;
    const appRoot = await workspaceDataRootForWrite(appBackend, project);
    const appTarget = workspaceDataAbsolutePath('.cadt/tmp/x.log', appRoot);
    assert.equal(appTarget, app + '/tmp/x.log');
    assert.equal(appTarget.toLowerCase().startsWith(project.toLowerCase() + '/.cadt/'), false);
    invalidateWorkspaceDataRoots();
});
