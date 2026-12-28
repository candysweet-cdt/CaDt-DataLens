// ai-system-prompt-inject.test.ts：账号级「系统提示词注入」（systemPromptInject）的数据层往返。
// 归一化（normalizeProfile）→ 账号编辑白名单（applyAccountSave / accountEditView）→
// 请求配置组装（configForModel 两条分支）→ 连接配置（connectionConfigForAccount）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeProfile} from '../../../src/ai/config/ai-config-normalize.ts';
import {accountEditView, applyAccountSave} from '../../../src/core/ai-settings/page-fields.ts';
import {configForModel, catalogHitForRequest} from '../../../src/ai/core/ai-config-model.ts';
import {connectionConfigForAccount} from '../../../src/core/ai-settings/connection-config.ts';

const INJECT = "You are Claude Code, Anthropic's official CLI for Claude.";

test('normalizeProfile：保留并 trim systemPromptInject，缺省空串、超长截断', () => {
    const kept = normalizeProfile({id: 'p', name: 'A', models: [{model: 'm'}], systemPromptInject: '  ' + INJECT + '  '}, 0);
    assert.equal(kept?.systemPromptInject, INJECT);
    const missing = normalizeProfile({id: 'p2', name: 'B', models: [{model: 'm'}]}, 0);
    assert.equal(missing?.systemPromptInject, '');
    const long = normalizeProfile({id: 'p3', name: 'C', models: [{model: 'm'}], systemPromptInject: 'x'.repeat(20000)}, 0);
    assert.equal(long?.systemPromptInject.length, 16384, '超长截断到 16KB');
});

test('applyAccountSave / accountEditView：写入、保留、清空与上限校验', () => {
    const raw: any = {profiles: [{id: 'a1', name: 'A', provider: 'openai', baseURL: 'https://x', models: [{id: 'm1', model: 'gpt'}], lastModelId: 'm1'}]};
    assert.equal(accountEditView(raw, 'a1')?.systemPromptInject, '', '旧账号无该字段回填空串');

    assert.deepEqual(applyAccountSave(raw, {id: 'a1', name: 'A', provider: 'openai', baseURL: 'https://x', systemPromptInject: '  ' + INJECT + '  '}), {ok: true});
    assert.equal(raw.profiles[0].systemPromptInject, INJECT, '保存 trim 后落盘');
    assert.equal(accountEditView(raw, 'a1')?.systemPromptInject, INJECT);

    assert.equal(applyAccountSave(raw, {id: 'a1', name: 'A', provider: 'openai', baseURL: 'https://x'}).ok, true);
    assert.equal(raw.profiles[0].systemPromptInject, INJECT, '缺省保留原值');

    assert.equal(applyAccountSave(raw, {id: 'a1', name: 'A', provider: 'openai', baseURL: 'https://x', systemPromptInject: ''}).ok, true);
    assert.equal(raw.profiles[0].systemPromptInject, '', '空串清空');

    const tooLong = applyAccountSave(raw, {id: 'a1', name: 'A', provider: 'openai', baseURL: 'https://x', systemPromptInject: 'x'.repeat(16385)});
    assert.equal(tooLong.ok, false);
    assert.match((tooLong as {error: string}).error, /系统提示词注入过长/);

    assert.equal(applyAccountSave(raw, {name: 'N', provider: 'openai', baseURL: '', models: [{model: 'm2'}], systemPromptInject: INJECT}).ok, true);
    const created = raw.profiles.find((p: any) => p.name === 'N');
    assert.equal(created.systemPromptInject, INJECT, '新账号一并写入');
});

test('configForModel：两条分支都把 systemPromptInject 带进请求配置', () => {
    const account = {provider: 'openai', systemPromptInject: INJECT};
    const entry = {id: 'm', model: 'claude-sonnet-5-6', outputWindow: 4096};
    assert.equal(configForModel(account, entry).systemPromptInject, INJECT, 'v1 分支');
    const catalog: any = {
        v2Enabled: () => true,
        resolveV2: () => ({revision: 1, control: {effort: ['low', 'high'], off: 'thinking.disabled'}}),
    };
    const hit = catalogHitForRequest(account, entry, catalog);
    assert.equal(configForModel(account, entry, undefined, hit).systemPromptInject, INJECT, 'v2 分支');
    assert.equal(configForModel({provider: 'openai'}, entry).systemPromptInject, '', '未配置 = 空串');
    assert.equal(configForModel(null, null).systemPromptInject, '', '无账号 = 空串');
});

test('connectionConfigForAccount：测试连接 / 拉列表配置同样带上注入（表单值优先，缺省读账号）', () => {
    const raw: any = {
        profiles: [{
            id: 'a1', name: 'A', provider: 'openai', baseURL: 'https://x', apiKey: 'k', systemPromptInject: INJECT,
            models: [{id: 'm1', model: 'gpt', outputWindow: 4096}], lastModelId: 'm1',
        }],
    };
    const input: any = {id: 'a1', name: 'A', provider: 'openai', baseURL: 'https://x', apiKey: 'k'};
    assert.equal(connectionConfigForAccount(raw, input)?.systemPromptInject, INJECT, '缺省读已保存值');
    assert.equal(connectionConfigForAccount(raw, {...input, systemPromptInject: '新文本'})?.systemPromptInject, '新文本', '表单值优先');
});
