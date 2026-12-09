// 首次引导与 AI 配置真源之间只传递日常偏好。
import assert from 'node:assert/strict';
import test from 'node:test';
import {createAIHarnessPreferences} from '../../../src/ai/config/ai-harness-preferences.ts';
import {normalizeAIConfig} from '../../../src/ai/config/ai-config-normalize.ts';

test('Agent Harness 等待配置就绪，并仅写入选中的日常偏好', async () => {
    let config = normalizeAIConfig({});
    const saved: Array<Record<string, boolean>> = [];
    const preferences = createAIHarnessPreferences({
        ready: async () => { config = normalizeAIConfig({suggestNext: false, notifySystem: true}); },
        getConfig: () => config,
        save: async (changes) => { saved.push(changes); },
    });
    assert.deepEqual(await preferences.read(), {
        suggestNext: false, autoTitle: true, notifySystem: true, notifyInApp: false,
        notifyFinish: true, notifyError: true, notifyAsk: true, notifyApprove: true,
    });
    await preferences.write({suggestNext: false, notifySystem: false, defaultDesktopControl: true});
    assert.deepEqual(saved, [{notifySystem: false}]);
});
