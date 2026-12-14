// ai-plan-cleanup-wiring：过期计划清除的接线护栏（纯静态断言，不执行面板）。
//
// 锁住四件容易「改一半」的事：
//   ① 设置页区块真的被挂进 storage pane（漏挂 = 功能完全不可达）；
//   ② openPlan 的墓碑守卫在 status 分支**之前**（放在之后就只能拦预览、拦不住补写，附录 B7）；
//   ③ 面板 API 暴露 planCleanup（设置页删完文件才能清 activePlan / 写墓碑）；
//   ④ dev mock 补齐四个新绑定（漏一个 dev 模式一点就 TypeError）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {stripTypes} from '../_helpers/source-normalize.ts';

const here = dirname(fileURLToPath(import.meta.url));
const src = join(here, '..', '..', 'src');
const read = (rel) => readFileSync(join(src, rel), 'utf8');

const main = read('main.ts') + read('settings/panes/settings-window-panes.ts');
const panel = stripTypes(read('ai/ai-panel.ts'));
const mock = read('dev/mock-backend.ts');
const pane = read('settings/panes/settings-pane-plan-cleanup.ts');

test('设置页：storage pane 渲染完追加「计划文件」区块', () => {
    assert.match(main, /import \{createSettingsPanePlanCleanup\} from '\.\/settings-pane-plan-cleanup\.ts';/);
    assert.match(main, /storage: \(\) => windowPanes\.renderStorage\(\)/);
    assert.match(main, /\.\.\.ports\.cleanup,/);
    const at = main.indexOf('await settingsPaneStorage.renderStoragePane();');
    assert.ok(at > 0, '找不到 storage pane 渲染调用');
    const block = main.slice(at, at + 900);
    assert.match(block, /await settingsPanePlanCleanup\.renderSection\(\);/, '区块必须在 storage pane 渲染后追加');
    assert.match(main, /cleanup: \{planCleanup: planCleanupCore,/, '纯函数经组合根注入（settings 不 import ai 域）');
    assert.match(pane, /pane\.appendChild\(host\)/, '区块 append 到 storage pane');
    assert.match(pane, /host\.id = 'plan-cleanup-section'/, '区块 id 固定');
});

test('设置页：删除与扫描都走绑定，且删除只传文件名 + mtime', () => {
    assert.match(pane, /backend\.StorageScanPlanFiles\(root\)/);
    assert.match(pane, /backend\.StorageClearPlanFiles\(root, items\)/);
    assert.match(pane, /items = selected\.map\(\(entry: any\) => \(\{name: entry\.name, mtimeMs: entry\.mtimeMs\}\)\)/,
        '只传文件名 + mtime，绝不传路径（附录 B1）');
    assert.match(pane, /api\.applyDeleted\(ids\)/, '删完要让面板收尾（清 activePlan + 写墓碑）');
});

// 事故护栏（实机）：函数类 deps 走 resolveDep 会被「无参调一次」——
// confirmAction 变成打开关窗确认框（点确认直接 ForceClose 退出应用）、openVirtualDoc 拿到
// undefined 正文抛 length 错。值类才用 resolveDep。
test('函数类 deps（flash / confirmAction / openVirtualDoc）不得走 resolveDep', () => {
    for (const key of ['flash', 'confirmAction', 'openVirtualDoc']) {
        const misuse = new RegExp('resolveDep\\(deps\\.' + key + '\\b');
        assert.ok(!misuse.test(pane), 'deps.' + key + ' 是函数，不能交给 resolveDep（会把它无参调一次）');
    }
    assert.match(pane, /function depFn\(name: keyof PlanCleanupDeps\)/, '函数类 deps 走 depFn 取值');
    assert.match(pane, /const confirm = depFn\('confirmAction'\)/);
    assert.match(pane, /const opener = depFn\('openVirtualDoc'\)/);
});

// 预览读的是 FileData 的 content 字段：写成 read.text 会开出空白文档（实机踩过）。
test('预览：正文取 OpenFile 的 content 字段', () => {
    assert.match(pane, /read\.content != null \? String\(read\.content\)/);
    assert.ok(!/read\.text\b/.test(pane), 'OpenFile 返回的是 content，不是 text');
});

test('openPlan：墓碑守卫在 status 分支之前（补写与预览都要拦）', () => {
    // B41：分支搬进 session/ai-plan-io.ts 的 open()，宿主只留一行转发；守卫次序在模块里断言
    const planIo = read('ai/session/ai-plan-io.ts');
    const start = planIo.indexOf('async function open(');
    assert.ok(start > 0, '找不到 open');
    const body = planIo.slice(start, start + 1600);
    const guard = body.indexOf('cleanup.blocksOpen(');
    const status = body.indexOf("plan.status === 'approved'");
    assert.ok(guard > 0, 'open 缺墓碑守卫');
    assert.ok(status > 0, '找不到 approved 分支');
    assert.ok(guard < status, '守卫必须在 approved 分支之前——放在之后拦不住补写（附录 B7）');
    assert.match(body, /flash\('该计划已被清除/, '命中时必须提示并拒绝，不预览内存旧内容');
    // 宿主必须把墓碑查询接到真实清理模块，别自己再判一次
    assert.match(panel, /blocksOpen: \(clearedAt, plan\) => planCleanupMod\.blocksOpen\(clearedAt, plan\)/);
});

test('面板 API 暴露 planCleanup（设置页经 deps 调进来）', () => {
    assert.match(panel, /import \{createAIPlanCleanup\} from '\.\/session\/ai-plan-cleanup\.ts';/);
    assert.match(panel, /const planCleanupMod = createAIPlanCleanup\(\{/);
    assert.match(panel, /planCleanup: planCleanupMod,/);
});

test('dev mock 补齐四个新绑定（缺一个 dev 模式即崩）', () => {
    for (const name of ['StorageScanPlanFiles', 'StorageClearPlanFiles', 'AISessionPlanClearedAt', 'AISessionMarkPlanCleared']) {
        assert.match(mock, new RegExp('async ' + name + '\\('), 'mock-backend 缺 ' + name);
    }
});
