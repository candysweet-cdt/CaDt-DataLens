// ai-archive-notice：归档溢出提示（S0-4 整函数迁出）。
// 钉两条：30 秒节流不重复打扰；提示文案带丢弃条数与上限——历史被丢弃是不可逆的，
// 少一个数字用户就不知道该不该导出。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createArchiveNotice} from '../../../src/ai/session/ai-archive-notice.ts';

function makeNotice() {
    const flashes = [];
    const failures = [];
    // 依赖倒置后 deps 是嵌套端口（ui / limits）
    const mod = createArchiveNotice({
        ui: {
            flash: (text, isError) => flashes.push({text, isError}),
            notifyFailure: (title, detail, meta) => failures.push({title, detail, meta}),
        },
        limits: {cooldownMs: 30000, archiveLimit: 200},
    });
    return {mod, flashes, failures};
}

test('提示文案带丢弃条数与上限，且走 A 级失败通知', () => {
    const {mod, flashes, failures} = makeNotice();
    mod.notifyArchiveOverflow(3);
    assert.equal(flashes.length, 1);
    assert.match(flashes[0].text, /已归档消息超过 200 条上限/);
    assert.match(flashes[0].text, /最旧的 3 条已被丢弃/);
    assert.equal(flashes[0].isError, true, '不可逆操作必须醒目');
    assert.equal(failures.length, 1);
    assert.equal(failures[0].meta.key, 'archive-overflow');
    assert.equal(failures[0].meta.kind, 'error');
    assert.match(failures[0].title, /归档消息超过上限被丢弃/);
});

test('30 秒内重复溢出只提示一次（批量归档不刷屏）', () => {
    const {mod, flashes, failures} = makeNotice();
    mod.notifyArchiveOverflow(1);
    mod.notifyArchiveOverflow(2);
    mod.notifyArchiveOverflow(3);
    assert.equal(flashes.length, 1, '冷却窗口内不许再打扰');
    assert.equal(failures.length, 1);
});

test('提示回调抛异常不外泄（尽力而为路径）', () => {
    const mod = createArchiveNotice({
        ui: {
            flash: () => { throw new Error('boom'); },
            notifyFailure: () => {},
        },
        limits: {cooldownMs: 30000, archiveLimit: 200},
    });
    assert.doesNotThrow(() => mod.notifyArchiveOverflow(1));
});
