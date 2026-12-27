// memory-bundle.test.ts —— 记忆 / 偏好 / 技能 / 会话检索工具族的行为测试。
//
// 现有覆盖只有源码切片，只能证明「代码还在」。本文件测行为，重点两条：
// ① **偏好写必须经宿主回调**（mutatePreferences），模块拿不到 config 对象本身——
// 这是它「不直接写宿主状态」的唯一保证。如果哪天有人图省事把 config 传进来直接改，
// 落盘链路（saveAIConfig + 重绘设置页）就会被绕过，而测试不会报。
// ② 各种**反例**：空内容 / 不存在的 id / 超上限 / 重复文本，都必须明确拒绝而不是静默吞。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createMemoryToolHandlers} from '../../../src/ai/tools/bundles/memory-bundle.ts';
import {VISUAL_RULES} from '../../../src/core/render/visual-spec.ts';

/** 造宿主：内存里的偏好数组 + 记录所有外部调用。 */
function makeDeps(over = {}) {
    const calls = {mutate: 0, saveFile: [], memoryWrite: [], flash: [], addMessage: [], worklog: []};
    let prefs = [];
    const deps = {
        backend: {
            ReadDir: async () => ({entries: []}),
            SaveFile: async (...args) => { calls.saveFile.push(args); },
            AIEnsureDir: async () => {},
            AIMemoryWrite: async (...args) => { calls.memoryWrite.push(args); },
            AIWorklogAppend: async (root, title, summary) => {
                calls.worklog.push({root, title, summary});
                return '2026-12-02';
            },
            AISessionSearchScoped: async () => ({results: []}),
            AISessionRead: async () => '',
        },
        // 契约：记忆存储侧（目录解析 + 受限读）
        fs: {
            memoryDirOf: async () => ({dir: '/mem', mode: '工作区'}),
            readText: async () => ({text: 'MEMO'}),
        },
        // 契约：会话与作用域
        session: {
            byId: () => null,
            scopeRoot: () => '/ws',
            projectRoot: () => '/ws',
            historyQuery: async () => 'history',
        },
        // 契约：技能链
        skills: {
            list: async () => [],
        },
        // 契约：偏好（写必须经 mutate —— 这是本模块唯一的落盘通道）
        prefs: {
            list: () => prefs,
            worklogEnabled: () => true,
            mutate: (mutator) => { calls.mutate += 1; return mutator(prefs); },
        },
        addMessage: (m, o) => { calls.addMessage.push({m, o}); },
        memoryNoRootText: '没有可用的记忆目录',
        ...over,
    };
    return {deps, calls, h: createMemoryToolHandlers(deps), setPrefs: (v) => { prefs = v; }};
}

// ---------- memory_* ----------

test('memory_list：目录读失败按「为空」处理，不把 IO 错误抛给模型', async () => {
    const {deps} = makeDeps({backend: {ReadDir: async () => { throw new Error('ENOENT'); }}});
    const text = await createMemoryToolHandlers(deps).memory_list({}, {session: {}});
    assert.match(text, /记忆目录为空/);
});

test('memory_list：只列 .md，子目录与其它扩展名滤掉', async () => {
    const {deps} = makeDeps({
        backend: {ReadDir: async () => ({entries: [
            {name: 'a.md', isDir: false}, {name: 'sub', isDir: true}, {name: 'b.txt', isDir: false},
        ]})},
    });
    const text = await createMemoryToolHandlers(deps).memory_list({}, {session: {}});
    assert.match(text, /- a\.md/);
    assert.doesNotMatch(text, /b\.txt/);
    assert.doesNotMatch(text, /sub/);
});

test('memory_list：没有记忆根时抛错并用宿主给的文案', async () => {
    const {deps} = makeDeps({fs: {memoryDirOf: async () => ({dir: '', mode: '工作区'}), readText: async () => ({text: ''})}});
    await assert.rejects(() => createMemoryToolHandlers(deps).memory_list({}, {}), /没有可用的记忆目录/);
});

test('memory_write：空内容抛错（不能落一个空文件覆盖原记忆）', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.memory_write({name: 'MEMORY.md', content: '   '}, {}), /内容为空/);
});

test('memory_write：优先走锁 + 原子写通道（AIMemoryWrite），首参是记忆目录', async () => {
    const {deps, calls} = makeDeps();
    await createMemoryToolHandlers(deps).memory_write({name: 'MEMORY.md', content: 'x'}, {});
    assert.equal(calls.memoryWrite.length, 1);
    assert.equal(calls.memoryWrite[0][0], '/mem', '首参必须是记忆目录，不是工作区根');
    assert.deepEqual(calls.saveFile, [], '有原子通道时不该再走裸 SaveFile（并发会丢更新）');
});

test('memory_write：没有原子通道时回落 SaveFile（旧宿主兼容）', async () => {
    const {deps, calls} = makeDeps({backend: {SaveFile: async (...a) => { calls.saveFile.push(a); }}});
    await createMemoryToolHandlers(deps).memory_write({name: 'M.md', content: 'x'}, {});
    assert.equal(calls.saveFile.length, 1);
});

// ---------- 偏好：契约 + 反例 ----------

test('preference_write：必须经 mutatePreferences，模块不直接改数组', async () => {
    const {deps, calls} = makeDeps();
    await createMemoryToolHandlers(deps).preference_write({text: '用中文回答'}, {});
    assert.equal(calls.mutate, 1, '绕过回调 = 绕过 saveAIConfig + 重绘设置页');
});

test('preference_write：空文本抛错', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.preference_write({text: '  '}, {}), /内容为空/);
});

test('preference_write：指定 id 但不存在 → 抛错并指路 preference_list', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.preference_write({id: 'nope', text: 'x'}, {}), /偏好不存在.*preference_list/);
});

test('preference_write：同文本已存在时返回「无需重复」，不写盘', async () => {
    const {h, calls, setPrefs} = makeDeps();
    setPrefs([{id: 'p1', text: '用中文回答'}]);
    const text = await h.preference_write({text: '用中文回答'}, {});
    assert.match(text, /已存在相同偏好/);
    assert.equal(calls.mutate, 0, '重复不写盘');
});

test('preference_write：达到上限时抛错并给出处置建议', async () => {
    const {h, setPrefs} = makeDeps();
    setPrefs(Array.from({length: 200}, (_, i) => ({id: 'p' + i, text: 't' + i})));
    await assert.rejects(() => h.preference_write({text: '新的'}, {}), /上限/);
});

test('preference_write：新建与更新的文案可区分', async () => {
    const {h, setPrefs, calls} = makeDeps();
    setPrefs([{id: 'p1', text: '旧'}]);
    const updated = await h.preference_write({id: 'p1', text: '新'}, {});
    assert.match(updated, /已更新用户偏好/);

    const {h: h2, calls: c2} = makeDeps();
    const created = await h2.preference_write({text: '全新'}, {});
    assert.match(created, /已记录用户偏好/);
});

test('preference_remove：id 与 text 都不给 → 抛错', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.preference_remove({}, {}), /请提供偏好 id 或 text/);
});

test('preference_remove：找不到 → 抛错并指路 preference_list', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.preference_remove({id: 'x'}, {}), /偏好不存在.*preference_list/);
});

test('preference_remove：按 text 也能删（不必先查 id）', async () => {
    const {h, setPrefs, calls} = makeDeps();
    setPrefs([{id: 'p1', text: '要删的'}]);
    const text = await h.preference_remove({text: '要删的'}, {});
    assert.match(text, /已删除用户偏好：要删的/);
    assert.equal(calls.mutate, 1);
});

// ---------- 工作日志 ----------

test('write_worklog：用户关闭工作日志时抛错并指路设置项', async () => {
    const {deps} = makeDeps({prefs: {list: () => [], worklogEnabled: () => false, mutate: (fn) => fn([])}});
    await assert.rejects(() => createMemoryToolHandlers(deps).write_worklog({title: 'x'}, {}), /已被用户关闭.*权限/);
});

test('write_worklog：没有工作区时抛错（不能落到无主位置）', async () => {
    const {deps} = makeDeps({session: {byId: () => null, scopeRoot: () => '', projectRoot: () => '', historyQuery: async () => ''}});
    await assert.rejects(() => createMemoryToolHandlers(deps).write_worklog({title: 'x'}, {}), /没有工作区/);
});

test('write_worklog：空标题抛错', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.write_worklog({title: '  '}, {}), /标题为空/);
});

// ---------- 消息中心 ----------

test('notify_send：空标题抛错', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.notify_send({}, {}), /标题为空/);
});

test('notify_send：toast=true 时文案要提到「弹出」，否则只提消息中心', async () => {
    const {h} = makeDeps();
    assert.match(await h.notify_send({title: 'T', toast: true}, {}), /已弹出/);
    assert.doesNotMatch(await h.notify_send({title: 'T'}, {}), /已弹出/);
});

test('notify_send：挂上发起会话的 id（跨会话隔离）', async () => {
    const {deps, calls} = makeDeps();
    await createMemoryToolHandlers(deps).notify_send({title: 'T'}, {session: {id: 's9'}});
    assert.equal(calls.addMessage[0].m.sessionId, 's9');
});

// ---------- 技能 / 动作查询 / 会话检索 ----------

test('skill_use：技能不存在 → 抛错', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.skill_use({name: 'x'}, {}), /技能不存在/);
});

test('skill_use：名称大小写不敏感，命中后带出正文与来源', async () => {
    const {deps} = makeDeps({
        skills: {list: async () => [{name: 'PDF', source: 'builtin', content: '正文', path: '/s/PDF.md'}]},
    });
    const text = await createMemoryToolHandlers(deps).skill_use({name: 'pdf'}, {});
    assert.match(text, /技能：PDF/);
    assert.match(text, /技能目录：\/s/);
    assert.match(text, /正文/);
});

test('skill_use：聊天会话加载内置 inline-visual 只给按需层；工作会话、自建同名技能、无会话上下文给全文', async () => {
    const {h} = makeDeps({
        skills: {list: async () => [
            {name: 'inline-visual', source: 'builtin', builtin: true, content: '完整技能正文', path: ''},
            {name: 'PDF', source: 'user', builtin: false, content: 'PDF 正文', path: '/s/PDF.md'},
        ]},
    });
    // 聊天会话：判定与规范已常驻在 <visual> 块，这里只给模板与速查，避免同一份内容进两遍
    const chat = await h.skill_use({name: 'inline-visual'}, {session: {id: 'c1', mode: 'chat'}});
    assert.ok(chat.includes(VISUAL_RULES.onDemand), '聊天会话拿到模板与各图型速查');
    assert.ok(!chat.includes('完整技能正文'), '不再给常驻层已有的判定与规范');
    assert.match(chat, /已常驻在系统提示词的 <visual> 块/);
    // 工作会话没有常驻层：给完整技能
    const work = await h.skill_use({name: 'inline-visual'}, {session: {id: 'w1', mode: 'work'}});
    assert.ok(work.includes('完整技能正文') && !work.includes(VISUAL_RULES.templates));
    // 用户自建的同名技能不受分层影响；没有会话上下文（旧宿主）也按全文处理
    const {h: custom} = makeDeps({
        skills: {list: async () => [{name: 'inline-visual', source: 'user', builtin: false, content: '自建正文', path: '/s/x.md'}]},
    });
    assert.ok((await custom.skill_use({name: 'inline-visual'}, {session: {id: 'c2', mode: 'chat'}})).includes('自建正文'));
    assert.ok((await h.skill_use({name: 'inline-visual'}, {})).includes('完整技能正文'));
    // 其它技能在聊天会话里照常给全文
    assert.ok((await h.skill_use({name: 'pdf'}, {session: {id: 'c1', mode: 'chat'}})).includes('PDF 正文'));
});

test('query_app_action：未知域抛错并列出可选域', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.query_app_action({group: 'nope'}, {}), /未知域.*window/);
});

test('query_app_action：只给 group 时返回整域（走 appActionDomainText）', async () => {
    // 真实目录里 window 域存在；这里只验它不抛错且返回非空
    const {h} = makeDeps();
    const text = await h.query_app_action({group: 'window'}, {});
    assert.ok(text.length > 0);
});

test('session_search：空查询抛错', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.session_search({query: '  '}, {session: {}}), /搜索内容为空/);
});

test('session_search：缺检索绑定 → 抛错并说明版本', async () => {
    const {deps} = makeDeps({backend: {}});
    await assert.rejects(() => createMemoryToolHandlers(deps).session_search({query: 'x'}, {session: {}}),
        /不支持会话检索/);
});

test('session_read：空 id 抛错并指路取 id 的方法', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.session_read({}, {}), /id 不能为空.*session_search/);
});

test('session_read：读不到日志时给「可能已删除」而不是空串', async () => {
    const {h} = makeDeps();
    const text = await h.session_read({id: 'x'}, {});
    assert.match(text, /没有可读的日志/);
    assert.match(text, /已被删除/);
});

test('session_history：缺会话上下文抛错', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.session_history({}, {}), /缺少会话上下文/);
});


// ---------- 内联函数的行为保真 ----------

test('memoryFileName：允许中文名（内联时必须保留原正则的中文区间）', async () => {
    // 原实现在 ai-panel.ts:6285：/^[A-Za-z0-9_\-\u4e00-\u9fff]{1,64}\.md$/i
    // 若简化成 [^\w.-] 会把中文判成非法 —— 这是迁移最容易引入的静默行为变更。
    const {deps} = makeDeps();
    const text = await createMemoryToolHandlers(deps).memory_write({name: '中文记忆.md', content: 'x'}, {});
    assert.match(text, /已写入记忆 中文记忆\.md/);
});

test('memoryFileName：拒绝路径穿越与超长名', async () => {
    const {h} = makeDeps();
    await assert.rejects(() => h.memory_read({name: '../etc/passwd.md'}, {}), /文件名无效/);
    await assert.rejects(() => h.memory_read({name: 'a'.repeat(65) + '.md'}, {}), /文件名无效/);
});
