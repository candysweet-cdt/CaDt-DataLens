// plugin-update-check.test.ts：plugin/update/plugin-update-check.ts 的行为测试（node:test）。
// 无 DOM：document 未定义时角标分支直接跳过，这里验证网络检查 / 24h 缓存 / 消息去重 / 静默失败。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createPluginUpdateCheck, PLUGIN_UPDATE_CHECK_INTERVAL_MS} from '../../src/plugin/update/plugin-update-check.ts';
import {PLUGIN_UPDATE_CHECK_KEY} from '../../src/core/storage-keys.ts';

function installStorage() {
    const map = new Map<string, string>();
    (globalThis as any).localStorage = {
        getItem: (k: string) => (map.has(k) ? map.get(k) : null),
        setItem: (k: string, v: string) => { map.set(k, String(v)); },
        removeItem: (k: string) => { map.delete(k); },
        key: (i: number) => Array.from(map.keys())[i] ?? null,
        get length() { return map.size; },
        clear: () => map.clear(),
    };
    return map;
}

const market = [
    {id: 'a', name: 'A 插件', version: '1.1.0', installed: true, installedVersion: '1.0.0'},
    {id: 'b', name: 'B 插件', version: '1.0.0', installed: true, installedVersion: '1.0.0'},
    {id: 'c', name: 'C 插件', version: '2.0.0', installed: false},
];

function makeCheck(opts: { market?: unknown; fail?: boolean; settings?: any; storage?: Map<string, string>; } = {}) {
    const storage = opts.storage || installStorage();
    const messages: any[] = [];
    const logs: string[] = [];
    let calls = 0;
    const backend = {
        GetPluginMarket: async () => {
            calls += 1;
            if (opts.fail) throw new Error('network down');
            return opts.market === undefined ? market : opts.market;
        },
    };
    const check = createPluginUpdateCheck({
        backend,
        settings: opts.settings || {},
        addMessage: (m: any) => messages.push(m),
        logFrontend: (_level: string, message: string) => logs.push(message),
    });
    return {check, messages, logs, storage, calls: () => calls};
}

function readCache(storage: Map<string, string>) {
    const raw = storage.get(PLUGIN_UPDATE_CHECK_KEY);
    return raw ? JSON.parse(raw) : null;
}

test('首次检查：只提示可更新条目，写缓存并记录 notified', async () => {
    const {check, messages, storage} = makeCheck();
    await check.check();
    assert.equal(messages.length, 1);
    assert.match(messages[0].title, /^1 个插件有新版本$/);
    assert.equal(messages[0].actionId, 'open-plugin-market');
    assert.match(messages[0].body, /A 插件 v1\.1\.0（当前 v1\.0\.0）/);
    const cache = readCache(storage);
    assert.equal(cache.items.length, 1);
    assert.equal(cache.notified.a, '1.1.0');
    assert.ok(cache.at > 0);
});

test('同版本再次检查不再提示；插件升级到新版本后重新提示', async () => {
    const {check, messages, storage} = makeCheck();
    await check.check();
    assert.equal(messages.length, 1);
    await check.check();
    assert.equal(messages.length, 1);
    // 市场出了更高版本 → notified 里的旧版本不再匹配，重新提示
    const upgraded = [Object.assign({}, market[0], {version: '1.2.0'})];
    const next = makeCheck({market: upgraded, storage});
    await next.check.check();
    assert.equal(next.messages.length, 1);
    assert.match(next.messages[0].title, /^1 个插件有新版本$/);
});

test('syncFromMarket：不发消息但写缓存与 notified（用户在面板已看到）', async () => {
    const {check, messages, storage} = makeCheck();
    check.syncFromMarket(market);
    assert.equal(messages.length, 0);
    const cache = readCache(storage);
    assert.equal(cache.items.length, 1);
    assert.equal(cache.notified.a, '1.1.0');
    // 之后启动检查也不会重复提示同一版本
    await check.check();
    assert.equal(messages.length, 0);
});

test('24h 内启动只用缓存，不再请求市场', async () => {
    const {check, messages, storage, calls} = makeCheck();
    await check.check();
    assert.equal(calls(), 1);
    const newest = makeCheck({storage});
    newest.check.maybeCheckOnStartup();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(newest.calls(), 0);
    assert.equal(newest.messages.length, 0);
    assert.ok(readCache(storage));
});

test('缓存过期（超 24h）后启动会重新检查', async () => {
    const storage = installStorage();
    storage.set(PLUGIN_UPDATE_CHECK_KEY, JSON.stringify({
        at: Date.now() - PLUGIN_UPDATE_CHECK_INTERVAL_MS - 1000,
        items: [],
        notified: {},
    }));
    const {check, calls} = makeCheck({storage});
    check.maybeCheckOnStartup();
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls(), 1);
});

test('检查失败：不写缓存、不发消息、只记调试日志', async () => {
    const {check, messages, logs, storage} = makeCheck({fail: true});
    await check.check();
    assert.equal(messages.length, 0);
    assert.equal(storage.get(PLUGIN_UPDATE_CHECK_KEY), undefined);
    assert.equal(logs.length, 1);
    assert.match(logs[0], /插件更新检查失败/);
});

test('关闭「启动时自动检查更新」后：启动不请求、面板同步不落缓存', async () => {
    const {check, messages, storage, calls} = makeCheck({settings: {autoCheckUpdate: false}});
    check.maybeCheckOnStartup();
    check.syncFromMarket(market);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls(), 0);
    assert.equal(messages.length, 0);
    assert.equal(storage.get(PLUGIN_UPDATE_CHECK_KEY), undefined);
});
