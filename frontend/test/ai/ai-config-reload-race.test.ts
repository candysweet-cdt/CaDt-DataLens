// ai-config-reload-race.test.ts：配置热重读与本地保存的并发回归。
//
// B43 起 reload 的实现搬进 ai/config/ai-config-boot.ts，这里直接构造模块并注入桩
//（不再用 new Function 执行切片源码）——断言意图不变：迟到旧快照不得覆盖新会话 / 新设置。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {setImmediate} from 'node:timers/promises';
import {createAIConfigBoot} from '../../src/ai/config/ai-config-boot.ts';
import {rememberActiveSession as realRememberActiveSession, activeSessionKey as realActiveSessionKey} from '../../src/ai/session/ai-session-scope.ts';

function deferred() {
    let resolve;
    const promise = new Promise((done) => { resolve = done; });
    return {promise, resolve};
}

function createHarness(options) {
    const opts = options || {};
    const state = {
        config: opts.config,
        applied: 0,
        refreshed: 0,
        writeChain: opts.writeChain || Promise.resolve(),
        // 世代号与读取序号：reload 必须在正确的时点去问它们
        readSeq: 0,
        mutationSeq: 0,
        // 读盘次数计数：由 backend.readConfig 桩自增，仅用于观察读取时机
        readCalls: 0,
    };
    // 预热：让 bootstrap 走「磁盘模式关闭」的早退分支（不读盘、不应用配置），
    // 之后再把 useDisk 恢复——否则预热会污染 readCalls / applied 的计数。
    let warming = true;
    const boot = createAIConfigBoot({
        // 桩只覆盖本用例实际走到的 writer 端口；接口其余成员（save/noteLoaded 等）
        // 不在热重读竞态的断言路径上，用 as any 放过完整形状检查
        writer: {
            useDisk: () => !warming,
            markLoaded: () => {},
            markLoadAt: () => {},
            isFresh: () => false,
            beginRead: () => ++state.readSeq,
            isReadCurrent: (seq) => seq === state.readSeq,
            mutationVersion: () => state.mutationSeq,
            waitForWrites: () => state.writeChain,
            noteReloaded: () => {},
            setSealedBroken: () => {},
        } as any,
        config: {
            get: () => state.config,
            replace: (next) => { state.config = next; },
            normalize: (value) => value,
            snapshotForSave: () => state.config,
        },
        backend: {
            readConfig: () => {
                state.readCalls = (state.readCalls || 0) + 1;
                return opts.read();
            },
        },
        sessions: {
            listLoaded: () => true,
            isOpen: () => true,
            current: () => null,
            list: () => opts.sessions || [],
            // 热重读视图保留：activeSessionId 从「本地 config」现算（替换后即新值）
            activeId: () => {
                const cfg = state.config;
                if (!cfg) return '';
                const map = (cfg.activeSessionByWorkspace && typeof cfg.activeSessionByWorkspace === 'object')
                    ? cfg.activeSessionByWorkspace : {};
                return map.w || cfg.activeSessionId || '';
            },
            // 游标随渲染器走（chat/ai-transcript-view.ts），这里给最小端口
            lastRenderedId: () => opts.viewedId || '',
            // 写回本工作区条目：键只认绑定工作区（activeSessionKey），活动文件不参与
            workspaceKey: () => realActiveSessionKey({workspaceFolder: 'w', activeFile: null}),
            rememberActive: (cfg, key, id) => realRememberActiveSession(cfg, key, id),
        },
        ui: {
            applyLoaded: () => { state.applied += 1; },
            adopt: () => { state.refreshed += 1; return true; },
            refreshSessionUI: () => {},
            renderMessages: () => {},
            composer: () => {},
            stickBottom: () => {},
            flash: () => {},
        },
    });
    const ready = boot.whenReady();
    warming = false;

    const api = {
        ready,
        reload: () => boot.reload(),
        setConfig: (next) => { state.config = next; },
        markMutation: () => { state.mutationSeq += 1; },
        setWriteChain: (next) => { state.writeChain = next; },
        current: () => state.config,
    };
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

// 热重读视图保留：config 整体替换会让 activeSessionId() 翻到磁盘值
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
    // 保存入口已迁 core/ai-settings/config-writer.ts（兼容转发保留旧路径）：不变量不变——先推进写世代，再排队。
    const writer = readFileSync(new URL('../../src/core/ai-settings/config-writer.ts', import.meta.url), 'utf8');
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
