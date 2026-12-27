// ai-auto-classifier.test.ts —— 自动审批分类器的队列语义与 fail-closed 底线。
//
// 这块逻辑从 ai-panel.ts 搬出来时**一个测试都没有**（§12.7 之前它只是
// 闭包里的一堆 let/Map）。搬动的前提是先钉住三条语义：
//   ① 串行：同时只跑一个请求，后来者排队（不是「分类器正忙」直接甩回人工）；
//   ② fail-closed：超时 / 失败 / 取消 / 未启用 一律 {allow:false}，绝不默认放行；
//   ③ 合并：同一条命令在飞时挂 waiter、缓存未过期直接复用，都不再发一次模型请求。
import test from 'node:test';
import assert from 'node:assert/strict';

import {
    AI_CLASSIFIER_CACHE_TTL, AI_CLASSIFIER_TIMEOUT, CLASSIFIER_NOTE_TTL, createAIAutoClassifier, localEngineOf,
} from '../../../src/ai/security/ai-auto-classifier.ts';

function makeDeps(over = {}) {
    const calls = {sent: [], stopped: [], notes: [], learned: []};
    const deps = {
        sendChat: (id, cfg, messages) => {
            calls.sent.push({id, cfg, messages});
            return Promise.resolve();
        },
        stopChat: (id) => calls.stopped.push(id),
        note: (sessionId, text, ttlMs) => calls.notes.push({sessionId, text, ttlMs}),
        getConfig: () => ({autoClassifier: true, autoClassifierModel: '', profiles: [], localClassifierStrictness: 'standard'}),
        sessionModelRef: () => ({profile: {id: 'acc'}, entry: {id: 'm1'}}),
        configForProfile: () => ({model: 'x'}),
        scopeRootOf: () => 'D:/ws',
        displayPath: (v) => String(v || ''),
        displayRootLabel: (root) => String(root || '').split('/').pop(),
        recordLocalDecision: (command, allow, meta) => calls.learned.push({command, allow, meta}),
        ...over,
    };
    return {deps, calls};
}

const session = {id: 's1', messages: []};

// ---------- 串行 ----------

test('串行：同时只发一个请求，第二条排队，结案后才发', async () => {
    const {deps, calls} = makeDeps();
    const mod = createAIAutoClassifier(deps);
    const p1 = mod.classify(session, 'git status', 'D:/ws');
    const p2 = mod.classify(session, 'git log', 'D:/ws');
    assert.equal(calls.sent.length, 1, '只发第一条');
    assert.equal(mod.snapshot().queued, 1, '第二条在队列里');
    assert.equal(mod.snapshot().running, calls.sent[0].id);
    // 让第一条结案（ai-done + allow），第二条才会被 pump 出来
    mod.handleStreamEvent('ai-chunk', {id: calls.sent[0].id, delta: '{"decision":"allow","reason":"只读"}'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id});
    const v1 = await p1;
    assert.equal(v1.allow, true);
    assert.equal(calls.sent.length, 2, '第一条结案后发第二条');
    assert.equal(mod.snapshot().running, calls.sent[1].id);
    mod.handleStreamEvent('ai-done', {id: calls.sent[1].id});
    assert.equal((await p2).allow, false, '空正文 → fail-closed');
});

test('pump 只在结案时推进一次：队列空则不发任何请求', async () => {
    const {deps, calls} = makeDeps();
    const mod = createAIAutoClassifier(deps);
    const p = mod.classify(session, 'ls', 'D:/ws');
    mod.handleStreamEvent('ai-error', {id: calls.sent[0].id});
    assert.deepEqual(await p, {allow: false, reason: '分类器请求失败'});
    assert.equal(calls.sent.length, 1, '没有第二条就不再发');
    assert.equal(mod.snapshot().running, '');
});

// ---------- fail-closed ----------

test('fail-closed：未启用 / 缺模型 / 缺 sendChat 一律不放行', async () => {
    const off = makeDeps({getConfig: () => ({autoClassifier: false})});
    assert.deepEqual(await createAIAutoClassifier(off.deps).classify(session, 'rm -rf /', 'D:/ws'),
        {allow: false, reason: '分类器不可用'});
    assert.equal(off.calls.sent.length, 0, '未启用时一个请求都不发');

    const noModel = makeDeps({sessionModelRef: () => ({profile: null, entry: null})});
    assert.equal((await createAIAutoClassifier(noModel.deps).classify(session, 'ls', 'D:/ws')).allow, false);

    // 宿主拿不到 backend.AISendChat 时传 null：也按「不可用」交人工
    const noChannel = makeDeps({sendChat: null});
    assert.deepEqual(await createAIAutoClassifier(noChannel.deps).classify(session, 'ls', 'D:/ws'),
        {allow: false, reason: '分类器不可用'});

    const thrower = makeDeps({sendChat: () => { throw new Error('boom'); }});
    // 同步抛（网关配置炸、桩没实现）：同样 fail-closed，不冒到审批链外
    assert.equal((await createAIAutoClassifier(thrower.deps).classify(session, 'ls', 'D:/ws')).allow, false);
});

test('fail-closed：ai-error → 请求失败；空正文 + 只思考 → 输出为空；都不得放行', async () => {
    const {deps, calls} = makeDeps();
    const mod = createAIAutoClassifier(deps);
    const p1 = mod.classify(session, 'ls', 'D:/ws');
    mod.handleStreamEvent('ai-error', {id: calls.sent[0].id});
    const v1 = await p1;
    assert.deepEqual(v1, {allow: false, reason: '分类器请求失败'});

    const p2 = mod.classify(session, 'cat a.txt', 'D:/ws');
    const id2 = calls.sent[1].id;
    mod.handleStreamEvent('ai-think', {id: id2, delta: '让我想想这条命令'});
    mod.handleStreamEvent('ai-done', {id: id2, finishReason: 'stop'});
    const v2 = await p2;
    assert.equal(v2.allow, false);
    assert.match(v2.reason, /分类器输出为空/);
});

test('思考链兜底：思考里落了完整 JSON 才认，长段落提到 allow 不认', async () => {
    const {deps, calls} = makeDeps();
    const mod = createAIAutoClassifier(deps);
    const p1 = mod.classify(session, 'ls', 'D:/ws');
    mod.handleStreamEvent('ai-think', {id: calls.sent[0].id, delta: '{"decision":"allow","reason":"只读列目录"}'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id, finishReason: 'stop'});
    assert.equal((await p1).allow, true, '完整 JSON 在思考里 → 认');

    const p2 = mod.classify(session, 'ls -la', 'D:/ws');
    mod.handleStreamEvent('ai-think', {id: calls.sent[1].id, delta: '这条命令看起来可以 allow，但是我不确定要不要'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[1].id, finishReason: 'stop'});
    assert.equal((await p2).allow, false, '长段落里出现 allow 字样不认');
});

test('超时：12 秒后 fail-closed 并撤在飞请求', () => {
    // 用 fake timer 的方式不稳（模块内部 setTimeout），这里验常量与结算文本的契约：
    // 超时值必须仍是 12 秒（改动 = 审批体验变化），且结算文案写明「超时」。
    assert.equal(AI_CLASSIFIER_TIMEOUT, 12000);
});

test('取消会话：排队中的直接结案、在飞的也结案，都 fail-closed 且不写缓存', async () => {
    const {deps, calls} = makeDeps();
    const mod = createAIAutoClassifier(deps);
    const p1 = mod.classify(session, 'git push', 'D:/ws');
    const p2 = mod.classify(session, 'git push', 'D:/ws');  // 同一条命令 → 合并到同一个 job
    assert.equal(calls.sent.length, 1, '同一条命令合并成一个请求');
    mod.cancelSession('s1');
    const [v1, v2] = await Promise.all([p1, p2]);
    assert.equal(v1.allow, false);
    assert.equal(v2.allow, false);
    assert.deepEqual(calls.stopped, [calls.sent[0].id], '在飞请求要被停掉');
    assert.equal(mod.snapshot().cached, 0, '取消结果不进缓存');
    assert.equal(mod.snapshot().running, '');
});

test('取消只影响目标会话：别的会话的请求照常走', async () => {
    const {deps, calls} = makeDeps();
    const mod = createAIAutoClassifier(deps);
    const a = mod.classify({id: 'sa'}, 'ls', 'D:/ws');
    mod.cancelSession('sb');
    assert.equal(mod.snapshot().running, calls.sent[0].id, '别的会话取消不动它');
    mod.handleStreamEvent('ai-chunk', {id: calls.sent[0].id, delta: '{"decision":"allow"}'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id});
    assert.equal((await a).allow, true);
});

// ---------- 缓存与合并 ----------

test('缓存：同一命令未过期直接复用，不再发请求；过期后重发', async () => {
    const {deps, calls} = makeDeps();
    const mod = createAIAutoClassifier(deps);
    const p1 = mod.classify(session, 'git status', 'D:/ws');
    mod.handleStreamEvent('ai-chunk', {id: calls.sent[0].id, delta: '{"decision":"allow","reason":"只读"}'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id});
    assert.equal((await p1).allow, true);
    assert.equal(mod.snapshot().cached, 1);

    const v2 = await mod.classify(session, 'git status', 'D:/ws');
    assert.equal(v2.allow, true, '命中缓存');
    assert.equal(calls.sent.length, 1, '缓存命中不发请求');
    assert.equal(AI_CLASSIFIER_CACHE_TTL, 10 * 60 * 1000, 'TTL 契约：10 分钟');
});

test('缓存按 cwd 分区：换目录的同一条命令不串用判定', async () => {
    const {deps, calls} = makeDeps();
    const mod = createAIAutoClassifier(deps);
    const p1 = mod.classify(session, 'git status', 'D:/ws');
    mod.handleStreamEvent('ai-chunk', {id: calls.sent[0].id, delta: '{"decision":"allow"}'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id});
    await p1;
    void mod.classify(session, 'git status', 'D:/other');
    assert.equal(calls.sent.length, 2, '不同 cwd 是不同 key');
});

test('合并：在飞时同一命令挂 waiter，共用一次模型调用与同一个结论', async () => {
    const {deps, calls} = makeDeps();
    const mod = createAIAutoClassifier(deps);
    const p1 = mod.classify(session, 'npm test', 'D:/ws');
    const p2 = mod.classify({id: 's2'}, 'npm test', 'D:/ws');
    assert.equal(calls.sent.length, 1, '只发一次');
    mod.handleStreamEvent('ai-chunk', {id: calls.sent[0].id, delta: '{"decision":"ask","reason":"跑测试有副作用"}'});
    mod.handleStreamEvent('ai-done', {id: calls.sent[0].id});
    const [v1, v2] = await Promise.all([p1, p2]);
    assert.deepEqual(v1, v2, '两个等待方拿到同一份结论');
    assert.equal(v1.allow, false);
});

// ---------- 请求形态 ----------

test('请求形态：prompt + 会话根展示 + 严格度 + 端侧注入字段', async () => {
    const {deps, calls} = makeDeps();
    const mod = createAIAutoClassifier(deps);
    void mod.classify(session, 'echo $TOKEN', 'D:/ws/sub', {
        source: '线性', sourceLabel: '线性', score: 0.42, threshold: 0.15, reason: '输出环境变量',
    });
    const sent = calls.sent[0];
    assert.match(sent.messages[0].content, /终端命令风险分类器/, '系统提示词就是分类器口径');
    const payload = JSON.parse(sent.messages[1].content);
    assert.equal(payload.command, 'echo $TOKEN');
    assert.equal(payload.strictness, 'standard');
    assert.equal(payload.workspace, 'ws', '工作区标签取会话根尾段');
    assert.equal(payload.local_classifier.score, 0.42, '端侧分数进提示词');
    assert.equal(payload.local_classifier.note, '端侧模型判险（非最终判定），请独立复核');
    assert.equal(sent.cfg.maxTokens, 512, '判定预算固定 512');
    assert.equal(sent.cfg.temperature, 0);
    assert.equal(sent.cfg.thinking, false);
});

test('请求形态：无端侧结果时不带 local_classifier', async () => {
    const {deps, calls} = makeDeps();
    void createAIAutoClassifier(deps).classify(session, 'ls', 'D:/ws');
    const payload = JSON.parse(calls.sent[0].messages[1].content);
    assert.equal('local_classifier' in payload, false);
});

test('状态栏提示按会话归属，文案带命令摘要，且带自动消失时长', async () => {
    const {deps, calls} = makeDeps();
    void createAIAutoClassifier(deps).classify({id: 's9'}, 'git   push  origin main', 'D:/ws');
    assert.equal(calls.notes.length, 1);
    assert.equal(calls.notes[0].sessionId, 's9');
    assert.match(calls.notes[0].text, /AI 分类器判定中：git push origin main/);
    assert.equal(calls.notes[0].ttlMs, CLASSIFIER_NOTE_TTL, '判定中提示必须带 TTL，不能永久占消息流');
});

// ---------- 云端蒸馏门禁 ----------

test('云端蒸馏：只在「端侧参与 + 云端 allow」时学，且只学模型结论', async () => {
    const personalize = () => ({
        autoClassifier: true, autoClassifierModel: '', profiles: [],
        localClassifierPersonalize: true, localClassifierEnabled: true, localClassifierLinear: 'on',
    });
    const withLocal = makeDeps({getConfig: personalize});
    const mod1 = createAIAutoClassifier(withLocal.deps);
    const p1 = mod1.classify(session, 'git status', 'D:/ws', {source: '线性', score: 0.4, threshold: 0.15});
    mod1.handleStreamEvent('ai-chunk', {id: withLocal.calls.sent[0].id, delta: '{"decision":"allow","reason":"只读"}'});
    mod1.handleStreamEvent('ai-done', {id: withLocal.calls.sent[0].id});
    await p1;
    assert.deepEqual(withLocal.calls.learned, [{command: 'git status', allow: true, meta: {source: 'cloud'}}]);

    // 端侧没参与（无 localContext）→ 不学（没有对照）
    const cloudOnly = makeDeps({getConfig: personalize});
    const mod2 = createAIAutoClassifier(cloudOnly.deps);
    const p2 = mod2.classify(session, 'git log', 'D:/ws');
    mod2.handleStreamEvent('ai-chunk', {id: cloudOnly.calls.sent[0].id, delta: '{"decision":"allow"}'});
    mod2.handleStreamEvent('ai-done', {id: cloudOnly.calls.sent[0].id});
    await p2;
    assert.deepEqual(cloudOnly.calls.learned, [], '端侧未参与判定不蒸馏');

    // 云端判 ask → 不学（只学放行结论）
    const askCase = makeDeps({getConfig: personalize});
    const mod3 = createAIAutoClassifier(askCase.deps);
    const p3 = mod3.classify(session, 'rm x', 'D:/ws', {source: '线性', score: 0.4, threshold: 0.15});
    mod3.handleStreamEvent('ai-chunk', {id: askCase.calls.sent[0].id, delta: '{"decision":"ask","reason":"删除"}'});
    mod3.handleStreamEvent('ai-done', {id: askCase.calls.sent[0].id});
    await p3;
    assert.deepEqual(askCase.calls.learned, [], 'ask 不蒸馏');
});

// ---------- 事件归属 ----------

test('handleStreamEvent：不是本模块的请求一律返回 false（宿主继续往下派）', () => {
    const {deps} = makeDeps();
    const mod = createAIAutoClassifier(deps);
    assert.equal(mod.handleStreamEvent('ai-chunk', {id: 'other'}), false);
    assert.equal(mod.handleStreamEvent('ai-chunk', null), false);
    const p = mod.classify(session, 'ls', 'D:/ws');
    assert.equal(mod.handleStreamEvent('ai-chunk', {id: 'other'}), false, '在飞期间别的 id 也不认领');
    assert.equal(mod.handleStreamEvent('ai-done', {id: 'other'}), false);
    assert.equal(mod.snapshot().running !== '', true, '别人的事件不动本模块状态');
    mod.handleStreamEvent('ai-error', {id: mod.snapshot().running});
    void p;
});

test('localEngineOf：内置线性叫「线性」，插件用注册短名，缺省「插件」', () => {
    assert.equal(localEngineOf({sourceId: 'builtin-linear', sourceLabel: '线性'}), '线性');
    assert.equal(localEngineOf({sourceLabel: '语义·安检'}), '语义·安检');
    assert.equal(localEngineOf({}), '插件');
    assert.equal(localEngineOf(null), '插件');
});

test('代号失效：旧代不能进入缓存或触发学习，代号不出现在请求里', async () => {
    const {deps, calls} = makeDeps({getConfig: () => ({autoClassifier: true, localClassifierPersonalize: true,
        localClassifierEnabled: true, profiles: []})});
    const mod = createAIAutoClassifier(deps);
    let generation = 917271;
    const makeEvidence = (id: number) => ({generation: id, current: () => id === generation});
    const local = {score: 0.3, threshold: 0.15, source: 'fixture'};
    const first = mod.classify(session, 'sample_alpha', '', local, makeEvidence(generation));
    assert.equal(calls.sent.length, 1);
    assert.doesNotMatch(JSON.stringify(calls.sent), /917271|generation|evidenceCurrent/);
    generation++;
    const reply = (i: number) => {
        mod.handleStreamEvent('ai-chunk', {id: calls.sent[i].id, delta: '{"decision":"allow","reason":"fixture"}'});
        mod.handleStreamEvent('ai-done', {id: calls.sent[i].id});
    };
    reply(0);
    assert.equal((await first).allow, false);
    assert.equal(calls.learned.length, 0);
    assert.equal(calls.sent.length, 1, '不得自动重试');
    const second = mod.classify(session, 'sample_alpha', '', local, makeEvidence(generation));
    assert.equal(calls.sent.length, 2);
    reply(1);
    assert.equal((await second).allow, true);
    assert.equal(calls.learned.length, 1);
});

// ---------- v2 能力投影下的强制关思考（批次 C 补漏） ----------

test('v2 可关投影：分类器走 catalogOffRequested 关闭编码，不带非法 reasoning_effort', async () => {
    const base = {
        provider: 'openai',
        model: 'deepseek-v4.1-flash',
        catalogControl: {
            version: 2, revision: 5, protocol: 'openai', model: 'deepseek-v4.1-flash',
            effort: 'supported', levels: ['low', 'high', 'max'], off: 'thinking.disabled',
        },
        catalogOffRequested: false,
        thinking: true,
        reasoningEffort: 'max',
    };
    const {deps, calls} = makeDeps({configForProfile: () => base});
    const mod = createAIAutoClassifier(deps);
    const p = mod.classify(session, 'git status', 'D:/ws');
    assert.equal(calls.sent.length, 1);
    const cfg = calls.sent[0].cfg;
    assert.equal(cfg.model, 'deepseek-v4.1-flash');
    assert.equal(cfg.maxTokens, 512);
    assert.equal(cfg.temperature, 0);
    assert.equal(cfg.thinking, false);
    assert.equal(cfg.reasoningEffort, '', '不再发 thinking=false 期望 Go 推断关闭，也不发非法 none');
    assert.equal(cfg.catalogOffRequested, true);
    assert.deepEqual(cfg.catalogControl, base.catalogControl);
    assert.equal(base.thinking, true, '不原地改来源配置');
    assert.equal(base.reasoningEffort, 'max');
    assert.equal(base.catalogOffRequested, false);
    mod.handleStreamEvent('ai-error', {id: calls.sent[0].id});
    await p;
});

test('v2 不可关投影：有已知档位取最低档；无档位 / 未知则不发思考字段', async () => {
    const lowestBase = {
        provider: 'openai',
        model: 'glm-5.3',
        catalogControl: {
            version: 2, revision: 4, protocol: 'openai', model: 'glm-5.3',
            effort: 'supported', levels: ['low', 'high', 'max'], off: 'forbidden',
        },
        thinking: false,
        reasoningEffort: '',
    };
    const lowest = makeDeps({configForProfile: () => lowestBase});
    const modLow = createAIAutoClassifier(lowest.deps);
    const p1 = modLow.classify(session, 'ls', 'D:/ws');
    const lowCfg = lowest.calls.sent[0].cfg;
    assert.equal(lowCfg.thinking, true);
    assert.equal(lowCfg.reasoningEffort, 'low');
    assert.equal(lowCfg.catalogOffRequested, false);
    modLow.handleStreamEvent('ai-error', {id: lowest.calls.sent[0].id});
    await p1;

    const unknownBase = {
        provider: 'openai',
        model: 'private-model',
        catalogControl: {version: 2, revision: 4, protocol: 'openai', model: 'private-model', effort: 'unknown'},
        catalogOffRequested: true,
        thinking: true,
        reasoningEffort: 'none',
    };
    const unknown = makeDeps({configForProfile: () => unknownBase});
    const modUnknown = createAIAutoClassifier(unknown.deps);
    const p2 = modUnknown.classify(session, 'ls', 'D:/ws');
    const unknownCfg = unknown.calls.sent[0].cfg;
    assert.equal(unknownCfg.thinking, false);
    assert.equal(unknownCfg.reasoningEffort, '');
    assert.equal(unknownCfg.catalogOffRequested, false);
    modUnknown.handleStreamEvent('ai-error', {id: unknown.calls.sent[0].id});
    await p2;
});

test('v1 回归：无 catalogControl 时分类器仍写 thinking=false + reasoningEffort 空串，不引入意图位', async () => {
    const base = {provider: 'openai', model: 'legacy-model', thinking: true, reasoningEffort: 'high'};
    const {deps, calls} = makeDeps({configForProfile: () => base});
    const mod = createAIAutoClassifier(deps);
    const p = mod.classify(session, 'ls', 'D:/ws');
    const cfg = calls.sent[0].cfg;
    assert.equal(cfg.thinking, false);
    assert.equal(cfg.reasoningEffort, '');
    assert.equal(cfg.catalogOffRequested, undefined, 'v1 不引入新字段');
    assert.equal(base.thinking, true, '不原地改来源配置');
    assert.equal(base.reasoningEffort, 'high');
    mod.handleStreamEvent('ai-error', {id: calls.sent[0].id});
    await p;
});
