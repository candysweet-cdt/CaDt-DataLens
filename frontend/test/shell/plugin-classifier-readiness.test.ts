import test from 'node:test';
import assert from 'node:assert/strict';
import {getPluginCommandClassifiers, getSemanticReadiness, loadPlugins} from '../../src/plugin/plugins.ts';
import {createAILocalClassifier} from '../../src/ai/security/ai-local-classifier.ts';

const owner = 'command-classifier-onnx';
const id = owner + ':onnx-semantics';
const installed = {id: owner, enabled: true, entryOk: true};
const code = "cadt.registerCommandClassifier({id:'onnx-semantics',supportsPreview:true,classify(){return {score:0.2}}});";
const source = {id: owner, name: 'local mock', code};
const backend = (rows: any[] = [installed], sources: any[] = [source]) => ({
    GetPlugins: async () => rows,
    GetPluginSources: async () => sources,
});
const model = (setting = '') => createAILocalClassifier({
    getPluginClassifiers: getPluginCommandClassifiers,
    getSemanticReadiness,
    getConfig: () => ({localClassifierLinear: 'off', localClassifierSemantic: setting}),
} as any);

test('注册代：重载前撤回旧票，等待中保持预期；成功后才一次发布', async () => {
    await loadPlugins(backend());
    const before = getSemanticReadiness();
    assert.deepEqual(before.expectedIds, [id]);
    let finish;
    const delay = new Promise(resolve => {finish = resolve;});
    const work = loadPlugins({...backend(), GetPluginSources: () => delay});
    try {
        assert.equal(getSemanticReadiness().generation, before.generation + 1);
        assert.equal(getSemanticReadiness().pending, true);
        assert.deepEqual(getPluginCommandClassifiers(), []);
        assert.equal((await model().previewAll('sample alpha')).manualRequired, true);
        assert.equal(await model('off').previewAll('sample alpha'), null);
    } finally {
        finish([source]);
        await work;
    }
    assert.equal(getSemanticReadiness().pending, false);
    assert.equal((await model().previewAll('sample alpha')).score, 0.2);
});

test('注册代：显式禁用、确证卸载与入口缺失不同，扫描失败不丢历史预期', async () => {
    await loadPlugins(backend([{...installed, entryOk: false}], []));
    assert.equal((await model().previewAll('sample beta')).manualRequired, true);
    const unavailable = async () => {throw new Error('模拟来源不可用');};
    await loadPlugins({GetPlugins: unavailable, GetPluginSources: unavailable});
    assert.deepEqual(getSemanticReadiness().expectedIds, [id]);
    assert.equal(getSemanticReadiness().pending, true);
    assert.equal((await model().previewAll('sample beta')).score, null);
    await loadPlugins(backend([{...installed, enabled: false}], []));
    assert.deepEqual(getSemanticReadiness().expectedIds, []);
    assert.equal(await model().previewAll('sample beta'), null);
    await loadPlugins(backend([], []));
    assert.equal(await model().previewAll('sample beta'), null);
    assert.equal((await model(id).previewAll('sample beta')).manualRequired, true);
    await loadPlugins({GetPlugins: unavailable, GetPluginSources: unavailable});
    assert.equal(getSemanticReadiness().pending, true);
    assert.equal(await model().previewAll('sample beta'), null);
});

test('注册代：反复重载不会混入过期注册；失败 apply 不保留部分票', async () => {
    const first = loadPlugins(backend());
    const second = loadPlugins(backend([{...installed, enabled: false}], []));
    await Promise.all([first, second]);
    assert.deepEqual(getPluginCommandClassifiers(), []);
    await loadPlugins(backend([installed], [{...source, code: code + 'throw new Error("mock failure");'}]));
    assert.deepEqual(getPluginCommandClassifiers(), []);
    assert.deepEqual(getSemanticReadiness().expectedIds, [id]);
    const result = await model().classifyAll('sample gamma');
    assert.equal(result.manualRequired, true);
    assert.equal(result.score, null);
    await loadPlugins(backend([], []));
});

test('注册代：预览不对未声明只读支持的旧插件交付输入；不增加每次判定 IPC', async () => {
    let scans = 0;
    await loadPlugins({
        GetPlugins: async () => { scans++; return [installed]; },
        GetPluginSources: async () => [{...source, code: code.replace('supportsPreview:true,', '')}],
    });
    assert.equal((await model().previewAll('sample delta')).manualRequired, true);
    assert.equal((await model().classifyAll('sample delta')).score, 0.2);
    assert.equal(scans, 1);
    await loadPlugins(backend([], []));
});
