// ai-workspace-picker.test.ts：空会话作用域行的工作区选择器（ai/session/ai-workspace-picker.ts）。
// 覆盖候选合并排序（最近打开倒序 + 会话表工作区 + 当前缺失补上）、搜索过滤与接线形状。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    WORKSPACE_RECENT_VISIBLE,
    filterWorkspaceCandidates,
    workspacePickCandidates,
} from '../../../src/ai/session/ai-workspace-picker.ts';

test('候选合并：最近打开按原序在前，会话工作区按 updatedAt 倒序追加并去重', () => {
    const list = workspacePickCandidates({
        recentPaths: ['D:\\OraSkyC\\Project\\CandySweet', {path: 'D:/work/Ops'}],
        sessionWorkspaces: [
            {path: 'D:/work/Old', updatedAt: 10},
            {path: 'D:/work/New', updatedAt: 30},
            {path: 'd:/work/ops/', updatedAt: 99},   // 与最近列表重复（大小写 / 尾斜杠归一）
            {path: '', updatedAt: 100},              // 空路径丢弃
        ],
    });
    assert.deepEqual(list.map((item) => item.path), [
        'D:/OraSkyC/Project/CandySweet',
        'D:/work/Ops',
        'D:/work/New',
        'D:/work/Old',
    ]);
    assert.equal(list[0].name, 'CandySweet');
    assert.equal(list[0].parent, 'Project');
    assert.equal(list[1].name, 'Ops');
    assert.equal(list[1].parent, 'work');
});

test('候选合并：当前工作区不在最近记录 / 会话表里时置顶补上（保证能打勾）', () => {
    const list = workspacePickCandidates({
        recentPaths: ['D:/a/one'],
        sessionWorkspaces: [{path: 'D:/a/two', updatedAt: 5}],
        currentPath: 'D:\\a\\current\\',
    });
    assert.deepEqual(list.map((item) => item.path), ['D:/a/current', 'D:/a/one', 'D:/a/two']);
    assert.equal(list[0].name, 'current');
});

test('搜索过滤：匹配名称 / 父目录名 / 完整路径，大小写不敏感；空词返回原列表副本', () => {
    const list = workspacePickCandidates({
        recentPaths: ['D:/OraSkyC/Project/CandySweet', 'D:/work/日记星辰'],
        currentPath: '',
    });
    assert.deepEqual(filterWorkspaceCandidates(list, '  ').map((i) => i.name), ['CandySweet', '日记星辰']);
    assert.deepEqual(filterWorkspaceCandidates(list, 'candy').map((i) => i.name), ['CandySweet']);
    assert.deepEqual(filterWorkspaceCandidates(list, 'WORK').map((i) => i.path), ['D:/work/日记星辰']);
    assert.deepEqual(filterWorkspaceCandidates(list, '日记').map((i) => i.name), ['日记星辰']);
    assert.deepEqual(filterWorkspaceCandidates(list, '不存在'), []);
    const copy = filterWorkspaceCandidates(list, '');
    copy.push({path: 'x', name: 'x', parent: ''});
    assert.equal(list.length, 2, '空搜索返回副本，不污染原列表');
});

test('工作区选择器接线：作用域行走专用选择器，不再复用分组头管理菜单；搜索框走统一表单工厂', async () => {
    const {readFileSync} = await import('node:fs');
    const picker = readFileSync(new URL('../../../src/ai/session/ai-workspace-picker.ts', import.meta.url), 'utf8');
    const chat = readFileSync(new URL('../../../src/ai/compose/chat-factory.ts', import.meta.url), 'utf8');
    const panel = readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8');
    const deps = readFileSync(new URL('../../../src/shell/ai-panel-deps.ts', import.meta.url), 'utf8');
    assert.equal(WORKSPACE_RECENT_VISIBLE, 6);
    assert.match(picker, /createInput\(/);
    assert.doesNotMatch(picker, /createElement\(\s*['"]input['"]\s*\)/, '搜索框必须经 createInput，不裸建 input');
    assert.match(picker, /不设工作区/);
    assert.match(picker, /打开文件夹…/);
    assert.match(chat, /showWorkspacePicker/);
    assert.doesNotMatch(chat, /showWorkspaceMenu/, '作用域行不再直接用会话列表分组头的管理菜单');
    assert.match(panel, /function showWorkspacePickerForScope/);
    assert.match(panel, /rebindEmptySessionToRoot/);
    assert.match(panel, /rebindEmptySessionToSandbox/);
    assert.match(deps, /pickFolder:/);
    assert.match(deps, /switchRoot:/);
});
