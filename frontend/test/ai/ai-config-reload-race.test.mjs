// ai-config-reload-race.test.mjs：配置热重读与本地保存的并发回归。
// 直接执行 ai-panel.js 中的真实 reload 函数（依赖用最小桩注入），锁定「迟到旧快照
// 不得覆盖新会话 / 新设置」；另以源码接线守卫确认 saveAIConfig 会使在飞读取失效。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setImmediate} from 'node:timers/promises';
import {rememberActiveSession as realRememberActiveSession, activeIdAfterConfigReload as realActiveIdAfterConfigReload, activeSessionKey as realActiveSessionKey} from '../../src/ai/session/ai-session-scope.ts';

const panel = readFileSync(new URL('../../src/ai/ai-panel.js', import.meta.url), 'utf8');

function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return {promise, resolve};
}

function reloadFunctionSource() {
    const start = panel.indexOf('    async function reloadAIConfigFromDisk() {');
    const end = panel.indexOf('\n    // 浮窗是独立进程', start);
    assert.ok(start >= 0 && end > start, '找不到 reloadAIConfigFromDisk');
    return panel.slice(start, end);
}

function createHarness(options) {
    const opts = options || {};
    const state = {
        config: opts.config,
        readCalls: 0,
        applied: 0,
        refreshed: 0,
        writeChain: opts.writeChain || Promise.resolve(),
        // getLocalConfig：reload 函数体在替换 config 后暴露本地值给桩（见 new Function 前导）。
        getLocalConfig: null,
    };
    const deps = {
        initialConfig: opts.config,
        whenConfigReady: async () => {},
        configUseDisk: () => true,
        backend: {
            AIConfigRead: () => {
                state.readCalls += 1;
                return opts.read();
            },
        },
        normalizeAIConfig: (value) => value,
        // normalizeAIConfig 的 dev-mock 演示配置开关（宿主 createAIPanel 作用域里的同名常量）
        isMock: false,
        mockEmpty: false,
        cloneConfig: (value) => JSON.parse(JSON.stringify(value)),
        configForSave: () => state.config,
        applyLoadedAIConfig: () => { state.applied += 1; },
        syncPluginAIAccounts: () => {},
        refreshSettingsPane: () => {},
        refreshChatSettings: () => {},
        refreshPromptSettings: () => {},
        renderProfileSelect: () => {},
        updateComposerState: () => {},
        refreshSystemPromptEstimate: () => {},
        modelCatalog: {autoSync: async () => {}},
        imagePolicy: {load: async () => {}},
        adoptWorkspaceSession: () => { state.refreshed += 1; return true; },
        refreshSessionUI: () => {},
        windowWorkspacePath: () => 'W',
        aiWorkspaceKey: (value) => value,
        // 热重读写回本工作区条目：键只认绑定工作区（activeSessionKey），活动文件不参与。
        getWorkspaceContext: () => ({workspaceFolder: 'w', activeFile: null}),
        activeSessionKey: realActiveSessionKey,
        // 热重读视图保留（2026-11-29）：面板正在显示的会话（viewedId）与内存会话表。
        // activeSessionId / rememberActiveSession / activeIdAfterConfigReload 用真实现，
        // 只把「本地 config」经 getLocalConfig 暴露给读数桩。
        // 2026-12-03 提交 7：游标随渲染器走（chat/ai-transcript-view.ts），这里给最小端口。
        transcriptView: {lastRenderedId: () => opts.viewedId || ''},
        sessions: opts.sessions || [],
        sessionList: () => opts.sessions || [],
        activeSessionId: () => {
            const cfg = state.getLocalConfig ? state.getLocalConfig() : state.config;
            if (!cfg) return '';
            const map = (cfg.activeSessionByWorkspace && typeof cfg.activeSessionByWorkspace === 'object')
                ? cfg.activeSessionByWorkspace : {};
            return map.w || cfg.activeSessionId || '';
        },
        rememberActiveSession: realRememberActiveSession,
        activeIdAfterConfigReload: realActiveIdAfterConfigReload,
        initialState: state,
    };
    const names = Object.keys(deps);
    const api = new Function(...names, `
        let config = initialConfig;
        // S1：世代号 / 基线 / 写链已迁进 ai/config/ai-config-writer.ts。这里保留它们的
        // 最小实现，测试对象仍是 reload 函数体本身——它必须在正确的时点去问这些值。
        initialState.readSeq = 0;
        initialState.mutationSeq = 0;
        const cfgWriter = {
            beginRead: () => ++initialState.readSeq,
            isReadCurrent: (seq) => seq === initialState.readSeq,
            mutationVersion: () => initialState.mutationSeq,
            waitForWrites: () => initialState.writeChain,
            useDisk: () => true,
            isFresh: () => false,
            // noteReloaded 只记基线；UI 刷新是 applyLoadedAIConfig 的事，别在这里重复计数
            noteReloaded: () => {},
            setSealedBroken: () => {},
        };
        initialState.getLocalConfig = () => config;
        ${reloadFunctionSource()}
        return {
            reload: reloadAIConfigFromDisk,
            setConfig: (next) => { config = next; initialState.config = next; },
            markMutation: () => { initialState.mutationSeq += 1; },
            setWriteChain: (next) => { initialState.writeChain = next; },
            current: () => config,
        };
    `)(...names.map((name) => deps[name]));
    return {api, state};
}

const oldConfig = {activeSessionId: 'old', activeSessionByWorkspace: {w: 'old'}};
const newConfig = {activeSessionId: 'new', activeSessionByWorkspace: {w: 'new'}};

test('读取期间切到新会话：迟到旧快照不得把 currentSession 覆盖回老会话', async () => {
    const readResult = deferred();
    const readStarted = deferred();
    const {api, state} = createHarness({
        config: oldConfig,
        read: () => { readStarted.resolve(); return readResult.promise; },
    });
    const pending = api.reload();
    await readStarted.promise;
    api.setConfig(newConfig);
    api.markMutation(); // 等价于 newSession -> saveAIConfig
    readResult.resolve(JSON.stringify(oldConfig));
    await pending;
    assert.equal(api.current().activeSessionByWorkspace.w, 'new');
    assert.equal(state.applied, 0, '过期快照不能进入配置应用链');
    assert.equal(state.refreshed, 0, '不能因此触发会话视图回退');
});

test('没有本地变更：正常应用磁盘新配置', async () => {
    const readResult = deferred();
    const readStarted = deferred();
    const {api, state} = createHarness({
        config: oldConfig,
        read: () => { readStarted.resolve(); return readResult.promise; },
    });
    const pending = api.reload();
    await readStarted.promise;
    readResult.resolve(JSON.stringify(newConfig));
    await pending;
    assert.equal(api.current().activeSessionByWorkspace.w, 'new');
    assert.equal(state.applied, 1);
    assert.equal(state.refreshed, 1);
});

// 热重读视图保留（2026-11-29）：config 整体替换会让 activeSessionId() 翻到磁盘值
// （别的窗口最后一次写入，往往是正在运行的会话），面板正在显示的会话被静默偷走。
// 面板正在显示的会话仍在会话表时，重读必须把它写回本工作区条目。
test('热重读不偷视图：面板正在显示的会话写回本工作区条目', async () => {
    const readResult = deferred();
    const readStarted = deferred();
    const {api, state} = createHarness({
        config: oldConfig,
        viewedId: 'view',
        sessions: [{id: 'view'}, {id: 'old'}],
        read: () => { readStarted.resolve(); return readResult.promise; },
    });
    const pending = api.reload();
    await readStarted.promise;
    // 磁盘此刻是别的窗口写的 newConfig（W: 'new'），本窗口正看着 'view'
    readResult.resolve(JSON.stringify(newConfig));
    await pending;
    assert.equal(api.current().activeSessionByWorkspace.w, 'view', '视图指向必须保留');
    assert.equal(api.current().activeSessionId, 'view', '全局兼容值同步保留');
    assert.equal(state.applied, 1, '其余配置照常应用');
    assert.equal(state.refreshed, 1, 'adopt 照常兜底');
});

test('热重读：正在显示的会话已不存在 → 交给磁盘值走既有兜底', async () => {
    const readResult = deferred();
    const readStarted = deferred();
    const {api, state} = createHarness({
        config: oldConfig,
        viewedId: 'gone',
        sessions: [{id: 'old'}],
        read: () => { readStarted.resolve(); return readResult.promise; },
    });
    const pending = api.reload();
    await readStarted.promise;
    readResult.resolve(JSON.stringify(newConfig));
    await pending;
    assert.equal(api.current().activeSessionByWorkspace.w, 'new', '磁盘值不再被保留挡住');
    assert.equal(state.applied, 1);
});

test('并发读取乱序返回：只允许最新一次读取落地', async () => {
    const first = deferred();
    const second = deferred();
    const firstStarted = deferred();
    const secondStarted = deferred();
    let calls = 0;
    const {api, state} = createHarness({
        config: oldConfig,
        read: () => {
            calls += 1;
            if (calls === 1) { firstStarted.resolve(); return first.promise; }
            secondStarted.resolve();
            return second.promise;
        },
    });
    const pendingFirst = api.reload();
    await firstStarted.promise;
    const pendingSecond = api.reload();
    await secondStarted.promise;
    const latest = {activeSessionId: 'latest', activeSessionByWorkspace: {w: 'latest'}};
    second.resolve(JSON.stringify(latest));
    await pendingSecond;
    first.resolve(JSON.stringify(newConfig));
    await pendingFirst;
    assert.equal(api.current().activeSessionByWorkspace.w, 'latest');
    assert.equal(state.applied, 1, '旧读取必须整份丢弃');
});

test('重读先等已排队写盘：避免读到尚未落盘的新会话', async () => {
    const writeDone = deferred();
    const readResult = deferred();
    const readStarted = deferred();
    const {api} = createHarness({
        config: oldConfig,
        writeChain: writeDone.promise,
        read: () => { readStarted.resolve(); return readResult.promise; },
    });
    const pending = api.reload();
    await setImmediate();
    writeDone.resolve();
    await readStarted.promise;
    readResult.resolve(JSON.stringify(newConfig));
    await pending;
    assert.equal(api.current().activeSessionByWorkspace.w, 'new');
});

test('等待写盘期间又发生保存：放弃本次重读，不拿旧磁盘快照回滚', async () => {
    const writeDone = deferred();
    let reads = 0;
    const {api, state} = createHarness({
        config: oldConfig,
        writeChain: writeDone.promise,
        read: () => { reads += 1; return Promise.resolve(JSON.stringify(oldConfig)); },
    });
    const pending = api.reload();
    await setImmediate();
    api.setConfig(newConfig);
    api.markMutation();
    api.setWriteChain(Promise.resolve());
    writeDone.resolve();
    await pending;
    assert.equal(reads, 0, '等待期间出现新保存时不应再读旧快照');
    assert.equal(api.current().activeSessionByWorkspace.w, 'new');
    assert.equal(state.applied, 0);
});

test('save 在排队写盘前使在飞读取失效（S1 后核对 writer 模块）', () => {
    // 保存入口已迁 ai/config/ai-config-writer.ts：不变量不变——先推进写世代，再排队。
    const writer = readFileSync(new URL('../../src/ai/config/ai-config-writer.ts', import.meta.url), 'utf8');
    const start = writer.indexOf('    function save() {');
    const end = writer.indexOf('\n    /** 磁盘内容损坏', start);
    assert.ok(start >= 0 && end > start, '找不到 save()');
    const body = writer.slice(start, end);
    const invalidateAt = body.indexOf('mutationSeq += 1;');
    const sealedAt = body.indexOf('if (sealedBroken) {');
    const enqueueAt = body.indexOf('writeChain = writeChain');
    assert.ok(invalidateAt > 0, '保存必须增加配置写入世代');
    assert.ok(sealedAt > invalidateAt, '世代推进必须在 sealed 分支之前（分支里还会再推进一次）');
    assert.ok(enqueueAt > invalidateAt, '必须先让在飞读取失效，再排队写盘');
});
