// 新建聊天的会话数据形状：mode=chat 强制会话沙盒（noWorkspace），默认权限档取设置
// （不固定只读）；旧「新建会话沙盒」入口保持只读 + work 模式。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAISessionNewData} from '../../../src/ai/session/ai-session-new-data.ts';

function makeNewData(defaultScope: string, multiWorkspace = false) {
    return createAISessionNewData({
        config: () => ({defaultScope, activeProfileId: 'p1', activeModelId: 'm1', profiles: []}),
        sessionModelRef: () => null,
        workspace: () => 'D:/repo',
        multiWorkspace: () => multiWorkspace,
        desktopInstalled: () => 0,
    });
}

test('新建聊天：mode=chat、不绑工作区（会话沙盒）、权限档取设置默认', () => {
    for (const [defaultScope, expected] of [['auto', 'auto'], ['edit', 'edit'], ['full', 'full'], ['read', 'read']]) {
        const session = makeNewData(defaultScope).build('', {mode: 'chat'});
        assert.equal(session.mode, 'chat');
        assert.equal(session.noWorkspace, true);
        assert.equal(session.workspace, '');
        assert.equal(session.scope, expected, '聊天会话的默认档位必须取设置，不固定只读（' + defaultScope + '）');
    }
});

test('新建聊天：显式 scope 覆盖设置默认', () => {
    const session = makeNewData('auto').build('', {mode: 'chat', scope: 'edit'});
    assert.equal(session.scope, 'edit');
    assert.equal(session.mode, 'chat');
});

test('旧「新建会话沙盒」（非聊天）保持原规则：只读 + work 模式', () => {
    const session = makeNewData('auto').build('', {noWorkspace: true});
    assert.equal(session.mode, 'work');
    assert.equal(session.noWorkspace, true);
    assert.equal(session.scope, 'read');
});

test('普通新会话：work 模式，权限档取设置默认，绑当前工作区', () => {
    const session = makeNewData('auto').build('');
    assert.equal(session.mode, 'work');
    assert.equal(session.noWorkspace, false);
    assert.equal(session.scope, 'auto');
    assert.equal(session.workspace, 'D:/repo');
});
