// 会话模式（mode: chat / work）数据层测试：作用域谓词、归一、写盘、fork 继承。
import test from 'node:test';
import assert from 'node:assert/strict';
import {isChatSession, isNoWorkspaceSession} from '../../../src/ai/session/ai-session-scope.ts';
import {normalizeSession} from '../../../src/ai/session/ai-session-normalize.ts';
import {buildSessionMeta} from '../../../src/ai/session/ai-session-store.ts';
import {forkSettings} from '../../../src/ai/session/ai-session-fork.ts';

test('isChatSession 只认 mode === chat，不从 noWorkspace 推断', () => {
    assert.equal(isChatSession({mode: 'chat'}), true);
    assert.equal(isChatSession({mode: 'work'}), false);
    assert.equal(isChatSession({noWorkspace: true}), false, '旧「新建会话沙盒」的会话不是聊天会话');
    assert.equal(isChatSession({noWorkspace: true, mode: 'work'}), false);
    assert.equal(isChatSession(null), false);
    assert.equal(isNoWorkspaceSession({mode: 'chat'}), false, '无工作区判定同样不被 mode 影响');
});

test('normalizeSession 读回 mode：chat 保留，缺省 / 非法值回落 work', () => {
    assert.equal(normalizeSession({id: 's1', mode: 'chat'}).mode, 'chat');
    assert.equal(normalizeSession({id: 's1'}).mode, 'work');
    assert.equal(normalizeSession({id: 's1', mode: 'work'}).mode, 'work');
    assert.equal(normalizeSession({id: 's1', mode: 'unknown'}).mode, 'work');
});

test('buildSessionMeta 写出 mode：chat 保留，缺省 work（noWorkspace 不影响 mode）', () => {
    assert.equal(buildSessionMeta({id: 's1', mode: 'chat'}).mode, 'chat');
    assert.equal(buildSessionMeta({id: 's1', noWorkspace: true}).mode, 'work');
    assert.equal(buildSessionMeta({id: 's1'}).mode, 'work');
});

test('forkSettings 继承会话模式', () => {
    assert.equal(forkSettings({mode: 'chat'}).mode, 'chat');
    assert.equal(forkSettings({mode: 'work'}).mode, 'work');
    assert.equal(forkSettings({}).mode, 'work');
});
