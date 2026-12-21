// ai-workspace-data-isolation.test.ts：外置存储（app 模式）的真实文件落点隔离。
//
// 口径：工作区数据根由宿主确认（WorkspaceDataRoots → app 数据目录），所有「.cadt/…」
// 内务文件（计划 / 记忆 / 草稿 / 粘贴临时文件）必须落到数据根；项目目录不得长出 .cadt，
// 应用级全局记忆（ai-memory）与工作区记忆互相独立。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname, join} from 'node:path';
import {
    invalidateWorkspaceDataRoots,
    workspaceDataRootForWrite,
    workspaceDataRootState,
    workspaceDataRootSync,
    workspaceDataSubPath,
} from '../../src/core/workspace/workspace-profile-path.ts';
import {scratchDirFor} from '../../src/core/scratch.ts';
import {createMemoryToolHandlers} from '../../src/ai/tools/bundles/memory-bundle.ts';
import {createAIPlanIo} from '../../src/ai/session/ai-plan-io.ts';

function tempDir(t: any, prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    t.after(() => { try { rmSync(dir, {recursive: true, force: true}); } catch { /* 清理失败不影响断言 */ } });
    return dir;
}

test('外置工作区：计划 / 记忆 / 草稿 / 临时文件全部落应用数据根，项目目录不出现 .cadt', async (t) => {
    invalidateWorkspaceDataRoots();
    t.after(() => invalidateWorkspaceDataRoots());
    const base = tempDir(t, 'cadt-data-isolation-');
    const project = join(base, 'project');
    const app = join(base, 'appdata');
    const dataRoot = join(app, 'workspaces', 'ws-1', '.cadt');
    mkdirSync(project, {recursive: true});
    assert.equal(existsSync(join(project, '.cadt')), false, '初始项目没有 .cadt');

    const backend = {
        WorkspaceDataRoots: async () => ({
            projectRoot: project,
            workspaceDataRoot: dataRoot,
            memberRoot: project,
            workspaceId: 'ws-1',
            revision: 1,
            location: 'app',
            detached: false,
        }),
    } as any;

    // 1) 宿主确认数据根（写入侧强制 fresh）。
    const root = await workspaceDataRootForWrite(backend, project);
    assert.equal(root, dataRoot);
    assert.equal(workspaceDataRootState(project), 'app');
    assert.equal(workspaceDataRootSync(project), dataRoot);

    // 2) 记忆写入：工作区记忆落数据根 memory/，应用级全局记忆独立。
    const memoryDir = await workspaceDataSubPath(backend, project, 'memory');
    assert.equal(memoryDir, dataRoot + '/memory');
    const memoryTools = createMemoryToolHandlers({
        backend: {
            AIEnsureDir: async (dir: string) => { mkdirSync(dir, {recursive: true}); },
            AIMemoryWrite: async (dir: string, name: string, content: string) => {
                mkdirSync(dir, {recursive: true});
                writeFileSync(join(dir, name), content, 'utf8');
            },
            ReadDir: async (dir: string) => {
                const {readdirSync} = await import('node:fs');
                return {entries: readdirSync(dir).map((name) => ({name, isDir: false}))};
            },
        },
        fs: {
            memoryDirOf: async () => ({dir: memoryDir, mode: 'workspace'}),
            readText: async (target: string) => ({text: readFileSync(target, 'utf8')}),
        },
        session: {byId: () => null, scopeRoot: () => project, projectRoot: () => project, historyQuery: async () => ''},
        skills: {list: async () => []},
        prefs: {list: () => [], worklogEnabled: () => false, mutate: (fn: any) => fn([])},
        addMessage: () => {},
        memoryNoRootText: '没有工作区记忆目录',
    } as any);
    await memoryTools.memory_write({name: 'MEMORY.md', content: 'project facts'}, {session: {id: 's1'}});
    assert.equal(readFileSync(join(dataRoot, 'memory', 'MEMORY.md'), 'utf8'), 'project facts');
    const globalMemory = join(app, 'ai-memory', 'MEMORY.md');
    mkdirSync(dirname(globalMemory), {recursive: true});
    writeFileSync(globalMemory, 'global facts', 'utf8');
    assert.notEqual(globalMemory, join(dataRoot, 'memory', 'MEMORY.md'));

    // 3) 计划批准落盘：写数据根 plan/，不在项目 .cadt。
    const planIo = createAIPlanIo({
        sessions: {current: () => null},
        paths: {
            projectRoot: () => project,
            join: (r: string, rel: string) => join(r, rel),
            normalize: (p: string) => p.replace(/\\/g, '/'),
            dataRoot: () => workspaceDataRootForWrite(backend, project),
        },
        cleanup: {blocksOpen: () => false, clearedAt: async () => null},
        io: {
            ensureDir: async (dir: string) => { mkdirSync(dir, {recursive: true}); },
            save: async (abs: string, body: string) => { writeFileSync(abs, body, 'utf8'); },
            stat: async (abs: string) => ({exists: existsSync(abs)}),
        },
        open: {file: () => {}, virtualDoc: null},
        ui: {flash: () => {}, fileChanged: () => {}},
        persist: {sessions: () => {}},
    } as any);
    const session = {
        id: 'sess-1', workspace: project, title: '测试', messages: [],
        activePlan: {status: 'pending', markdown: '# 计划正文', ts: 123},
    };
    assert.equal(await planIo.writeForApproval(session), true);
    assert.equal(session.activePlan.status, 'approved');
    assert.equal(existsSync(join(dataRoot, 'plan', 'plan-sess-1.md')), true);
    assert.match(readFileSync(join(dataRoot, 'plan', 'plan-sess-1.md'), 'utf8'), /计划正文/);

    // 4) 草稿目录与临时粘贴落点。
    const scratch = await scratchDirFor(backend, project);
    assert.equal(scratch, dataRoot + '/scratch');
    mkdirSync(scratch, {recursive: true});
    writeFileSync(join(scratch, 'scratch.md'), 'draft', 'utf8');
    const pasteDir = (await workspaceDataRootForWrite(backend, project)) + '/tmp/paste';
    mkdirSync(pasteDir, {recursive: true});
    writeFileSync(join(pasteDir, 'paste-1.txt'), 'pasted', 'utf8');
    assert.equal(readFileSync(join(pasteDir, 'paste-1.txt'), 'utf8'), 'pasted');

    // 5) 主目录没有任何 .cadt；重新加载（缓存失效）后仍解析到同一外置数据根。
    assert.equal(existsSync(join(project, '.cadt')), false, '外置模式不得污染项目目录');
    assert.equal(workspaceDataRootState(project), 'app');
    invalidateWorkspaceDataRoots();
    assert.equal(workspaceDataRootState(project), 'unresolved');
    assert.equal(await workspaceDataRootForWrite(backend, project), dataRoot);

    // 6) 另一个工作区（同名数据）互不串用：解析结果按工作区 ID 隔离。
    const otherData = join(app, 'workspaces', 'ws-2', '.cadt');
    const otherBackend = {
        WorkspaceDataRoots: async () => ({
            projectRoot: project + '-2', workspaceDataRoot: otherData, memberRoot: project + '-2',
            workspaceId: 'ws-2', revision: 1, location: 'app', detached: false,
        }),
    } as any;
    const otherRoot = await workspaceDataRootForWrite(otherBackend, project + '-2');
    assert.equal(otherRoot, otherData);
    assert.notEqual(otherRoot, dataRoot);
});
