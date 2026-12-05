// ai-delete-path.test.ts —— delete_path 前置域（phase5 C2 自 ai-panel.ts 拆出）：
// 清单解析（存在性 / 影响面 / wipeguard 快照 / 风险标记）与审批卡组装（无 diff 无「记住」）。
// 闸门与执行（applyDelete）留守宿主，其行为由权限域测试覆盖。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIDeletePath} from '../../../src/ai/tools/ai-delete-path.ts';

function deps(overrides = {}) {
    let backendCalls = [];
    let backups = [];
    let registered = [];
    // 桩：backend getter 只实现被测用到的两个绑定（完整 Backend 有 460+ 项），
    // 且各用例要按需覆盖键，故用宽松对象。
    const d: any = {
        resolveWritePath: async (raw) => ({path: 'D:/ws/' + raw, outOfWorkspace: false}),
        aiRelPath: (root, path) => path.slice(String(root).length + 1),
        sessionScopeRoot: () => 'D:/ws',
        assertNotCognitionPath: () => {},
        backend: () => ({
            GetPathInfo: async (path) => {
                backendCalls.push(['GetPathInfo', path]);
                return {isDir: false, size: 2048};
            },
            ReadDirTree: async (path) => {
                backendCalls.push(['ReadDirTree', path]);
                return {total: 3, truncated: true};
            },
        }),
        wipeguardRef: () => ({backupWrite: async (b) => backups.push(b)}),
        isAutoWriteRisky: () => false,
        isFileDirty: () => false,
        registerPendingApproval: async (session, toolMessage, approval, notify) => {
            registered.push({approval, notify});
            return {approved: true};
        },
        ...overrides,
    };
    return {deps: d, backendCalls, backups, registered};
}

test('resolveDeleteEntry：文件条目解析出影响面 + 风险标记，并做 wipeguard 快照', async () => {
    const t = deps();
    const entry = await createAIDeletePath(t.deps).resolveDeleteEntry('a.txt', {id: 's1'});
    assert.equal(entry.path, 'D:/ws/a.txt');
    assert.equal(entry.relPath, 'a.txt');
    assert.deepEqual(entry.impact, {isDir: false, entries: 0, truncated: false, size: 2048});
    assert.equal(entry.riskyPath, false);
    assert.equal(entry.dirty, false);
    // 仅文件做快照：content 传空、existed true（Go 侧自读真实内容）
    assert.equal(t.backups.length, 1);
    assert.deepEqual(t.backups[0], {
        sessionId: 's1', tool: 'delete_path', ws: 'D:/ws', relPath: 'a.txt',
        absPath: 'D:/ws/a.txt', content: '', existed: true,
    });
    assert.equal(t.backendCalls.length, 1, '文件条目不该读目录树');
});

test('resolveDeleteEntry：目录条目展开条目数与截断标记，不做文件快照', async () => {
    const t = deps({
        // 换成目录：GetPathInfo 返回 isDir
        backend: () => ({
            GetPathInfo: async () => ({isDir: true, size: 0}),
            ReadDirTree: async () => ({total: 42, truncated: false}),
        }),
    });
    const entry = await createAIDeletePath(t.deps).resolveDeleteEntry('dir', {id: 's1'});
    assert.deepEqual(entry.impact, {isDir: true, entries: 42, truncated: false, size: 0});
    assert.equal(t.backups.length, 0, '目录不靠 wipeguard 文件快照');
});

test('resolveDeleteEntry：路径不存在抛「先用 read_file / glob 确认」', async () => {
    const t = deps({
        backend: () => ({GetPathInfo: async () => { throw new Error('gone'); }}),
    });
    await assert.rejects(
        () => createAIDeletePath(t.deps).resolveDeleteEntry('ghost.txt', {id: 's1'}),
        /read_file \/ glob/);
});

test('requestDeleteApproval：单条目卡片带 path/relPath，多条目汇总「共 N 个条目」', async () => {
    const t = deps();
    const mod = createAIDeletePath(t.deps);
    const toolMessage = {};
    // 桩：本测只关心 title 进审批卡文案，会话其余字段（id 等）与此无关
    await mod.requestDeleteApproval({title: '会话A'} as any, toolMessage, {
        tool: 'delete_path', permanent: false,
        // 桩：本测只关心 path/relPath 进卡，impact 完整形状（entries/truncated/size）与断言无关
        entries: [{path: 'D:/ws/a.txt', relPath: 'a.txt', impact: {isDir: false}, outOfWorkspace: false} as any],
        totalEntries: 1, anyTruncated: false, totalSize: 10,
    });
    assert.equal(t.registered.length, 1);
    const a = t.registered[0].approval;
    assert.equal(a.kind, 'delete');
    assert.equal(a.state, 'pending');
    assert.equal(a.path, 'D:/ws/a.txt');
    assert.equal(a.relPath, 'a.txt');
    assert.equal(a.remember, '', '删除卡无「记住」通道');
    assert.match(t.registered[0].notify, /会话A · 删除 a\.txt/);

    // 桩：同上一处，会话只给 title（审批卡文案消费）
    await mod.requestDeleteApproval({title: '会话B'} as any, {}, {
        tool: 'delete_path',
        entries: [
            // 桩：多条目分支只读 path/relPath/outOfWorkspace，impact 留空对象（与断言无关）
            {path: 'D:/ws/a', relPath: 'a', impact: {}, outOfWorkspace: true} as any,
            {path: 'D:/ws/b', relPath: 'b', impact: {}, outOfWorkspace: false} as any,
        ],
        totalEntries: 9, anyTruncated: true, totalSize: 5,
    });
    const b = t.registered[1].approval;
    assert.equal(b.path, '', '多条目不带单一路径');
    assert.equal(b.relPath, '共 2 个条目');
    assert.equal(b.outOfWorkspace, true, '任一条越界整单标记');
    assert.deepEqual(b.impact, {totalEntries: 9, anyTruncated: true, entriesCount: 2, totalSize: 5});
});
