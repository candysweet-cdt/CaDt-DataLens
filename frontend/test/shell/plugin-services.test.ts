// 插件后台服务注册表护栏（cadt.registerService）：注册 → 规范化 → buildServiceSpecs →
// 插件重载清空 → 非法注册报错 → 服务操作转发 backend。进程真正启停在 Go 侧，
// 本模块只管声明与转发，测试锁住这层契约。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
    bindServiceBackend, buildServiceSpecs, clearPluginServices, createServiceWriteAttribution, getPluginServices,
    registerPluginService, runningServicesFor, serviceLogs, serviceStatus, startService, stopService,
} from '../../src/plugin/registries/plugin-services.ts';

const backend = (calls) => ({
    AppServiceStart: async (id) => calls.push(['start', id]),
    AppServiceStop: async (id) => calls.push(['stop', id]),
    AppServiceStatus: async (id) => ({id, state: 'running', pid: 1}),
    AppServiceLogs: async (id) => ['log-' + id],
});

test('服务注册：规范化 cwd/默认值 + 全局 id 拼接', () => {
    clearPluginServices();
    const rec = registerPluginService('myplugin', 'D:/plugins/myplugin', {
        id: 'server', exe: 'python', args: ['main.py', 'serve'],
    });
    assert.equal(rec.fullId, 'myplugin-server');
    assert.equal(rec.spec.cwd, 'D:/plugins/myplugin', 'cwd 为空回退插件目录');
    assert.equal(rec.spec.autoStart, false);
    assert.equal(rec.spec.pollIntervalMs, 3000);
    assert.equal(rec.spec.logCapBytes, 262144);
    assert.equal(rec.spec.healthURL, '');
    assert.equal(getPluginServices().length, 1);
});

test('服务注册：相对 cwd 以插件目录为基准', () => {
    clearPluginServices();
    const rec = registerPluginService('p', 'D:/plugins/p', {id: 's', exe: 'python', cwd: 'server'});
    assert.equal(rec.spec.cwd, 'D:/plugins/p/server');
});

test('服务注册：非法声明报错', () => {
    clearPluginServices();
    assert.throws(() => registerPluginService('p', 'd', {id: 'BAD', exe: 'x'}), /id 无效/);
    assert.throws(() => registerPluginService('p', 'd', {id: 's'}), /缺少 exe/);
    assert.throws(() => registerPluginService('p', 'd', {id: 's', exe: 'x', healthURL: 'ftp://x'}), /healthURL/);
    assert.equal(getPluginServices().length, 0);
});

test('服务注册：重复 id 报错 + 重载清空', () => {
    clearPluginServices();
    registerPluginService('p', 'd', {id: 's', exe: 'x'});
    assert.throws(() => registerPluginService('p', 'd', {id: 's', exe: 'y'}), /已注册/);
    clearPluginServices();
    assert.equal(getPluginServices().length, 0);
});

test('buildServiceSpecs：id 换成全局 id，字段透传', () => {
    clearPluginServices();
    registerPluginService('p', 'D:/p', {id: 's', exe: 'python', args: ['a'], autoStart: true, healthURL: 'http://x'});
    const specs = buildServiceSpecs();
    assert.equal(specs.length, 1);
    assert.equal(specs[0].id, 'p-s');
    assert.equal(specs[0].autoStart, true);
    assert.equal(specs[0].healthURL, 'http://x');
    assert.deepEqual(specs[0].args, ['a']);
});

test('服务操作：按插件内短 id 转发到 backend 全局 id', async () => {
    clearPluginServices();
    const calls = [];
    bindServiceBackend(backend(calls));
    registerPluginService('p', 'd', {id: 's', exe: 'x'});
    await startService('p', 's');
    await stopService('p', 's');
    assert.deepEqual(calls, [['start', 'p-s'], ['stop', 'p-s']]);
    const st = await serviceStatus('p', 's');
    assert.equal(st.id, 'p-s');
    assert.equal(st.state, 'running');
    assert.deepEqual(await serviceLogs('p', 's'), ['log-p-s']);
    // 未注册的短 id 应 reject
    await assert.rejects(() => startService('p', 'missing'), /未注册/);
});

test('服务操作：未绑定 backend 时 reject', async () => {
    clearPluginServices();
    bindServiceBackend(null);
    registerPluginService('p', 'd', {id: 's', exe: 'x'});
    await assert.rejects(() => startService('p', 's'), /不支持/);
});

// 三原语：requires（运行时探测 + 版本下限）/ ports（宿主分配端口注入）/
// pluginDir（自带 runtime 的查找根，cwd 可能已指向 server/ 子目录）。
test('服务注册：requires / ports / pluginDir 透传', () => {
    clearPluginServices();
    const rec = registerPluginService('p', 'D:/plugins/p', {
        id: 's', exe: 'node', cwd: 'server',
        healthURL: 'http://127.0.0.1:{PORT}/v1/models',
        requires: [{name: 'node', minVersion: '24.9'}],
        ports: [{env: 'PORT', health: true}],
    });
    assert.equal(rec.spec.pluginDir, 'D:/plugins/p');
    assert.equal(rec.spec.cwd, 'D:/plugins/p/server');
    assert.deepEqual(rec.spec.requires, [{name: 'node', minVersion: '24.9'}]);
    assert.deepEqual(rec.spec.ports, [{env: 'PORT', health: true}]);

    // 未声明时是空数组：buildServiceSpecs 直接展开，形状稳定
    const plain = registerPluginService('q', 'D:/q', {id: 't', exe: 'x'});
    assert.deepEqual(plain.spec.requires, []);
    assert.deepEqual(plain.spec.ports, []);
});

test('服务注册：requires / ports 非法声明报错', () => {
    clearPluginServices();
    assert.throws(
        () => registerPluginService('p', 'd', {id: 's', exe: 'x', requires: [{name: '../evil'}]}),
        /依赖名无效/,
    );
    assert.throws(
        () => registerPluginService('p', 'd', {id: 's', exe: 'x', requires: [{name: 'node', minVersion: '--help'}]}),
        /版本号无效/,
    );
    assert.throws(
        () => registerPluginService('p', 'd', {id: 's', exe: 'x', ports: [{env: '1BAD'}]}),
        /环境变量名无效/,
    );
    assert.throws(
        () => registerPluginService('p', 'd', {
            id: 's', exe: 'x', healthURL: 'http://x', ports: [{env: 'PORT', health: true}],
        }),
        /没有 \{PORT\} 占位/,
    );
    assert.throws(
        () => registerPluginService('p', 'd', {
            id: 's', exe: 'x', healthURL: 'http://x:{PORT}',
            ports: [{env: 'A', health: true}, {env: 'B', health: true}],
        }),
        /只能有一个端口绑定 health/,
    );
});

// 写盘归因：sidecar 是独立进程，宿主只能事后按「运行中的服务 × cwd 前缀」
// 做启发式归因。这条只影响提示文案，不改任何重载 / 冲突判定。
test('写盘归因：runningServicesFor 按 cwd 前缀命中运行中的服务', () => {
    clearPluginServices();
    registerPluginService('p', 'D:/plugins/p', {id: 'server', exe: 'node', cwd: 'server'});

    // 未运行 → 不算（仅注册不产生归因）
    assert.deepEqual(
        runningServicesFor('D:/plugins/p/server/out/ch1.md', [{id: 'p-server', state: 'stopped'}]),
        [],
    );
    // 运行中 + 前缀命中
    const hit = runningServicesFor('D:/plugins/p/server/out/ch1.md', [{id: 'p-server', state: 'running'}]);
    assert.equal(hit.length, 1);
    assert.equal(hit[0].pluginId, 'p');
    assert.equal(hit[0].fullId, 'p-server');
    // 反斜杠 / 大小写等价
    assert.equal(
        runningServicesFor('d:\\plugins\\p\\server\\OUT\\ch1.md', [{id: 'p-server', state: 'running'}]).length,
        1,
    );
    // 前缀边界：server2 不在 server 内
    assert.equal(
        runningServicesFor('D:/plugins/p/server2/x.md', [{id: 'p-server', state: 'running'}]).length,
        0,
    );
    // 服务根自身算命中
    assert.equal(
        runningServicesFor('D:/plugins/p/server', [{id: 'p-server', state: 'running'}]).length,
        1,
    );
    // 空路径 / 空状态列表不炸
    assert.deepEqual(runningServicesFor('', [{id: 'p-server', state: 'running'}]), []);
    assert.deepEqual(runningServicesFor('D:/plugins/p/server/x.md', null), []);
});

test('写盘归因接线（源码守卫）：main.js 在 workspace-changed 分支调用归因', () => {
    const main = readFileSync(new URL('../../src/main.ts', import.meta.url), 'utf8');
    const events = readFileSync(new URL('../../src/shell/windows/window-events.ts', import.meta.url), 'utf8');
    assert.match(main, /installWorkspaceEvents\(\{[\s\S]*?attributePluginServiceWrites: createServiceWriteAttribution\(/);
    assert.match(events, /onWorkspace\('workspace-changed'[\s\S]*?deps\.attributePluginServiceWrites\(payload\)/);
    // 归因实现下沉 plugin-services.ts（第 4 批）：组合根只留工厂接线
    assert.match(main, /createServiceWriteAttribution\(\{/);
    const svc = readFileSync(new URL('../../src/plugin/registries/plugin-services.ts', import.meta.url), 'utf8');
    assert.match(svc, /runningServicesFor\(root \+ '\/' \+ rel, list\)/);
    // 归因只补提示，不能因此改变重载 / 冲突判定：既有调用必须原样还在
    assert.match(events, /deps\.handleExternalDocChanges\(payload\)/);
});

test('写盘归因工厂：运行中服务 cwd 前缀命中 → 防抖后 flash 提示', async () => {
    clearPluginServices();
    registerPluginService('alpha', 'D:/ws/repo/services/alpha', {id: 'srv', exe: 'x'});
    const flashes = [];
    const attr = createServiceWriteAttribution({
        get backend() { return {AppServiceList: async () => [{id: 'alpha-srv', state: 'running'}]}; },
        get flash() { return (msg) => flashes.push(msg); },
    });
    attr({root: 'D:/ws/repo', paths: ['services/alpha/data/x.json']});
    await new Promise((r) => setTimeout(r, 450)); // 防抖 400ms
    assert.equal(flashes.length, 1);
    assert.match(flashes[0], /alpha/);
    assert.match(flashes[0], /后台服务修改了工作区文件/);
});

test('写盘归因工厂：未命中 / overflow / 空 root / 无 payload 都不提示', async () => {
    clearPluginServices();
    registerPluginService('alpha', 'D:/ws/repo/services/alpha', {id: 'srv', exe: 'x'});
    const flashes = [];
    const attr = createServiceWriteAttribution({
        get backend() { return {AppServiceList: async () => [{id: 'alpha-srv', state: 'running'}]}; },
        get flash() { return (msg) => flashes.push(msg); },
    });
    attr({root: 'D:/ws/repo', paths: ['other/x.json']});                        // 前缀未命中
    attr({root: 'D:/ws/repo', paths: ['services/alpha/x.md'], overflow: true}); // 溢出事件不做归因
    attr({root: '', paths: ['services/alpha/x.md']});                           // 无 root
    attr(null);                                                                 // 无 payload
    await new Promise((r) => setTimeout(r, 450)); // 防抖 400ms
    assert.equal(flashes.length, 0);
});
