// ai-gen-tool.test.ts —— 生图 / 视频执行体的行为测试（从 ai-panel.ts 搬出时补）。
//
// 搬之前这块没有任何测试：它是闭包里 200 行「参数归一 → 审批 → 提交/等待 → 回传」的流程。
// 搬成模块后可以真跑一遍，钉住它最要紧的几条：
//   ① **审批按写工具档**：read/edit 弹卡、auto/full 直发；deny 直接抛；
//      审批卡里必须出现「哪几张参考图会被外传」；
//   ② 参考图任何一张失败 → 整单失败（不静默丢图）；视频不支持参考图；
//   ③ 参数归一：seed 未给则随机并固化到 params（异步 submit/poll 共用，不二次随机）；
//      model 用服务商 id（defaultModel）而不是条目内部 id；
//   ④ 产物清单与 check_gen 的会话隔离。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIGenTool, genKindLabel} from '../../../src/ai/gen/ai-gen-tool.ts';

const ENTRY = {
    id: 'qwen-image',
    name: '通义万相',
    kind: 'image',
    defaultModel: 'qwen-image-1',
    baseURL: 'https://dashscope.example.com/v1/images',
    defaultSize: '1024x1024',
    defaultN: 1,
    editPath: '/images/edits',
    bodyTemplate: '{"prompt":"{{prompt}}","images":"{{images}}"}',
};

function makeDeps(over = {}) {
    const calls = {approvals: [], perms: [], submitted: [], synced: [], images: [], logs: [], refreshed: 0};
    // 桩只需行为等价：getConfig 返回的裁剪配置、projectRules 的空规则、pathKey 等都故意不带
    // AIAppConfig / PermissionRulesInput / AIPathFn 的全字段，逐个补齐等于把测试绑死在类型形状上。
    const deps: any = {
        getConfig: () => ({genModels: [{...ENTRY, enabled: true}]}),
        scopeRootOf: () => 'D:/ws',
        sessionById: () => ({id: 's1'}),
        modelEntryOf: () => ({modalities: {image: true}}),
        projectRules: async () => ({}),
        scopeOf: () => 'edit',
        commandRulesFor: () => ({}),
        matchRule: () => null,
        pathKey: (p) => String(p || '').toLowerCase(),
        logPermission: (kind, subject, decision, source, rule) => calls.perms.push({kind, subject, decision, source, rule}),
        requestApproval: async (session, toolMessage, info) => {
            calls.approvals.push(info);
            return {approved: true};
        },
        jobs: {
            submit: async (ws, sessionId, entry, params) => { calls.submitted.push({ws, sessionId, entry, params}); return 'job-1'; },
            runSync: async (ws, entry, params) => {
                calls.synced.push({ws, entry, params});
                return [{path: 'D:/ws/.cadt/gen/image/a.png', mime: 'image/png', bytes: 1234}];
            },
            check: () => null,
        },
        queueImage: (session, message) => calls.images.push(message),
        refreshTool: () => { calls.refreshed += 1; },
        readImageDataURL: async () => 'data:image/png;base64,AAAA',
        readPathWithApproval: async (ctx, toolName, path) => ({ok: true, path}),
        logActivity: (route, name, data) => calls.logs.push({route, name, data}),
        rootSessionIdOf: (session) => (session && (session.rootSessionId || session.id)) || '',
        ...over,
    };
    return {deps, calls};
}

const ctx = () => ({session: {id: 's1'}, toolMessage: {}, agentDepth: 0});

// ---------- 基本流程 ----------

test('同步生成：返回产物清单，参数按服务商口径归一', async () => {
    const {deps, calls} = makeDeps();
    const mod = createAIGenTool(deps);
    const text = await mod.runGenerateTool('image', {prompt: '一只猫', size: '512x512', n: 2}, ctx());
    assert.match(text, /已生成 1 个产物（通义万相/);
    assert.match(text, /a\.png（image\/png，1234 字节）/);
    assert.match(text, /seed=\d+/);
    assert.equal(calls.synced.length, 1);
    const params = calls.synced[0].params;
    assert.equal(params.prompt, '一只猫');
    assert.equal(params.size, '512x512');
    assert.equal(params.model, 'qwen-image-1', 'model 用服务商 id，不是条目内部 id');
    assert.equal(Number.isFinite(params.seed), true, 'seed 必须固化成数字');
    assert.equal(params.references.length, 0);
});

test('条目缺失：报清「未找到」与怎么配，不静默回落', async () => {
    const {deps} = makeDeps();
    const mod = createAIGenTool(deps);
    await assert.rejects(() => mod.runGenerateTool('image', {prompt: 'x', model: '不存在'}, ctx()),
        /没有可用的图片条目：「不存在」未找到或未启用/);
    const noModel = makeDeps({getConfig: () => ({genModels: []})});
    await assert.rejects(() => createAIGenTool(noModel.deps).runGenerateTool('video', {prompt: 'x'}, ctx()),
        /没有可用的视频条目.*设置 → AI → 生图与视频模型/);
});

test('无工作区：直接拒绝（产物没处放）', async () => {
    const {deps} = makeDeps({scopeRootOf: () => ''});
    await assert.rejects(() => createAIGenTool(deps).runGenerateTool('image', {prompt: 'x'}, ctx()),
        /当前没有工作区/);
});

test('异步条目：提交即返回任务 id，并给出 check_gen 指引', async () => {
    const asyncEntry = {...ENTRY, submitPath: '/tasks', jobIdPath: 'id', pollPath: '/tasks/{{jobId}}'};
    const {deps, calls} = makeDeps({getConfig: () => ({genModels: [{...asyncEntry, enabled: true}]})});
    const mod = createAIGenTool(deps);
    const text = await mod.runGenerateTool('image', {prompt: '一只猫'}, ctx());
    assert.match(text, /已提交图片生成任务/);
    assert.match(text, /任务 id：job-1/);
    assert.match(text, /check_gen\(jobId="job-1"\)/);
    assert.equal(calls.submitted.length, 1);
    assert.equal(calls.submitted[0].sessionId, 's1');
    assert.equal(calls.synced.length, 0, '异步型不走同步执行');
});

// ---------- 审批 ----------

test('审批：edit 档弹卡且卡里写明参考图外传清单', async () => {
    const {deps, calls} = makeDeps();
    const mod = createAIGenTool(deps);
    await mod.runGenerateTool('image', {
        prompt: '把这张图改成水彩', reference: ['https://img.example.com/a.png', 'D:/ws/local.png'],
    }, ctx());
    assert.equal(calls.approvals.length, 1);
    const info = calls.approvals[0];
    assert.equal(info.tool, 'generate_image');
    assert.match(info.command, /generate_image · 通义万相：把这张图改成水彩/);
    assert.match(info.command, /参考图 2 张：https:\/\/img\.example\.com\/a\.png、D:\/ws\/local\.png/,
        '审批卡必须列清哪几张图会被外传（本地图给绝对路径）');
    assert.equal(info.command.includes('\n'), false, '审批卡 command 是单行文本');
    assert.deepEqual(calls.perms.map((p) => p.decision), ['ask']);
    assert.equal(calls.perms[0].kind, 'write', '生成按写工具档审批');
});

test('审批：auto 档不弹卡；拒绝与停止各给不同文案', async () => {
    const auto = makeDeps({scopeOf: () => 'auto'});
    await createAIGenTool(auto.deps).runGenerateTool('image', {prompt: 'x'}, ctx());
    assert.equal(auto.calls.approvals.length, 0, 'auto 直发不弹卡');
    assert.equal(auto.calls.synced.length, 1);

    const refused = makeDeps({requestApproval: async () => ({approved: false})});
    const text = await createAIGenTool(refused.deps).runGenerateTool('image', {prompt: '画个猫'}, ctx());
    assert.match(text, /用户未允许图片生成：画个猫/);
    assert.equal(refused.calls.synced.length, 0);

    const stopped = makeDeps({requestApproval: async () => ({approved: false, cancelled: true})});
    const stoppedText = await createAIGenTool(stopped.deps).runGenerateTool('image', {prompt: 'x'}, ctx());
    assert.equal(stoppedText, '用户已停止生成，未执行。');
});

test('审批：项目规则 deny 直接抛（不发请求）', async () => {
    // 规则形状：{write: {deny: ['generate_image']}}，由 evaluatePermissionRules 按 kind+subject 匹配
    const denied = makeDeps({
        scopeOf: () => 'read',
        projectRules: async () => ({write: {deny: ['generate_image']}}),
    });
    await assert.rejects(() => createAIGenTool(denied.deps).runGenerateTool('image', {prompt: 'x'}, ctx()),
        /项目权限规则禁止生成/);
    assert.equal(denied.calls.synced.length, 0, 'deny 不发请求');
    assert.equal(denied.calls.approvals.length, 0, 'deny 不弹卡');
});

test('缺少会话 / 工具上下文时不许静默放行', async () => {
    const {deps} = makeDeps();
    await assert.rejects(() => createAIGenTool(deps).runGenerateTool('image', {prompt: 'x'}, {session: null, toolMessage: {}}),
        /生成工具缺少会话上下文/);
});

// ---------- 参考图 ----------

test('参考图：视频不支持；异步条目不支持；缺 editPath 不支持；缺 {{images}} 不支持', async () => {
    const {deps} = makeDeps();
    const mod = createAIGenTool(deps);
    // 视频：条目要 kind:'video' 才选得中，否则会先撞「没有可用条目」
    const videoDeps = makeDeps({getConfig: () => ({genModels: [{...ENTRY, kind: 'video', enabled: true}]})});
    await assert.rejects(() => createAIGenTool(videoDeps.deps).runGenerateTool('video', {prompt: 'x', reference: ['https://a/b.png']}, ctx()),
        /generate_video 暂不支持参考图/);

    const asyncEntry = makeDeps({getConfig: () => ({genModels: [{...ENTRY, enabled: true, submitPath: '/t', jobIdPath: 'id', pollPath: '/p'}]})});
    await assert.rejects(() => createAIGenTool(asyncEntry.deps).runGenerateTool('image', {prompt: 'x', reference: ['https://a/b.png']}, ctx()),
        /异步型.*暂不支持参考图/);

    const noEdit = makeDeps({getConfig: () => ({genModels: [{...ENTRY, enabled: true, editPath: ''}]})});
    await assert.rejects(() => createAIGenTool(noEdit.deps).runGenerateTool('image', {prompt: 'x', reference: ['https://a/b.png']}, ctx()),
        /未配置编辑端点（editPath）/);

    const noToken = makeDeps({getConfig: () => ({genModels: [{...ENTRY, enabled: true, bodyTemplate: '{"prompt":"{{prompt}}"}'}]})});
    await assert.rejects(() => createAIGenTool(noToken.deps).runGenerateTool('image', {prompt: 'x', reference: ['https://a/b.png']}, ctx()),
        /没有 \{\{images\}\} 占位符/);
});

test('参考图：multipart 编辑端点不要求 {{images}} 占位符', async () => {
    const multipart = makeDeps({
        getConfig: () => ({genModels: [{...ENTRY, enabled: true, editFormat: 'multipart', bodyTemplate: '{"prompt":"{{prompt}}"}'}]}),
    });
    const text = await createAIGenTool(multipart.deps).runGenerateTool('image', {
        prompt: 'x', reference: ['https://img.example.com/a.png'],
    }, ctx());
    assert.match(text, /参考图 1 张（走编辑端点 \/images\/edits）/);
});

test('参考图：任何一张失败 → 整单失败（不静默丢图）', async () => {
    const {deps, calls} = makeDeps({
        readPathWithApproval: async (ctx, toolName, path) => (path === 'D:/ws/bad.png'
            ? {ok: false, message: '读取 D:/ws/bad.png 需要授权，用户拒绝了'}
            : {ok: true, path}),
    });
    await assert.rejects(() => createAIGenTool(deps).runGenerateTool('image', {
        prompt: 'x', reference: ['D:/ws/ok.png', 'D:/ws/bad.png'],
    }, ctx()), /用户拒绝了/);
    assert.equal(calls.synced.length, 0, '整单失败，不发请求');
});

test('参考图：超过上限张数、超大图片、非法值都各自报清', async () => {
    const tooMany = makeDeps();
    await assert.rejects(() => createAIGenTool(tooMany.deps).runGenerateTool('image', {
        prompt: 'x', reference: Array.from({length: 9}, (_, i) => 'https://a/' + i + '.png'),
    }, ctx()), /参考图至多 5 张（当前 9 张）/);

    const invalid = makeDeps();
    await assert.rejects(() => createAIGenTool(invalid.deps).runGenerateTool('image', {
        prompt: 'x', reference: ['ftp://nope/a.png'],
    }, ctx()), /只接受 http\(s\) 图片 URL 或本地图片路径/);

    // 4MB 上限：用超长 base64 模拟
    const huge = makeDeps({readImageDataURL: async () => 'data:image/png;base64,' + 'A'.repeat(6 << 20)});
    await assert.rejects(() => createAIGenTool(huge.deps).runGenerateTool('image', {
        prompt: 'x', reference: ['D:/ws/huge.png'],
    }, ctx()), /超过单张 4MB 上限.*不自动压缩/);
});

// ---------- review 回传 ----------

test('review：多模态模型才回传首图，非多模态只给跳过说明', async () => {
    const on = makeDeps();
    await createAIGenTool(on.deps).runGenerateTool('image', {prompt: 'x', review: true}, ctx());
    assert.equal(on.calls.images.length, 1);
    assert.equal(on.calls.images[0].role, 'user');
    assert.match(on.calls.images[0].content, /generate_image review/);

    const off = makeDeps({modelEntryOf: () => ({modalities: {image: false}})});
    const text = await createAIGenTool(off.deps).runGenerateTool('image', {prompt: 'x', review: true}, ctx());
    assert.match(text, /当前聊天模型未启用图像输入/);
    assert.equal(off.calls.images.length, 0);

    const textOnly = makeDeps();
    await createAIGenTool(textOnly.deps).runGenerateTool('image', {prompt: 'x'}, ctx());
    assert.equal(textOnly.calls.images.length, 0, '没传 review 就不回传');
});

test('review 失败不炸整单：产物照常返回，附一句回传失败', async () => {
    const {deps} = makeDeps({readImageDataURL: async () => { throw new Error('磁盘错误'); }});
    const text = await createAIGenTool(deps).runGenerateTool('image', {prompt: 'x', review: true}, ctx());
    assert.match(text, /已生成 1 个产物/);
    assert.match(text, /图片回传失败：磁盘错误/);
});

// ---------- check_gen ----------

test('check_gen：未找到 / 会话隔离 / 状态文案', () => {
    const notFound = makeDeps();
    assert.match(createAIGenTool(notFound.deps).checkGen({jobId: 'nope'}, ctx()),
        /未找到任务：nope.*应用重启后任务不保留/);

    const foreign = makeDeps({jobs: {
        submit: async () => 'x', runSync: async () => [],
        check: () => ({job: {sessionId: 'other'}, snapshot: {jobId: 'j', status: 'running'}}),
    }});
    assert.match(createAIGenTool(foreign.deps).checkGen({jobId: 'j'}, ctx()),
        /不属于当前会话，不可查询/);

    // 子代理查父会话的任务：rootSessionIdOf 命中就放行
    const sub = makeDeps({jobs: {
        submit: async () => 'x', runSync: async () => [],
        check: () => ({
            job: {sessionId: 'root'},
            snapshot: {jobId: 'j2', entryName: '通义万相', kind: 'image', status: 'running', progressText: '50%'},
        }),
    }});
    const text = createAIGenTool(sub.deps).checkGen({jobId: 'j2'}, {session: {id: 'sub', rootSessionId: 'root'}});
    assert.match(text, /任务 j2（通义万相 · 图片）：进行中/);
    assert.match(text, /进度：50%/);
    assert.match(text, /完成后会自动通知本会话/);
});

test('check_gen：带产物与失败原因时逐条列出', () => {
    const {deps} = makeDeps({jobs: {
        submit: async () => 'x', runSync: async () => [],
        check: () => ({
            job: {sessionId: 's1'},
            snapshot: {
                jobId: 'j3', entryName: '条目', kind: 'video', status: 'done',
                files: [{path: 'D:/ws/a.mp4', mime: 'video/mp4', bytes: 9}],
            },
        }),
    }});
    const text = createAIGenTool(deps).checkGen({jobId: 'j3'}, ctx());
    assert.match(text, /任务 j3（条目 · 视频）：已完成/);
    assert.match(text, /- D:\/ws\/a\.mp4（video\/mp4，9 字节）/);
});

test('留痕只记摘要：不记 prompt 原文，记长度', async () => {
    const {deps, calls} = makeDeps();
    await createAIGenTool(deps).runGenerateTool('image', {prompt: '这是一段提示词'}, ctx());
    assert.equal(calls.logs.length, 1);
    assert.equal(calls.logs[0].route, 'ai');
    assert.equal(calls.logs[0].name, 'generate_image');
    assert.equal(calls.logs[0].data.promptLen, 7);
    assert.equal(JSON.stringify(calls.logs[0].data).includes('这是一段提示词'), false, 'prompt 原文不落日志');
});

test('genKindLabel：视频 / 图片', () => {
    assert.equal(genKindLabel('video'), '视频');
    assert.equal(genKindLabel('image'), '图片');
});
