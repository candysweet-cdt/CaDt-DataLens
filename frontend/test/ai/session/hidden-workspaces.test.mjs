// hidden-workspaces.test.mjs：「关闭工作区」隐藏集合的纯函数与状态收敛测试。
// 覆盖：归一 key 等价（大小写/斜杠/尾斜杠）、visibleSessions 四态、hide/unhide/set 的变化判定。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    getHiddenKeys, isWorkspaceHidden, hideWorkspace, unhideWorkspace,
    setHiddenKeys, visibleSessions,
} from '../../../src/ai/session/hidden-workspaces.js';
import {workspaceKey} from '../../../src/ai/session/ai-session-scope.js';

// 每个测试前把模块内单例集合清空，避免测试间互相污染。
function reset() {
    setHiddenKeys([]);
}

test('hide/unhide 走归一 key：大小写、斜杠、尾斜杠等价', () => {
    reset();
    assert.equal(hideWorkspace('D:\\repos\\Foo\\'), true, '首次隐藏应变化');
    assert.equal(isWorkspaceHidden('d:/repos/foo'), true, '归一后应命中');
    assert.equal(isWorkspaceHidden('D:/REPOS/FOO/'), true, '大小写与尾斜杠不敏感');
    assert.equal(hideWorkspace('d:/repos/foo'), false, '重复隐藏应无变化');
    assert.equal(unhideWorkspace('D:\\repos\\Foo'), true, '取消隐藏应变化');
    assert.equal(isWorkspaceHidden('d:/repos/foo'), false);
    assert.equal(unhideWorkspace('d:/repos/foo'), false, '重复取消应无变化');
});

test('setHiddenKeys 归一去重，返回是否真的变化', () => {
    reset();
    assert.equal(setHiddenKeys(['D:/A', 'd:/a/', 'D:\\B']), true);
    assert.deepEqual([...getHiddenKeys()].sort(), ['d:/a', 'd:/b']);
    assert.equal(setHiddenKeys(['d:/b', 'd:/a']), false, '集合相同（顺序无关）应无变化');
    assert.equal(setHiddenKeys(['d:/a', 'd:/c']), true);
    assert.deepEqual([...getHiddenKeys()].sort(), ['d:/a', 'd:/c']);
    reset();
});

test('visibleSessions：隐藏工作区的会话被过滤，其余保留', () => {
    const sessions = [
        {id: 'a', workspace: 'D:/repos/foo'},
        {id: 'b', workspace: 'd:/repos/foo/'},
        {id: 'c', workspace: 'D:/repos/bar'},
        {id: 'd', workspace: ''}, // 未关联工作区
        {id: 'e'},               // 无 workspace 字段
    ];
    const keyOf = (s) => workspaceKey(s && s.workspace);
    const hidden = new Set(['d:/repos/foo']);
    const visible = visibleSessions(sessions, hidden, keyOf);
    assert.deepEqual(visible.map((s) => s.id), ['c', 'd', 'e']);
    assert.equal(visible.length, 3);
});

test('visibleSessions：空隐藏集合返回全部（浅拷贝，不改入参）', () => {
    const sessions = [{id: 'a'}, {id: 'b'}];
    const visible = visibleSessions(sessions, new Set(), () => 'x');
    assert.deepEqual(visible.map((s) => s.id), ['a', 'b']);
    assert.notEqual(visible, sessions, '应返回新数组');
});

test('visibleSessions：归档会话同样按工作区过滤', () => {
    const sessions = [
        {id: 'archived-foo', workspace: 'D:/repos/foo', archivedAt: 1},
        {id: 'archived-bar', workspace: 'D:/repos/bar', archivedAt: 1},
    ];
    const keyOf = (s) => workspaceKey(s && s.workspace);
    const visible = visibleSessions(sessions, new Set(['d:/repos/foo']), keyOf);
    assert.deepEqual(visible.map((s) => s.id), ['archived-bar']);
});

test('visibleSessions：无 keyOf 时回落到 session.workspace 归一', () => {
    const sessions = [
        {id: 'a', workspace: 'D:/repos/foo'},
        {id: 'b', workspace: 'D:/repos/bar'},
    ];
    const visible = visibleSessions(sessions, new Set(['d:/repos/foo']));
    assert.deepEqual(visible.map((s) => s.id), ['b']);
});
