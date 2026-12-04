// plugin-command-host.test.mjs：插件命令宿主（plugin/commands/plugin-command-host.ts）的契约。
// pluginEditorMenuItems 从 main.ts 下沉：编辑器右键菜单里的插件命令项在这里组装，
// 编辑器域只负责展开（不依赖插件域）。
import test from 'node:test';
import assert from 'node:assert/strict';

import {initPluginRuntime, loadPlugins} from '../../src/plugin/plugins.ts';
import {createPluginCommandHost} from '../../src/plugin/commands/plugin-command-host.ts';

const source = (code) => ({GetPluginSources: async () => [{id: 'p1', name: 'P1', code}]});

/** 最小宿主依赖：env / runner 需要的取值函数都给空值，本测试只关心菜单项的组装。 */
function makeHost() {
    return createPluginCommandHost({
        currentMode: () => 'code',
        editor: () => null,
        textArea: () => null,
        file: () => null,
        settings: () => ({}),
        workspace: () => '',
        isDocReadOnly: () => false,
        flash: () => {},
        openVirtualDoc: () => {},
        markDocDirty: () => {},
        updateStatus: () => {},
    });
}

test.after(async () => { await loadPlugins({GetPluginSources: async () => []}); });

test('没有插件命令时不加分隔线，返回空数组', async () => {
    initPluginRuntime({});
    await loadPlugins({GetPluginSources: async () => []});
    assert.deepEqual(makeHost().pluginEditorMenuItems(), []);
});

test('只收 editorContext 命令；when 不满足的不出现；有命令时最前面加一条分隔线', async () => {
    initPluginRuntime({});
    const errors = await loadPlugins(source(
        'cadt.addCommand({id: "fmt", label: "格式化选中内容", description: "格式化", icon: "wand", contexts: ["editorContext"], run() {}});' +
        'cadt.addCommand({id: "gated", label: "条件不满足", contexts: ["editorContext"], when: () => false, run() {}});' +
        'cadt.addCommand({id: "tool", label: "只在工具菜单", run() {}});'));
    assert.deepEqual(errors, []);

    const items = makeHost().pluginEditorMenuItems();
    assert.equal(items.length, 2, '分隔线 + 一条命令（when 不满足的与不属 editorContext 的都不算）');
    assert.equal(items[0].sep, true);
    assert.deepEqual(
        {label: items[1].label, description: items[1].description, icon: items[1].icon},
        {label: '格式化选中内容', description: '格式化', icon: 'wand'},
    );
    assert.equal(typeof items[1].action, 'function');
});

test('缺描述 / 图标的命令：对应字段为 undefined（不往菜单里塞空串）', async () => {
    initPluginRuntime({});
    await loadPlugins(source('cadt.addCommand({id: "bare", label: "裸命令", contexts: ["editorContext"], run() {}});'));
    const items = makeHost().pluginEditorMenuItems();
    assert.equal(items.length, 2);
    assert.equal(items[1].description, undefined);
    assert.equal(items[1].icon, undefined);
});
