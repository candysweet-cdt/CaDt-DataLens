// core/scratch.js 纯函数用例：草稿目录 / 命名 / 扩展名 / 空白判定 / 草稿架列表。
// 方案：docs/finished-plans/scratch-file.md。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DEFAULT_SCRATCH_EXT, SCRATCH_SUBDIR,
    isBlankDraftText, isScratchPath, listScratchDrafts, normalizeScratchExt,
    scratchDir, scratchDraftName, scratchExtFromName, scratchStamp, scratchDirFor,
} from '../../src/core/scratch.ts';
import {workspaceDataRoot, invalidateWorkspaceDataRoots} from '../../src/core/workspace/workspace-profile-path.ts';

const projectBackend = {
    async WorkspaceDataRoots(workspace: string) {
        return {
            projectRoot: workspace, memberRoot: workspace,
            workspaceDataRoot: workspace.replace(/\\/g, '/') + '/.cadt',
            workspaceId: '', revision: 1, location: 'project', detached: false,
        };
    },
};
const externalBackend = {
    async WorkspaceDataRoots(workspace: string) {
        return {
            projectRoot: workspace, memberRoot: workspace,
            workspaceDataRoot: 'C:/App/workspaces/ws-7/.cadt',
            workspaceId: 'ws-7', revision: 1, location: 'app', detached: false,
        };
    },
};

test('normalizeScratchExt：统一成小写带点的扩展名，非法值回落默认', () => {
    assert.equal(normalizeScratchExt('md'), '.md');
    assert.equal(normalizeScratchExt('.MD'), '.md');
    assert.equal(normalizeScratchExt('  .Json  '), '.json');
    assert.equal(normalizeScratchExt('.c'), '.c'); // 单字母扩展名要留着
    assert.equal(normalizeScratchExt(''), DEFAULT_SCRATCH_EXT);
    assert.equal(normalizeScratchExt(null), DEFAULT_SCRATCH_EXT);
    assert.equal(normalizeScratchExt('.'), DEFAULT_SCRATCH_EXT);
    // 路径分隔符 / 通配符后面的部分一律丢掉，不拼出跨目录的文件名
    assert.equal(normalizeScratchExt('md/evil'), '.md');
    assert.equal(normalizeScratchExt('.md|x'), '.md');
    assert.equal(normalizeScratchExt('.md '), '.md');
});

test('scratchExtFromName：从文档名取扩展名，无扩展名回落 .txt（选区建草稿用）', () => {
    assert.equal(scratchExtFromName('data.json'), '.json');
    assert.equal(scratchExtFromName('C:\\ws\\x\\Script.PY'), '.py');
    assert.equal(scratchExtFromName('no-ext'), '.txt');
    assert.equal(scratchExtFromName('Dockerfile'), '.txt');
    assert.equal(scratchExtFromName('.gitignore'), '.txt'); // 隐藏文件名不是扩展名
    assert.equal(scratchExtFromName('trailing.'), '.txt');
    assert.equal(scratchExtFromName(''), '.txt');
});

test('scratchDir / isScratchPath：草稿目录固定在工作区 .cadt/scratch 下', () => {
    assert.equal(SCRATCH_SUBDIR, '.cadt/scratch');
    // 未确认 = 不可用，绝不是「主目录里的 .cadt/scratch」。
    assert.equal(scratchDir('D:\\ws'), '');
    assert.equal(scratchDir('D:/ws/'), '');
    assert.equal(scratchDir(''), '');
    assert.equal(scratchDir(null), '');

    assert.equal(isScratchPath('D:\\ws', 'D:\\ws\\.cadt\\scratch\\scratch_1.md'), true);
    assert.equal(isScratchPath('D:/ws', 'D:/WS/.cadt/scratch/a.txt'), true); // 大小写不敏感
    assert.equal(isScratchPath('D:/ws', 'D:/ws/.cadt/scratch'), false); // 目录本身不算文件
    assert.equal(isScratchPath('D:/ws', 'D:/ws/.cadt/tmp/a.md'), false); // AI 免审写区不算草稿
    assert.equal(isScratchPath('D:/ws', 'D:/ws/src/a.md'), false);
    assert.equal(isScratchPath('', 'D:/ws/.cadt/scratch/a.md'), false);
    assert.equal(isScratchPath('D:/ws', ''), false);
});

test('scratchDir / scratchDirFor：数据目录未确认时不得当成主目录', async () => {
    invalidateWorkspaceDataRoots();
    // 确认是项目内存储后，草稿目录才落在工作区的 .cadt/scratch 下。
    await workspaceDataRoot(projectBackend, 'D:/ws');
    assert.equal(scratchDir('D:\\ws'), 'D:/ws/.cadt/scratch');
    assert.equal(scratchDir('D:/ws/'), 'D:/ws/.cadt/scratch');
    // 确认是外置存储后，草稿目录必须落在应用数据目录里。
    invalidateWorkspaceDataRoots();
    await workspaceDataRoot(externalBackend, 'D:/ws');
    assert.equal(scratchDir('D:/ws'), 'C:/App/workspaces/ws-7/.cadt/scratch');
    // 写入路径先向宿主要一次确认结果。
    assert.equal(await scratchDirFor(externalBackend, 'D:/ws'), 'C:/App/workspaces/ws-7/.cadt/scratch');
    assert.equal(await scratchDirFor(projectBackend, 'D:/ws'), 'D:/ws/.cadt/scratch');
    assert.equal(await scratchDirFor(projectBackend, ''), '');
    // 宿主报错时不得回退到项目内目录。
    await assert.rejects(() => scratchDirFor({WorkspaceDataRoots: async () => { throw new Error('配置损坏'); }}, 'D:/ws'), /配置损坏/);
    invalidateWorkspaceDataRoots();
});

test('scratchStamp / scratchDraftName：JetBrains 风格 scratch[-N].<ext>', () => {
    const at = new Date(2026, 10, 21, 16, 46, 5); // 本地时间 16:46:05
    assert.equal(scratchStamp(at), '20261121-164605');
    assert.equal(scratchDraftName('md'), 'scratch.md');
    assert.equal(scratchDraftName('.JSON'), 'scratch.json');
    assert.equal(scratchDraftName('.md', 0), 'scratch.md');
    assert.equal(scratchDraftName('.md', 1), 'scratch_1.md');
    assert.equal(scratchDraftName('.md', 2), 'scratch_2.md');
    // 个位数月/日/时/分/秒必须补零，否则文件名排序会错乱
    assert.equal(scratchStamp(new Date(2026, 0, 2, 3, 4, 5)), '20260102-030405');
});

test('isBlankDraftText：空白草稿判据（BOM / 全角空格也算空）', () => {
    assert.equal(isBlankDraftText(''), true);
    assert.equal(isBlankDraftText(null), true);
    assert.equal(isBlankDraftText(undefined), true);
    assert.equal(isBlankDraftText('   \r\n\t '), true);
    assert.equal(isBlankDraftText('\uFEFF'), true);
    assert.equal(isBlankDraftText('\u3000'), true);
    assert.equal(isBlankDraftText('a'), false);
    assert.equal(isBlankDraftText('\uFEFFx'), false);
});

test('listScratchDrafts：按 mtime 倒序、跳过目录、IO 失败当没有草稿', async () => {
    const seen = [];
    // io 桩只要 readDir（且形参是 any）→ 放宽
    const io: any = {
        readDir: async (path, limit) => {
            seen.push({path, limit});
            return {
                entries: [
                    {name: '旧.md', path: 'D:/ws/.cadt/scratch/旧.md', isDir: false, mtime: 100, size: 3},
                    {name: 'sub', path: 'D:/ws/.cadt/scratch/sub', isDir: true, mtime: 900},
                    {name: '新.txt', path: 'D:/ws/.cadt/scratch/新.txt', isDir: false, mtime: 800, size: 12},
                ],
            };
        },
    };
    await workspaceDataRoot(projectBackend, 'D:/ws');
    const rows = await listScratchDrafts(io, 'D:\\ws');
    assert.deepEqual(seen, [{path: 'D:/ws/.cadt/scratch', limit: 200}]);
    assert.deepEqual(rows.map((row) => row.name), ['新.txt', '旧.md']);
    assert.deepEqual(rows[0], {name: '新.txt', path: 'D:/ws/.cadt/scratch/新.txt', size: 12, mtime: 800});

    // 没有工作区 / 没有 readDir / 读取抛错：一律空列表，草稿架不该因此报错
    assert.deepEqual(await listScratchDrafts(io, ''), []);
    assert.deepEqual(await listScratchDrafts(null, 'D:/ws'), []);
    assert.deepEqual(await listScratchDrafts({readDir: async () => { throw new Error('ENOENT'); }}, 'D:/ws'), []);
    // 数据目录未确认时读不到草稿，但也不能报错——草稿架只是空的。
    invalidateWorkspaceDataRoots();
    assert.deepEqual(await listScratchDrafts(io, 'D:/ws'), []);
    assert.deepEqual(await listScratchDrafts({readDir: async () => null}, 'D:/ws'), []);
});
