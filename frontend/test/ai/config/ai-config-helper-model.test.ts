// ai-config-helper-model.test.ts：辅助任务模型（helperModel）的配置归一。
//
// 语义与子代理 / 分类器模型同款：存 '账号id|模型id'，空串 = 跟随会话自己的模型（默认）。
// 这里锁两件事：有效引用原样保留；账号或条目被删后归一成空串——也就是设置里那句
// 「如果选中的模型失效，将默认回退到默认模型」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {normalizeAIConfig} from '../../../src/ai/config/ai-config-normalize.ts';

function profiles() {
    return [
        {id: 'p1', name: '账号一', provider: 'openai', models: [
            {id: 'm1', model: 'fast'},
            {id: 'm2', model: 'strong'},
        ]},
        {id: 'p2', name: '账号二', provider: 'openai', models: [{id: 'm3', model: 'other'}]},
    ];
}

test('helperModel：有效引用原样保留', () => {
    const config = normalizeAIConfig({helperModel: 'p1|m2', profiles: profiles()});
    assert.equal(config.helperModel, 'p1|m2');
});

test('helperModel：账号 / 条目失效时回退为空串（默认模型）', () => {
    assert.equal(normalizeAIConfig({helperModel: 'ghost|m1', profiles: profiles()}).helperModel, '');
    assert.equal(normalizeAIConfig({helperModel: 'p1|ghost', profiles: profiles()}).helperModel, '');
});

test('helperModel：旧格式纯账号 id 升级为该账号首条目', () => {
    assert.equal(normalizeAIConfig({helperModel: 'p2', profiles: profiles()}).helperModel, 'p2|m3');
});

test('helperModel：未设置 / 脏值 → 空串', () => {
    assert.equal(normalizeAIConfig({profiles: profiles()}).helperModel, '');
    assert.equal(normalizeAIConfig({helperModel: 42, profiles: profiles()}).helperModel, '');
});
