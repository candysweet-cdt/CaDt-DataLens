// 聊天模式提示词层测试：<chat_mode>、<conversation> 与常驻 <visual> 只对 mode=chat 注入、进 stableDigest、
// no_workspace_session 块对聊天会话不称「默认只读」、注入跟着工具面走。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAISystemContext, chatModeBlock, visualResidentBlock} from '../../../src/ai/core/ai-system-context.ts';
import {VISUAL_RULES} from '../../../src/core/render/visual-spec.ts';
import {createAIToolDefs} from '../../../src/ai/tools/ai-tool-defs.ts';
import {createAIAdvisorHost} from '../../../src/ai/tools/ai-advisor-host.ts';
import {AI_DEFAULT_SYSTEM_PROMPT, AI_LEGACY_DEFAULT_PROMPTS, normalizePromptCatalog} from '../../../src/core/ai-settings/prompts.ts';

test('同回合切换工作面与计划模式：复用前缀，目录、技能和守则按实际工具刷新', async () => {
    const defs = createAIToolDefs({appControlOn: () => false, cognitionOn: () => false, externalToolsOn: () => false});
    let reads = 0;
    const ctx = makeCtx({settings: {aiInjectSkills: true}, ctx: {...defs, currentScopeOf: () => 'full',
        effectiveSystemPrompt: () => AI_DEFAULT_SYSTEM_PROMPT,
        listSkills: async () => { reads++; return [{name: 'only-work', workOnly: true}, {name: 'inline-visual'},
            {name: 'needs-editor', requiredTools: ['edit_file']}, {name: 'missing-tool', requiredTools: ['unavailable']}]; },
    }});
    const s = {id: 'switch', mode: 'chat', workTools: false, planMode: false, visualMode: 'off', todos: []};
    const bundle = await createAISystemContext(ctx).assembleSystemContext(s, []);
    assert.ok('promptForTools' in bundle && bundle.promptForTools);
    const refresh = bundle.promptForTools;
    const render = () => refresh(s, defs.toolsForScope('full', s.planMode, s));
    assert.doesNotMatch(bundle.text, /only-work|inline-visual|answer-me-with-html|<visual>|- edit_file:/);
    s.workTools = true;
    assert.equal(render().split('<conversation>').length, 2, '禁用配图并开启工作工具后仍有且仅有一份交流原则');
    assert.match(render(), /区分讨论与执行/);
    assert.match(render(), /only-work/);
    assert.match(render(), /needs-editor/);
    assert.doesNotMatch(render(), /missing-tool/);
    assert.match(render(), /- edit_file:/);
    assert.doesNotMatch(render(), /先调用 work_tools|app_control|hidden_browser_read/);
    s.planMode = true;
    assert.doesNotMatch(render(), /needs-editor/);
    assert.doesNotMatch(render(), /- edit_file:|ask_user_async|memory_write|preference_write|click\/type\/select|code_outline maintain/);
    assert.match(render(), /Patch preview/);
    s.planMode = false;
    s.workTools = false;
    assert.equal(render(), bundle.text);
    assert.equal(reads, 1);
});

test('工作会话未选或清除顾问：工具、目录和系统提示词均无顾问痕迹，缓存不残留', async () => {
    const account = {id: 'a', baseURL: 'https://example.invalid', models: [
        {id: 'main', model: 'Main'}, {id: 'strong', model: 'Strong'},
    ]};
    const host = createAIAdvisorHost({
        config: () => ({profiles: [account], profileGroups: []}) as any,
        mainModel: () => ({profile: account as any, entry: account.models[0]}),
        catalog: null, ownsTurn: () => false, sendChat: () => assert.fail('组装提示词不发请求'), stopChat: () => {},
    });
    const defs = createAIToolDefs({appControlOn: () => false, externalToolsOn: () => false, advisorAvailable: host.available});
    const ctx = createAISystemContext(makeCtx({ctx: {...defs, currentScopeOf: () => 'full',
        effectiveSystemPrompt: () => AI_DEFAULT_SYSTEM_PROMPT}}));
    const session = {id: 'advisor-toggle', mode: 'work', todos: [], advisorModelRef: ''};
    const tools = () => defs.toolsForScope('full', false, session);
    const mention = /advisor|顾问|second opinion|第二意见/i;
    const initial = await ctx.assembleSystemContext(session, []);
    assert.doesNotMatch(initial.text, mention);
    assert.ok('promptForTools' in initial && initial.promptForTools);
    const refresh = initial.promptForTools;
    session.advisorModelRef = 'a|strong';
    assert.ok(tools().some(t => t.name === 'consult_advisor'));
    assert.match(refresh(session, tools()), /- consult_advisor:/);
    assert.match((await ctx.assembleSystemContext(session, [])).text, /- consult_advisor:/);
    for (const ref of ['', 'a|deleted', 'a|main']) {
        session.advisorModelRef = ref;
        assert.doesNotMatch(JSON.stringify(tools()), mention);
        assert.doesNotMatch(defs.toolCatalogText('full', false, session), mention);
        assert.doesNotMatch(refresh(session, tools()), mention);
        const next = await ctx.assembleSystemContext(session, []);
        assert.doesNotMatch(next.text, mention);
        assert.doesNotMatch(next.turnBlock || '', mention);
    }
});

test('默认助手以 Agent Harness 工作空间为定位，六行旧版升级后保留原行为规则', () => {
    const old = AI_LEGACY_DEFAULT_PROMPTS.find(text => text.startsWith('You are the built-in AI assistant in CaDt-DataLens,'));
    assert.ok(old);
    const catalog = normalizePromptCatalog([{id: 'builtin-default', content: old.replaceAll('\n', '\r\n')}], 'builtin-default');
    const [identity, goal, ...rules] = catalog.prompts[0].content.split('\n');
    assert.match(identity, /local-first Windows desktop workspace built around an Agent Harness/);
    assert.match(goal, /reasoning, conversation, and the tools available in the current session/);
    assert.deepEqual(rules, old.split('\n').slice(1));
});

test('只升级旧内置默认模板，保留自定义正文', () => {
    for (const content of AI_LEGACY_DEFAULT_PROMPTS) {
        const normalize = (text: string) => normalizePromptCatalog([{id: 'builtin-default', content: text}], 'builtin-default').prompts[0].content;
        assert.equal(normalize(content), AI_DEFAULT_SYSTEM_PROMPT);
        assert.equal(normalize(content + ' custom'), content + ' custom');
    }
});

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

test('chatModeBlock：回答是交付物、少写文件、可视化交给 <visual>、工作要先进 work_tools', () => {
    const block = chatModeBlock();
    assert.match(block, /^<chat_mode>\n/);
    assert.match(block, /<\/chat_mode>$/);
    assert.match(block, /默认不在磁盘上留文件/);
    assert.match(block, /征求建议或质疑做法.*不要据此修改文件.*无需重复确认/);
    // 可视化只指路、不展开：规则与模板在常驻的 <visual> 块与 inline-visual 技能里
    assert.match(block, /<visual>/);
    assert.match(block, /拿不准时倾向画/);
    assert.doesNotMatch(block, /```svg|```html/, '聊天块不再复述围栏清单，避免与 <visual> 两处漂移');
    assert.doesNotMatch(block, /answer-me-with-html/, '不强制依赖可选技能');
    assert.match(block, /保存 \/ 导出 \/ 分享 \/ 打印/);
    assert.match(block, /work_tools\(action=enter\)/, '切到工作面的入口要在聊天块里点名');
    assert.doesNotMatch(block, /侧栏/, '界面位置说明不给模型');
});

test('visualResidentBlock：聊天会话常驻可视化规范，只带 core（不带模板与速查）', () => {
    const block = visualResidentBlock();
    assert.match(block, /^<visual>\n/);
    assert.match(block, /\n<\/visual>$/);
    assert.match(block, /不必先加载 inline-visual 技能/, '要先说明不必加载技能——原先最鼓励的那句藏在技能里');
    assert.match(block, /避免把正文原样搬进卡片/);
    assert.ok(block.includes(VISUAL_RULES.core), '单一来源：块内就是 VISUAL_RULES.core');
    for (const anchor of ['宁可多画', '拿不准的时候，倾向画', '场景 / 意象 / 体会', '这份清单不是门槛', '最多 3 张',
        '用户本人在倾诉情绪的时候', '## 2. 可以用的表达方式（选哪种由你按内容决定）', '```gallery', 'generate_image',
        'var(--text,#1f2328)', 'no-widget', '最小 SVG 骨架']) {
        assert.ok(block.includes(anchor), '常驻层缺少：' + anchor);
    }
    for (const gone of ['## 7. 模板', '## 10. mermaid 声明式图速查', '## 16. 多图围栏', '只保留最关键的一张。']) {
        assert.ok(!block.includes(gone), '常驻层不应带按需内容：' + gone);
    }
});

test('work 会话不注入 <chat_mode>；聊天会话注入且 meta.chatMode.active', async () => {
    const mod = createAISystemContext(makeCtx());
    const work = await mod.assembleSystemContext({id: 's1', mode: 'work', todos: []}, []);
    assert.equal(work.text.includes('<chat_mode>'), false);
    assert.doesNotMatch(work.text, /<conversation>/);
    assert.equal(work.text.includes('<visual>'), false, '常驻可视化块只给聊天会话，工作会话的系统提示词不变');
    const legacy = await mod.assembleSystemContext({id: 's2', todos: []}, []);
    assert.equal(legacy.text.includes('<chat_mode>'), false, '旧会话（无 mode 字段）不得被当成聊天');
    assert.equal(legacy.text.includes('<visual>'), false);
    assert.doesNotMatch(legacy.text, /<conversation>/);
    const chat = await mod.assembleSystemContext({id: 's3', mode: 'chat', todos: []}, []);
    assert.equal(chat.text.includes('<chat_mode>'), true);
    assert.equal(chat.meta.chatMode.active, true);
    const conversation = chat.text.match(/<conversation>\n([\s\S]*?)\n<\/conversation>/)?.[1] ?? '';
    for (const rule of ['自然地接话', '调整篇幅', '独立判断', '上下文', '倾诉', '一致的标准', '文风和格式']) {
        assert.ok(conversation.includes(rule), '交流原则缺少：' + rule);
    }
    const at = (needle: string) => chat.text.indexOf(needle);
    assert.ok(at('<chat_mode>') < at('<conversation>') && at('</conversation>') < at('\n<visual>\n')
        && at('\n<visual>\n') < at('<tool_catalog>'), '聊天守则、交流原则、配图规范依次排在工具目录之前');
    assert.ok(!chat.text.includes('## 7. 模板'), '常驻的是 core，不带模板');
});

test('stableDigest 对会话模式敏感：同一会话 work → chat 缓存键变化', async () => {
    const mod = createAISystemContext(makeCtx());
    const work = await mod.assembleSystemContext({id: 'same', mode: 'work', todos: []}, []);
    const chat = await mod.assembleSystemContext({id: 'same', mode: 'chat', todos: []}, []);
    assert.ok(work.meta.stable && chat.meta.stable);
    assert.notEqual(work.meta.stable.digest, chat.meta.stable.digest,
        'digest 必须含 mode，否则切模式后前缀缓存命中旧系统提示');
});

test('no_workspace_session 块：聊天会话只留对行为有用的事实，旧沙盒保持原句', async () => {
    const mod = createAISystemContext(makeCtx());
    const chat = await mod.assembleSystemContext({id: 'c1', mode: 'chat', noWorkspace: true, todos: []}, []);
    const chatBlock = chat.text.slice(chat.text.indexOf('<no_workspace_session>'), chat.text.indexOf('</no_workspace_session>'));
    assert.match(chatBlock, /不绑定工作区的聊天会话/);
    assert.match(chatBlock, /会话沙盒/, '要说清相对路径落在沙盒里，不是用户的项目');
    assert.doesNotMatch(chatBlock, /默认只读/);
    assert.doesNotMatch(chatBlock, /请用户绑定工作区/);
    assert.doesNotMatch(chatBlock, /会保留在聊天列表里/, '列表归属 / 重启后仍在是给用户的产品说明，不给模型');
    assert.equal(chatBlock.trim().split('\n').length, 2, '聊天分支只有定性一句 + 标签行');
    assert.match(chat.text, /简单问候只需自然简短地回应/);
    assert.match(chat.text, /拿不准时倾向画/, '聊天会话带着鼓励画图的引导');
    const sandbox = await mod.assembleSystemContext({id: 'c2', mode: 'work', noWorkspace: true, todos: []}, []);
    const sandboxBlock = sandbox.text.slice(sandbox.text.indexOf('<no_workspace_session>'), sandbox.text.indexOf('</no_workspace_session>'));
    assert.match(sandboxBlock, /默认只读/);
    assert.match(sandboxBlock, /请用户绑定工作区/);
    assert.match(sandboxBlock, /没有注入 AGENTS\.md、记忆、认知索引等工作区知识/, '旧沙盒的句子逐字不变');
    assert.doesNotMatch(sandbox.text, /拿不准时倾向画/, '工作会话不注入聊天引导');
});

test('注入跟着工具面走：守则条目 / 环境变量 / MCP 约定按本会话工具表开关', async () => {
    const chatTools = ['read_file', 'write_file', 'ask_user', 'work_tools'];
    const workTools = [...chatTools, 'edit_file', 'run_command', 'windows_control_mode', 'delete_path', 'app_control', 'mcp__demo__lookup'];
    const ctxFor = (names: string[] | null) => makeCtx({
        settings: {aiInjectEnvVars: true},
        ctx: {
            currentScopeOf: () => 'edit',
            listEnvVarsForAI: async () => [{name: 'TOKEN', description: '示例', enabled: true}],
            mcpServerNotes: () => '<mcp_notes>demo server 约定</mcp_notes>',
            ...(names ? {toolsForScope: () => names.map((name) => ({name}))} : {}),
        },
    });
    const chat = await createAISystemContext(ctxFor(chatTools))
        .assembleSystemContext({id: 'c', mode: 'chat', noWorkspace: true, scope: 'edit', todos: []}, []);
    const rules = chat.text.slice(chat.text.indexOf('\n<workspace_rules>'), chat.text.indexOf('</workspace_rules>'));
    for (const gone of ['edit_file requires oldString', 'run_command / background_command run', 'windows_control_mode',
        'Prefer delete_path', 'worktree_manage', '<workspace_context> provides', 'The caret line does not include', 'todo_write']) {
        assert.ok(!rules.includes(gone), '聊天面的守则不应出现：' + gone);
    }
    assert.ok(rules.includes('- For secrets (API keys, tokens, passwords), do not ask the user to paste them'),
        '没有 env_create 时仍要留一句「不索取密钥」');
    // 档位说明只说聊天面真有的能力：不提 edit_file / run_command，也不提 edit_file 的 oldString
    assert.ok(rules.includes('save answers as new files via write_file') && rules.includes('need work_tools first'),
        '聊天面的档位说明应点明「只能新建文件保存回答，改文件与跑命令要先 work_tools」');
    assert.ok(!rules.includes('modify workspace files via write_file / edit_file') && !rules.includes('oldString'),
        '聊天面的守则不应点名它没有的工具与参数');
    assert.ok(!chat.text.includes('<env_vars>'), '聊天面没有命令工具，不注入环境变量');
    assert.ok(!chat.text.includes('<mcp_notes>'), '聊天面没有 MCP 工具，不注入 MCP 约定');

    const work = await createAISystemContext(ctxFor(workTools))
        .assembleSystemContext({id: 'w', mode: 'work', scope: 'edit', todos: []}, []);
    for (const kept of ['edit_file requires oldString', 'windows_control_mode', 'Prefer delete_path', '<env_vars>', '<mcp_notes>',
        'modify workspace files via write_file / edit_file, and run commands via run_command', 'never construct oldString from memory']) {
        assert.ok(work.text.includes(kept), '工作面应保留：' + kept);
    }

    // 宿主没注入 toolsForScope（旧宿主 / 测试桩）：全部视为可用，行为逐字不变
    const legacy = await createAISystemContext(ctxFor(null))
        .assembleSystemContext({id: 'l', mode: 'chat', noWorkspace: true, scope: 'edit', todos: []}, []);
    assert.ok(legacy.text.includes('edit_file requires oldString') && legacy.text.includes('<env_vars>') && legacy.text.includes('<mcp_notes>'));
    assert.ok(legacy.text.includes('recommend registering them as environment variables via env_create'), '有 env_create 的会话保留引导注册那一句');
});

test('聊天会话：技能索引不列只服务工作的内置技能；记忆用应用级目录并注入索引', async () => {
    const ctx = makeCtx({
        settings: {aiInjectSkills: true, aiInjectMemory: true},
        ctx: {
            listSkills: async () => [
                {name: 'inline-visual', description: '画图', source: 'builtin', builtin: true},
                {name: 'work-only-example', description: '工作技能', source: 'builtin', builtin: true, workOnly: true},
                {name: 'docx', description: '读 Word', source: 'builtin'},
            ],
            resolveMemoryDir: async () => ({dir: 'C:/app/ai-memory', mode: 'app', project: ''}),
            readTextFile: async () => ({text: '# MEMORY\n- 用户喜欢简短回答'}),
        },
    });
    const mod = createAISystemContext(ctx);
    const chat = await mod.assembleSystemContext({id: 'c', mode: 'chat', noWorkspace: true, todos: []}, []);
    assert.ok(chat.text.includes('- inline-visual：') && chat.text.includes('- docx：'));
    assert.ok(!chat.text.includes('- work-only-example：'), '聊天面不列只服务工作的内置技能');
    assert.match(chat.text, /<memory mode="app"[^>]*>\n# MEMORY\n- 用户喜欢简短回答\n<\/memory>/, '聊天会话注入应用级记忆索引');
    assert.equal(chat.meta.memory.mode, 'app');
    // 开启工作工具后照常列出
    const entered = await mod.assembleSystemContext({id: 'c2', mode: 'chat', noWorkspace: true, workTools: true, todos: []}, []);
    assert.ok(entered.text.includes('- work-only-example：'));
    // 旧会话沙盒（work 模式）维持不注入记忆（守则里提到 <memory> 字样不算，认块起始标签）
    const sandbox = await mod.assembleSystemContext({id: 's', mode: 'work', noWorkspace: true, todos: []}, []);
    assert.ok(!sandbox.text.includes('<memory mode='), '旧会话沙盒不注入记忆索引');
    assert.ok(sandbox.text.includes('- work-only-example：'));
});

test('配图档位：聊天块那一行随档位换，常驻块换判定；禁用档不注入常驻块；缓存键随档位变', async () => {
    const mod = createAISystemContext(makeCtx());
    const assemble = (visualMode?: string) => mod.assembleSystemContext(
        {id: 'c', mode: 'chat', noWorkspace: true, ...(visualMode ? {visualMode} : {}), todos: []}, []);

    const rich = await assemble();
    assert.ok(rich.text.includes('\n<visual>\n'), '较多档：常驻块在');
    assert.match(rich.text, /多画图，让用户看见、有体会/);
    assert.ok(rich.text.includes('拿不准的时候，倾向画'), '较多档的判定');
    assert.equal(rich.meta.chatMode.visualMode, 'rich', '没有字段的旧聊天会话按较多');

    const normal = await assemble('normal');
    assert.ok(normal.text.includes('\n<visual>\n'), '适中档：常驻块仍在');
    assert.ok(normal.text.includes('这一档画得克制些'), '适中档换成克制的判定');
    assert.match(normal.text, /图明显比文字更清楚就配图/);
    assert.ok(!normal.text.includes('拿不准的时候，倾向画'), '另两档不带较多档的鼓励语');

    const sparse = await assemble('sparse');
    assert.ok(sparse.text.includes('这一档以文字为主'), '较少档：默认不画');
    assert.match(sparse.text, /用户开口要求、或不画就讲不清时才配图/);

    // 禁用档：整块不注入（约省 3000 token），聊天块里明说不画
    const off = await assemble('off');
    assert.ok(!off.text.includes('\n<visual>\n'), '禁用档不注入常驻块');
    assert.match(off.text, /<conversation>/);
    assert.doesNotMatch(off.text, /避免把正文原样搬进卡片/);
    assert.match(off.text, /本会话已禁用配图：不要输出可视化围栏/);
    assert.equal(off.meta.chatMode.visualMode, 'off');
    assert.ok(off.text.length < rich.text.length - 2000, '禁用档要真的省下常驻块的体积');
    // 三档共用、禁用不带的其它块不受影响
    assert.ok(off.text.includes('<tool_catalog>') && off.text.includes('<workspace_rules>'));

    // 缓存键随档位变化：否则切换后稳定区不重算，模型看到的还是旧判定
    assert.notEqual(rich.meta.stable.digest, normal.meta.stable.digest);
    assert.notEqual(normal.meta.stable.digest, sparse.meta.stable.digest);
    assert.notEqual(sparse.meta.stable.digest, off.meta.stable.digest);
    // 脏值回落较多
    const dirty = await assemble('everything');
    assert.equal(dirty.meta.chatMode.visualMode, 'rich');
    assert.equal(dirty.meta.stable.digest, rich.meta.stable.digest);
});
