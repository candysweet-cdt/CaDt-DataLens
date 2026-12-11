// ai-gen-tool.test.ts —— 生图 / 视频执行体的行为测试（v3：能力槽后端）。
//
// 钉住：后端选择 / 链级审批一次 / autoFallback / 参考图路径化 / seed 固化 /
// 同步产物与异步 jobId / check_gen 会话隔离 / 留痕只记摘要。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAIGenTool, genKindLabel} from '../../../src/ai/gen/ai-gen-tool.ts';

const IMAGE_BACKEND = {name: 'qwen-image', source: 'bridge', tool: 'image'};
const VIDEO_BACKEND = {name: 'h3', source: 'bridge', tool: 'video'};

function makeDeps(over: any = {}) {
    const calls: any = {approvals: [], outcomes: [], images: [], logs: [], refreshed: 0};
    const deps: any = {
        scopeRootOf: () => 'D:/ws',
        sessionById: () => ({id: 's1'}),
        modelEntryOf: () => ({modalities: {image: true}}),
        capabilityChain: (capability: string) => (over.chains && over.chains[capability]) || {
            backends: capability === 'video' ? [VIDEO_BACKEND] : [IMAGE_BACKEND],
            autoFallback: over.autoFallback === true,
        },
        approveCapabilityChain: async (capability: string, backends: any[], ctx: any) => {
            if (!ctx || !ctx.session) throw new Error('生成工具缺少会话上下文');
            calls.approvals.push({capability, backends});
            return over.approval || '';
        },
        jobs: {
            runOrSubmit: async (kind: string, ws: string, sessionId: any, backend: any, params: any) => {
                calls.outcomes.push({kind, ws, sessionId, backend, params});
                if (over.outcome) return over.outcome(backend, params);
                return {ok: true, files: [{path: 'D:/ws/.cadt/gen/image/a.png', mime: 'image/png', bytes: 1234}]};
            },
            check: over.check || (() => null),
        },
        queueImage: (session: any, message: any) => calls.images.push(message),
        refreshTool: () => { calls.refreshed += 1; },
        readImageDataURL: async () => 'data:image/png;base64,AAAA',
        readPathWithApproval: async (ctx: any, toolName: string, path: any) => ({ok: true, path}),
        logActivity: (route: string, name: string, data: any) => calls.logs.push({route, name, data}),
        rootSessionIdOf: (session: any) => (session && (session.rootSessionId || session.id)) || '',
        randomSeed: () => 12345,
        ...over,
    };
    return {deps, calls};
}

const ctx = () => ({session: {id: 's1'}, toolMessage: {}, agentDepth: 0});

// ---------- 基本流程 ----------

test('同步生成：返回产物清单，参数按规范入参归一', async () => {
    const {deps, calls} = makeDeps();
    const mod = createAIGenTool(deps);
    const text = await mod.runGenerateTool('image', {prompt: '一只猫', size: '512x512', n: 2}, ctx());
    assert.match(text, /已生成 1 个产物（qwen-image/);
    assert.match(text, /a\.png（image\/png，1234 字节）/);
    assert.match(text, /seed=12345/);
    assert.equal(calls.outcomes.length, 1);
    const params = calls.outcomes[0].params;
    assert.equal(params.prompt, '一只猫');
    assert.equal(params.size, '512x512');
    assert.equal(params.seed, 12345, '未给 seed 时随机并固化');
    assert.deepEqual(params.reference, []);
    assert.equal('model' in params, false, 'model 只用于点名后端，不传给后端');
});

test('后端缺失 / 点名不存在：报清可用清单', async () => {
    const {deps} = makeDeps();
    await assert.rejects(() => createAIGenTool(deps).runGenerateTool('image', {prompt: 'x', model: '不存在'}, ctx()),
        /未找到图片后端「不存在」；可用：qwen-image/);
    const none = makeDeps({chains: {image: {backends: [], autoFallback: false}}});
    await assert.rejects(() => createAIGenTool(none.deps).runGenerateTool('image', {prompt: 'x'}, ctx()),
        /没有可用的图片后端/);
});

test('无工作区：直接拒绝', async () => {
    const {deps} = makeDeps({scopeRootOf: () => ''});
    await assert.rejects(() => createAIGenTool(deps).runGenerateTool('image', {prompt: 'x'}, ctx()),
        /当前没有工作区/);
});

test('异步后端：提交即返回任务 id，并给出 check_gen 指引', async () => {
    const {deps} = makeDeps({
        outcome: async () => ({ok: true, jobId: 'job-1', remoteJobId: 'r1'}),
    });
    const text = await createAIGenTool(deps).runGenerateTool('image', {prompt: '一只猫'}, ctx());
    assert.match(text, /已提交图片生成任务（qwen-image）/);
    assert.match(text, /任务 id：job-1/);
    assert.match(text, /check_gen\(jobId="job-1"\)/);
});

// ---------- 审批与回退 ----------

test('链级审批一次；被拒直接返回文案', async () => {
    const {deps, calls} = makeDeps({approval: '用户未允许调用外部能力：mcp__bridge__image'});
    const text = await createAIGenTool(deps).runGenerateTool('image', {prompt: 'x'}, ctx());
    assert.equal(text, '用户未允许调用外部能力：mcp__bridge__image');
    assert.equal(calls.approvals.length, 1);
    assert.equal(calls.outcomes.length, 0);
});

test('autoFallback：首个后端失败切下一个并在结果前注明', async () => {
    const second = {name: 'backup', source: 'bridge', tool: 'image2'};
    const {deps, calls} = makeDeps({
        chains: {image: {backends: [IMAGE_BACKEND, second], autoFallback: true}},
        outcome: async (backend: any) => {
            if (backend.name === 'qwen-image') throw new Error('上游 503');
            return {ok: true, files: [{path: 'D:/ws/b.png', mime: 'image/png', bytes: 1}]};
        },
    });
    const text = await createAIGenTool(deps).runGenerateTool('image', {prompt: 'x'}, ctx());
    assert.match(text, /第 1 个后端「qwen-image」失败（上游 503），已改用下一个/);
    assert.match(text, /已生成 1 个产物（backup/);
    assert.equal(calls.outcomes.length, 2);
});

test('单选模式：失败不切换，报原文', async () => {
    const {deps} = makeDeps({
        chains: {image: {backends: [IMAGE_BACKEND], autoFallback: false}},
        outcome: async () => { throw new Error('上游 503'); },
    });
    await assert.rejects(() => createAIGenTool(deps).runGenerateTool('image', {prompt: 'x'}, ctx()), /上游 503/);
});

test('缺少会话上下文：审批层直接拒绝', async () => {
    const {deps} = makeDeps();
    await assert.rejects(
        () => createAIGenTool(deps).runGenerateTool('image', {prompt: 'x'}, {session: null, toolMessage: {}}),
        /生成工具缺少会话上下文/,
    );
});

// ---------- 参考图 ----------

test('参考图：视频不支持；本地图走授权后传路径；超张数 / 超大图报清', async () => {
    const {deps} = makeDeps({chains: {video: {backends: [VIDEO_BACKEND], autoFallback: false}}});
    await assert.rejects(
        () => createAIGenTool(deps).runGenerateTool('video', {prompt: 'x', reference: ['https://a/b.png']}, ctx()),
        /generate_video 不支持参考图/,
    );

    const local = makeDeps();
    await createAIGenTool(local.deps).runGenerateTool('image', {prompt: 'x', reference: ['D:/ws/a.png']}, ctx());
    assert.deepEqual(local.calls.outcomes[0].params.reference, ['D:/ws/a.png'], '本地图传绝对路径，桥自己读');

    const tooMany = makeDeps();
    await assert.rejects(() => createAIGenTool(tooMany.deps).runGenerateTool('image', {
        prompt: 'x', reference: Array.from({length: 9}, (_, i) => 'https://a/' + i + '.png'),
    }, ctx()), /参考图至多 5 张（当前 9 张）/);

    const huge = makeDeps({readImageDataURL: async () => 'data:image/png;base64,' + 'A'.repeat(6 << 20)});
    await assert.rejects(() => createAIGenTool(huge.deps).runGenerateTool('image', {
        prompt: 'x', reference: ['D:/ws/huge.png'],
    }, ctx()), /超过单张 4MB 上限/);
});

test('参考图：任何一张失败 → 整单失败', async () => {
    const {deps, calls} = makeDeps({
        readPathWithApproval: async (ctx: any, toolName: string, path: any) => (path === 'D:/ws/bad.png'
            ? {ok: false, message: '读取 D:/ws/bad.png 需要授权，用户拒绝了'}
            : {ok: true, path}),
    });
    await assert.rejects(() => createAIGenTool(deps).runGenerateTool('image', {
        prompt: 'x', reference: ['D:/ws/ok.png', 'D:/ws/bad.png'],
    }, ctx()), /用户拒绝了/);
    assert.equal(calls.outcomes.length, 0);
});

// ---------- review / 留痕 / check_gen ----------

test('review：多模态模型才回传首图；失败不炸整单', async () => {
    const on = makeDeps();
    await createAIGenTool(on.deps).runGenerateTool('image', {prompt: 'x', review: true}, ctx());
    assert.equal(on.calls.images.length, 1);
    assert.match(on.calls.images[0].content, /generate_image review/);

    const off = makeDeps({modelEntryOf: () => ({modalities: {image: false}})});
    const text = await createAIGenTool(off.deps).runGenerateTool('image', {prompt: 'x', review: true}, ctx());
    assert.match(text, /当前聊天模型未启用图像输入/);

    const broken = makeDeps({readImageDataURL: async () => { throw new Error('磁盘错误'); }});
    const brokenText = await createAIGenTool(broken.deps).runGenerateTool('image', {prompt: 'x', review: true}, ctx());
    assert.match(brokenText, /已生成 1 个产物/);
    assert.match(brokenText, /图片回传失败：磁盘错误/);
});

test('留痕只记摘要：不记 prompt 原文，记长度', async () => {
    const {deps, calls} = makeDeps();
    await createAIGenTool(deps).runGenerateTool('image', {prompt: '这是一段提示词'}, ctx());
    assert.equal(calls.logs.length, 1);
    assert.equal(calls.logs[0].data.promptLen, 7);
    assert.equal(JSON.stringify(calls.logs[0].data).includes('这是一段提示词'), false);
});

test('check_gen：未找到 / 会话隔离 / 状态文案 / 产物清单', () => {
    const notFound = makeDeps();
    assert.match(createAIGenTool(notFound.deps).checkGen({jobId: 'nope'}, ctx()),
        /未找到任务：nope.*应用重启后任务不保留/);

    const foreign = makeDeps({
        check: () => ({job: {sessionId: 'other'}, snapshot: {jobId: 'j', status: 'running'}}),
    });
    assert.match(createAIGenTool(foreign.deps).checkGen({jobId: 'j'}, ctx()), /不属于当前会话/);

    const done = makeDeps({
        check: () => ({
            job: {sessionId: 's1'},
            snapshot: {
                jobId: 'j3', entryName: '条目', kind: 'video', status: 'done',
                files: [{path: 'D:/ws/a.mp4', mime: 'video/mp4', bytes: 9}],
            },
        }),
    });
    const text = createAIGenTool(done.deps).checkGen({jobId: 'j3'}, ctx());
    assert.match(text, /任务 j3（条目 · 视频）：已完成/);
    assert.match(text, /- D:\/ws\/a\.mp4（video\/mp4，9 字节）/);
});

test('genKindLabel：视频 / 图片', () => {
    assert.equal(genKindLabel('video'), '视频');
    assert.equal(genKindLabel('image'), '图片');
});
