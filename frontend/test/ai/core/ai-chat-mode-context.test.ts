// 聊天模式提示词层测试：<chat_mode> 块只对 mode=chat 注入、进 stableDigest、
// no_workspace_session 块对聊天会话不称「默认只读」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAISystemContext, chatModeBlock} from '../../../src/ai/core/ai-system-context.ts';

function makeCtx(overrides: any = {}) {
    const settings = {
        aiInjectPersona: false,
        aiInjectAgentsMd: false,
        aiInjectMemory: false,
        aiInjectPreferences: false,
        aiInjectSkills: false,
        aiInjectEnvVars: false,
        aiInjectRoot: false,
        aiInjectActiveFile: false,
        aiInjectCaret: false,
        aiInjectViewport: false,
        aiInjectOpenFiles: false,
        aiInjectTimeContext: false,
        ...(overrides.settings || {}),
    };
    const config = {outputLanguage: 'zh', persona: {}, preferences: [], ...(overrides.config || {})};
    return {
        get settings() { return settings; },
        get config() { return config; },
        effectiveSystemPrompt: () => 'BASE-PROMPT',
        aiProjectRoot: () => '',
        readTextFile: async () => ({text: 'FILE-CONTENT'}),
        resolveMemoryDir: async () => ({dir: '/mem', mode: 'workspace'}),
        aiDisplayPath: (path: any) => path,
        aiDisplayRootLabel: (root: any) => root,
        aiNormalizePath: (path: any) => path,
        listSkills: async () => [],
        listEnvVarsForAI: async () => [],
        toolCatalogText: () => '<tool_catalog>CATALOG</tool_catalog>',
        currentScopeOf: () => 'read',
        getWorkspaceContext: () => ({activeFile: null, openFiles: []}),
        getScopeRoot: () => '',
        ...overrides.ctx,
    };
}

test('chatModeBlock：少建文件 + 内联可视化 + answer-me-with-html 仅在要留存时', () => {
    const block = chatModeBlock();
    assert.match(block, /^<chat_mode>\n/);
    assert.match(block, /<\/chat_mode>$/);
    assert.match(block, /默认不创建、不修改文件/);
    assert.match(block, /inline-visual/);
    assert.match(block, /answer-me-with-html/);
    assert.match(block, /保存 \/ 导出 \/ 分享 \/ 打印/);
    assert.match(block, /memory_write/);
    assert.match(block, /<plan_mode>/);
});

test('work 会话不注入 <chat_mode>；聊天会话注入且 meta.chatMode.active', async () => {
    const mod = createAISystemContext(makeCtx());
    const work = await mod.assembleSystemContext({id: 's1', mode: 'work', todos: []}, []);
    assert.equal(work.text.includes('<chat_mode>'), false);
    const legacy = await mod.assembleSystemContext({id: 's2', todos: []}, []);
    assert.equal(legacy.text.includes('<chat_mode>'), false, '旧会话（无 mode 字段）不得被当成聊天');
    const chat = await mod.assembleSystemContext({id: 's3', mode: 'chat', todos: []}, []);
    assert.equal(chat.text.includes('<chat_mode>'), true);
    assert.equal(chat.meta.chatMode.active, true);
});

test('stableDigest 对会话模式敏感：同一会话 work → chat 缓存键变化', async () => {
    const mod = createAISystemContext(makeCtx());
    const work = await mod.assembleSystemContext({id: 'same', mode: 'work', todos: []}, []);
    const chat = await mod.assembleSystemContext({id: 'same', mode: 'chat', todos: []}, []);
    assert.ok(work.meta.stable && chat.meta.stable);
    assert.notEqual(work.meta.stable.digest, chat.meta.stable.digest,
        'digest 必须含 mode，否则切模式后前缀缓存命中旧系统提示');
});

test('no_workspace_session 块：聊天会话不称「默认只读」，旧沙盒保持原句', async () => {
    const mod = createAISystemContext(makeCtx());
    const chat = await mod.assembleSystemContext({id: 'c1', mode: 'chat', noWorkspace: true, todos: []}, []);
    const chatBlock = chat.text.slice(chat.text.indexOf('<no_workspace_session>'), chat.text.indexOf('</no_workspace_session>'));
    assert.match(chatBlock, /聊天会话的权限档按新建时的默认权限/);
    assert.doesNotMatch(chatBlock, /默认只读/);
    const sandbox = await mod.assembleSystemContext({id: 'c2', mode: 'work', noWorkspace: true, todos: []}, []);
    const sandboxBlock = sandbox.text.slice(sandbox.text.indexOf('<no_workspace_session>'), sandbox.text.indexOf('</no_workspace_session>'));
    assert.match(sandboxBlock, /默认只读/);
});
