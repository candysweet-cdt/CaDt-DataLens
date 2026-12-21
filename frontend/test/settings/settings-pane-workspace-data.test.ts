// 工作区数据生命周期 UI 纯函数与解析测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    dataCategoriesText,
    dataChangeLabel,
    dataDiffSummaryText,
    dataReasonLabel,
    dataSummaryText,
    formatDataTime,
    parseDataMovePreview,
    parseImportPreview,
    workspaceDataKindLabel,
    workspaceDataLocationLabel,
    type WorkspaceDataEntry,
} from '../../src/core/workspace/workspace-data-ui.ts';
import {
    groupWorkspaceDataEntries,
    workspaceDataActionLabel,
    workspaceDataEntryActions,
    workspaceDataMetaText,
    workspaceDataOverviewSummary,
} from '../../src/settings/panes/settings-pane-workspace-data.ts';

const entry = (overrides: Partial<WorkspaceDataEntry>): WorkspaceDataEntry => ({
    key: 'active:ws-1', kind: 'active', status: 'in_use', workspaceId: 'ws-1', revision: 1,
    workspaceName: '商城联调', location: 'app', majorPath: 'D:\\work\\web',
    dataRoot: 'C:\\AppData\\workspaces\\ws-1\\.cadt', viewPath: 'C:\\AppData\\workspaces\\ws-1\\.cadt',
    files: 4, bytes: 2048, categories: [], sensitiveCount: 0, ...overrides,
});

test('parseDataMovePreview: 保留旧版字段形状并读取状态/摘要/冲突', () => {
    const legacy = parseDataMovePreview({
        ticket: 'dm-1', from: 'a', to: 'b', files: 2, bytes: 10, retained: true, adoptCopy: false,
    });
    assert.ok(legacy);
    assert.equal(legacy.status, undefined);
    assert.equal(legacy.files, 2);
    assert.equal(legacy.retained, true);
    const conflict = parseDataMovePreview({
        ticket: 'dm-2', from: 'a', to: 'b', files: 0, bytes: 0, retained: true, adoptCopy: false,
        status: 'conflict', notice: 'modified', canReplace: true, canUseTarget: true, retainedAt: 123,
        source: {exists: true, files: 12, bytes: 100}, target: {exists: true, files: 9, bytes: 80},
        conflict: {addedCount: 1, modifiedCount: 2, removedCount: 0, sameCount: 3},
    });
    assert.ok(conflict);
    assert.equal(conflict.status, 'conflict');
    assert.equal(conflict.canUseTarget, true);
    assert.equal(conflict.retainedAt, 123);
    assert.equal(conflict.source?.files, 12);
    assert.equal(conflict.conflict?.modifiedCount, 2);
    assert.equal(parseDataMovePreview({ticket: ''}), null);
    assert.equal(parseDataMovePreview(null), null);
});

test('parseImportPreview: 读取恢复/导入预览字段与跳过清单', () => {
    const preview = parseImportPreview({
        ticket: 'di-1', sourceKind: 'retired', sourceId: 'ws-old', sourceName: '旧工作区',
        from: 'old', to: 'new', files: 5, bytes: 100, skipped: [{path: 'permissions.json', reason: '敏感'}],
        skippedCount: 2, needsBackup: true, relink: true,
        source: {exists: true, files: 7, bytes: 130}, target: {exists: true, files: 1, bytes: 10},
    });
    assert.ok(preview);
    assert.equal(preview.skippedCount, 2);
    assert.equal(preview.skipped?.[0]?.path, 'permissions.json');
    assert.equal(preview.needsBackup, true);
    assert.equal(preview.relink, true);
    assert.equal(parseImportPreview({ticket: 'x'}), null);
});

test('文本摘要：文件/字节、差异计数、类别与原因', () => {
    assert.equal(dataSummaryText({files: 128, bytes: 12.6 * 1024 * 1024}), '文件 128 个 · 12.6 MB');
    assert.equal(dataDiffSummaryText({addedCount: 7, modifiedCount: 3, removedCount: 1, sameCount: 117}),
        '新增 7 个文件 · 修改 3 个文件 · 删除 1 个文件 · 相同 117 个文件');
    assert.equal(dataCategoriesText([{key: 'memory', label: '项目记忆', files: 3, bytes: 10}, {key: 'cognition', label: '认知索引', files: 2, bytes: 20}]),
        '项目记忆（3 个文件）、认知索引（2 个文件）');
    assert.equal(dataChangeLabel('added'), '新增');
    assert.equal(dataChangeLabel('modified'), '修改');
    assert.equal(dataChangeLabel('removed'), '删除');
    assert.match(dataReasonLabel('previous-retained'), /旧副本/);
    assert.match(dataReasonLabel('before-import'), /导入前/);
    assert.equal(formatDataTime(0), '—');
    assert.match(formatDataTime(1700000000000), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
});

test('分组与总览摘要：五类分桶保持顺序，未知类别归 unknown', () => {
    const groups = groupWorkspaceDataEntries([
        entry({key: 'backup:bk-1', kind: 'backup', status: 'backup', location: 'backup'}),
        entry({key: 'active:ws-1', kind: 'active'}),
        entry({key: 'retired:ws-2', kind: 'retired', status: 'removed', location: 'app'}),
        entry({key: 'interrupted:dm-1', kind: 'interrupted', status: 'interrupted', location: 'temp'}),
        entry({key: 'unknown:ws-3', kind: 'unknown', status: 'unknown'}),
        entry({key: 'weird:1', kind: 'weird'}),
    ]);
    assert.equal(groups.active.length, 1);
    assert.equal(groups.retired.length, 1);
    assert.equal(groups.backup.length, 1);
    assert.equal(groups.interrupted.length, 1);
    assert.equal(groups.unknown.length, 2);
    const summary = workspaceDataOverviewSummary([
        entry({key: 'active:1'}), entry({key: 'retired:1', kind: 'retired'}),
        entry({key: 'backup:1', kind: 'backup'}), entry({key: 'interrupted:1', kind: 'interrupted'}),
    ]);
    assert.match(summary, /共 4 项/);
    assert.match(summary, /使用中 1/);
    assert.match(summary, /已移除保留 1/);
    assert.match(summary, /历史备份 1/);
    assert.match(summary, /迁移中断 1/);
    assert.equal(workspaceDataOverviewSummary([]), '还没有工作区数据。');
});

test('条目动作：当前使用中不可删除；已移除可恢复/导入/重新关联/删除；备份可恢复/删除；未知只读', () => {
    const active = entry({kind: 'active'});
    assert.deepEqual(workspaceDataEntryActions(active), ['view', 'composition']);
    const retired = entry({key: 'retired:old', kind: 'retired', canRestore: true, canImport: true, canRelink: true, canDelete: true});
    assert.deepEqual(workspaceDataEntryActions(retired), ['view', 'composition', 'restore', 'import', 'relink', 'delete']);
    const backup = entry({key: 'backup:bk', kind: 'backup', canRestore: true, canDelete: true});
    assert.deepEqual(workspaceDataEntryActions(backup), ['view', 'composition', 'restore', 'delete']);
    const interrupted = entry({key: 'interrupted:dm', kind: 'interrupted', canDelete: true});
    assert.deepEqual(workspaceDataEntryActions(interrupted), ['view', 'composition', 'delete']);
    const unknown = entry({key: 'unknown:x', kind: 'unknown'});
    assert.deepEqual(workspaceDataEntryActions(unknown), ['view', 'composition']);
    assert.equal(workspaceDataActionLabel('restore', retired), '恢复');
    assert.equal(workspaceDataActionLabel('restore', backup), '从备份恢复…');
    assert.equal(workspaceDataActionLabel('delete', interrupted), '清理');
    assert.equal(workspaceDataActionLabel('relink', retired), '重新关联…');
});

test('条目元信息、位置与类型文案', () => {
    assert.match(workspaceDataMetaText(entry({location: 'app', files: 128, bytes: 12.6 * 1024 * 1024})), /应用数据目录 · 128 个文件 · 12\.6 MB/);
    assert.match(workspaceDataMetaText(entry({location: 'project', missing: true})), /项目目录 \.cadt/);
    assert.match(workspaceDataMetaText(entry({location: 'backup'})), /历史备份区/);
    assert.equal(workspaceDataMetaText(entry({files: 0, bytes: 0, location: ''})), '—');
    assert.equal(workspaceDataKindLabel('active'), '当前使用中');
    assert.equal(workspaceDataKindLabel('retired'), '已移除工作区保留的数据');
    assert.equal(workspaceDataKindLabel('backup'), '历史迁移备份');
    assert.equal(workspaceDataKindLabel('interrupted'), '迁移中断后可恢复的数据');
    assert.equal(workspaceDataKindLabel('unknown'), '无法自动确定归属的数据');
    assert.equal(workspaceDataLocationLabel(entry({kind: 'backup', location: 'backup'})), '应用数据目录 · 历史备份区');
    assert.equal(workspaceDataLocationLabel(entry({kind: 'interrupted', location: 'temp'})), '迁移临时目录');
    assert.equal(workspaceDataLocationLabel(entry({kind: 'active', location: 'project'})), '项目目录 .cadt');
});
