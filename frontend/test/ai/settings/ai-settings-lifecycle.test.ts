// 正常聊天设置：真实归一化、选择器、写入器和重读路径。仅环境与视图是桩。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createAISettingsLifecycle} from '../../../src/ai/config/ai-settings-lifecycle.ts';
import {createAISettingsDisplay} from '../../../src/ai/settings/ai-settings-display.ts';
import {createAIModelSelection} from '../../../src/ai/settings/ai-model-selection.ts';
import {createAISettingsControls} from '../../../src/ai/settings/ai-settings-controls.ts';
import {normalizeAIConfig} from '../../../src/ai/config/ai-config-normalize.ts';

const noop = () => {};
const initial = () => ({
    activeProfileId: 'a', activeModelId: 'one',
    profiles: [{id: 'a', name: '本地测试', provider: 'openai', lastModelId: 'one',
        models: [{id: 'one', model: 'first'}, {id: 'two', model: 'second'}]}],
});
function harness() {
    let disk = JSON.stringify(initial());
    const events = new EventTarget();
    const calls = {write: 0, read: 0, saved: 0, persist: 0, invalidated: 0, sync: 0, focus: 0};
    const a: any = {id: 'A', messages: [{role: 'user'}], profileId: 'a', modelId: 'one'};
    const b: any = {...a, id: 'B'};
    let current = a;
    const backend = {
        AIConfigRead: async () => { calls.read++; return disk; },
        AIConfigWrite: async (text: string) => { calls.write++; disk = text; },
    };
    const mode = {isMock: false, mockEmpty: false};
    let config: any = normalizeAIConfig(initial(), mode);
    const get = () => config;
    const plugins = [{id: 'plug', pluginAI: true, models: [{id: 'p'}]}];
    function open() {
        const lifecycle = createAISettingsLifecycle({
            config: {...mode, get, replace: next => { config = next; }},
            backend,
            sessions: {
                listLoaded: () => false, isOpen: () => true, current: () => current, list: () => [a, b],
                activeId: () => current.id, lastRenderedId: () => '', workspaceKey: () => '',
            },
            plugins: {accounts: () => plugins, invalidateSkillsCache: () => { calls.invalidated++; }},
            ui: {
                adopt: () => false, renderMessages: noop, refreshSessionUI: noop, stickBottom: noop,
                refreshSettingsPane: noop, refreshChatSettings: noop, refreshPromptSettings: noop,
                renderProfileSelect: noop, composer: noop, refreshSystemPromptEstimate: noop,
                flash: noop, notifyFailure: (title, detail) => assert.fail(title + ': ' + detail),
            },
            window: {events, floating: true, anyStreaming: () => { calls.focus++; return true; }},
            effects: {
                onSaved: () => { calls.saved++; },
                syncCatalog: async () => { calls.sync++; }, loadImagePolicy: async () => {},
            },
        });
        const {modelActions} = createAIModelSelection({
            el: {} as any, getConfig: get, saveConfig: lifecycle.saveAIConfig, appendNote: noop, catalogMatch: () => null,
            session: {current: () => current, persist: () => { calls.persist++; }, isOpen: () => true},
            maybeAutoCompact: noop,
            ui: {profileSelect: noop, settingsPane: noop, composer: noop, modelList: noop,
                messages: noop, stats: noop, ctxBanner: noop, closePicker: noop, flash: noop},
        });
        return {lifecycle, modelActions};
    }
    return {open, calls, a, b, events, get, disk: () => JSON.parse(disk), select: id => { current = id === 'B' ? b : a; }};
}

test('启动去重；切模型只持久化当前会话并写一次配置；普通默认、思考强度只写会话覆盖', async () => {
    const h = harness(), {lifecycle, modelActions} = h.open();
    await Promise.all([lifecycle.whenConfigReady(), lifecycle.whenConfigReady()]);
    assert.equal(h.calls.read, 1);
    assert.equal(h.calls.sync, 1);
    assert.equal(h.get().profiles.length, 2);
    modelActions.switchModel('a', 'two');
    await lifecycle.cfgWriter.waitForWrites();
    assert.deepEqual([h.calls.write, h.calls.saved, h.calls.persist], [1, 1, 1]);
    assert.deepEqual([h.a.modelId, h.b.modelId, h.disk().activeModelId], ['two', 'one', 'two']);
    assert.equal(h.disk().profiles.some(item => item.pluginAI), false);
    h.select('B');
    const profile = h.get().profiles[0];
    modelActions.setReasoningLevelFor(profile, profile.models[0], 'high');
    await lifecycle.cfgWriter.waitForWrites();
    assert.deepEqual([h.calls.write, h.calls.saved, h.calls.persist], [1, 1, 2]);
    assert.deepEqual([h.a.modelId, h.b.modelId], ['two', 'one']);
    assert.deepEqual(h.b.reasoningOverride, {profileId: 'a', modelId: 'one', level: 'high'}, '思考强度只写当前会话');
    assert.equal(h.a.reasoningOverride, undefined, '另一会话不受影响');
    lifecycle.dispose();
    h.get().activeModelId = 'one';
    const reopened = h.open();
    await reopened.lifecycle.whenConfigReady();
    assert.equal(h.get().activeModelId, 'two');
    assert.equal(h.get().profiles[0].models[0].reasoningEffort, '');
    assert.equal(h.disk().profiles[0].models[0].reasoningEffort, '', '共享模型条目没落档位');
    assert.equal(h.calls.write, 1);
    reopened.lifecycle.dispose();
});

test('插件通知及浮窗聚焦只通知活动实例；流式期间聚焦不发配置读取', async () => {
    const h = harness(), first = h.open();
    const fire = () => {
        h.events.dispatchEvent(new Event('cadt-plugins-loaded'));
        h.events.dispatchEvent(new Event('focus'));
    };
    fire();
    assert.equal(h.get().profiles.length, 1, '磁盘未就绪不混入派生配置');
    assert.equal(h.calls.read, 0);
    first.lifecycle.dispose();
    fire();
    assert.equal(h.calls.invalidated, 1);
    assert.equal(h.calls.focus, 1);
    const next = h.open();
    await next.lifecycle.whenConfigReady();
    fire();
    assert.equal(h.calls.focus, 2);
    assert.equal(h.calls.invalidated, 2);
    assert.equal(h.calls.read, 1);
    assert.equal(h.calls.write, 0);
    next.lifecycle.dispose();
});

test('显示设置：字体有上下限，应用两次不额外重绘，待保存值在销毁前落一次', () => {
    const props = new Map(), classes = new Map();
    const panel: any = {
        style: {setProperty: (key, value) => props.set(key, value)},
        classList: {toggle: (key, value) => classes.set(key, value)},
    };
    let saved = 0, rendered = 0;
    const settings = {aiChatFont: 12, aiChatFontEn: 'ui:a', aiToolChainStyle: 'quote'};
    const opt: any = {chatFont: {}, chatFontVal: {}};
    const d = createAISettingsDisplay({
        settings, panel, opt, fonts: () => ({latin: [{id: 'a', family: 'Example'}]}), saveSettings: () => { saved++; },
        view: {applyPanelSide: noop, isOpen: () => true, renderMessages: () => { rendered++; }, updateSendState: noop,
            positionOverlays: noop, renderQuotaPill: noop, refreshSessionRail: noop, refreshSystemPromptEstimate: noop},
    });
    d.setAIChatFont(50, {deferSave: true});
    assert.equal(props.get('--ai-chat-font'), '32px');
    assert.match(props.get('--ai-chat-font-family'), /^Example, /);
    assert.equal(classes.get('ai-tool-chain-quote'), true);
    d.setAIChatFont(1);
    d.applyPanelSettings();
    assert.deepEqual([saved, rendered, settings.aiChatFont, opt.chatFontVal.value], [1, 1, 10, '10']);
    d.dispose();
    assert.equal(saved, 1);
    d.setAIChatFont(14, {deferSave: true});
    d.dispose();
    d.dispose();
    assert.equal(saved, 2);
});

test('用量请求保留点击时锚点，面板关闭后迟到的响应不再创建浮层或刷新余额', async () => {
    let release: (value: any) => void;
    const response = new Promise(resolve => { release = resolve; });
    let refreshes = 0;
    const controls = createAISettingsControls({
        surface: {el: {}, settings: {}, opt: {}, currentSession: () => null},
        commands: {}, models: {},
        quota: {backend: () => ({}), refreshUsageLine: () => { refreshes++; }, sessionModelRef: () => ({profile: null}), flash: noop},
    } as any);
    const displayed: any[] = [];
    (controls.usageQuota() as any).queryAccountUsage = () => response;
    (controls.menusMod as any).showUsagePopover = (_p, _s, anchor) => displayed.push(anchor);
    const element = {}, event: any = {currentTarget: element};
    const first = controls.queryUsageForAccount({id: 'a'}, event);
    event.currentTarget = null;
    release!({items: []});
    await first;
    assert.deepEqual(displayed, [element]);
    assert.equal(refreshes, 1);
    const late = controls.queryUsageForAccount({id: 'a'}, event);
    controls.dispose();
    await late;
    assert.equal(refreshes, 1);
    assert.equal(displayed.length, 1);
});
