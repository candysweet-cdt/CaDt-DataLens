// 首次引导与 AI 配置真源之间只传递日常偏好。
import assert from 'node:assert/strict';
import test from 'node:test';
import {createAIHarnessPreferences} from '../../../src/ai/config/ai-harness-preferences.ts';
import {normalizeAIConfig} from '../../../src/ai/config/ai-config-normalize.ts';

test('Agent Harness 等待配置就绪，并仅写入选中的日常偏好', async () => {
    let config = normalizeAIConfig({});
    const saved: Array<Record<string, unknown>> = [];
    const preferences = createAIHarnessPreferences({
        ready: async () => { config = normalizeAIConfig({suggestNext: false, notifySystem: true}); },
        getConfig: () => config,
        save: async (changes) => { saved.push(changes); },
    });
    // 权限档与 AI 分类器复核也在引导里管：读出来的是档位字符串 + 布尔开关。
    assert.deepEqual(await preferences.read(), {
        suggestNext: false, autoTitle: true, notifySystem: true, notifyInApp: false,
        notifyFinish: true, notifyError: true, notifyAsk: true, notifyApprove: true,
        autoClassifier: true, defaultScope: 'auto',
    });
    await preferences.write({suggestNext: false, notifySystem: false, defaultDesktopControl: true});
    assert.deepEqual(saved, [{notifySystem: false}]);
});

test('默认权限档写入时带 explicit 标记，非法档位直接丢弃', async () => {
    const config = normalizeAIConfig({defaultScope: 'edit', defaultScopeExplicit: true});
    const saved: Array<Record<string, unknown>> = [];
    const preferences = createAIHarnessPreferences({
        ready: async () => undefined,
        getConfig: () => config,
        // 真源口径：save 会把变更落进 config（见 ai-panel.ts 的 harnessPreferences 装配）
        save: async (changes) => { saved.push(changes); Object.assign(config, changes); },
    });
    await preferences.write({defaultScope: 'auto'});
    assert.deepEqual(saved, [{defaultScope: 'auto', defaultScopeExplicit: true}]);
    // 同档不写；非法档位（越权选 full 之外的串）也不写——向导侧不该产出，端口自己也要守
    saved.length = 0;
    await preferences.write({defaultScope: 'auto'});
    await preferences.write({defaultScope: 'root'});
    assert.deepEqual(saved, []);
});
