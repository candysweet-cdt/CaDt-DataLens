// update-check.test.ts —— 版本更新域的纯逻辑（shell/update/update-check-model.ts）。
//
// 这里只测「怎么算、怎么说」：列表文案、自动弹窗条件、下载进度文案。
// 下载/安装的副作用走 Go 侧（internal/update 的 download_test.go）与 dev 手工走查。

import test from 'node:test';
import assert from 'node:assert/strict';
import {
    formatUpdateProgress,
    shouldAutoPromptUpdate,
    updatePillLabel,
} from '../../src/shell/update/update-check-model.ts';
import {readSrc} from '../_helpers/src-read.ts';

test('updatePillLabel：有更新才给文案，版本号原样带出', () => {
    assert.equal(updatePillLabel(null), '');
    assert.equal(updatePillLabel({hasUpdate: false, latestVersion: 'v1.2.0'}), '');
    assert.equal(updatePillLabel({hasUpdate: true, latestVersion: 'v1.2.0'}), '新版本 v1.2.0');
    // 有更新但元数据缺版本号：给一个不带版本的兜底文案，而不是空串（空串会被当成「无更新」隐藏）
    assert.equal(updatePillLabel({hasUpdate: true, latestVersion: '  '}), '有新版本');
});

test('shouldAutoPromptUpdate：每个版本只自动弹一次', () => {
    const info = {hasUpdate: true, latestVersion: 'v1.2.0'};
    assert.equal(shouldAutoPromptUpdate(info, null), true, '首次发现该版本应弹');
    assert.equal(shouldAutoPromptUpdate(info, 'v1.2.0'), false, '同版本已弹过不再弹');
    assert.equal(shouldAutoPromptUpdate(info, 'v1.1.0'), true, '提示记录停在旧版本时，新版本仍要弹');
});

test('shouldAutoPromptUpdate：不该弹的三种情形', () => {
    assert.equal(shouldAutoPromptUpdate({hasUpdate: true, latestVersion: 'v1.2.0'}, null, false), false, '关掉自动检查');
    assert.equal(shouldAutoPromptUpdate({hasUpdate: false, latestVersion: 'v1.2.0'}, null), false, '没有新版本');
    assert.equal(shouldAutoPromptUpdate({hasUpdate: true, latestVersion: 'v1.2.0', status: 'no-release'}, null), false, '未发布正式版本');
    assert.equal(shouldAutoPromptUpdate({hasUpdate: true, latestVersion: ''}, null), false, '缺版本号无从记「已提示」');
});

test('formatUpdateProgress：有总长时给已下/总量与百分比', () => {
    const text = formatUpdateProgress({state: 'downloading', received: 10 * 1024 * 1024, total: 20 * 1024 * 1024, percent: 50});
    assert.match(text, /^正在下载/);
    assert.match(text, /50%/);
    assert.match(text, /\//, '应当同时给出已下载与总量');
});

test('formatUpdateProgress：完成态与未知总量', () => {
    assert.match(formatUpdateProgress({state: 'done', received: 100, total: 100, percent: 100}), /^下载完成/);
    const unknown = formatUpdateProgress({state: 'downloading', received: 2048, total: 0, percent: -1});
    assert.match(unknown, /^正在下载/);
    assert.doesNotMatch(unknown, /%/, '未知总量时不应编造百分比');
});

test('formatUpdateProgress：percent 缺失时按字节回算，越界与负数被钳住', () => {
    assert.match(formatUpdateProgress({state: 'downloading', received: 3, total: 4}), /75%/);
    assert.match(formatUpdateProgress({state: 'downloading', received: 4, total: 4, percent: 250}), /100%/);
    assert.match(formatUpdateProgress({state: 'downloading', received: -5, total: 0}), /^正在下载/);
});

// 启动自动检查是后台静默路径：离线 / Gitee 超时属正常瞬时故障，不该在正式版日志冒 E。
// 手动检查（checkForUpdates / checkForUpdatesInline）仍须保留 error 级日志与错误 UI。
test('启动自动检查失败记 debug，手动检查失败仍记 error（源码对账）', () => {
    const src = readSrc('shell/update/update-check.ts');
    const autoCheck = src.slice(src.indexOf('async function autoCheckUpdateOnStart'), src.indexOf('async function checkForUpdates()'));
    assert.match(autoCheck, /logFrontend\('debug', '自动检查更新失败：'/,
        '启动自动检查失败应记 debug（正式版不落日志），不是 error');
    assert.doesNotMatch(autoCheck, /logFrontend\('error'/,
        '启动自动检查路径里不该有 error 级日志');
    for (const fn of ['checkForUpdates()', 'checkForUpdatesInline()']) {
        const start = src.indexOf('async function ' + fn);
        assert.ok(start >= 0, '应存在 ' + fn);
        const body = src.slice(start, start + 1600);
        assert.match(body, /logFrontend\('error'/,
            fn + ' 手动检查失败仍应记 error 并给用户错误反馈');
    }
});
