// service-wiring.test.mjs：两处「服务字段有占位默认值、消费者以为有人填」的接线守卫。
//
// 为什么需要它（2026-12）：
//   DocService.scheduleAutoSave 与 WorkspaceService.explorer 都带着「组合根注入」的注释，
//   但 main.ts 从来没写过注入。占位默认值（`() => {}` / `null`）让 TypeScript 完全看不出问题：
//   类型对得上、`if (explorer && ...)` 也合法跳过，故障表现是「设置改了没反应」而不是报错。
//   现有 21 项架构/接线测试全是静态扫描，扫描不出「字段没被赋值」，所以它们全绿。
//
// 两条要钉住的事实：
//   1. 服务字段的占位默认值必须是**显式失败**，不能是静默 no-op——漏接线要当场炸。
//   2. 唯一实现只能有一份：自动保存的调度在 writing-ui，文件树的实例在 initExplorer；
//      服务只持有引用，不在服务层再实现一份（否则两条路径又会分叉）。
//
// 另配静态断言检查 main.ts 的注入点还在：那是「有人删掉一行修复」时唯一会红的地方。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {DocService} from '../../src/state/doc-service.ts';
import {WorkspaceService} from '../../src/state/workspace-service.ts';

const here = dirname(fileURLToPath(import.meta.url));
const SRC = join(here, '..', '..', 'src');
const readSrc = (rel) => readFileSync(join(SRC, rel), 'utf8');

// ── DocService：自动保存 ─────────────────────────────────────────────────────

test('DocService：未接线时调用必须显式报错，不得静默成功', () => {
    const doc = new DocService();
    assert.throws(() => doc.scheduleAutoSave(), /未接线|not wired/i,
        '未注入调度器时 scheduleAutoSave 静默返回：这就是「设置里开自动保存不生效」的成因');
    assert.throws(() => doc.cancelAutoSave(), /未接线|not wired/i);
});

test('DocService：编辑路径与设置路径调用的是同一实现', () => {
    const doc = new DocService();
    const calls = [];
    doc.bindAutoSave(() => calls.push('schedule'), () => calls.push('cancel'));

    // writing-ui 的 setDirty 与 settings-ui 的 applySettings 都落到这两个方法上
    doc.scheduleAutoSave();
    doc.scheduleAutoSave();
    doc.cancelAutoSave();
    assert.deepEqual(calls, ['schedule', 'schedule', 'cancel']);
});

test('DocService：重复绑定第二份实现被拒绝（第二份实现=两条路径分叉）', () => {
    const doc = new DocService();
    doc.bindAutoSave(() => {}, () => {});
    assert.throws(() => doc.bindAutoSave(() => {}, () => {}), /重复绑定/);
    // 幂等重绑同一引用放行（热重载/重复装配不应炸）
    const fn = () => {};
    const doc2 = new DocService();
    doc2.bindAutoSave(fn, fn);
    doc2.bindAutoSave(fn, fn);
});

test('DocService：bind 参数必须是函数', () => {
    const doc = new DocService();
    assert.throws(() => doc.bindAutoSave(null, () => {}), /两个函数/);
    assert.throws(() => doc.bindAutoSave(() => {}, undefined), /两个函数/);
});

test('服务层不得复制第二份调度：doc-service 里不出现 setTimeout', () => {
    const src = readSrc('state/doc-service.ts');
    assert.ok(!/setTimeout|setInterval/.test(src),
        'doc-service.ts 自己排定时器了：调度实现只能在 writing-ui，服务层只持引用');
});

// ── WorkspaceService：文件树实例 ─────────────────────────────────────────────

test('WorkspaceService：默认无实例，bind 后消费者读到同一实例', () => {
    const ws = new WorkspaceService();
    assert.equal(ws.explorer, null, '未初始化前必须是 null（settings-ui 的 `if (explorer)` 依赖它）');

    const calls = [];
    const explorer = {setAutoRefresh: (v) => calls.push(v)};
    ws.bindExplorer(explorer);
    assert.equal(ws.explorer, explorer, '服务必须持有组合根创建的那个实例，不能是副本');

    // 复刻 settings-ui:462 的消费写法
    if (ws.explorer && ws.explorer.setAutoRefresh) ws.explorer.setAutoRefresh(10000);
    assert.deepEqual(calls, [10000], '设置页改间隔必须打到真实文件树');
});

test('WorkspaceService：重复 bind 是替换（工作区切换会重建文件树）', () => {
    const ws = new WorkspaceService();
    const first = {id: 'first'};
    const second = {id: 'second'};
    ws.bindExplorer(first);
    ws.bindExplorer(second);
    assert.equal(ws.explorer, second, '第 53 处裸引用仍读旧实例才是 bug，服务侧必须指向最新');
});

test('WorkspaceService：bind 空实例被拒绝', () => {
    const ws = new WorkspaceService();
    assert.throws(() => ws.bindExplorer(null), /文件树实例/);
    assert.throws(() => ws.bindExplorer(undefined), /文件树实例/);
});

// ── main.ts 装配点（删掉任何一行修复，这里必红）────────────────────────────

test('main.ts 装配：自动保存调度注入到 DocService', () => {
    const main = readSrc('main.ts');
    assert.match(main, /docSvc\.bindAutoSave\(\s*scheduleAutoSave\s*,\s*cancelAutoSave\s*\)/,
        'main.ts 没有把 writing-ui 的调度器注入 DocService：设置页的自动保存又会静默失效');
});

test('main.ts 装配：文件树实例注入到 WorkspaceService', () => {
    const main = readSrc('main.ts');
    assert.match(main, /wsSvc\.bindExplorer\(\s*explorer\s*\)/,
        'main.ts 没有把文件树实例注入 WorkspaceService：设置页改刷新间隔又会静默跳过');
});

test('消费点仍走服务字段（防把守卫改回读别的来源）', () => {
    const settings = readSrc('settings/settings-ui.ts');
    assert.match(settings, /deps\.doc\.scheduleAutoSave\(\)/,
        'settings-ui 的自动保存必须经 DocService，不能绕回 writing-ui 的私有实现');
    assert.match(settings, /deps\.workspace\.explorer[^\n]*setAutoRefresh/,
        'settings-ui 的文件树必须经 WorkspaceService，不能绕回 main.ts 的局部变量');
});
