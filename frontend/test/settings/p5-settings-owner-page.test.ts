// p5-settings-owner-page.test.ts：独立设置候选的应用页面 owner 跳转语义。
// 只有「后端受理 + 代次未变」才允许隐藏设置窗；拒绝 / 错代 / 异常一律留窗，
// 且旧代次的失败不得报给新路由。DEV mock 的 _calls 初始化另由 mock-backend 修复。
import test from 'node:test';
import assert from 'node:assert/strict';
import {afterSettingsOwnerOpen, createSettingsOwnerPageOpener, settingsOwnerRequest} from '../../src/settings/runtime/settings-owner-destination.ts';

type Harness = {
    open: (destination: string, directory?: boolean) => Promise<boolean>;
    flashes: () => Array<[string, boolean]>;
    setGeneration: (value: string | undefined) => void;
    requests: () => string[];
    setBackend: (value: any) => void;
};

function makeHarness(initialGeneration: string | undefined, backend: any): Harness {
    let generation = initialGeneration;
    const flashes: Array<[string, boolean]> = [];
    const requests: string[] = [];
    let currentBackend: any = backend;
    const open = createSettingsOwnerPageOpener({
        backend: currentBackend ?? ({} as any),
        flash: (message: string, isError?: boolean) => flashes.push([message, !!isError]),
        getGeneration: () => generation,
    });
    void requests;
    return {
        open,
        flashes: () => flashes,
        setGeneration: value => { generation = value; },
        requests: () => requests,
        setBackend: value => { currentBackend = value; },
    };
}

test('来源未就绪（无代次）：flash 可见错误、返回 false、窗口保留', async () => {
    const h = makeHarness(undefined, {});
    let hidden = false;
    afterSettingsOwnerOpen(h.open('usage-stats'), () => { hidden = true; });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(hidden, false, '无来源不得隐藏设置窗');
    assert.ok(h.flashes().some(([message, error]) => error && message.includes('尚未就绪')));
});

test('非法 destination：settingsOwnerRequest 拒绝，留窗', async () => {
    assert.throws(() => settingsOwnerRequest('../escape', '1'), /无效页面/);
    const h = makeHarness('7', {});
    assert.equal(await h.open('not-a-page'), false);
    assert.ok(h.flashes().some(([message, error]) => error && message.includes('无效页面')));
});

test('成功且回执期间代次未变：返回 true，afterSettingsOwnerOpen 才隐藏', async () => {
    const h = makeHarness('7', {OpenSettingsOwnerPage: async () => undefined});
    let hidden = false;
    afterSettingsOwnerOpen(h.open('usage-stats'), () => { hidden = true; });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(hidden, true, '来源正确才隐藏设置窗');
});

test('错代（await 期间代次被换）：不隐藏、不把旧回执当成功、不报旧代次错误', async () => {
    let release: (() => void) | null = null;
    const h = makeHarness('7', {OpenSettingsOwnerPage: async () => { await new Promise<void>(r => { release = r; }); }});
    const pending = h.open('usage-stats');
    h.setGeneration('9'); // 新一轮导航接管
    release!();
    assert.equal(await pending, false, '旧代次回执不得隐藏新路由的窗口');
    assert.equal(h.flashes().length, 0, '旧代次不得向新路由报错');
    let hidden = false;
    afterSettingsOwnerOpen(pending, () => { hidden = true; });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(hidden, false);
});

test('后端拒绝（代次未变）：可见错误 + 留窗', async () => {
    const h = makeHarness('7', {OpenSettingsOwnerPage: async () => { throw new Error('go denied'); }});
    let hidden = false;
    afterSettingsOwnerOpen(h.open('schedules'), () => { hidden = true; });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(hidden, false, '拒绝必须保留设置窗');
    assert.ok(h.flashes().some(([message, error]) => error && message.includes('go denied')));
});

test('后端拒绝但代次已换：留窗且不报旧代次错误', async () => {
    let release: (() => void) | null = null;
    const h = makeHarness('7', {OpenSettingsOwnerPage: async () => { await new Promise<void>(r => { release = r; throw new Error('stale denied'); }); }});
    const pending = h.open('schedules');
    h.setGeneration('9');
    release!();
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(h.flashes().length, 0, '旧代次的失败不得报给新路由');
    let hidden = false;
    afterSettingsOwnerOpen(pending, () => { hidden = true; });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.equal(hidden, false);
});

test('目录页带 directory/ 前缀；后端缺能力时明确提示并留窗', async () => {
    const requests: string[] = [];
    const h = makeHarness('7', {OpenSettingsOwnerPage: async (page: string) => { requests.push(page); }});
    assert.equal(await h.open('usage-stats', true), true);
    assert.deepEqual(requests, ['directory/usage-stats:7']);
    const missing = makeHarness('7', {});
    assert.equal(await missing.open('usage-stats'), false);
    assert.ok(missing.flashes().some(([message, error]) => error && message.includes('不支持')));
});
