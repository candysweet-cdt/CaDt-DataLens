// ai-system-context 组装域测试：段顺序（稳定 → 动态）、注入开关、附件块格式化、
// workspace_rules 按档位给守则。面板闭包状态全部经 ctx getter 注入，这里用假 ctx。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAISystemContext, buildSkillsIndexEntries, planModeBlock, truncateSkillDescription} from '../../../src/ai/core/ai-system-context.ts';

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
        aiJoinPath: (root, rel) => root + '/' + rel,
        readTextFile: async () => ({text: 'FILE-CONTENT'}),
        resolveMemoryDir: async () => ({dir: '/mem', mode: 'workspace'}),
        aiDisplayPath: (path) => path,
        aiDisplayRootLabel: (root) => root,
        aiNormalizePath: (path) => path,
        listSkills: async () => [{name: 'demo-skill', description: '演示技能', source: 'builtin'}],
        skillSourceLabel: (source) => (source === 'builtin' ? '内置' : source),
        listEnvVarsForAI: async () => [{name: 'DEMO_VAR', description: '演示变量', enabled: true}],
        toolCatalogText: () => '<tool_catalog>CATALOG</tool_catalog>',
        currentScopeOf: () => 'read',
        getWorkspaceContext: () => ({activeFile: null, openFiles: []}),
        getScopeRoot: () => '',
        ...overrides.ctx,
    };
}

test('只讨论支线：不读取工作区上下文，只保留讨论规则、语言、偏好和显式附件', async () => {
    const mustNotRead = () => { throw new Error('讨论支线不应读取主工作区'); };
    let reads = 0;
    const read = () => { reads++; return mustNotRead(); };
    const ctx = makeCtx({
        settings: {
            aiInjectRoot: true, aiInjectActiveFile: true, aiInjectOpenFiles: true,
            aiInjectPersona: true, aiInjectAgentsMd: true, aiInjectMemory: true,
            aiInjectSkills: true, aiInjectEnvVars: true, aiInjectTimeContext: true, aiInjectPreferences: true,
        },
        config: {outputLanguage: 'en', preferences: [{text: 'PREF_MARKER'}]},
        ctx: {
            getWorkspaceContext: read, aiProjectRoot: read, scopeRootOf: read,
            readTextFile: read, resolveMemoryDir: read, listSkills: read,
            listEnvVarsForAI: read, pluginContextText: read, mcpServerNotes: read,
            worktreeBlock: read, toolCatalogText: read, effectiveSystemPrompt: read,
            cognitionTurnBlocks: read, planApprovalCardVisible: read,
            sessionById: () => ({title: 'Source Title'}),
        },
    });
    const context = createAISystemContext(ctx);
    const session = {
        id: 'side', sideOf: 'root', sideChatMode: 'ask', scope: 'full',
        workspace: '/fake/project', planMode: true, activePlan: {status: 'pending'},
        todos: [{content: 'TODO_MARKER', status: 'in_progress'}],
    };
    const attachments = [
        {kind: 'text', label: 'notes', content: 'EXPLICIT_NOTE'},
        {kind: 'reference', label: 'file', path: 'reference-only.md'},
    ];
    const assembled = await context.assembleSystemContext(session, attachments);
    const turn = context.turnContextBundle(session, attachments, '<light_windows>UNRELATED</light_windows>');
    assert.equal(reads, 0);
    assert.match(assembled.text, /Source Title/);
    assert.match(assembled.text, /不调用工具/);
    assert.match(assembled.text, /PREF_MARKER/);
    assert.match(assembled.text, /Use English/);
    assert.doesNotMatch(assembled.text + turn.text, /workspace_rules|workspace_context|tool_catalog|time_context|UNRELATED|TODO_MARKER|AGENTS/);
    assert.match(turn.text, /EXPLICIT_NOTE/);
    assert.match(turn.text, /reference-only\.md/);
    assert.equal(turn.text, assembled.turnBlock);
    assert.equal(assembled.meta.attachments.count, 2);
});

test('3A captured turn uses a single clock/view/cognition sample and survives changed window state', async t => {
    t.mock.method(Date, 'now', () => 300_000);
    let reads = 0, cognition = 0;
    let path = '/fixture/old.md';
    const settings = {
        aiInjectRoot: true, aiInjectActiveFile: true, aiInjectCaret: true,
        aiInjectOpenFiles: true, aiInjectTimeContext: true, aiInjectViewport: true,
    };
    const ctx = makeCtx({settings, ctx: {
        getScopeRoot: () => '/fixture',
        getWorkspaceContext: () => { reads++; return {activeFile: {
            path, dirty: true, cursor: {line: 2, column: 3}, viewport: {fromLine: 1, toLine: 16},
        }, openFiles: [path, '/outside/foreign.md'], openViews: [{label: '浏览器', name: '测试'}]}; },
        cognitionTurnBlocks: () => { cognition++; return {index: '<cognition_index>INDEX</cognition_index>', nudge: '<cognition_nudge>NUDGE</cognition_nudge>'}; },
        planApprovalCardVisible: () => true,
    }});
    const context = createAISystemContext(ctx);
    const session = {id: 'demo', workspace: '/fixture', planMode: true,
        activePlan: {status: 'pending'}, messages: [{ts: 120_000}], todos: [{status: 'in_progress', content: 'test'}]};
    const attachments = [{kind: 'reference', label: 'doc', path: '/fixture/doc.md'}];
    const first = context.captureTurnContext(session, attachments, '<light_windows>LIGHT</light_windows>');
    assert.deepEqual(first.sections, ['todos', 'plan', 'workspace', 'light', 'attachments', 'cognition-index', 'cognition-nudge', 'time']);
    assert.equal(first.meta.time.gapMs, 180_000);
    assert.ok(Object.isFrozen(first.meta.workspace));
    assert.ok(Object.isFrozen(first.sections));
    assert.match(first.text, /old\.md/);
    assert.match(first.text, /未保存/);
    assert.match(first.text, /虚拟标签页/);
    path = '/fixture/new.md';
    const system = await context.assembleSystemContext(session, attachments, first);
    assert.equal(system.turnBlock, first.text);
    assert.deepEqual(system.meta.workspace, first.meta.workspace);
    assert.equal(reads, 1);
    assert.equal(cognition, 1);
    await context.previewSystemContext(session, attachments);
    assert.equal(cognition, 1, '预算预览不应取认知块，更不能触发读盘预取');
});

test('3A revocation after an async stable source blocks the following file and skills reads', async () => {
    let allowed = true;
    let diskReads = 0;
    const context = createAISystemContext(makeCtx({settings: {aiInjectAgentsMd: true, aiInjectSkills: true}, ctx: {
        aiProjectRoot: () => '/fixture',
        readTextFile: async () => { diskReads += 1; return {text: 'fixture'}; },
        listSkills: async () => { diskReads += 1; return []; },
        worktreeBlock: async () => { allowed = false; return '<worktree>expired-sample</worktree>'; },
    }}));
    const session = {id: 'fixture', workspace: '/fixture'};
    const snap = context.captureTurnContext(session, []);
    await assert.rejects(context.assembleSystemContext(session, [], snap, false, () => allowed), /上下文已失效/);
    assert.equal(diskReads, 0);
});

test('3A freezes values and rechecks in-place global write authorizations', async () => {
    const cfg = {approvedPaths: ['/fixture/write.md'], approvedReadRoots: ['/fixture/read'], persona: {
        personaText: 'synthetic ' + 'α<&'.repeat(2048), customInstructions: 'only synthetic',
    }};
    const ctx = makeCtx({settings: {aiInjectAgentsMd: true}, ctx: {
        config: cfg, aiProjectRoot: () => '/fixture',
        readTextFile: async () => { throw new Error('cannot read after revocation'); },
        worktreeBlock: async () => { cfg.approvedPaths.pop(); return ''; },
    }});
    const mod = createAISystemContext(ctx);
    const session = {id: 'fixture', workspace: '/fixture'};
    const original = mod.turnAuthorityStamp(session);
    const {sameTurnAuthorityStamp} = await import('../../../src/ai/core/ai-turn-context.ts');
    assert.ok(sameTurnAuthorityStamp(original, mod.turnAuthorityStamp(session)));
    await assert.rejects(mod.assembleSystemContext(session, [], mod.captureTurnContext(session, []), false,
        () => sameTurnAuthorityStamp(mod.turnAuthorityStamp(session), original)), /上下文已失效/);
    cfg.approvedPaths.push('/fixture/write.md');
    cfg.persona.personaText = 'different';
    assert.equal(sameTurnAuthorityStamp(original, mod.turnAuthorityStamp(session)), false);
});

function sectionOf(text, tag) {
    const match = text.match(new RegExp('<' + tag + '[\\s\\S]*?</' + tag + '>'));
    return match ? match[0] : null;
}

// 多工作区下「工作区知识跟会话走」：同一个面板里 A 会话在 repo-a、B 会话在 repo-b，
// 注入的 AGENTS.md 与记忆目录必须各读各的仓库。
// 这条曾经是测试空白——测试桩把 aiProjectRoot 写成固定 `/w`，多工作区串仓库的 bug
// 无论如何都测不出来。
test('AGENTS.md 跟会话根走：不同会话读各自仓库的那份', async () => {
    const readPaths = [];
    const mod = createAISystemContext(makeCtx({
        settings: {aiInjectAgentsMd: true},
        ctx: {
            // 模拟 aiProjectRoot(session)：根由会话自己带
            aiProjectRoot: (session) => (session && session.workspace) || '',
            readTextFile: async (path) => {
                readPaths.push(path);
                return {text: 'AGENTS of ' + path};
            },
        },
    }));
    const a = await mod.assembleSystemContext({workspace: '/repo-a', todos: []}, []);
    const b = await mod.assembleSystemContext({workspace: '/repo-b', todos: []}, []);
    assert.deepEqual(readPaths, ['/repo-a/AGENTS.md', '/repo-b/AGENTS.md'],
        '两次组装必须各读各自仓库的 AGENTS.md，不能共用固定根');
    assert.match(sectionOf(a.text, 'agents_md'), /AGENTS of \/repo-a\/AGENTS\.md/);
    assert.match(sectionOf(b.text, 'agents_md'), /AGENTS of \/repo-b\/AGENTS\.md/);
    assert.equal(a.meta.agents.path, '/repo-a/AGENTS.md');
    assert.equal(b.meta.agents.path, '/repo-b/AGENTS.md');
});

test('会话根为空时（多工作区无归属）不注入 AGENTS.md', async () => {    const readPaths = [];
    const mod = createAISystemContext(makeCtx({
        settings: {aiInjectAgentsMd: true},
        ctx: {
            aiProjectRoot: () => '',   // harness 下无会话根 = 确定结论
            readTextFile: async (path) => { readPaths.push(path); return {text: 'X'}; },
        },
    }));
    const {text} = await mod.assembleSystemContext({todos: []}, []);
    assert.equal(readPaths.length, 0, '没有根就不该发起读盘（否则会去读进程 cwd 的 AGENTS.md）');
    assert.equal(sectionOf(text, 'agents_md'), null);
});

test('记忆目录跟会话根走：不同会话各解析各的工作区记忆', async () => {
    const dirs = [];
    const mod = createAISystemContext(makeCtx({
        settings: {aiInjectMemory: true},
        ctx: {
            // 模拟 resolveMemoryDir(session)：workspace 模式落在会话自己的仓库
            resolveMemoryDir: async (session) => {
                const dir = ((session && session.workspace) || '/mem') + '/.cadt/memory';
                dirs.push(dir);
                return {dir, mode: 'workspace'};
            },
            readTextFile: async (path) => {
                if (path.endsWith('MEMORY.md')) return {text: 'MEM of ' + path};
                return {text: 'X'};
            },
        },
    }));
    await mod.assembleSystemContext({workspace: '/repo-a', todos: []}, []);
    await mod.assembleSystemContext({workspace: '/repo-b', todos: []}, []);
    assert.deepEqual(dirs, ['/repo-a/.cadt/memory', '/repo-b/.cadt/memory']);
});

// 项目规则文档回退：很多仓库只有 CLAUDE.md（实测「日记星辰」就是），只认 AGENTS.md 会让
// 项目规则完全不注入——AI 不知道写作规范、记忆在哪，行为看起来「怪但没报错」。
// 口径：AGENTS.md 优先且**独占**（存在就不再读 CLAUDE.md，避免两份规则打架）。
const docCtx = (files) => ({
    settings: {aiInjectAgentsMd: true},
    ctx: {
        aiProjectRoot: () => '/repo',
        readTextFile: async (path) => {
            const name = path.split('/').pop();
            if (!(name in files)) throw new Error('ENOENT ' + path);
            return {text: files[name]};
        },
    },
});

test('项目规则文档：AGENTS.md 优先，存在时不读 CLAUDE.md', async () => {
    const reads = [];
    const mod = createAISystemContext(makeCtx({
        settings: {aiInjectAgentsMd: true},
        ctx: {
            aiProjectRoot: () => '/repo',
            readTextFile: async (path) => {
                reads.push(path.split('/').pop());
                return {text: 'FROM ' + path.split('/').pop()};
            },
        },
    }));
    const {text, meta} = await mod.assembleSystemContext({todos: []}, []);
    assert.deepEqual(reads, ['AGENTS.md'], '两份都在时只看 AGENTS.md，不该再读 CLAUDE.md');
    assert.equal(meta.agents.file, 'AGENTS.md');
    assert.match(sectionOf(text, 'agents_md'), /FROM AGENTS\.md/);
});

test('项目规则文档：只有 CLAUDE.md 时回退读它，并标明来源', async () => {
    const {text, meta} = await (async () => {
        const mod = createAISystemContext(makeCtx(docCtx({'CLAUDE.md': 'CLAUDE-RULES'})));
        return mod.assembleSystemContext({todos: []}, []);
    })();
    const block = sectionOf(text, 'agents_md');
    assert.ok(block, '只有 CLAUDE.md 也必须注入（否则项目规则整块丢失）');
    assert.match(block, /CLAUDE-RULES/);
    assert.match(block, /file="CLAUDE\.md"/, '标签要标明实际来源文件，便于排查');
    assert.equal(meta.agents.loaded, true);
    assert.equal(meta.agents.file, 'CLAUDE.md');
    assert.equal(meta.agents.path, '/repo/CLAUDE.md');
});

test('项目规则文档：两份都没有时不注入，且 meta 诚实标 loaded=false', async () => {
    const {text, meta} = await (async () => {
        const mod = createAISystemContext(makeCtx(docCtx({})));
        return mod.assembleSystemContext({todos: []}, []);
    })();
    assert.equal(sectionOf(text, 'agents_md'), null);
    assert.equal(meta.agents.loaded, false);
    assert.equal(meta.agents.path, '/repo/CLAUDE.md', '两个候选都试过了，path 留最后一个候选便于排查');
});

test('基座在最前，系统提示词只含稳定段（动态块不进系统提示词）', async () => {
    const mod = createAISystemContext(makeCtx({
        settings: {
            aiInjectPersona: true, aiInjectSkills: true, aiInjectEnvVars: true,
            aiInjectActiveFile: true,
        },
        ctx: {
            getWorkspaceContext: () => ({activeFile: {path: '/w/demo.txt', mode: 'code', cursor: {line: 3, column: 5}}, openFiles: []}),
            getScopeRoot: () => '/w',
        },
    }));
    const {text, turnBlock} = await mod.assembleSystemContext({todos: []}, []);
    // 段与段以空行分隔；按「块以 <tag> 开头」定位，避免标签在守则正文里被提及干扰 indexOf
    const chunks = text.split('\n\n');
    const pos = (tag) => chunks.findIndex((chunk) => chunk.startsWith('<' + tag + '>'));
    const order = ['tool_catalog', 'workspace_rules', 'output_language'].map(pos);
    assert.ok(order.every((p) => p >= 0), '缺段：' + order.join(','));
    assert.deepEqual(order, [...order].sort((a, b) => a - b), '段顺序不稳定');
    assert.equal(chunks[0], 'BASE-PROMPT');
    // 动态块（工作区状态 / 清单 / 提醒 / 附件）不再进系统提示词，改由 turnBlock 随用户消息注入
    for (const tag of ['workspace_context', 'task_todos', 'task_reminders', 'attachments']) {
        assert.equal(sectionOf(text, tag), null, '系统提示词不应含动态块 ' + tag);
    }
    assert.ok(turnBlock.startsWith('<system-reminder>'));
    assert.ok(turnBlock.includes('<workspace_context>\n当前活动文件：/w/demo.txt（视图：code）'));
});

test('注入开关逐段生效，关闭时不留空壳', async () => {
    const mod = createAISystemContext(makeCtx());
    const {text, meta} = await mod.assembleSystemContext({todos: []}, []);
    for (const tag of ['skills', 'memory', 'user_preferences', 'env_vars', 'agents_md', 'task_reminders']) {
        assert.equal(sectionOf(text, tag), null, '开关关闭仍注入了 ' + tag);
    }
    assert.equal(meta.skills.count, 0);
    assert.equal(meta.workspace.loaded, false);
});

// 认知索引未启用：工具不下发（ai-tool-defs 侧另有断言），系统提示词也不注入任何相关
// 提示词——关闭态零成本，不省下这点 token 反而会诱导模型去调注定被拒的认知工具。
test('认知索引关闭时不注入守则，提示词里没有 cognition 字样；启用时才注入', async () => {
    const off = createAISystemContext(makeCtx({
        ctx: {cognitionEnabled: () => false, cognitionTurnBlocks: () => ({index: '', nudge: ''})},
    }));
    const offOut = await off.assembleSystemContext({todos: []}, []);
    assert.equal(sectionOf(offOut.text, 'cognition_rules'), null);
    assert.ok(!/cognition/i.test(offOut.text), '关闭态提示词不应出现认知索引相关内容');
    assert.ok(!/cognition/i.test(offOut.turnBlock));
    assert.equal(offOut.meta.cognition, undefined);
    assert.equal(offOut.meta.cognitionNudge, undefined);

    const on = createAISystemContext(makeCtx({ctx: {cognitionEnabled: () => true}}));
    const onOut = await on.assembleSystemContext({todos: []}, []);
    const rules = sectionOf(onOut.text, 'cognition_rules');
    assert.ok(rules && rules.includes('cognition_edit'), '启用态必须注入守则');
});

// 无工作区会话（session.noWorkspace）：不注入工作区知识，定性块是 <no_workspace_session>
//（持久、无「关闭后消失」文案）；已移除的临时会话块 <transient_session> 不再出现。
test('无工作区会话：不注入工作区知识，拿 no_workspace_session 块而非 transient_session', async () => {
    const mod = createAISystemContext(makeCtx({
        settings: {
            aiInjectPersona: true, aiInjectAgentsMd: true, aiInjectMemory: true,
            aiInjectPreferences: true, aiInjectSkills: true, aiInjectEnvVars: true,
            aiInjectActiveFile: true, aiInjectOpenFiles: true, aiInjectRoot: true,
        },
        config: {preferences: [{text: '始终用中文回答'}]},
        ctx: {
            aiProjectRoot: () => '/w',
            resolveMemoryDir: async () => ({dir: '/w/.cadt/memory', mode: 'workspace'}),
            getScopeRoot: () => '/w',
            getWorkspaceContext: () => ({activeFile: {path: '/w/demo.txt', mode: 'code'}, openFiles: ['/w/demo.txt']}),
            cognitionEnabled: () => true,
            cognitionTurnBlocks: () => ({index: '<cognition_index>VOLUME</cognition_index>', nudge: 'NUDGE'}),
        },
    }));
    const {text, turnBlock, meta} = await mod.assembleSystemContext({noWorkspace: true, todos: []}, []);

    // 工作区知识一律不注入
    assert.equal(sectionOf(text, 'agents_md'), null);
    assert.equal(sectionOf(text, 'memory'), null);
    assert.equal(sectionOf(text, 'cognition_rules'), null);
    assert.equal(sectionOf(turnBlock, 'workspace_context'), null);
    assert.equal(sectionOf(turnBlock, 'cognition_index'), null);
    assert.ok(!turnBlock.includes('NUDGE'));

    // 定性块必须是无工作区专属，且不再有已移除的临时会话块
    assert.equal(sectionOf(text, 'transient_session'), null, '不该再出现 transient_session 定性块');
    const block = sectionOf(text, 'no_workspace_session');
    assert.ok(block, '应有一条无工作区定性块：' + text);
    assert.ok(block.includes('持久会话'));
    assert.ok(block.includes('重启应用后仍可继续'));
    assert.ok(!block.includes('关闭应用后'), '持久会话不能说关闭后消失');
    assert.equal(meta.noWorkspace.workspace, '');

    // 应用级能力照旧
    assert.ok(sectionOf(text, 'user_preferences'));
    assert.ok(sectionOf(text, 'skills'));
    assert.ok(sectionOf(text, 'env_vars'));
});

test('workspace_context：应用内标签页（浏览器 / 便签 / 计划视图）与文件分开列出，不标「范围外」', async () => {    const mod = createAISystemContext(makeCtx({
        settings: {aiInjectOpenFiles: true},
        ctx: {
            getWorkspaceContext: () => ({
                activeFile: null,
                openFiles: ['/w/demo.txt'],
                openViews: [
                    {kind: 'browser', label: '浏览器', name: 'lightbox probe'},
                    {kind: 'memo', label: '快捷便签', name: '快捷便签'},
                    {kind: 'plan', label: '计划文档', name: 'spawn_agent 单向降档.md'},
                ],
            }),
            getScopeRoot: () => '/w',
        },
    }));
    const {turnBlock, meta} = await mod.assembleSystemContext({todos: []}, []);
    const wc = sectionOf(turnBlock, 'workspace_context');
    assert.ok(wc, '应注入 workspace_context');
    assert.ok(wc.includes('已打开文件（1 个）：'), '虚拟标签页不应计入文件数：' + wc);
    assert.ok(wc.includes('- /w/demo.txt'));
    assert.ok(wc.includes('浏览器「lightbox probe」'), '浏览器标签页应单独列出：' + wc);
    assert.ok(wc.includes('快捷便签'), '便签面板无独立标题时只显示类型名');
    assert.ok(wc.includes('计划文档「spawn_agent 单向降档.md」'));
    assert.ok(!wc.includes('范围外'), '视图不是文件，不该出现范围标注');
    assert.equal(meta.workspace.files, 1);
    assert.equal(meta.workspace.views, 3);
});

test('workspace_context：openViews 超过 12 个截断，缺 openViews 字段不报错', async () => {
    const views = [];
    for (let i = 0; i < 15; i++) views.push({kind: 'browser', label: '浏览器', name: '页 ' + i});
    const mod = createAISystemContext(makeCtx({
        settings: {aiInjectOpenFiles: true},
        ctx: {getWorkspaceContext: () => ({activeFile: null, openFiles: [], openViews: views})},
    }));
    const {turnBlock, meta} = await mod.assembleSystemContext({todos: []}, []);
    const wc = sectionOf(turnBlock, 'workspace_context');
    assert.ok(wc.includes('页 11」'), '应列前 12 个');
    assert.ok(!wc.includes('页 12」'), '第 13 个起截断');
    assert.equal(meta.workspace.views, 12);
    // 旧宿主（无 openViews 字段）兼容：不出错也不出空行
    const legacy = createAISystemContext(makeCtx({
        settings: {aiInjectOpenFiles: true},
        ctx: {getWorkspaceContext: () => ({activeFile: null, openFiles: []})},
    }));
    const r2 = await legacy.assembleSystemContext({todos: []}, []);
    assert.equal(sectionOf(r2.turnBlock, 'workspace_context'), null, '没有任何内容时不注入空壳');
});

// 会话根 / 分层渲染（批次 E）：aiDisplayPath 的真实口径——根内给相对路径、根外只留文件名。
function displayPath(value, root) {
    const full = String(value == null ? '' : value).replace(/\\/g, '/');
    const base = String(root == null ? '' : root).replace(/\\/g, '/').replace(/\/+$/, '');
    if (base) {
        if (full.toLowerCase() === base.toLowerCase()) return '.';
        if (full.toLowerCase().startsWith(base.toLowerCase() + '/')) return full.slice(base.length + 1);
    }
    const parts = full.split('/').filter(Boolean);
    return parts.length ? '（范围外）' + parts[parts.length - 1] : '（范围外）';
}

test('workspace_context 分层：本工作区给相对路径、其它工作区只折叠出文件名', async () => {
    const mod = createAISystemContext(makeCtx({
        settings: {aiInjectOpenFiles: true},
        ctx: {
            getScopeRoot: () => 'D:/ws',
            aiDisplayPath: displayPath,
            aiNormalizePath: (p) => String(p == null ? '' : p).replace(/\\/g, '/'),
            getWorkspaceContext: () => ({
                activeFile: null,
                openFiles: [
                    'D:/ws/src/a.js',
                    'd:/WS/src/b.js', // 大小写不敏感：仍算本工作区
                    'D:/other/repo/x.js',
                    'D:/other/repo/y.md',
                    'D:/third/z.txt',
                    'E:/fourth/w.txt',
                    'E:/fifth/v.txt',
                ],
            }),
        },
    }));
    const turn = mod.turnContextBundle({todos: []}, []);
    const wc = sectionOf(turn.text, 'workspace_context');
    assert.ok(wc.includes('已打开文件（本工作区 2 个）：'), wc);
    assert.ok(wc.includes('- src/a.js'));
    assert.ok(wc.includes('- src/b.js'), '同根不同大小写仍属本工作区');
    // 5 个外区文件分属 4 个目录：只给目录数 + 文件名前 4 个 + 「等」
    assert.ok(wc.includes('其它工作区的已打开文件（4 个目录 / 5 个文件）：'), wc);
    assert.ok(wc.includes('（范围外）x.js、（范围外）y.md、（范围外）z.txt、（范围外）w.txt 等'), wc);
    assert.ok(!wc.includes('D:/other') && !wc.includes('E:/fourth'), '外区路径不得可解析（会诱导模型直接 read_file）');
    assert.equal(turn.meta.workspace.files, 2);
    assert.equal(turn.meta.workspace.otherFiles, 5);
});

test('workspace_context 分层：全部在本工作区时不加「本工作区」标签（旧形态逐字保留）', () => {
    const mod = createAISystemContext(makeCtx({
        settings: {aiInjectOpenFiles: true},
        ctx: {
            getScopeRoot: () => '/w',
            aiDisplayPath: displayPath,
            aiNormalizePath: (p) => String(p == null ? '' : p).replace(/\\/g, '/'),
            getWorkspaceContext: () => ({activeFile: null, openFiles: ['/w/a.js', '/w/b.md']}),
        },
    }));
    const turn = mod.turnContextBundle({todos: []}, []);
    const wc = sectionOf(turn.text, 'workspace_context');
    assert.ok(wc.includes('已打开文件（2 个）：'), wc);
    assert.ok(!wc.includes('本工作区'), '没有外区文件时不引入新标签');
    assert.ok(!wc.includes('其它工作区'));
    assert.equal(turn.meta.workspace.otherFiles, undefined);
});

test('workspace_context：活动文件跨根时追加「属于其它工作区，读取需授权」', () => {
    const inside = createAISystemContext(makeCtx({
        settings: {aiInjectActiveFile: true},
        ctx: {
            getScopeRoot: () => '/w',
            aiDisplayPath: displayPath,
            getWorkspaceContext: () => ({activeFile: {path: '/w/a.md', mode: 'code'}, openFiles: []}),
        },
    }));
    const a = sectionOf(inside.turnContextBundle({todos: []}, []).text, 'workspace_context');
    assert.ok(a.includes('当前活动文件：a.md（视图：code）'), a);
    assert.ok(!a.includes('属于其它工作区'), '同根文件不该带跨根提示');

    const outside = createAISystemContext(makeCtx({
        settings: {aiInjectActiveFile: true},
        ctx: {
            getScopeRoot: () => '/w',
            aiDisplayPath: displayPath,
            getWorkspaceContext: () => ({activeFile: {path: '/elsewhere/repo/a.md', mode: 'code'}, openFiles: []}),
        },
    }));
    const b = sectionOf(outside.turnContextBundle({todos: []}, []).text, 'workspace_context');
    // 活动文件始终注入（用户此刻在看的就是它），只多一句授权提示
    assert.ok(b.includes('当前活动文件：（范围外）a.md（属于其它工作区，读取需授权）（视图：code）'), b);
});

test('范围根跟会话：ctx.scopeRootOf 存在时优先于 getScopeRoot（守则首行与环境块同源）', async () => {
    const mod = createAISystemContext(makeCtx({
        settings: {aiInjectRoot: true, aiInjectActiveFile: true, aiInjectOpenFiles: true},
        ctx: {
            getScopeRoot: () => 'D:/window',
            scopeRootOf: (session) => (session && session.workspace) || '',
            aiDisplayPath: displayPath,
            aiNormalizePath: (p) => String(p == null ? '' : p).replace(/\\/g, '/'),
            getWorkspaceContext: () => ({
                activeFile: {path: 'D:/sess/src/a.md', mode: 'code'},
                openFiles: ['D:/sess/src/a.md', 'D:/window/b.md'],
            }),
        },
    }));
    const {text, turnBlock} = await mod.assembleSystemContext({workspace: 'D:/sess', todos: []}, []);
    assert.ok(sectionOf(text, 'workspace_rules').includes('Scope root: D:/sess (tool paths are relative to this root)'), '守则首行应取会话根');
    assert.ok(turnBlock.includes('当前活动文件：src/a.md'));
    assert.ok(turnBlock.includes('已打开文件（本工作区 1 个）：'), '窗口根下的文件归到「其它工作区」');
    assert.ok(turnBlock.includes('其它工作区的已打开文件（1 个目录 / 1 个文件）'));
    // 无会话根的会话（scopeRootOf 返回空）→ **不再回落窗口根**：harness 下未绑定会话
    // 若回落到活动文件父目录，注入的范围根会指向别的仓库、与工具实际解析不一致
    // （独立审查 🟡）。空即是空，明确告诉模型「未打开工作区」。
    const fallback = await mod.assembleSystemContext({todos: []}, []);
    assert.ok(sectionOf(fallback.text, 'workspace_rules').includes('Scope root: (no workspace open)'),
        'scopeRootOf 存在时它是唯一权威，返回空不许回落窗口根 / 活动文件目录');
    assert.ok(!sectionOf(fallback.text, 'workspace_rules').includes('D:/window'),
        '未绑定会话不得把窗口根注入进来');
});

test('技能 / 环境变量在系统提示词，任务清单 / 提醒随环境块', async () => {
    const mod = createAISystemContext(makeCtx({
        settings: {aiInjectSkills: true, aiInjectEnvVars: true},
        ctx: {listEnvVarsForAI: async () => [{name: 'OFF_VAR', description: '关闭', enabled: false}]},
    }));
    const session = {todos: [{content: '写测试', status: 'in_progress'}, {content: '跑测试', status: 'pending'}], reminders: [{id: 'r1', title: '别忘发版', detail: ''}]};
    const {text, meta, turnBlock} = await mod.assembleSystemContext(session, []);
    const skills = sectionOf(text, 'skills');
    assert.ok(skills.includes('- demo-skill：演示技能'));
    assert.deepEqual(meta.skills.names, ['demo-skill']);
    assert.equal(sectionOf(text, 'env_vars'), null, '禁用变量不应注入');
    // 清单与提醒随环境块注入，系统提示词里没有
    const todos = sectionOf(turnBlock, 'task_todos');
    assert.ok(todos.includes('共 2 项') && todos.includes('1 项进行中（写测试）') && todos.includes('1 项待处理'));
    // 带完整清单条目（状态 + JSON 引号内容）：模型不必回翻最初那次 todo_write 才知道哪条该标 completed
    assert.ok(todos.includes('1. [in_progress] "写测试"') && todos.includes('2. [pending] "跑测试"'));
    const reminders = sectionOf(turnBlock, 'task_reminders');
    assert.ok(reminders.includes('- [r1] 别忘发版'));
    assert.equal(sectionOf(text, 'task_todos'), null);
    assert.equal(sectionOf(text, 'task_reminders'), null);
});

test('附件块：随环境块注入（skill_manual / file_reference / selection_reference / attachment 四种格式）', async () => {
    const mod = createAISystemContext(makeCtx());
    const {text, meta, turnBlock} = await mod.assembleSystemContext({todos: []}, [
        {kind: 'skill', label: 'app-operations', content: '动作表'},
        {kind: 'reference', label: 'a.txt', path: '/w/a.txt'},
        {kind: 'selection_reference', label: 'a.txt', path: '/w/a.txt', start: {line: 2, column: 3}, end: {line: 4, column: 6}},
        {kind: 'file', label: 'data.csv', path: '/w/data.csv', content: 'x,y'},
    ]);
    assert.equal(sectionOf(text, 'attachments'), null, '附件不再进系统提示词');
    const block = sectionOf(turnBlock, 'attachments');
    assert.ok(block.includes('<skill_manual name="app-operations">\n动作表\n</skill_manual>'));
    assert.ok(block.includes('<file_reference name="a.txt" path="/w/a.txt" />'));
    assert.ok(block.includes('startLine="2" startColumn="3" endLine="4" endColumn="6"'));
    assert.ok(block.includes('<attachment name="data.csv" path="/w/data.csv">\nx,y\n</attachment>'));
    assert.equal(meta.attachments.count, 4);
    assert.equal(meta.attachments.chars, 6); // 动作表(3) + x,y(3)，其余附件无正文
});

test('read_reference 只按实际下发的工具表注入对象读取和会话分工提示', async () => {
    const rules = async (names: string[]) => {
        const mod = createAISystemContext(makeCtx({ctx: {toolsForScope: () => names.map(name => ({name}))}}));
        const content = await mod.assembleSystemContext({todos: [], workspace: 'D:/fixture'}, []);
        return sectionOf(content.text, 'workspace_rules');
    };
    const text = await rules(['read_reference', 'session_read']);
    assert.match(text, /object ref=.*read_reference.*approval.*session_read/);
    assert.doesNotMatch(await rules(['session_read']), /read_reference/);
    assert.doesNotMatch(await rules(['read_reference']), /session_read/);
});

test('workspace_rules 按档位给守则，计划模式附加只读约束', async () => {
    const mod = createAISystemContext(makeCtx());
    const read = await mod.assembleSystemContext({todos: []}, []);
    assert.ok(read.text.includes('Read-only access: you may list directories, read files, search text'), 'read 档守则缺失');
    const mod2 = createAISystemContext(makeCtx({ctx: {currentScopeOf: () => 'full'}}));
    const full = await mod2.assembleSystemContext({todos: []}, []);
    assert.ok(full.text.includes('Full access: you may read and modify files inside and outside the workspace'));
    const mod3 = createAISystemContext(makeCtx({ctx: {currentScopeOf: () => 'edit'}}));
    const plan = await mod3.assembleSystemContext({todos: [], planMode: true}, []);
    assert.ok(plan.text.includes('(currently in plan mode: read-only exploration, see <plan_mode>)'));
    // P1-1：计划模式规则单一来源——workspace_rules 只留指路句，流程细节只在 <plan_mode>
    assert.ok(plan.text.includes('- Plan mode: read-only exploration plus a written plan; see <plan_mode> for the process and submission rules.'));
    assert.ok(!sectionOf(plan.text, 'workspace_rules').includes('submit_plan'), 'workspace_rules 只留指路句，不重复计划流程');
    // P0-1：范围外路径与工具描述同口径（可授权，不是一律禁止）
    assert.ok(plan.text.includes('Paths outside it need authorization: reads are direct for named paths'), 'workspace_rules 应说明范围外路径可授权');
    // 写工作区外放行：写侧口径与读侧分开（一律弹卡，记住的文件免再问）
    assert.ok(plan.text.includes('Writes outside the workspace always show an approval card first in every non-full tier'), 'workspace_rules 应说明写侧一律弹卡');
    // delete_path 上线：引导模型用删除工具替代 shell 删除（全档生效）
    assert.ok(plan.text.includes('- Prefer delete_path for deleting files or directories'), 'workspace_rules 应引导删除走 delete_path');
});

test('P2-4：稳定区 digest 覆盖 toolCatalogText，MCP/插件名单变化不让 warm cache 命中旧目录', async () => {
    let catalog = '<tool_catalog>mcp__a</tool_catalog>';
    const logs = [];
    const mod = createAISystemContext(makeCtx({ctx: {
        toolCatalogText: () => catalog,
        logFrontend: (line) => logs.push(String(line)),
    }}));
    const session = {id: 's-cache', todos: []};
    const first = await mod.assembleSystemContext(session, []);
    assert.match(first.text, /mcp__a/);
    catalog = '<tool_catalog>mcp__b</tool_catalog>';
    const second = await mod.assembleSystemContext(session, []);
    assert.match(second.text, /mcp__b/);
    // 旧缺陷：digest 不覆盖目录 → 命中旧缓存、文本却不同，走「digest 命中但文本不一致」兜底。
    // 修复后 digest 随目录变化，不应再出现该兜底日志。
    assert.equal(logs.some((line) => line.includes('digest 命中但稳定区文本不一致')), false,
        '目录变化应让 digest 失效，而不是命中后走文本不一致兜底');
    const third = await mod.assembleSystemContext(session, []);
    assert.equal(third.meta.stable.cached, true, '目录未变时应复用缓存');
});

test('planModeBlock 输出计划约定块', () => {
    const mod = createAISystemContext(makeCtx());
    const block = mod.planModeBlock();
    assert.ok(block.startsWith('<plan_mode>') && block.endsWith('</plan_mode>'));
    assert.ok(block.includes('the user must click 「执行计划」 to approve'));
    // 修订语义：补充意见 = 基于原计划修订，不另起炉灶（继续规划场景的模型行为护栏）
    assert.ok(block.includes('revise the current plan'));
    // 纯净文档语义：计划走 submit_plan 参数（正文不承载计划），对话性内容禁入
    assert.ok(block.includes('submit_plan'));
    assert.ok(block.includes('closing questions'));
    // 澄清语义：意图/方案有歧义时先用 ask_user，疑问不写进计划、也不用普通文本提问
    assert.ok(block.includes('clarify with ask_user'));
    assert.ok(block.includes('check the user\'s intent'));
    // 提交 ≠ 批准：submit_plan 成功不等于用户批准（实测模型会自称「用户已批准」并开始执行）
    assert.ok(block.includes('Submitting is not approval'));
    // 可视化围栏提示：计划文档预览会把围栏渲染成卡片（默认允许）
    assert.ok(block.includes('render as cards in the plan document preview'));
    assert.ok(block.includes('```svg'));
    // 来源会话禁用配图：换成禁止句，不提示可画
    const off = planModeBlock({visualOff: true});
    assert.ok(off.includes('inline visuals disabled'));
    assert.ok(!off.includes('render as cards in the plan document preview'));
});

test('worktree 块：会话持活跃 worktree 时注入，ctx 未提供或无 worktree 时不注入', async () => {
    const wt = {name: 'demo-ab12', branch: 'cadt/wt/demo-ab12', path: 'D:/repo/.cadt/worktree/demo-ab12', baseSha: 'abc', createdAt: 1};
    // ctx 提供 worktreeBlock（ai-panel 注入 worktreeMod.blockFor）→ 注入且 meta 带名
    const withMod = createAISystemContext(makeCtx({
        ctx: {worktreeBlock: async (session) => (session && session.worktree ? '<worktree>WT-BLOCK ' + session.worktree.name + '</worktree>' : '')},
    }));
    const {text, meta} = await withMod.assembleSystemContext({todos: [], worktree: wt}, []);
    assert.ok(text.includes('<worktree>WT-BLOCK demo-ab12</worktree>'));
    assert.equal(meta.worktree.name, 'demo-ab12');
    // 会话没有 worktree → 块函数返回空串 → 不注入
    const none = await withMod.assembleSystemContext({todos: []}, []);
    assert.ok(!none.text.includes('<worktree>'));
    assert.equal(none.meta.worktree, undefined);
    // ctx 没有该 getter（旧宿主）→ 直接跳过不报错
    const legacy = createAISystemContext(makeCtx());
    const plain = await legacy.assembleSystemContext({todos: [], worktree: wt}, []);
    assert.ok(!plain.text.includes('<worktree>'));
    // 块函数抛错只进 meta.errors，不阻断组装
    const broken = createAISystemContext(makeCtx({
        ctx: {worktreeBlock: async () => { throw new Error('boom'); }},
    }));
    const res = await broken.assembleSystemContext({todos: [], worktree: wt}, []);
    assert.ok(res.meta.errors.some((line) => line.includes('worktree 块：boom')));
});

test('技能索引预算：分别限长，禁用、隐藏和同名用户技能不得抢占核心位置', () => {
    const skills = Array.from({length: 240}, (_, i) => ({
        name: 'long-' + i, builtin: i % 2 === 0, description: '一\n二'.repeat(100),
    }));
    const index = buildSkillsIndexEntries([...skills,
        {name: 'app-operations', builtin: true, disabled: true},
        {name: 'inline-visual', builtin: false},
        {name: 'hidden', hidden: true},
    ], 100);
    assert.equal(index.lines.length + index.overflow, 241);
    assert.ok(index.overflow > 100);
    assert.ok(index.lines.join('\n').length < 4200);
    assert.ok(index.lines.every(line => !/[\r\n]|app-operations|hidden/.test(line)));
    assert.match(index.lines[0], /^- long-0/);
});

test('技能索引预算：内置独立计数、用户技能截取上限并报溢出、hidden 过滤', async () => {
    const skills = [
        {name: 'b2', description: '内置 B', source: 'builtin', builtin: true},
        {name: 'u1', description: '用户 1', source: 'workspace', builtin: false},
        {name: 'u2', description: '用户 2', source: 'workspace', builtin: false},
        {name: 'u3', description: '用户 3', source: 'workspace', builtin: false, hidden: true},
        {name: 'u4', description: '用户 4', source: 'workspace', builtin: false},
    ];
    const mod = createAISystemContext(makeCtx({
        settings: {aiInjectSkills: true},
        config: {skillIndexMaxUser: 2},
        ctx: {listSkills: async () => skills},
    }));
    const {text, meta} = await mod.assembleSystemContext({todos: []}, []);
    const skillsBlock = sectionOf(text, 'skills');
    assert.ok(skillsBlock.includes('- b2：内置 B'), '内置技能不占用外部名额');
    // skillSourceLabel 已改 import（原经 deps 注入的桩返回原始 source），现在返回中文标签
    assert.ok(skillsBlock.includes('- u1：用户 1（工作区）'));
    assert.ok(!skillsBlock.includes('u3'), 'hidden 技能不应出现在索引');
    assert.ok(!skillsBlock.includes('u4'), '超出上限的用户技能不应出现在索引');
    assert.ok(skillsBlock.includes('另有 1 个技能未列出：用 skill_list 查看全部'));
    assert.deepEqual(meta.skills.names, ['b2', 'u1', 'u2']);
    assert.equal(meta.skills.overflow, 1);
});

test('技能索引：上限 clamp 1–100，非法值回落 100；内置不占预算', () => {
    const many = [];
    for (let i = 0; i < 105; i += 1) many.push({name: 'u' + i, description: 'd' + i, source: 'workspace', builtin: false});
    assert.equal(buildSkillsIndexEntries(many, 999).overflow, 5);
    assert.equal(buildSkillsIndexEntries(many, 0).listed.length, 100);
    assert.equal(buildSkillsIndexEntries(many, undefined).listed.length, 100);
    assert.equal(buildSkillsIndexEntries(many, 1).listed.length, 1);
    const withBuiltins = many.map((skill, index) => ({...skill, builtin: index % 2 === 0}));
    const res = buildSkillsIndexEntries(withBuiltins, 1);
    // 内置全量保留（53 个），用户技能只取 1 个
    assert.equal(res.listed.filter((skill) => skill.builtin).length, 53);
    assert.equal(res.listed.filter((skill) => !skill.builtin).length, 1);
});

test('技能描述截断：≤120 原样，超长头 70 + 尾 50，空白折叠', () => {
    assert.equal(truncateSkillDescription('短描述'), '短描述');
    assert.equal(truncateSkillDescription('  a\n b  '), 'a b');
    const head = 'H'.repeat(80);
    const tail = '当用户需要时使用。'.repeat(10); // 90 字
    const cut = truncateSkillDescription(head + tail);
    assert.equal(cut, head.slice(0, 70) + '…' + tail.slice(-50));
    assert.equal(cut.length, 121);
    assert.equal(truncateSkillDescription(null), '');
});

test('记忆占位：MEMORY.md 读不到或为空时注入引导块并标记 placeholder', async () => {
    const missing = createAISystemContext(makeCtx({
        settings: {aiInjectMemory: true},
        ctx: {readTextFile: async () => { throw new Error('not found'); }},
    }));
    const a = await missing.assembleSystemContext({todos: []}, []);
    const memA = sectionOf(a.text, 'memory');
    assert.ok(memA && memA.startsWith('<memory mode="workspace" path="/mem">'));
    assert.ok(memA.includes('（记忆区暂为空）') && memA.includes('MEMORY.md 作为索引'));
    assert.equal(a.meta.memory.placeholder, true);
    assert.equal(a.meta.memory.loaded, true);
    assert.ok(!a.meta.memory.error, '文件不存在不算错误');
    const empty = createAISystemContext(makeCtx({
        settings: {aiInjectMemory: true},
        ctx: {readTextFile: async () => ({text: '   \n'})},
    }));
    const b = await empty.assembleSystemContext({todos: []}, []);
    assert.equal(b.meta.memory.placeholder, true);
    // 有内容：注入原文，不标 placeholder
    const withFile = createAISystemContext(makeCtx({settings: {aiInjectMemory: true}}));
    const c = await withFile.assembleSystemContext({todos: []}, []);
    assert.ok(sectionOf(c.text, 'memory').includes('FILE-CONTENT'));
    assert.ok(!c.meta.memory.placeholder);
});

test('范围根只在 workspace_rules 注入一次；aiInjectRoot 关闭时不再出现', async () => {
    const on = createAISystemContext(makeCtx({
        settings: {aiInjectRoot: true, aiInjectActiveFile: true},
        ctx: {
            getScopeRoot: () => '/w',
            getWorkspaceContext: () => ({activeFile: {path: '/w/a.md', mode: 'code'}, openFiles: []}),
        },
    }));
    const t1 = await on.assembleSystemContext({todos: []}, []);
    const rules = sectionOf(t1.text, 'workspace_rules');
    assert.ok(rules.includes('Scope root: /w (tool paths are relative to this root)'), 'rules 应含范围根（唯一出处）');
    assert.ok(!t1.turnBlock.includes('Scope root:'), '环境块不应重复范围根');
    const off = createAISystemContext(makeCtx({
        settings: {aiInjectRoot: false},
        ctx: {getScopeRoot: () => '/w'},
    }));
    const t2 = await off.assembleSystemContext({todos: []}, []);
    assert.ok(!t2.text.includes('范围根：/w（工具路径相对此根）'));
});

test('无工作区 / 无清单 / 无提醒 / 无附件：环境块只剩时间快照（不再有全空形态）', async () => {
    const mod = createAISystemContext(makeCtx({settings: {aiInjectTimeContext: true}}));
    const {turnBlock, meta} = await mod.assembleSystemContext({todos: []}, []);
    const time = sectionOf(turnBlock, 'time_context');
    assert.ok(time, '时间快照开启时注入（空会话首轮它是唯一子块）');
    for (const tag of ['workspace_context', 'task_todos', 'task_reminders', 'attachments', 'plan_status']) {
        assert.equal(sectionOf(turnBlock, tag), null, tag + ' 不该注入：' + tag);
    }
    assert.ok(!turnBlock.includes('距上一条'), '首条消息（无历史）没有间隔行');
    assert.equal(meta.workspace.loaded, false);
    assert.equal(meta.attachments.count, 0);
});

// ---- <time_context>：起轮时间快照（dsh 同款） ----
// 模型对「现在」一无所知：日期 / 时区 / 距上一条消息的间隔全部注入；历史旧快照不做
// 请求侧折叠（实时搜身的账：折叠点在上一轮起轮处会击穿前缀缓存），靠「取代」语义兜底。
test('time_context：绝对时刻可解析、带取代语义，间隔行按上一条真实消息算', () => {
    const mod = createAISystemContext(makeCtx({settings: {aiInjectTimeContext: true}}));
    const now = Date.now();
    const session = {todos: [], messages: [
        {role: 'user', ts: now - 3500e3},
        {role: 'assistant', ts: now - 3500e3 + 60e3},
        {kind: 'model-switch', ts: now - 1000}, // 可视注记：不进模型上下文，不能当间隔锚点
    ]};
    const time = sectionOf(mod.turnContextBundle(session, []).text, 'time_context');
    assert.ok(time, '应注入 <time_context>');
    assert.ok(time.includes('取代'), '首行必须有取代语义，历史旧快照才不误导');
    assert.match(time, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}/, '采样时刻必须是含时区偏移的 ISO');
    assert.ok(time.includes('距上一条模型可见消息'), '有历史时应注入间隔行：' + time);
    assert.ok(time.includes('57 分'), '间隔按上一条真实消息（约 57 分钟前）算，不是注记的 1 秒：' + time);
    assert.ok(!time.includes('1 秒'), '注记（model-switch）不得被当成间隔锚点');
});

test('time_context：历史全是可视注记 / 无 ts 时不出间隔行，不报错', () => {
    const mod = createAISystemContext(makeCtx({settings: {aiInjectTimeContext: true}}));
    const onlyNotes = mod.turnContextBundle({todos: [], messages: [{kind: 'slim-note', ts: Date.now() - 500}]}, []).text;
    assert.ok(sectionOf(onlyNotes, 'time_context'));
    assert.ok(!onlyNotes.includes('距上一条'), '没有真实锚点就不出间隔行');
    const noTs = mod.turnContextBundle({todos: [], messages: [{role: 'user'}]}, []).text;
    assert.ok(sectionOf(noTs, 'time_context'));
    assert.ok(!noTs.includes('距上一条'));
    const legacy = mod.turnContextBundle({todos: []}, []).text; // 旧宿主：session 没有 messages 字段
    assert.ok(sectionOf(legacy, 'time_context'));
});

// 时间快照开关（aiInjectTimeContext）：此前无条件注入、设置页也没有开关（用户反馈漏项）。
// 关闭时整块消失且 meta 不留痕；旧配置无此键（undefined）按开处理，与其它注入开关同口径。
test('time_context 开关：关闭时不注入且 meta 无痕，缺键按开', () => {
    const off = createAISystemContext(makeCtx({settings: {aiInjectTimeContext: false}}));
    const offTurn = off.turnContextBundle({todos: []}, []);
    assert.equal(sectionOf(offTurn.text, 'time_context'), null, '关闭时不应注入时间快照');
    assert.equal(offTurn.meta.time, undefined, '关闭时 meta.time 不应留痕');

    const on = createAISystemContext(makeCtx({settings: {aiInjectTimeContext: true}}));
    assert.ok(sectionOf(on.turnContextBundle({todos: []}, []).text, 'time_context'), '显式开时应注入');

    // 旧配置没有这个键：makeCtx 默认已置 false，这里显式删掉模拟存量 localStorage
    const legacyCtx = makeCtx({settings: {aiInjectTimeContext: true}});
    delete legacyCtx.settings.aiInjectTimeContext;
    const legacy = createAISystemContext(legacyCtx);
    assert.ok(sectionOf(legacy.turnContextBundle({todos: []}, []).text, 'time_context'), '缺键（旧配置）应按开注入');
});

// 设置页注入预览：与真实起轮共用 turnContextBundle，只抽工作区 + 时间两块原文。
// 关键契约：开关口径与真实注入一致（关活动文件 → 预览里也没有活动文件行）、
// 范围根行随 aiInjectRoot 开关、任务清单等不在本卡范围的块不进预览。
test('workspaceContextPreview：只含范围根 + 工作区块 + 时间块，开关与真实注入同口径', () => {
    const baseCtx = {
        getWorkspaceContext: () => ({
            activeFile: {path: '/w/a.md', mode: 'code', cursor: {line: 3, column: 5}},
            openFiles: ['/w/a.md', '/w/b.md'],
        }),
        getScopeRoot: () => '/w',
        aiDisplayRootLabel: (root) => root,
    };
    const on = createAISystemContext(makeCtx({
        settings: {aiInjectRoot: true, aiInjectActiveFile: true, aiInjectCaret: true, aiInjectOpenFiles: true, aiInjectTimeContext: true},
        ctx: baseCtx,
    }));
    const session = {todos: [{content: '进行中项', status: 'in_progress'}], messages: [{role: 'user', ts: Date.now() - 60000}]};
    const preview = on.workspaceContextPreview(session).text;
    assert.ok(preview.startsWith('范围根：/w'), '首行应是范围根（稳定区唯一出处，预览补一行说明）：' + preview);
    assert.ok(sectionOf(preview, 'workspace_context'), '应含工作区块');
    assert.ok(preview.includes('当前活动文件：/w/a.md'), '活动文件行应与真实注入一致');
    assert.ok(sectionOf(preview, 'time_context'), '时间开关开时应含时间块');
    assert.ok(!preview.includes('task_todos'), '任务清单不在本卡开关范围内，不应进预览');
    assert.ok(!preview.includes('<system-reminder>'), '预览不带起轮包装');

    const off = createAISystemContext(makeCtx({
        settings: {aiInjectRoot: false, aiInjectActiveFile: false, aiInjectTimeContext: false},
        ctx: baseCtx,
    }));
    const offPreview = off.workspaceContextPreview(session).text;
    assert.ok(!offPreview.includes('范围根：'), '范围根开关关时预览不显示范围根行');
    assert.ok(!offPreview.includes('当前活动文件'), '活动文件开关关时预览不应出现活动文件行');
    assert.equal(sectionOf(offPreview, 'time_context'), null, '时间开关关时预览不应含时间块');
    assert.equal(on.workspaceContextPreview(session).sample, false, '真实预览不带示例标记');
});

// 设置窗示例模式（2026-12-20）：独立设置窗没有会话、窗口也不绑定工作区，真实预览必然只剩
// 「（未打开工作区）」+ 时间块。sample=true 时换输入不换渲染：根 / 活动文件 / 已打开文件 /
// AGENTS.md / 记忆 / 技能 / 环境变量全部走固定示例，且**一律不读盘**（示例根不存在也不报错）。
test('示例模式：设置窗预览用示例输入渲染，不读盘，并带 sample 标记', async () => {
    const reads: string[] = [];
    const mod = createAISystemContext(makeCtx({
        settings: {
            aiInjectRoot: true, aiInjectActiveFile: true, aiInjectCaret: true, aiInjectViewport: true,
            aiInjectOpenFiles: true, aiInjectTimeContext: true, aiInjectAgentsMd: true,
            aiInjectMemory: true, aiInjectSkills: true, aiInjectEnvVars: true,
        },
        ctx: {
            // 设置窗的真实状态：没有会话根、没有活动文件、没有已打开文件
            getScopeRoot: () => '',
            getWorkspaceContext: () => ({activeFile: null, openFiles: []}),
            readTextFile: async (path: string) => { reads.push(path); return {text: 'REAL-FILE'}; },
            aiProjectRoot: () => '',
            resolveMemoryDir: async () => ({dir: '', mode: 'none', project: ''}),
            listSkills: async () => { reads.push('skills'); return []; },
            listEnvVarsForAI: async () => { reads.push('env'); return []; },
            // 与真实 aiDisplayPath 同口径：根下给相对路径，根外只留文件名
            aiDisplayPath: (path: string, root: string) => {
                const base = String(root || '').replace(/\/+$/, '');
                return base && String(path).startsWith(base + '/') ? String(path).slice(base.length + 1) : String(path).split('/').pop();
            },
        },
    }));
    const session = {id: '', title: '', messages: []};
    const preview = mod.workspaceContextPreview(session, false, true);
    assert.equal(preview.sample, true, '示例模式必须带 sample 标记');
    assert.ok(preview.text.startsWith('范围根：示例工作区（工具路径相对此根）'), '示例根标签：' + preview.text);
    assert.ok(!preview.text.includes('（未打开工作区）'), '示例模式不应出现「未打开工作区」');
    const workspace = sectionOf(preview.text, 'workspace_context');
    assert.ok(workspace, '示例模式必须有工作区块（真实预览在这里会整块消失）');
    assert.ok(workspace.includes('当前活动文件：src/app.ts'), '示例活动文件：' + workspace);
    assert.ok(workspace.includes('光标：第 42 行，第 8 列'), '示例光标');
    assert.ok(workspace.includes('可见范围：第 30–68 行'), '示例可见范围');
    assert.ok(workspace.includes('已打开文件（3 个）'), '示例已打开文件');
    assert.ok(sectionOf(preview.text, 'time_context'), '时间块用真实当前时间，照常注入');

    const full = await mod.injectionPreview(session, false, true);
    assert.equal(full.workspaceSample, true, '三张卡预览同样带示例标记');
    assert.deepEqual(reads, [], '示例模式一律不读盘、不查运行时：' + reads.join(','));
    const agentsBlock = full.project.find((b: any) => b.tag === 'agents_md');
    assert.ok(agentsBlock && agentsBlock.text.includes('<agents_md'), '示例模式直接展开 AGENTS.md 正文：' + (agentsBlock && agentsBlock.text));
    assert.ok(!agentsBlock.agents, '示例模式不带文件链接（示例路径不可打开）');
    assert.ok(agentsBlock.text.includes('# 项目约定（示例）'), '示例 AGENTS.md 正文：' + agentsBlock.text);
    assert.ok(full.project.some((b: any) => b.tag === 'memory'), '示例记忆块');
    assert.ok(full.project.some((b: any) => b.tag === 'skills'), '示例技能块');
    assert.ok(full.env.some((b: any) => b.tag === 'env_vars' && b.text.includes('DEMO_TOKEN')), '示例环境变量块');

    // 开关口径照旧生效：关掉活动文件与范围根，示例里同样不出现
    const offMod = createAISystemContext(makeCtx({
        settings: {aiInjectRoot: false, aiInjectActiveFile: false},
    }));
    const offPreview = offMod.workspaceContextPreview(session, false, true);
    assert.ok(!offPreview.text.includes('范围根：'), '示例模式下范围根开关同样生效');
    assert.ok(!offPreview.text.includes('当前活动文件'), '示例模式下活动文件开关同样生效');

    // 示例模式下卡片开关全关时对应预览组为空（设置页据此连「示例」徽标一起隐藏）
    const closedMod = createAISystemContext(makeCtx({
        settings: {
            aiInjectAgentsMd: false, aiInjectMemory: false, aiInjectSkills: false, aiInjectPreferences: false,
            aiInjectPersona: false, aiInjectEnvVars: false,
        },
    }));
    const closedFull = await closedMod.injectionPreview(session, false, true);
    assert.deepEqual(closedFull.project, [], '示例模式项目与记忆开关全关时 project 为空');
    assert.deepEqual(closedFull.persona, [], '示例模式个性化开关关时 persona 为空');
    assert.deepEqual(closedFull.env, [], '示例模式环境变量开关关时 env 为空');
});

// 三张注入卡预览（项目与记忆 / 个性化 / 环境变量）：复用真实 assembleSystemContext 按组抽取。
// 关键契约：AGENTS.md 只回占位（路径 + 字符数），全文绝不进预览；其余块是真实注入原文；
// 开关关时对应组为空。
test('injectionPreview：AGENTS.md 只回占位，其余三组为真实注入原文，关时为空', async () => {
    const readTextFile = async (path) => {
        if (path.endsWith('AGENTS.md')) return {text: 'AGENTS全文不应出现在预览里'};
        if (path.endsWith('MEMORY.md')) return {text: '# 记忆索引\n- 事实一'};
        return {text: 'FILE-CONTENT'};
    };
    const on = createAISystemContext(makeCtx({
        settings: {
            aiInjectRoot: true,
            aiInjectAgentsMd: true, aiInjectMemory: true, aiInjectSkills: true,
            aiInjectPreferences: true, aiInjectPersona: true, aiInjectEnvVars: true,
        },
        config: {preferences: [{text: '偏好一'}]},
        ctx: {
            aiProjectRoot: () => '/repo',
            getScopeRoot: () => '/repo',
            readTextFile,
        },
    }));
    const preview = await on.injectionPreview({todos: []});
    assert.ok(preview.workspace.startsWith('范围根：/repo'), '工作区组应与 workspaceContextPreview 同口径：' + preview.workspace);

    const agentsBlock = preview.project.find((b) => b.tag === 'agents_md');
    assert.ok(agentsBlock, '应有 AGENTS.md 占位块');
    assert.ok(!agentsBlock.text.includes('AGENTS全文不应出现在预览里'), 'AGENTS.md 全文绝不能进预览框');
    assert.equal(agentsBlock.agents.length, 1);
    assert.equal(agentsBlock.agents[0].path, '/repo/AGENTS.md');
    assert.equal(agentsBlock.agents[0].chars, 'AGENTS全文不应出现在预览里'.length);

    const memoryBlock = preview.project.find((b) => b.tag === 'memory');
    assert.ok(memoryBlock && memoryBlock.text.includes('# 记忆索引'), 'MEMORY.md 索引应为真实注入原文');
    const skillsBlock = preview.project.find((b) => b.tag === 'skills');
    assert.ok(skillsBlock && skillsBlock.text.includes('demo-skill'), '技能索引应为真实注入原文');
    const prefsBlock = preview.project.find((b) => b.tag === 'user_preferences');
    assert.ok(prefsBlock && prefsBlock.text.includes('偏好一'), '用户偏好应为真实注入原文');

    assert.ok(preview.persona.some((b) => b.tag === 'identity'), '个性化组应含 identity 段');
    assert.ok(preview.env.some((b) => b.tag === 'env_vars' && b.text.includes('DEMO_VAR')), '环境变量组应含变量名列表');

    const off = createAISystemContext(makeCtx({
        ctx: {aiProjectRoot: () => '/repo', readTextFile},
    }));
    const offPreview = await off.injectionPreview({todos: []});
    assert.deepEqual(offPreview.project, [], '项目与记忆开关全关时项目组应为空');
    assert.deepEqual(offPreview.persona, [], '个性化开关关时个性化组应为空');
    assert.deepEqual(offPreview.env, [], '环境变量开关关时环境组应为空');
});

test('turnContextBundle 可直接调用（起轮路径，同步产出 turnBlock）', () => {
    const mod = createAISystemContext(makeCtx({
        settings: {aiInjectActiveFile: true},
        ctx: {
            getWorkspaceContext: () => ({activeFile: {path: '/w/a.md', mode: 'code'}, openFiles: []}),
            getScopeRoot: () => '/w',
        },
    }));
    const turn = mod.turnContextBundle({todos: []}, []);
    assert.ok(turn.text.startsWith('<system-reminder>\n<workspace_context>'));
    assert.ok(turn.text.endsWith('</system-reminder>'));
    assert.equal(turn.meta.workspace.loaded, true);
});

// ---- <plan_status>：审批卡真实状态随轮注入（继续规划讨论轮防幻觉） ----
// 关联 bug：卡片被「继续规划」收起后模型宣称「点「执行计划」我就动手」——它只看得到
// 历史里「提交过计划」，不知道卡此刻在不在。判定经 ctx.planApprovalCardVisible 注入。
const pendingPlanSession = (over = {}) => ({
    planMode: true,
    activePlan: {status: 'pending', markdown: '# 计划', ts: 1},
    todos: [],
    ...over,
});

test('continuous_goal 只注入当前运行的活跃目标，提示完成工具与独立提交', () => {
    const mod = createAISystemContext(makeCtx());
    const goal = {id: 'goal-7', title: '修正解析', criteria: ['样例通过', '文档已补充'], status: 'active'};
    const active = mod.turnContextBundle({todos: [], continuousGoal: goal, _continuousGoalRun: 'goal-7'}, []).text;
    const block = sectionOf(active, 'continuous_goal');
    assert.ok(block);
    assert.ok(block.includes('goal-7') && block.includes('submit_goal_completion'));
    assert.ok(block.includes('文档已补充'));
    for (const session of [
        {todos: [], continuousGoal: goal},
        {todos: [], continuousGoal: {...goal, status: 'paused'}, _continuousGoalRun: 'goal-7'},
        {todos: [], continuousGoal: {...goal, status: 'completed', summary: '完成', verification: [{criterion: '样例通过', evidence: 'ok'}, {criterion: '文档已补充', evidence: 'yes'}]}, _continuousGoalRun: 'goal-7'},
    ]) {
        assert.equal(sectionOf(mod.turnContextBundle(session, []).text, 'continuous_goal'), null);
    }
});

test('plan_status：卡在输入框上方（待批准）→ 注入等批准状态', () => {
    const mod = createAISystemContext(makeCtx({
        ctx: {planApprovalCardVisible: () => true},
    }));
    const turn = mod.turnContextBundle(pendingPlanSession(), []);
    const block = sectionOf(turn.text, 'plan_status');
    assert.ok(block, '计划待批准时应注入 <plan_status>');
    assert.ok(block.includes('审批卡当前显示在输入框上方'), block);
    assert.ok(block.includes('修订要求'), block);
    assert.deepEqual(turn.meta.planStatus, {visible: true});
});

test('plan_status：卡片已随「继续规划」收起 → 明确告知没有可点的「执行计划」按钮', () => {
    const mod = createAISystemContext(makeCtx({
        ctx: {planApprovalCardVisible: () => false},
    }));
    const turn = mod.turnContextBundle(pendingPlanSession(), []);
    const block = sectionOf(turn.text, 'plan_status');
    assert.ok(block, '卡片已收起时更该注入真实状态');
    assert.ok(block.includes('已随用户点「继续规划」收起'), block);
    assert.ok(block.includes('没有可点的「执行计划」按钮'), block);
    assert.ok(block.includes('重新提交完整修订版'), block);
    assert.deepEqual(turn.meta.planStatus, {visible: false});
});

test('plan_status：非计划模式 / 无计划 / 已批准 → 不注入', () => {
    const mod = createAISystemContext(makeCtx({
        ctx: {planApprovalCardVisible: () => true},
    }));
    for (const session of [
        {planMode: false, activePlan: {status: 'pending', markdown: '# 计划'}, todos: []},
        {planMode: true, activePlan: null, todos: []},
        {planMode: true, activePlan: {status: 'approved', markdown: '# 计划'}, todos: []},
    ]) {
        const turn = mod.turnContextBundle(session, []);
        assert.equal(sectionOf(turn.text, 'plan_status'), null, JSON.stringify(session.activePlan));
        assert.equal(turn.meta.planStatus, undefined);
    }
});

test('plan_status：ctx 未提供判定（旧 mock / 缺绑定）→ 整块跳过，不注入空壳', () => {
    const mod = createAISystemContext(makeCtx());
    const turn = mod.turnContextBundle(pendingPlanSession(), []);
    assert.equal(sectionOf(turn.text, 'plan_status'), null);
});

test('auto 档审批语义收敛进 scopeText：防拆单句保留，重复段已删', async () => {
    const mod = createAISystemContext(makeCtx({ctx: {currentScopeOf: () => 'auto'}}));
    const {text} = await mod.assembleSystemContext({todos: []}, []);
    assert.ok(text.includes('Do not split a dangerous operation into innocuous commands to dodge approval'));
    assert.equal((text.match(/Auto-approve: /g) || []).length, 1, 'workspace_rules 里不应再有第二份完整审批表述');
});

test('workspace_rules：memory 守则与涉密引导在，env/spawn 重复行已删', async () => {
    const mod = createAISystemContext(makeCtx({ctx: {currentScopeOf: () => 'edit'}}));
    const {text} = await mod.assembleSystemContext({todos: []}, []);
    const rules = sectionOf(text, 'workspace_rules');
    assert.ok(rules.includes('memory_write and update MEMORY.md'));
    assert.ok(rules.includes('For secrets (API keys, tokens, passwords)'));
    assert.ok(!rules.includes('env_list 只返回环境变量的名称与描述'));
    assert.ok(!rules.includes('spawn_agent 派出只读子代理'));
    assert.ok(!rules.includes('write_file 用于新建文件或整体覆盖'), '覆盖前必读语义已收敛到工具描述');
    assert.ok(rules.includes('Never modify version-control internals such as .git'), '.git 红线保留（写档守则）');
});

// 命令 shell 守则：模型习惯在默认 Git Bash 档里拼 powershell -Command，
// 双引号内的 $变量 会被 bash 先展开成空串。守则必须写清「怎么用」与「别怎么写」，
// 且只在提供 run_command 的档位出现（只读档没有该工具）。
test('workspace_rules：指定 shell 的守则（写档有、只读档无）', async () => {
    const writable = createAISystemContext(makeCtx({ctx: {currentScopeOf: () => 'auto'}}));
    const rules = sectionOf((await writable.assembleSystemContext({todos: []}, [])).text, 'workspace_rules');
    assert.ok(rules.includes('shell="pwsh"'), '缺少指定 shell 的守则（模型会继续拼 powershell -Command）');
    assert.ok(rules.includes('powershell -Command'), '守则要写出错误用法，否则模型不知道要避免什么');
    assert.ok(rules.includes('become empty strings'), '守则要给出症状，便于模型自查');

    const readOnly = createAISystemContext(makeCtx());
    const readRules = sectionOf((await readOnly.assembleSystemContext({todos: []}, [])).text, 'workspace_rules');
    assert.ok(!readRules.includes('shell="pwsh"'), '只读档不提供 run_command，不该注入这条');
});

test('env_vars 说明覆盖三种 shell 的引用写法', async () => {
    const mod = createAISystemContext(makeCtx({settings: {aiInjectEnvVars: true}}));
    const {text} = await mod.assembleSystemContext({todos: []}, []);
    assert.ok(text.includes('Bash 用 $名称'));
    assert.ok(text.includes('cmd 用 %名称%'));
    assert.ok(text.includes('PowerShell 用 $env:名称'), 'PowerShell 档已支持，说明不能漏');
});

// 计划模式块（R1 从工厂闭包提到模块级）：不读 ctx，只拼常量——回合执行器直接 import 它，
// 不再把「提示词域」当依赖传。内容一旦漂移，plan_mode 的执行约束就静默失效。
test('planModeBlock：模块级导出，且工厂返回的就是同一个函数（没有两份实现）', () => {
    const text = planModeBlock();
    assert.ok(text.startsWith('<plan_mode>'));
    assert.ok(text.endsWith('</plan_mode>'));
    assert.ok(text.includes('submit_plan'), '必须点名提交工具');
    assert.ok(text.includes('ask_user'), '必须说清澄清方式是 ask_user');
    assert.ok(text.includes('worktree_manage(action=create)'), '隔离开发场景句不能丢');
    assert.ok(text.includes('the user must click'), '必须说明提交不等于批准');
    assert.ok(text.includes('render as cards in the plan document preview'), '要提示计划正文可用可视化围栏');
    assert.ok(planModeBlock({visualOff: true}).includes('inline visuals disabled'), '禁用配图档要换成禁止句');
    const mod = createAISystemContext(makeCtx());
    assert.equal(mod.planModeBlock, planModeBlock, '工厂不得再留一份同名实现');
});
