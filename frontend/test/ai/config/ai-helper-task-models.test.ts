// ai-helper-task-models.test.ts：辅助任务模型「统一 / 逐个配置」的共享纯逻辑、配置归一与页面白名单。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {
    helperModelRefFor, inheritHelperTaskModels, normalizeHelperTaskModels,
} from '../../../src/core/ai-settings/helper-models.ts';
import {readPageField, writePageField} from '../../../src/core/ai-settings/page-fields.ts';
import {normalizeAIConfig} from '../../../src/ai/config/ai-config-normalize.ts';
import {resolveModelRefTarget} from '../../../src/ai/core/ai-config-model.ts';

function profiles() {
    return [
        {id: 'p1', name: '账号一', provider: 'openai', models: [{id: 'm1', model: 'fast'}, {id: 'm2', model: 'strong'}]},
        {id: 'p2', name: '账号二', provider: 'openai', models: [{id: 'm3', model: 'cheap'}]},
    ];
}

test('统一模型只用于标题和输入建议，摘要默认跟随会话模型', () => {
    const base = {helperModel: 'p1|m1', helperPerTask: false, helperTaskModels: {title: 'p2|m3', summary: '', suggest: 'p1|m2'}};
    assert.equal(helperModelRefFor(base, 'title'), 'p1|m1');
    assert.equal(helperModelRefFor(base, 'summary'), '');
    assert.equal(helperModelRefFor(base, 'suggest'), 'p1|m1');

    const on = {...base, helperPerTask: true};
    assert.equal(helperModelRefFor(on, 'title'), 'p2|m3');
    assert.equal(helperModelRefFor(on, 'summary'), '', 'summary 空串 = 跟随会话模型，不回落统一模型');
    assert.equal(helperModelRefFor(on, 'suggest'), 'p1|m2');
    assert.equal(helperModelRefFor(on, 'other'), 'p1|m1', '非辅助任务 kind 仍取统一模型');

    assert.deepEqual(inheritHelperTaskModels('p2|m3'), {title: 'p2|m3', summary: '', suggest: 'p2|m3'});
    const src = {title: '  p1|m2 ', summary: 42, extra: 'bad'};
    assert.deepEqual(normalizeHelperTaskModels(src), {title: 'p1|m2', summary: '', suggest: ''});
    assert.equal(src.title, '  p1|m2 ', '归一不修改入参');
});

test('单独指定的摘要模型只在逐个配置开启时生效，即使与统一模型相同也保留', () => {
    for (const summary of ['p1|m1', 'p2|m3']) {
        const cfg = normalizeAIConfig({profiles: profiles(), helperModel: 'p1|m1', helperPerTask: true, helperTaskModels: {summary}});
        assert.equal(helperModelRefFor(cfg, 'summary'), summary);
        assert.equal(helperModelRefFor({...cfg, helperPerTask: false}, 'summary'), '');
    }
});

test('normalizeAIConfig：helperPerTask / helperTaskModels 默认关闭、有效保留、失效回收', () => {
    const off = normalizeAIConfig({helperModel: 'p1|m1', profiles: profiles()});
    assert.equal(off.helperPerTask, false);
    assert.deepEqual(off.helperTaskModels, {title: '', summary: '', suggest: ''});

    const on = normalizeAIConfig({
        helperModel: 'p1|m1', helperPerTask: true,
        helperTaskModels: {title: 'p2|m3', summary: 'ghost|x', suggest: 'p1|m2', junk: 'p1|m1'},
        profiles: profiles(),
    });
    assert.equal(on.helperPerTask, true);
    assert.deepEqual(on.helperTaskModels, {title: 'p2|m3', summary: '', suggest: 'p1|m2'});
    // 与运行时 ai-panel 的解析口径一致：各任务 resolveModelRefTarget 各取各的，空串回 null（调用方用会话模型）
    assert.equal(resolveModelRefTarget(helperModelRefFor(on, 'title'), on.profiles, on.profileGroups)?.entry.id, 'm3');
    assert.equal(resolveModelRefTarget(helperModelRefFor(on, 'summary'), on.profiles, on.profileGroups), null);
    assert.equal(resolveModelRefTarget(helperModelRefFor(on, 'suggest'), on.profiles, on.profileGroups)?.entry.id, 'm2');
});

test('page-fields 白名单：helperPerTask / helperTaskModels 读写归一且引用失效清空', () => {
    const raw: Record<string, unknown> = {
        helperModel: 'p1|m1', profiles: profiles(),
        helperPerTask: true, helperTaskModels: {title: 'p2|m3', summary: 'bad', suggest: ''},
    };
    const view = {} as any;
    assert.equal(readPageField(view, 'helperPerTask', raw), true);
    assert.deepEqual(readPageField(view, 'helperTaskModels', raw), {title: 'p2|m3', summary: '', suggest: ''});

    writePageField(raw, 'helperTaskModels', {title: 'p1|nope', summary: 'p1|m2', suggest: 123}, undefined);
    assert.deepEqual(raw.helperTaskModels, {title: '', summary: 'p1|m2', suggest: ''}, '失效引用写回时清空');
    writePageField(raw, 'helperPerTask', false, undefined);
    assert.equal(raw.helperPerTask, false);
});

test('index.html 布局：额度胶囊在 AI 页界面卡；辅助任务模型独立成组且 ID 唯一', () => {
    const html = readFileSync(fileURLToPath(new URL('../../../index.html', import.meta.url)), 'utf8');
    const modelsPane = html.slice(html.indexOf('data-pane="models"'), html.indexOf('data-pane="ai"', html.indexOf('data-pane="models"')));
    const aiPane = html.slice(html.indexOf('<div class="settings-pane hidden" data-pane="ai">'));
    assert.ok(!modelsPane.includes('id="ai-opt-show-quota-pill"'), '额度胶囊不应再留在模型页');
    assert.ok(aiPane.indexOf('id="ai-opt-show-usage"') >= 0 && aiPane.indexOf('id="ai-opt-show-quota-pill"') > aiPane.indexOf('id="ai-opt-show-usage"'),
        '额度胶囊应放在 AI 页「显示 Token 用量」下方');

    assert.ok(html.includes('<div class="set-group-title">辅助任务模型</div>'));
    for (const id of ['ai-opt-helper-per-task-host', 'ai-helper-unified-row', 'ai-opt-helper-model',
        'ai-helper-row-title', 'ai-opt-helper-model-title-host', 'ai-helper-row-summary', 'ai-opt-helper-model-summary-host',
        'ai-helper-row-suggest', 'ai-opt-helper-model-suggest-host']) {
        assert.equal(html.split('id="' + id + '"').length - 1, 1, 'id 应唯一存在：' + id);
    }
});
