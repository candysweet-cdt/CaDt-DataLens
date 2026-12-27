// ai-session-memory-dir：会话记忆目录解析。钉住聊天会话走应用级目录、其余会话规则不变。
import test from 'node:test';
import assert from 'node:assert/strict';
import {resolveSessionMemoryDir} from '../../../src/ai/session/ai-session-memory-dir.ts';

function deps(opts: any = {}) {
    const o = opts || {};
    return {
        memoryModeOf: () => o.mode || 'workspace',
        projectRootOf: (session: any) => (session && session.workspace) || '',
        workspaceMemoryDir: async (project: string) => 'D:/data/' + project + '/memory',
        appDir: async () => (o.appDir === undefined ? 'C:/Users/u/AppData/Roaming/CaDt' : o.appDir),
        joinPath: (...parts: string[]) => parts.join('/'),
        normalizePath: (path: any) => String(path || '').replace(/\\/g, '/'),
    };
}

test('工作会话：workspace 模式按项目根取工作区记忆目录，无根 = none（不回落到应用级）', async () => {
    const bound = await resolveSessionMemoryDir(deps(), {mode: 'work', workspace: 'D:/proj'});
    assert.deepEqual(bound, {dir: 'D:/data/D:/proj/memory', mode: 'workspace', project: 'D:/proj'});
    const rootless = await resolveSessionMemoryDir(deps(), {mode: 'work', noWorkspace: true});
    assert.deepEqual(rootless, {dir: '', mode: 'none', project: ''}, '旧会话沙盒没有记忆目录，维持原规则');
});

test('聊天会话：workspace 模式下也走应用级 ai-memory（否则聊天里记忆工具全部落空）', async () => {
    const chat = await resolveSessionMemoryDir(deps(), {mode: 'chat', noWorkspace: true, scope: 'edit'});
    assert.deepEqual(chat, {dir: 'C:/Users/u/AppData/Roaming/CaDt/ai-memory', mode: 'app', project: ''});
    // 没有 mode 字段的旧会话不算聊天，规则不变
    const legacy = await resolveSessionMemoryDir(deps(), {noWorkspace: true});
    assert.equal(legacy.mode, 'none');
});

test('应用数据记忆模式：所有会话都用 ai-memory，项目根原样带回', async () => {
    const mem = await resolveSessionMemoryDir(deps({mode: 'app'}), {mode: 'work', workspace: 'D:/proj'});
    assert.deepEqual(mem, {dir: 'C:/Users/u/AppData/Roaming/CaDt/ai-memory', mode: 'app', project: 'D:/proj'});
});

test('应用数据目录取不到：应用级路径一律抛错，不静默返回空目录', async () => {
    await assert.rejects(() => resolveSessionMemoryDir(deps({mode: 'app', appDir: ''}), {mode: 'work'}), /无法定位应用数据目录/);
    await assert.rejects(() => resolveSessionMemoryDir(deps({appDir: ''}), {mode: 'chat'}), /无法定位应用数据目录/);
});
