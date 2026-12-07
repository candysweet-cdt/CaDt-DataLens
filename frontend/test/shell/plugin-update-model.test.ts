// plugin-update-model.test.ts：plugin/update/plugin-update-model.ts 的纯逻辑测试（node:test，无 DOM / 无网络）。
// 覆盖市场条目 → 可更新列表的过滤口径、id 兜底、已提示记录比较与消息文案。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    pluginIdOf,
    pluginUpdateMessage,
    pluginUpdatesFromMarket,
    unnotifiedPluginUpdates,
} from '../../src/plugin/update/plugin-update-model.ts';

test('pluginIdOf：id 优先，缺失时取仓库名最后一段', () => {
    assert.equal(pluginIdOf({id: 'bak-json', repo: 'org/other'}), 'bak-json');
    assert.equal(pluginIdOf({repo: 'org/bak-json'}), 'bak-json');
    assert.equal(pluginIdOf({repo: 'org/nested/name'}), 'name');
    assert.equal(pluginIdOf({}), '');
    assert.equal(pluginIdOf(null), '');
});

test('pluginUpdatesFromMarket：只收「已安装且市场版本更高」', () => {
    const items = [
        {id: 'a', name: 'A', version: '1.1.0', installed: true, installedVersion: '1.0.0'},
        {id: 'b', name: 'B', version: '1.0.0', installed: true, installedVersion: '1.0.0'},
        {id: 'c', name: 'C', version: '0.9.0', installed: true, installedVersion: '1.0.0'},
        {id: 'd', name: 'D', version: '2.0.0', installed: false},
        {id: 'e', name: 'E', version: '2.0.0', installed: true, installedVersion: ''},
        {id: 'f', name: 'F', installed: true, installedVersion: '1.0.0'},
        {repo: 'org/g', name: 'G', version: '3.0.0', installed: true, installedVersion: '2.0.0'},
        null,
        'bad',
    ];
    assert.deepEqual(pluginUpdatesFromMarket(items), [
        {id: 'a', name: 'A', version: '1.1.0', installedVersion: '1.0.0'},
        {id: 'g', name: 'G', version: '3.0.0', installedVersion: '2.0.0'},
    ]);
});

test('pluginUpdatesFromMarket：非数组输入给空列表', () => {
    assert.deepEqual(pluginUpdatesFromMarket(null), []);
    assert.deepEqual(pluginUpdatesFromMarket({}), []);
    assert.deepEqual(pluginUpdatesFromMarket('x'), []);
});

test('unnotifiedPluginUpdates：同一插件同一版本不再提示，版本变化才提示', () => {
    const updates = [
        {id: 'a', name: 'A', version: '1.1.0', installedVersion: '1.0.0'},
        {id: 'b', name: 'B', version: '2.0.0', installedVersion: '1.0.0'},
    ];
    assert.deepEqual(unnotifiedPluginUpdates(updates, null), updates);
    assert.deepEqual(unnotifiedPluginUpdates(updates, {a: '1.1.0'}), [updates[1]]);
    assert.deepEqual(unnotifiedPluginUpdates(updates, {a: '1.0.0', b: '2.0.0'}), [updates[0]]);
    assert.deepEqual(unnotifiedPluginUpdates(updates, {a: '1.1.0', b: '2.0.0'}), []);
    assert.deepEqual(unnotifiedPluginUpdates([], {a: '1.1.0'}), []);
});

test('pluginUpdateMessage：标题给总数，正文最多列 3 个', () => {
    const two = [
        {id: 'a', name: 'A', version: '1.1.0', installedVersion: '1.0.0'},
        {id: 'b', name: 'B', version: '2.0.0', installedVersion: '1.0.0'},
    ];
    const msg = pluginUpdateMessage(two);
    assert.equal(msg.title, '2 个插件有新版本');
    assert.match(msg.body, /A v1\.1\.0（当前 v1\.0\.0）/);
    assert.match(msg.body, /B v2\.0\.0（当前 v1\.0\.0）/);
    assert.match(msg.body, /设置 → 插件 → 市场/);

    const many = Array.from({length: 5}, (_, i) => ({
        id: 'p' + i, name: 'P' + i, version: '1.1.0', installedVersion: '1.0.0',
    }));
    const long = pluginUpdateMessage(many);
    assert.equal(long.title, '5 个插件有新版本');
    assert.match(long.body, /P0/);
    assert.match(long.body, /P2/);
    assert.doesNotMatch(long.body, /P3/);
    assert.match(long.body, /等 5 个/);
});
