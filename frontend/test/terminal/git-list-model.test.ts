// git-list-model.test.ts：Git 提交面板的扁平行模型与虚拟滚动窗口计算。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    GIT_GROUP_GAP_HEIGHT,
    GIT_OVERSCAN_ROWS,
    GIT_ROW_HEIGHT,
    buildGitPanelRows,
    gitListWindow,
    splitGitChanges,
} from '../../src/terminal/git/git-list-model.ts';

test('splitGitChanges：按状态拆成 changes 与 untracked，忽略项不进列表', () => {
    const map = new Map<string, string>([
        ['D:/r/a.ts', 'modified'],
        ['D:/r/u1.ts', 'untracked'],
        ['D:/r/build', 'ignored'],
        ['D:/r/new.ts', 'added'],
        ['D:/r/u2.ts', 'untracked'],
    ]);
    const split = splitGitChanges(map);
    assert.deepEqual(split.changes, [
        {path: 'D:/r/a.ts', state: 'modified'},
        {path: 'D:/r/new.ts', state: 'added'},
    ]);
    assert.deepEqual(split.untracked, ['D:/r/u1.ts', 'D:/r/u2.ts']);
});

test('buildGitPanelRows：组头用总数列标题，组头勾选态由 unchecked 数据算出', () => {
    const rows = buildGitPanelRows({
        changes: [{path: 'D:/r/a.ts', state: 'modified'}, {path: 'D:/r/b.ts', state: 'deleted'}],
        untracked: ['D:/r/u1.ts', 'D:/r/u2.ts'],
        changesTotal: 5000,
        untrackedTotal: 2,
        unchecked: new Set(['D:/r/b.ts']),
    });
    const groups = rows.filter((r) => r.kind === 'group');
    assert.equal(groups.length, 2);
    if (groups[0].kind !== 'group' || groups[1].kind !== 'group') return;
    assert.equal(groups[0].title, '更改（5000 个文件）');
    assert.equal(groups[0].allChecked, false);
    assert.equal(groups[0].someChecked, true);
    assert.equal(groups[1].title, '未进行版本管理的文件（2 个文件）');
    assert.equal(groups[1].allChecked, true);
    assert.equal(groups[1].someChecked, false);
    const files = rows.filter((r) => r.kind === 'file');
    assert.equal(files.length, 4);
    if (files[0].kind !== 'file' || files[1].kind !== 'file') return;
    assert.deepEqual([files[0].path, files[0].checked, files[0].state], ['D:/r/a.ts', true, 'modified']);
    assert.deepEqual([files[1].path, files[1].checked], ['D:/r/b.ts', false]);
    assert.equal(rows[rows.length - 1].kind, 'file', '未截断时不追加提示行');
});

test('buildGitPanelRows：折叠组省略组内文件行，截断时追加提示行', () => {
    const rows = buildGitPanelRows({
        changes: [{path: 'D:/r/a.ts', state: 'modified'}],
        untracked: ['D:/r/u1.ts'],
        changesTotal: 2000,
        untrackedTotal: 1000,
        truncated: true,
        collapsed: {changes: true},
    });
    assert.deepEqual(rows.map((r) => r.kind), ['group', 'gap', 'group', 'file', 'notice']);
    const notice = rows[rows.length - 1];
    if (notice.kind !== 'notice') return;
    assert.match(notice.text, /已显示 2 \/ 3000/);
    // 空组不出组头
    assert.deepEqual(buildGitPanelRows({changes: [], untracked: []}), []);
});

test('buildGitPanelRows：组头前插留白行，第一组不加', () => {
    const rows = buildGitPanelRows({
        changes: [{path: 'D:/r/a.ts', state: 'modified'}],
        untracked: ['D:/r/u1.ts'],
    });
    assert.deepEqual(rows.map((r) => r.kind), ['group', 'file', 'gap', 'group', 'file']);
    // 只有未跟踪组前面有留白；第一组紧接工具栏
    assert.equal(rows.filter((r) => r.kind === 'gap').length, 1);
});

test('gitListWindow：只覆盖视口附近的区间，上下占位补足总高度', () => {
    const total = 1000;
    const viewport = 220;
    const rows = Array.from({length: total}, () => ({kind: 'file', path: '', state: 'modified', checked: true}) as const);
    const win = gitListWindow(2200, viewport, rows);
    const firstVisible = Math.floor(2200 / GIT_ROW_HEIGHT);
    assert.equal(win.start, Math.max(0, firstVisible - GIT_OVERSCAN_ROWS));
    assert.ok(win.end >= firstVisible + Math.ceil(viewport / GIT_ROW_HEIGHT));
    assert.equal(win.topPad, win.start * GIT_ROW_HEIGHT);
    assert.equal(win.bottomPad, (total - win.end) * GIT_ROW_HEIGHT);
    assert.equal(win.topPad + (win.end - win.start) * GIT_ROW_HEIGHT + win.bottomPad, win.totalHeight);
    // 视口内只渲染几十行，不是 1000 行
    assert.ok(win.end - win.start < 60, '实际渲染行数：' + (win.end - win.start));
    // 空列表 / 越界滚动位置
    assert.deepEqual(gitListWindow(0, 220, []), {start: 0, end: 0, topPad: 0, bottomPad: 0, totalHeight: 0});
    const clamped = gitListWindow(999999, 220, rows.slice(0, 10));
    assert.ok(clamped.start <= 9 && clamped.end === 10);
    const top = gitListWindow(-50, 220, rows.slice(0, 10));
    assert.deepEqual([top.start, top.topPad, top.end], [0, 0, 10]);
});

test('gitListWindow：留白行按自身高度计入总高，占位不漂移', () => {
    const rows = [
        {kind: 'group', key: 'changes', title: '更改', count: 1, collapsed: false, allChecked: true, someChecked: false},
        {kind: 'file', path: 'a', state: 'modified', checked: true},
        {kind: 'gap'},
        {kind: 'group', key: 'untracked', title: '未跟踪', count: 1, collapsed: false, allChecked: true, someChecked: false},
        {kind: 'file', path: 'b', state: 'untracked', checked: true},
    ] as const;
    const win = gitListWindow(0, 1000, rows);
    assert.equal(win.totalHeight, GIT_ROW_HEIGHT * 4 + GIT_GROUP_GAP_HEIGHT);
    // 占位 + 实际渲染行高度之和 = 总高（留白行按自身高度计入）
    let rendered = 0;
    for (let i = win.start; i < win.end; i++) rendered += rows[i].kind === 'gap' ? GIT_GROUP_GAP_HEIGHT : GIT_ROW_HEIGHT;
    assert.equal(win.topPad + rendered + win.bottomPad, win.totalHeight);
});
