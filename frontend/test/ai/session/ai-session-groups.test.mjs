// ai-session-groups.test.mjs —— 会话自定义分组簿记（phase5 C3 自 ai-panel.js 拆出）：
// 设置单会话分组（user/ai 两种 actor）、按组筛会话（工作区 + 归档双重限定）、
// 重命名（近义名拒绝）、解散。创建/切换会话的状态机流程留守宿主，不在本文件。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAISessionGroups} from '../../../src/ai/session/ai-session-groups.ts';

function harness(sessions) {
    const log = [];
    const flashes = [];
    const persists = [];
    const renders = [];
    let dialog = null;
    const deps = {
        sessions: () => sessions,
        currentSession: () => sessions[0] || null,
        sessionWorkspacePath: (s) => s.workspace || 'D:/ws',
        logActivity: (...args) => log.push(args),
        persistSessions: () => persists.push(1),
        renderSessionList: () => renders.push(1),
        flash: (m) => flashes.push(m),
        showNameDialog: (opts) => { dialog = opts; },
        askConfirm: (msg, onOk) => { dialog = {confirm: msg, onOk}; },
    };
    return {mod: createAISessionGroups(deps), log, flashes, persists, renders, dialogRef: () => dialog};
}

test('setSessionGroup：preset 直改并落盘重渲，actor=ai 不闪提示', () => {
    const sessions = [{id: 'a', group: '', workspace: 'D:/ws'}];
    const t = harness(sessions);
    t.mod.setSessionGroup(sessions[0], '日记', 'ai');
    assert.equal(sessions[0].group, '日记');
    assert.deepEqual(t.persists, [1]);
    assert.deepEqual(t.renders, [1]);
    assert.deepEqual(t.flashes, [], 'AI 调用不闪 user 提示');
    assert.match(t.log[0][2].op, /set-group/);
    assert.equal(t.log[0][3].actor, 'ai');
});

test('setSessionGroup：归一后同值不动；user 路径闪提示', () => {
    const sessions = [{id: 'a', group: '日记', workspace: 'D:/ws'}];
    const t = harness(sessions);
    t.mod.setSessionGroup(sessions[0], ' 日记 ', 'user');
    assert.deepEqual(t.persists, [], '同值不落盘');
    assert.deepEqual(t.flashes, [], '没变化不提示');
    t.mod.setSessionGroup(sessions[0], '', 'user');
    assert.equal(sessions[0].group, '');
    assert.deepEqual(t.flashes, ['已把会话移出分组']);
});

test('sessionsOfGroup：组名 + 工作区 key + 归档态三重限定', () => {
    const sessions = [
        {id: 'a', group: '日记', workspace: 'D:/ws1'},
        {id: 'b', group: '日记', workspace: 'D:/ws2'},
        {id: 'c', group: '日记', workspace: 'D:/ws1', archivedAt: 1},
        {id: 'd', group: '其他', workspace: 'D:/ws1'},
    ];
    const t = harness(sessions);
    const hit = t.mod.sessionsOfGroup('日记', {key: 'd:/ws1'}, false);
    assert.deepEqual(hit.map((s) => s.id), ['a'], '别的组 / 别的工作区 / 归档区都不算');
});

test('renameSessionGroup：批量改名并留痕条数', () => {
    const sessions = [
        {id: 'a', group: '日记', workspace: 'D:/ws1'},
        {id: 'b', group: '日记', workspace: 'D:/ws1'},
        {id: 'c', group: '日志', workspace: 'D:/ws1'},
    ];
    const t = harness(sessions);
    t.mod.renameSessionGroup('日记', {key: 'd:/ws1'}, false);
    assert.equal(t.dialogRef().title, '重命名分组');
    t.dialogRef().onSubmit('周记');
    assert.equal(sessions[0].group, '周记');
    assert.equal(sessions[1].group, '周记');
    assert.equal(sessions[2].group, '日志', '别的组不受影响');
    assert.match(t.log[0][2].op, /rename-group/);
    assert.equal(t.log[0][2].count, 2);
});

test('renameSessionGroup：变体重名拒绝（键同、原样名不同）；精确同名=复用合并', () => {
    const sessions = [
        {id: 'a', group: '日记', workspace: 'D:/ws1'},
        {id: 'c', group: 'dev', workspace: 'D:/ws1'},
    ];
    const t = harness(sessions);
    t.mod.renameSessionGroup('日记', {key: 'd:/ws1'}, false);
    assert.throws(() => t.dialogRef().onSubmit('DEV'), /相近的分组/, '大小写变体撞既有组应拒绝');
    assert.throws(() => t.dialogRef().onSubmit('  '), /不能为空/, '空名拒绝');
    // 精确同名走 resolveSessionGroupName 的「复用既有原样名」语义：放行并合并
    t.dialogRef().onSubmit('dev');
    assert.equal(sessions[0].group, 'dev');
});

test('dissolveSessionGroup：组内 group 清空、会话保留', () => {
    const sessions = [
        {id: 'a', group: '日记', workspace: 'D:/ws1'},
        {id: 'b', group: '日记', workspace: 'D:/ws1'},
    ];
    const t = harness(sessions);
    t.mod.dissolveSessionGroup('日记', {key: 'd:/ws1'}, false);
    assert.match(t.dialogRef().confirm, /2 条会话将移入「未分组」/);
    t.dialogRef().onOk();
    assert.equal(sessions[0].group, '');
    assert.equal(sessions[1].group, '');
    assert.ok(sessions.length === 2, '会话本身不删');
    assert.match(t.log[0][2].op, /dissolve-group/);
});
