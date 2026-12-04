// app-actions.test.mjs：应用级动作域（shell/actions/app-actions.ts）里「新建窗口」两个入口的契约。
// 从 main.ts 下沉。后端能力在调用时才取（deps.backend 是活引用），所以旧后端缺方法时
// 要给明确的「不支持」提示，而不是抛 TypeError。
import test from 'node:test';
import assert from 'node:assert/strict';

import {createAppActions} from '../../src/shell/actions/app-actions.ts';

test('openNewWindow：调后端开窗，失败给出可见错误', async () => {
    const calls = [];
    const flash = [];
    const ok = createAppActions({backend: {OpenNewWindow: async () => calls.push('new')}, flash: (msg, isErr) => flash.push([msg, !!isErr])});
    await ok.openNewWindow();
    assert.deepEqual(calls, ['new']);
    assert.deepEqual(flash, []);

    const bad = createAppActions({
        backend: {OpenNewWindow: async () => { throw new Error('denied'); }},
        flash: (msg, isErr) => flash.push([msg, !!isErr]),
    });
    await bad.openNewWindow();
    assert.deepEqual(flash, [['新建窗口失败：Error: denied', true]]);
});

test('openHarnessWindow：多工作区窗口；旧后端没有这个方法时提示不支持', async () => {
    const calls = [];
    const flash = [];
    const actions = createAppActions({
        backend: {OpenHarnessWindow: async () => calls.push('harness')},
        flash: (msg, isErr) => flash.push([msg, !!isErr]),
    });
    await actions.openHarnessWindow();
    assert.deepEqual(calls, ['harness']);
    assert.deepEqual(flash, []);

    await createAppActions({backend: {}, flash: (msg, isErr) => flash.push([msg, !!isErr])}).openHarnessWindow();
    assert.deepEqual(flash, [['当前版本不支持多工作区窗口', true]]);

    await createAppActions({
        backend: {OpenHarnessWindow: async () => { throw new Error('boom'); }},
        flash: (msg, isErr) => flash.push([msg, !!isErr]),
    }).openHarnessWindow();
    assert.equal(flash.length, 2);
    assert.match(flash[1][0], /新建多工作区窗口失败：Error: boom/);
});
