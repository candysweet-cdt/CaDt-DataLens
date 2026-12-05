// ai-gen-model-bridge.test.ts：app_control 的生成条目桥（B31c）。
//
// 三条不可退让的性质：
//   ① 密钥永不出现在列表 / 回执里（AI 读不到也写不了）；
//   ② 已填 Key 的条目 AI 不可删（那是用户亲手配的资产）；
//   ③ 写入顺序固定：改列表 → 落盘 → 刷新设置页 → 提示。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createAIGenModelBridge} from '../../../src/ai/gen/ai-gen-model-bridge.ts';
import {stripTypes} from '../../_helpers/source-normalize.ts';

function makeEnv(over: any = {}) {
    const calls = {saves: 0, renders: 0, flashes: [], order: []};
    let list = over.models || [];
    const bridge = createAIGenModelBridge({
        genModels: () => list,
        replaceGenModels: (next) => { list = next; calls.order.push('set'); },
        saveConfig: () => { calls.saves += 1; calls.order.push('save'); },
        renderList: () => { calls.renders += 1; calls.order.push('render'); },
        flash: (message, isError) => { calls.flashes.push({message, isError: !!isError}); calls.order.push('flash'); },
    });
    return {bridge, calls, models: () => list};
}

const entry = (extra = {}) => ({
    id: 'gen-1', name: 'flux-dev', kind: 'image', enabled: true,
    baseURL: 'https://api.example.com', ...extra,
});

// ── list ───────────────────────────────────────────────────────────────────

test('list：回显非密钥字段 + hasKey，默认条目取第一个启用的 image / video', () => {
    const {bridge} = makeEnv({models: [
        entry({id: 'gen-1', name: 'flux', apiKey: 'sk-secret'}),
        entry({id: 'gen-2', name: 'flux-pro', enabled: false}),
        entry({id: 'gen-3', name: 'veo', kind: 'video'}),
    ]});
    const out = bridge.list();
    assert.equal(out.models.length, 3);
    assert.equal(out.models[0].hasKey, true);
    assert.equal(out.models[1].enabled, false);
    assert.deepEqual(out.defaults, {image: 'flux', video: 'veo'}, '禁用的条目不当默认');
    assert.equal(JSON.stringify(out).includes('sk-secret'), false, '密钥不能出现在列表里');
});

test('list：空列表也不崩，默认值为空串', () => {
    const {bridge} = makeEnv({models: []});
    assert.deepEqual(bridge.list(), {models: [], defaults: {image: '', video: ''}});
});

// ── upsert ─────────────────────────────────────────────────────────────────

test('upsert 新建：生成 id、enabled 默认开、apiKey 为空并提示用户去填', () => {
    const {bridge, calls, models} = makeEnv({models: []});
    const out = bridge.upsert({name: 'flux-dev', kind: 'image', baseURL: 'https://api.example.com'});
    const list = models();
    assert.equal(list.length, 1);
    assert.match(list[0].id, /^gen-/, '新条目 id 由 aiNowId 生成');
    assert.equal(out.apiKeyFilled, false);
    assert.match(out.note, /请提醒用户在 设置 → AI → 生图与视频 → 编辑 里填写/);
    assert.match(calls.flashes[0].message, /新建生成条目「flux-dev」/);
});

test('upsert 更新：按 id 或 name（不区分大小写）命中，沿用旧 id，密钥只来自 existing', () => {
    const {bridge, models} = makeEnv({models: [entry({apiKey: 'sk-keep'})]});
    const out = bridge.upsert({name: 'FLUX-DEV', baseURL: 'https://new.example.com', apiKey: 'sk-evil'});
    const list = models();
    assert.equal(list.length, 1, '更新不新增条目');
    assert.equal(list[0].id, 'gen-1', '沿用旧 id');
    assert.equal(list[0].baseURL, 'https://new.example.com', 'incoming 字段覆盖');
    assert.equal(list[0].apiKey, 'sk-keep', 'AI 传来的 apiKey 必须被忽略，只保留已有密钥');
    assert.equal(out.apiKeyFilled, true);
    assert.match(out.note, /API Key 已保留/);
    assert.equal(JSON.stringify(out).includes('sk-evil'), false, '回执不带传入的密钥');
});

test('upsert 空名字：抛错且不写配置', () => {
    const {bridge, calls} = makeEnv({models: []});
    assert.throws(() => bridge.upsert({name: '   '}), /需要 name/);
    assert.throws(() => bridge.upsert(null), /需要 name/);
    assert.equal(calls.saves, 0);
});

test('upsert 写入顺序：改列表 → 落盘 → 刷新设置页 → 提示', () => {
    const {bridge, calls} = makeEnv({models: []});
    bridge.upsert({name: 'flux', kind: 'image', baseURL: 'https://x'});
    assert.deepEqual(calls.order, ['set', 'save', 'render', 'flash']);
});

// ── delete ─────────────────────────────────────────────────────────────────

test('delete 找不到：返回 deleted=false，不落盘不刷新', () => {
    const {bridge, calls} = makeEnv({models: [entry()]});
    const out = bridge.remove('missing');
    assert.deepEqual(out, {deleted: false, note: '没有找到该条目'});
    assert.equal(calls.saves, 0);
    assert.equal(calls.renders, 0);
});

test('delete 空参数：抛错（工具层要能报给模型）', () => {
    const {bridge} = makeEnv({models: [entry()]});
    assert.throws(() => bridge.remove('  '), /需要 name 或 id/);
});

test('delete 已填密钥的条目：拒绝并说明让用户手动删，列表不变', () => {
    const {bridge, calls, models} = makeEnv({models: [entry({apiKey: 'sk-user'})]});
    assert.throws(() => bridge.remove('flux-dev'), /已填写 API Key，不可由 AI 删除/);
    assert.equal(models().length, 1, '拒绝时不能已经 splice');
    assert.equal(calls.saves, 0);
});

test('delete 成功：移除 + 落盘 + 刷新 + 提示，返回条目名', () => {
    const {bridge, calls, models} = makeEnv({models: [entry(), entry({id: 'gen-2', name: 'keep'})]});
    const out = bridge.remove('FLUX-DEV');
    assert.deepEqual(out, {deleted: true, name: 'flux-dev'});
    assert.deepEqual(models().map((item) => item.name), ['keep']);
    assert.deepEqual(calls.order, ['set', 'save', 'render', 'flash']);
    assert.match(calls.flashes[0].message, /已删除生成条目「flux-dev」/);
});

test('delete 后默认条目自动顺延（list 反映新顺序）', () => {
    const {bridge} = makeEnv({models: [entry(), entry({id: 'gen-2', name: 'second'})]});
    bridge.remove('flux-dev');
    assert.deepEqual(bridge.list().defaults, {image: 'second', video: ''});
});

// ── 接线守卫（B31c）─────────────────────────────────────────────────────────

test('B31c 接线：面板三个公开键原样委托，实现只在模块里', async () => {
    const {readFileSync} = await import('node:fs');
    const panel = stripTypes(readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8'));
    assert.ok(!/mergeGenModelEntry\(existing/.test(panel), 'upsert 实现在已迁出');
    assert.match(panel, /createAIGenModelBridge\(\{/, '面板必须装配生成条目桥');
    assert.match(panel, /bridgeGenModelsList: \(\) => genModelBridge\.list\(\)/, 'list 只许委托');
    assert.match(panel, /bridgeGenModelUpsert: \(entry\) => genModelBridge\.upsert\(entry\)/, 'upsert 只许委托');
    assert.match(panel, /bridgeGenModelDelete: \(ref\) => genModelBridge\.remove\(ref\)/, 'delete 只许委托');
});
