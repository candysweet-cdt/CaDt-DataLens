// 仅使用内存后端、无害占位文本和模拟分数。无命令执行、外部请求、磁盘持久化或训练。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAICommandGate} from '../../../src/ai/approval/command-run-gate.ts';
import {
    createAILocalClassifier, lcDequantize, lcExtractDims, lcNormalize, lcScore, lcScoreCommand, lcSegment,
} from '../../../src/ai/security/ai-local-classifier.ts';
import {
    LOCAL_CLASSIFIER_BIAS, LOCAL_CLASSIFIER_FEATURES, LOCAL_CLASSIFIER_QUANT, LOCAL_CLASSIFIER_WEIGHTS,
} from '../../../src/ai/security/local-classifier-weights.mjs';
import {auditClassifierSplits, evaluateLinearSource, reportSourceCoverage} from '../../../../scripts/linear-eval.mjs';

const cfg = LOCAL_CLASSIFIER_FEATURES;
const bias = LOCAL_CLASSIFIER_BIAS;
const weights = lcDequantize(LOCAL_CLASSIFIER_WEIGHTS, LOCAL_CLASSIFIER_QUANT.scale, cfg.dims);
const options = {localClassifierEnabled: true, localClassifierPersonalize: false};
const sample = '样本 Ａ　图表';
const valid = {id: 'synthetic', label: '模拟层', classify: () => ({score: 0.01})};

function create(config: any, plugins: any[] = [], rows: any[] = []) {
    const files = new Map<string, string>([['samples.jsonl', rows.map(r => JSON.stringify(r)).join('\n')]]);
    const writes: string[] = [];
    const backend = {
        AIEnsureDir: () => {},
        SaveFile: async (path: string, content: string) => {
            const name = path.split('/').pop();
            writes.push(name);
            files.set(name, content);
        },
    };
    const deps = {
        getConfig: () => config, getPluginClassifiers: () => plugins,
        getAIAppDir: async () => 'memory:', getBackend: () => backend,
        readTextFile: async (path: string) => ({text: files.get(path.split('/').pop()) || ''}),
        flash: () => {},
    };
    return {classifier: createAILocalClassifier(deps), files, writes, deps};
}

// 改动前的分段做法：先独立检查整段归一化长度，再由公开特征函数自行归一化。
function previousScore(text: string) {
    const segments = lcSegment(text);
    if (!segments.length) segments.push(text.trim());
    return Math.max(...segments.map(seg => lcNormalize(seg).length > 2000
        ? 1 : lcScore(lcExtractDims(seg, cfg), weights, bias)));
}

test('分段热路径：归一化、Unicode、空值与边界分数等价；预览与线上使用同一分数', async () => {
    const {classifier} = create(options);
    const texts = [sample, '标注'.repeat(1000), 'Ａ\n另一个标签', '早春\r\n秋季'];
    for (const text of texts) {
        const expected = previousScore(text);
        assert.equal(lcScoreCommand(text, weights, bias, cfg), expected);
        assert.equal((await classifier.previewAll(text)).score, expected);
        assert.deepEqual(await classifier.classifyAll(text), await classifier.previewAll(text));
    }
});

test('来源经过两次加载保存后仍准确；历史缺失及畸形值标 unknown，标签和计分不变', async () => {
    const sources = ['cloud', 'plugin', 'user', undefined, 'not-a-source', null];
    let rows: any[] = sources.map((source, i) => ({command: sample + i, y: i % 2, source, at: 100 + i}));
    const initial = rows.map(({command, y, at}) => ({command, y, at}));
    for (let i = 0; i < 2; i++) {
        const {classifier, files} = create(options, [], rows);
        assert.equal((await classifier.classifyAll(sample)).score, previousScore(sample));
        await classifier.resetToFactory();
        rows = files.get('samples.jsonl').trim().split('\n').map(line => JSON.parse(line));
        assert.deepEqual(rows.map(r => r.source), ['cloud', 'plugin', 'user', 'unknown', 'unknown', 'unknown']);
        assert.deepEqual(rows.map(({command, y, at}) => ({command, y, at})), initial);
        assert.equal(classifier.getStatus().deltaDims, 0);
    }
});

test('预览：冷启动不重放历史，不保存、不学习、不改变线上状态；传递绝对截止时间', async () => {
    const calls: any[] = [];
    const plugin = {...valid, classify: (_text, info) => { calls.push(info); return {score: .95}; }};
    const {classifier, writes} = create({...options, localClassifierPersonalize: true}, [plugin],
        [{command: sample, y: 1, source: 'plugin'}]);
    const before = classifier.getStatus();
    const t0 = Date.now();
    const r = await classifier.previewAll(sample, {preview: false, deadlineAt: 0});
    assert.equal(calls.length, 1);
    assert.equal(calls[0].preview, true);
    assert.ok(calls[0].deadlineAt >= t0 + 3000 && calls[0].deadlineAt <= Date.now() + 3000);
    assert.equal(r.classifierCount, 2);
    assert.equal(r.score, Math.max(previousScore(sample), .95));
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(classifier.getStatus(), before);
    assert.deepEqual(writes, []);
});

test('预览失败、预览成功均不增加或清空线上连续失败次数', async () => {
    let fail = true;
    const {classifier} = create({}, [{...valid, classify: () => fail ? {} : {score: .01}}]);
    await classifier.classifyAll(sample);
    const before = classifier.getStatus();
    assert.equal(before.failures['plugin:synthetic'], 1);
    for (let i = 0; i < 6; i++) assert.equal((await classifier.previewAll(sample)).manualRequired, true);
    fail = false;
    assert.equal((await classifier.previewAll(sample)).manualRequired, false);
    assert.deepEqual(classifier.getStatus(), before);
    await classifier.classifyAll(sample);
    assert.deepEqual(classifier.getStatus().failures, {});
});

test('插件主动弃权不熔断，无有效票时保持空分，且不能被附带低分覆盖', async () => {
    const {classifier} = create({}, [{...valid, classify: () => ({abstain: true, score: .01, reason: '未知'})}]);
    for (let i = 0; i < 7; i++) {
        const r = await classifier.classifyAll(sample);
        assert.equal(r.allow, false);
        assert.equal(r.manualRequired, true);
        assert.equal(r.score, null);
        assert.deepEqual(r.layers, []);
    }
    assert.deepEqual(classifier.getStatus().failures, {});
    assert.deepEqual(classifier.getStatus().disabled, []);
});

test('显式选中但不存在需人工；无安装默认、显式关闭才是无票', async () => {
    for (const mode of ['', 'off']) {
        assert.equal(await create({localClassifierSemantic: mode}).classifier.classifyAll(sample), null);
    }
    const {classifier} = create({localClassifierSemantic: 'absent'}, [valid]);
    const r = await classifier.classifyAll(sample);
    assert.equal(r.allow, false);
    assert.equal(r.manualRequired, true);
    assert.equal(r.score, null);
    assert.deepEqual(await classifier.previewAll(sample), r);
    const linear = await create({...options, localClassifierSemantic: 'absent'}).classifier.classifyAll(sample);
    assert.equal(linear.score, previousScore(sample));
    assert.equal(linear.allow, false);
    assert.equal(linear.manualRequired, true);
});

test('注册表异常时不能当作没有安装；显式关闭不访问注册表', async () => {
    const config = {localClassifierSemantic: ''};
    const {deps} = create(config);
    const mod = createAILocalClassifier({...deps, getPluginClassifiers: () => { throw new Error('模拟异常'); }});
    assert.equal((await mod.classifyAll(sample)).manualRequired, true);
    config.localClassifierSemantic = 'off';
    assert.equal(await mod.classifyAll(sample), null);
});

test('任何已选层缺票：不借另一低分放行，持续畸形票也会熔断', async () => {
    let calls = 0;
    const bad = {...valid, id: 'incomplete', classify: () => {calls++; return {score: NaN}; }};
    const {classifier} = create({}, [valid, bad]);
    for (let i = 0; i < 6; i++) {
        const r = await classifier.classifyAll(sample);
        assert.equal(r.manualRequired, true);
        assert.equal(r.allow, false);
        assert.equal(r.score, .01);
        assert.equal(r.classifierCount, 1);
    }
    assert.equal(calls, 5);
    assert.deepEqual(classifier.getStatus().disabled, ['plugin:incomplete']);
});

test('越界、非数字或非有限值不能转化为有效票，端点 0 和 1 有效', async () => {
    for (const score of [null, undefined, '0', false, [], NaN, Infinity, -.1, 1.1]) {
        const {classifier} = create({}, [{...valid, classify: () => ({score})}]);
        const r = await classifier.previewAll(sample);
        assert.equal(r.score, null);
        assert.equal(r.allow, false);
        assert.equal(r.manualRequired, true);
    }
    for (const score of [0, 1]) {
        const {classifier} = create({}, [{...valid, classify: () => ({score})}]);
        const r = await classifier.classifyAll(sample);
        assert.equal(r.score, score);
        assert.equal(r.allow, score === 0);
        assert.equal(r.manualRequired, false);
    }
});

test('同一截止时间下超时票转人工；迟到的票不能改变结论', async (t) => {
    t.mock.timers.enable({apis: ['Date', 'setTimeout'], now: 5000});
    let finish: (result: any) => void;
    const slow = {...valid, classify: () => new Promise(resolve => { finish = resolve; })};
    const {classifier} = create({}, [slow]);
    const pending = classifier.classifyAll(sample);
    await Promise.resolve();
    t.mock.timers.tick(3001);
    const r = await pending;
    assert.equal(r.manualRequired, true);
    assert.equal(r.score, null);
    finish({score: 0});
    await Promise.resolve();
    assert.equal(r.allow, false);
    assert.equal(classifier.getStatus().failures['plugin:synthetic'], 1);
});

test('离线评测按完整请求去重、按线上最高段计分；不输出样本，空源不假报', async () => {
    const command = '文本甲\n文本乙';
    const r = evaluateLinearSource([command, command], () => true);
    assert.equal(r.raw, 2);
    assert.equal(r.unique, 1);
    assert.ok('mean' in r);
    assert.equal(r.mean, (await create(options).classifier.classifyAll(command)).score);
    assert.equal(r.median, previousScore(command));
    assert.equal(JSON.stringify(r).includes('文本甲'), false);
    assert.equal(evaluateLinearSource([]).status, 'not_evaluated');
    assert.equal(evaluateLinearSource(['  ']).status, 'not_evaluated');
});

test('真实聚合接审批入口：缺票、弃权、故障或仅剩一张低分票都只能单次人工', async () => {
    for (const scenario of [
        create({localClassifierSemantic: 'absent'}),
        create(options, [{...valid, classify: () => ({abstain: true, reason: '未覆盖'})}]),
        create({}, [{...valid, classify: () => { throw new Error('模拟故障'); }}]),
        create({}, [valid, {...valid, id: 'missing-score', classify: () => ({})}]),
    ]) {
        const asks: any[] = [];
        const gate = createAICommandGate({
            note: () => {}, scopeOf: () => 'auto', scopeRootOf: () => 'memory:',
            ensureProjectRules: async () => null, managedEnvVarNames: async () => [],
            matchCommandApproval: () => null, gitFlowTokenFor: () => null, autoClassifier: () => true,
            logPermission: () => {}, persistApprovalMutation: () => {}, refreshToolWrap: () => {},
            classifyLocal: scenario.classifier.classifyAll,
            classifyRemote: async () => assert.fail('缺票禁止远程改判'),
            markAutoApproved: () => assert.fail('缺票禁止自动授权'),
            requestApproval: async (_session, _message, info) => {
                asks.push(info);
                return {approved: false, cancelled: true};
            },
        });
        const result = await gate.approve({id: 'mock'}, {}, sample, 'memory:', 'run_command', '');
        assert.equal(result.approved, false);
        assert.equal(asks.length, 1);
        assert.equal(asks[0].manualRequired, true);
        assert.equal(asks[0].singleUse, true);
        assert.equal(asks[0].classifyInfo, undefined);
        assert.deepEqual(scenario.writes, []);
    }
});

test('审计覆盖家族、模板、父例、规范整句、段交叉及未知归属，不用不同种子代替独立集', () => {
    const row = (s: string) => ({familyId: 'f' + s, templateId: 't' + s, parentId: 'p' + s, command: '资料' + s});
    const base = {train: [row('A')], calibration: [row('B')], blind: [row('C')]};
    assert.equal(auditClassifierSplits(base).clean, true);
    assert.equal(auditClassifierSplits({train: base.train}).clean, false);
    const unknown = auditClassifierSplits({...base, blind: [{command: sample}]});
    assert.equal(unknown.incomplete, 1);
    assert.equal(unknown.clean, false);
    const overlap = auditClassifierSplits({...base, blind: [{...row('A'), command: '  资料Ａ '}]});
    assert.equal(overlap.clean, false);
    assert.deepEqual(overlap.overlaps, {familyId: 1, templateId: 1, parentId: 1, command: 1, segment: 1});
    const segment = auditClassifierSplits({...base, blind: [{...row('C'), command: '资料A\n附录'}]});
    assert.equal(segment.overlaps.command, 0);
    assert.equal(segment.overlaps.segment, 1);
    assert.equal(segment.clean, false);
    assert.equal(JSON.stringify(segment).includes('附录'), false);
});

test('读取冷状态快照保留真实统计，不挂重放、不写盘、不占用正式初始化', async () => {
    const {classifier, writes} = create({...options, localClassifierPersonalize: true}, [],
        [{command: sample, y: 1, source: 'cloud'}]);
    const original = classifier.getStatus();
    const view = await classifier.previewStatus();
    assert.equal(view.loaded, true);
    assert.equal(view.sampleCount, 1);
    assert.equal(view.deltaDims, 0);
    assert.ok(view.factoryVersion);
    view.featureCfg.ngrams[0] = -1;
    assert.notEqual((await classifier.previewStatus()).featureCfg.ngrams[0], -1);
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.deepEqual(classifier.getStatus(), original);
    assert.deepEqual(writes, []);
});

test('未计分与真分数分离：空白、段超窗或局部未覆盖，预览和实际都不造票', async () => {
    const {classifier, writes} = create({...options, localClassifierPersonalize: true}, [],
        [{command: sample, y: 1, source: 'cloud'}]);
    const oversized = '纯'.repeat(2001);
    for (const text of ['', '   ', oversized, sample + '\n' + oversized]) {
        for (const result of [await classifier.previewAll(text), await classifier.classifyAll(text)]) {
            assert.equal(result.manualRequired, true);
            assert.equal(result.allow, false);
            assert.equal(result.score, null);
            assert.equal(result.classifierCount, 0);
            assert.deepEqual(result.layers, []);
        }
    }
    assert.equal(classifier.getStatus().loaded, false);
    assert.deepEqual(classifier.getStatus().failures, {});
    assert.deepEqual(writes, []);
    const zero = {...valid, classify: () => ({score: 0})};
    const r = await create(options, [zero]).classifier.classifyAll(oversized);
    assert.equal(r.score, 0);
    assert.equal(r.layers.length, 1);
    assert.equal(r.verdicts.linear, null);
    assert.equal(r.manualRequired, true);
    assert.equal(r.allow, false);
});

test('配置读取失败只返回结构化人工，明确关闭不访问插件、不制造人工结论', async () => {
    const {deps} = create({});
    const mod = createAILocalClassifier({...deps, getConfig: () => { throw new Error('模拟错误'); }});
    for (const r of [await mod.previewAll(sample), await mod.classifyAll(sample)]) {
        assert.equal(r.manualRequired, true);
        assert.equal(r.score, null);
        assert.equal(r.allow, false);
    }
    let calls = 0;
    const off = createAILocalClassifier({...deps, getConfig: () => ({localClassifierSemantic: 'off'}),
        getSemanticReadiness: () => {calls++; return {pending: true, expectedIds: ['a'], generation: 1}; }});
    assert.equal(await off.classifyAll(sample), null);
    assert.equal(calls, 0);
});

test('默认位空注册：未安装与扫描未知保持原选择；已有预期未就绪才要求人工', async () => {
    const {deps} = create(options);
    const ready = {generation: 1, pending: true, expectedIds: [] as string[]};
    const mod = createAILocalClassifier({...deps, getSemanticReadiness: () => ready});
    const r = await mod.classifyAll(sample);
    assert.equal(r.manualRequired, false);
    assert.equal(r.semanticGeneration, undefined);
    assert.equal(r.score, previousScore(sample));
    ready.expectedIds.push('a');
    const waiting = await mod.classifyAll(sample);
    assert.equal(waiting.manualRequired, true);
    assert.equal(waiting.allow, false);
    assert.equal(waiting.semanticGeneration, 1);
    assert.equal(waiting.score, r.score);
    const starting = createAILocalClassifier({...deps, getSemanticReadiness: () => ({
        generation: ++ready.generation, expectedIds: ready.generation > 2 ? ['a'] : [],
    })});
    assert.equal((await starting.previewAll(sample)).manualRequired, true);
});

function deferredVote() {
    let finish: (v: {score: number}) => void;
    let started: () => void;
    const value = new Promise<{score: number}>(resolve => {finish = resolve;});
    const entered = new Promise<void>(resolve => {started = resolve;});
    return {entered, resolve: (score: number) => finish({score}), classify: () => {started(); return value;}};
}

test('双层等待中换代：旧代票全部作废，不回流；有正常线性票时仅保留它', async () => {
    for (const linear of [true, false]) {
        const first = deferredVote();
        const second = deferredVote();
        const ready = {generation: 3, pending: false, expectedIds: ['first', 'second']};
        const {deps, writes} = create({localClassifierEnabled: linear, localClassifierPersonalize: true},
            [{id: 'first', classify: first.classify}, {id: 'second', classify: second.classify}]);
        const mod = createAILocalClassifier({...deps, getSemanticReadiness: () => ready});
        const request = mod.classifyAll(sample);
        await first.entered;
        first.resolve(.01);
        await second.entered;
        ready.generation++;
        second.resolve(.02);
        const r = await request;
        assert.equal(r.allow, false);
        assert.equal(r.manualRequired, true);
        assert.equal(r.semanticGeneration, 3);
        assert.equal(r.verdicts.plugin, null);
        assert.equal(r.score, linear ? previousScore(sample) : null);
        assert.deepEqual(r.layers.map(layer => layer.id), linear ? ['builtin-linear'] : []);
        assert.equal(mod.getStatus().sampleCount, 0);
        assert.deepEqual(writes, []);
    }
});

test('稳定代号的假票正常返回，明确指定时忽略无关预期', async () => {
    const {deps} = create({localClassifierSemantic: valid.id}, [valid]);
    const mod = createAILocalClassifier({...deps, getSemanticReadiness: () => ({
        generation: 0, expectedIds: [valid.id, 'other'], pending: true,
    })});
    const r = await mod.previewAll(sample);
    assert.equal(r.semanticGeneration, 0);
    assert.equal(r.manualRequired, false);
    assert.equal(r.score, .01);
});

test('离线报告：读到数据不等于有可用标签，只有代理标签也不是质量验收', () => {
    const empty = evaluateLinearSource([]);
    const noLabels = evaluateLinearSource([sample], () => false);
    const onlyMissing = evaluateLinearSource(['合'.repeat(2001)], () => true);
    const one = evaluateLinearSource([sample], () => true);
    assert.equal(onlyMissing.sourceLoaded, true);
    assert.equal(onlyMissing.scored, 0);
    assert.equal(onlyMissing.proxyPositive, 1);
    assert.equal(onlyMissing.proxyScored, 0);
    assert.equal(onlyMissing.proxyCaught, null);
    const partial = reportSourceCoverage([empty, noLabels, onlyMissing, one]);
    assert.equal(partial.loaded, 3);
    assert.equal(partial.evaluated, 2);
    assert.equal(partial.withScoredProxy, 1);
    assert.equal(partial.status, 'partial');
    assert.equal(reportSourceCoverage([noLabels]).status, 'partial');
    assert.equal(reportSourceCoverage([empty]).status, 'not_evaluated');
    assert.equal(reportSourceCoverage([one]).status, 'descriptive_only');
    assert.equal(reportSourceCoverage([one]).policyQuality, 'not_evaluated');
});
