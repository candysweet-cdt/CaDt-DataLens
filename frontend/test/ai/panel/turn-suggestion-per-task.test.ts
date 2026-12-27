// turn-suggestion-per-task.test.ts：逐个配置下「输入建议」运行时模型路由（真 DOM 覆盖层）+ 面板三任务接线。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {inBrowser} from '../../_helpers/ui-browser.ts';

const MODULES = [
    './src/ai/panel/turn-suggestion.ts',
    './src/ai/core/ai-config-model.ts',
    './src/core/ai-settings/helper-models.ts',
];

test('输入建议：统一模式用 helperModel，逐个配置开启后只取 suggest 自己的模型（空则跟随来源）', async (t) => {
    await inBrowser(t, MODULES, async (api: any, check: (v: unknown, l: string) => void) => {
        const box = document.createElement('div');
        box.innerHTML = '<span class="ai-suggestion-text"></span>';
        const input = document.createElement('textarea');
        document.body.append(box, input);

        const profiles = [
            {id: 'src', provider: 'openai', baseURL: 'https://src.example.com/v1', models: [{id: 'm1', model: 'src-model', contextWindow: 100000}]},
            {id: 'aux', provider: 'openai', baseURL: 'https://aux.example.com/v1', models: [
                {id: 'u', model: 'unified-aux', contextWindow: 100000},
                {id: 's', model: 'suggest-only', contextWindow: 100000},
            ]},
        ];
        const config: any = {
            suggestNext: true,
            profiles,
            helperModel: 'aux|u',
            helperPerTask: false,
            helperTaskModels: {title: '', summary: '', suggest: 'aux|s'},
        };
        const session: any = {id: 's1', profileId: 'src', modelId: 'm1', messages: []};
        const sent: any[] = [];
        const helperCalls: Array<string | undefined> = [];
        const suggestion = api.createPanelSuggestion({
            model: {
                getConfig: () => config,
                sendChat: (id: string, cfg: any) => { sent.push({id, cfg}); return Promise.resolve(); },
                cancelChat: () => {},
                // 与 ai-panel.ts 的 helperModelTarget(kind) 同一实现：按 kind 调共享纯函数解析 ref
                helperModelTarget: (kind?: string) => {
                    helperCalls.push(kind);
                    return api.resolveModelRefTarget(
                        api.helperModelRefFor(config, kind || ''), config.profiles, config.profileGroups,
                    );
                },
                configForProfile: (account: any, entry: any) => ({
                    provider: 'openai', model: entry.model, baseURL: account.baseURL, temperature: 0.2,
                }),
            },
            sessions: {
                sessionById: (id: string) => (id === 's1' ? session : null),
                currentSession: () => session,
                isOpen: () => true,
                busyOrStarting: () => false,
                agentsActive: () => false,
            },
            composer: {input, suggestion: box, attachmentCount: () => 0, composing: () => false},
        });

        const runOnce = (roundId: string) => {
            const before = sent.length;
            const snap = {
                sessionId: 's1', roundId,
                messages: [{role: 'user', content: '帮我看看这个函数'}],
                tools: [],
                profileCfg: {provider: 'openai', model: 'src-model', baseURL: 'https://src.example.com/v1', temperature: 0.2},
            };
            suggestion.remember(snap);
            suggestion.complete({
                sessionId: 's1', roundId, stopped: false, status: 'done', finishReason: 'stop',
                naturalEnd: true, sourceReusable: true, assistant: {content: '函数少了一个返回值'},
            });
            const created = sent.slice(before);
            if (!created.length) return null;
            const model = created[0].cfg.model;
            for (const req of created) suggestion.handleStreamEvent('ai-done', {id: req.id, naturalEnd: true});
            return model;
        };

        check(runOnce('s1#r1') === 'unified-aux', '统一模式：输入建议用统一辅助模型');
        check(helperCalls.length > 0 && helperCalls.every(kind => kind === 'suggest'),
            'turn-suggestion 应按 suggest 任务取目标，实际 ' + JSON.stringify(helperCalls));

        config.helperPerTask = true;
        check(runOnce('s1#r2') === 'suggest-only', '逐个配置开启：输入建议用 suggest 专属模型而非统一模型');

        config.helperTaskModels = {title: '', summary: '', suggest: ''};
        check(runOnce('s1#r3') === 'src-model', '逐个配置下 suggest 留空 = 跟随来源（会话）模型');
    });
});

test('面板三任务接线：标题取 title、压缩摘要取 summary、预测下一句传原始 helperModelTarget 按 suggest 取', () => {
    const panelSrc = readFileSync(new URL('../../../src/ai/ai-panel.ts', import.meta.url), 'utf8');
    assert.ok(panelSrc.includes("helperModelRef: () => helperModelTarget('title')"), '自动标题应取 title 任务模型');
    assert.ok(panelSrc.includes("helperTarget: () => helperModelTarget('summary')"), '上下文压缩摘要应取 summary 任务模型');
    assert.ok(/createPanelSuggestion\(\{\s*model:\s*\{[\s\S]*?helperModelTarget,\s*configForProfile/.test(panelSrc),
        '预测下一句沿用 helperModelTarget 原始解析口');
});
