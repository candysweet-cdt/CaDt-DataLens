// p5-settings-mode-sync.test.ts：SetOpenMode / SetCloseAction 改为可追踪写后的行为契约。
// 覆盖：慢写等待、拒写可见且拦退出、连续改值只落最后期望值、旧请求迟到失败不清新值状态、
// 重试成功清失败态、空闲预检不写。另用源码守卫钉住 settings-ui 的接线（不允许退回 fire-and-forget）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createTrackedBackendWrite} from '../../src/settings/runtime/settings-mode-sync.ts';
import {settleSettingsForClose} from '../../src/core/settings/close-settlement.ts';

const tick = (ms = 0) => new Promise<void>(resolve => setTimeout(resolve, ms));

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return {promise, resolve, reject};
}

type Harness = {
    sync: (value: string) => void;
    settle: () => boolean | Promise<boolean>;
    persisted: () => string;
    writes: () => number;
    flashes: () => Array<[string, boolean]>;
    gate: (d: ReturnType<typeof deferred<void>> | null) => void;
    fail: (value: boolean) => void;
};

function makeHarness(seed: string, overrides: any = {}): Harness {
    let persisted = seed;
    let writes = 0;
    let gate: ReturnType<typeof deferred<void>> | null = null;
    let fail = false;
    const flashes: Array<[string, boolean]> = [];
    const writer = createTrackedBackendWrite<string>({
        name: 'settings-test-mode',
        label: '测试模式',
        normalize: (value: string) => value,
        write: async (value: string) => {
            writes++;
            if (gate) await gate.promise;
            if (fail) throw Error('fixture denied');
            persisted = value;
        },
        flash: (message: string, isError?: boolean) => flashes.push([message, !!isError]),
        ...overrides,
    });
    return {
        sync: v => writer.sync(v),
        settle: () => writer.settle(),
        persisted: () => persisted,
        writes: () => writes,
        flashes: () => flashes,
        gate: d => { gate = d; },
        fail: v => { fail = v; },
    };
}

test('首次只建基线不写；空闲预检立即通过且不产生写入', async () => {
    const h = makeHarness('tab');
    h.sync('tab');
    assert.equal(h.writes(), 0, '首次同步不得写后端');
    assert.equal(h.settle(), true, '空闲退出预检应同步放行');
    assert.equal(h.writes(), 0, '空闲预检不得写后端');
});

test('慢写在途：预检等待，写成功后放行且只写一次', async () => {
    const h = makeHarness('tab');
    h.sync('tab');
    const gate = deferred<void>();
    h.gate(gate);
    h.sync('window');
    let settled = false;
    const closing = Promise.resolve(h.settle()).then(v => { settled = true; return v; });
    await tick(10);
    assert.equal(settled, false, '在途写必须被退出预检等待');
    gate.resolve(undefined);
    assert.equal(await closing, true, '写成功后应放行');
    assert.equal(h.persisted(), 'window');
    assert.equal(h.writes(), 1, '一次变更只写一次');
    assert.equal(await h.settle(), true, '空闲预检不得重复写');
    assert.equal(h.writes(), 1);
});

test('拒写：预检 false、可见错误、保留草稿；重试成功清失败态', async () => {
    const h = makeHarness('tab');
    h.sync('tab');
    h.fail(true);
    h.sync('window');
    assert.equal(await h.settle(), false, '拒写必须阻止退出静默放行');
    assert.equal(h.persisted(), 'tab', '未持久化不得假装成功');
    assert.ok(h.flashes().some(([message, error]) => error && message.includes('未保存')), '拒写应可见提示');
    // 退出预检对失败值只重试一次：首次预检 = 原始写 + 一次重试，共两次尝试。
    assert.equal(h.writes(), 2, '预检重试恰好一次');
    h.fail(false);
    const gate2 = deferred<void>();
    h.gate(gate2);
    const retry = Promise.resolve(h.settle());
    gate2.resolve(undefined);
    assert.equal(await retry, true, '退出预检应重试当前期望值一次');
    assert.equal(h.persisted(), 'window', '重试写入用户最后的修改');
    assert.equal(h.writes(), 3, '重试恰好再写一次');
    assert.equal(await h.settle(), true);
    assert.equal(h.writes(), 3, '重试成功后空闲预检不得重复写');
});

test('连续改值：串行追最后一次期望值，中途改值不写两次旧值', async () => {
    const h = makeHarness('tab');
    h.sync('tab');
    const gate = deferred<void>();
    h.gate(gate);
    h.sync('window');
    h.sync('ask');
    gate.resolve(undefined);
    assert.equal(await h.settle(), true, '最终期望值落盘后放行');
    assert.equal(h.persisted(), 'ask', '最终应落最后一次期望值');
    assert.equal(h.writes(), 2, '只应写两次：第一次 window、第二次 ask（不重复发旧值）');
});

test('旧请求迟到失败：不得清掉新值的成功态，也不得把旧错误算到新值上', async () => {
    const h = makeHarness('tab');
    h.sync('tab');
    const gate = deferred<void>();
    void gate.promise.catch(() => {}); // 旧请求的拒绝由写者吞掉；夹具不应留下未处理拒绝
    h.gate(gate);
    h.sync('window');
    h.sync('ask'); // 新期望值排队，旧请求仍是 window
    h.gate(null); // 新请求不再挂在旧闸门上
    gate.reject(new Error('stale denied')); // 旧请求迟到失败
    assert.equal(await h.settle(), true, '旧请求失败后应继续追新期望值并成功');
    assert.equal(h.persisted(), 'ask', '新期望值应已落盘');
    const staleErrors = h.flashes().filter(([message, error]) => error && message.includes('stale denied'));
    assert.equal(staleErrors.length, 0, '旧请求的迟到失败不得作为可见错误报给用户');
    assert.equal(h.writes(), 2, 'window 一次 + ask 一次');
});

test('改回已持久化的值：失败态随之解除，不再写后端', async () => {
    const h = makeHarness('tab');
    h.sync('tab');
    h.fail(true);
    h.sync('window');
    assert.equal(await h.settle(), false);
    h.fail(false);
    h.sync('tab'); // 用户改回后端已保存的值
    assert.equal(h.writes(), 2, '改回已持久化的值不应再写（此前预检重试过一次）');
    assert.equal(h.settle(), true, '草稿等于后端真值时失败态解除');
});

test('退出结算表：登记的参与者名在预检聚合里生效', async () => {
    // 本文件 realm 里最后一个注册者是下面这个 writer；验证 settle() 经共享结算表可达。
    const h = makeHarness('exit');
    h.sync('exit');
    const gate = deferred<void>();
    h.gate(gate);
    h.sync('tray');
    const closing = settleSettingsForClose();
    await tick(5);
    gate.resolve(undefined);
    assert.equal(await closing, true, '共享结算表应等待本写者并放行');
});

test('源码守卫：settings-ui 的打开方式 / 关闭行为必须走可追踪写，不允许退回 fire-and-forget', () => {
    const ui = readFileSync(new URL('../../src/settings/settings-ui.ts', import.meta.url), 'utf8');
    assert.match(ui, /const openModeSync = createTrackedBackendWrite<string>\(/, '打开方式必须用可追踪写');
    assert.match(ui, /const closeActionSync = createTrackedBackendWrite<'exit' \| 'ask' \| 'tray'>\(/, '关闭行为必须用可追踪写');
    assert.match(ui, /name: 'settings-open-mode'/, '打开方式参与者名');
    assert.match(ui, /name: 'settings-close-action'/, '关闭行为参与者名');
    assert.ok(!/deps\.backend\.SetOpenMode\(/.test(ui.replace(/deps\.backend\.SetOpenMode \? deps\.backend\.SetOpenMode\(value\) : undefined/g, '')),
        '不得保留未追踪的直接调用');
    assert.ok(!/deps\.backend\.SetCloseAction\(/.test(ui.replace(/deps\.backend\.SetCloseAction \? deps\.backend\.SetCloseAction\(value\) : undefined/g, '')),
        '不得保留未追踪的直接调用');
    const helper = readFileSync(new URL('../../src/settings/runtime/settings-mode-sync.ts', import.meta.url), 'utf8');
    assert.match(helper, /registerSettingsCloseCheck\(deps\.name, settle\)/, '可追踪写必须登记退出预检');
});
