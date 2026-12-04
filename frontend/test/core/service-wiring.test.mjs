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
import {stripTypes} from '../_helpers/source-normalize.mjs';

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

// ── WorkspaceService：文件树实例（唯一所有者） ──────────────────────────────

/** 文件树替身：记录收到的调用，用于验证「打到哪个实例」。 */
function treeStub(name) {
    const calls = [];
    return {
        name,
        calls,
        setAutoRefresh: (seconds) => calls.push(['refresh', seconds]),
        setFilter: (text) => calls.push(['filter', text]),
        getRoot: () => 'D:/' + name,
        setShowCadDir: (show) => calls.push(['cadDir', show]),
    };
}

test('WorkspaceService：未绑定 → 绑定 → 替换 三态', () => {
    const ws = new WorkspaceService();
    // 未绑定是合法状态：启动期设置页会先读一次，窄方法必须静默跳过而不是抛
    assert.equal(ws.explorer, null, '未初始化前必须是 null');
    assert.equal(ws.treeRoot(), '', '未绑定时树根为空串');
    assert.doesNotThrow(() => ws.applyTreeRefreshInterval(5000));
    assert.doesNotThrow(() => ws.applyTreeFilter('a'));
    assert.doesNotThrow(() => ws.applyTreeCadDir(false));

    const first = treeStub('first');
    ws.bindExplorer(first);
    assert.equal(ws.explorer, first, '服务必须持有组合根创建的那个实例，不能是副本');
    assert.equal(ws.treeRoot(), 'D:/first');

    const second = treeStub('second');
    ws.bindExplorer(second);
    assert.equal(ws.explorer, second, '替换后服务必须指向最新实例（旧入口读旧实例才是 bug）');
});

test('场景 1：设置页改刷新间隔，当前实例立即收到新值', () => {
    const ws = new WorkspaceService();
    const tree = treeStub('tree');
    ws.bindExplorer(tree);

    // 真实消费路径：settings-ui.applySettings → deps.workspace.applyTreeRefreshInterval
    ws.applyTreeRefreshInterval(10000);
    assert.deepEqual(tree.calls, [['refresh', 10000]], '设置页改间隔必须打到真实文件树');
    // 0 = 关自动刷新，不能被当成「无值」跳过
    ws.applyTreeRefreshInterval(0);
    assert.deepEqual(tree.calls, [['refresh', 10000], ['refresh', 0]]);
});

test('场景 2：实例替换后过滤/刷新落到新实例，旧实例不再收到调用', () => {
    const ws = new WorkspaceService();
    const oldTree = treeStub('old');
    const newTree = treeStub('new');

    ws.bindExplorer(oldTree);
    ws.applyTreeFilter('old');
    assert.deepEqual(oldTree.calls, [['filter', 'old']]);

    // 工作区切换会重建文件树：组合根再 bind 一次
    ws.bindExplorer(newTree);
    ws.applyTreeFilter('new');
    ws.applyTreeRefreshInterval(3000);
    assert.deepEqual(newTree.calls, [['filter', 'new'], ['refresh', 3000]], '替换后的调用必须打到新实例');
    assert.deepEqual(oldTree.calls, [['filter', 'old']], '旧实例不得再收到调用（缓存实例快照的典型故障）');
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

test('main.ts 装配：文件树实例注入到 WorkspaceService（唯一写入口）', () => {
    const main = readSrc('main.ts');
    assert.match(main, /wsSvc\.bindExplorer\(\s*explorer\s*\)/,
        'main.ts 没有把文件树实例注入 WorkspaceService：设置页改刷新间隔又会静默跳过');
    assert.ok(!/^let explorer\b/m.test(main),
        'main.ts 仍有模块级 `let explorer`：实例出现第二真源，替换后旧入口会打到旧树');
    assert.match(main, /function currentExplorer\(\): ExplorerInstance \| null \{/,
        'main.ts 缺少 currentExplorer() 访问器：消费者应每次现取当前实例');
    assert.match(main, /wsSvc\.explorer as ExplorerInstance \| null/,
        '向下转型只应发生在组合根的 currentExplorer() 一处');
});

test('消费点走服务的窄能力（防绕回实例字段）', () => {
    const settings = readSrc('settings/settings-ui.ts');
    assert.match(settings, /deps\.doc\.scheduleAutoSave\(\)/,
        'settings-ui 的自动保存必须经 DocService，不能绕回 writing-ui 的私有实现');
    assert.match(settings, /deps\.workspace\.applyTreeRefreshInterval\(/,
        'settings-ui 的刷新间隔必须经 WorkspaceService 的窄方法');
    assert.match(settings, /deps\.workspace\.applyTreeCadDir\(/,
        'settings-ui 的 .cadt 显隐必须经 WorkspaceService 的窄方法');
    assert.ok(!/deps\.workspace\.explorer/.test(settings),
        'settings-ui 直接摸实例了：它只需要「改间隔 / 改 .cadt 显隐」，应只用窄方法');
    const main = readSrc('main.ts');
    assert.ok(!/explorer && explorer\.setFilter/.test(main),
        '过滤框不得再判实例并直调 setFilter：应走 wsSvc.applyTreeFilter');
});

// ── B21：窗口提问服务（在途提问的唯一所有者）──────────────────────────────────
//
// 这条钉的是「注册 + 注入 + 必需项」三处，与 DocService 那类占位默认值同源故障：
// 服务注册了但没注入面板 → 面板构造时抛错（显式失败，好过静默退回宿主再存一张表）；
// 反过来面板自己 new 一份 → 两张表各持一半写点，比没有服务更难查。

test('main.ts 装配：提问服务注册进容器，且经 ai-panel-deps 注入面板', () => {
    const main = readSrc('main.ts');
    assert.match(main, /services\.register\(\{\s*id: 'ai-user-questions',\s*create: \(\) => new AIUserQuestionsService\(\)/,
        'main.ts 没有注册 ai-user-questions：面板拿不到服务会直接抛错');
    assert.match(main, /get userQuestions\(\) \{ return services\.get\('ai-user-questions'\); \}/,
        'main.ts 没有把提问服务交给 buildAIPanelDeps（容器 get 只许出现在组合根）');
    const deps = readSrc('shell/ai-panel-deps.ts');
    assert.match(deps, /userQuestions: host\.userQuestions/,
        'ai-panel-deps 没有透传 userQuestions：面板的 opts.userQuestions 会是 undefined');
});

test('面板把提问服务当必需项：缺注入直接抛错，不退回闭包内自建', () => {
    const panel = stripTypes(readSrc('ai/ai-panel.ts'));
    assert.match(panel, /const askService = opts\.userQuestions;/);
    assert.match(panel, /if \(!askService\) throw new Error\('提问服务未注入/,
        '缺注入时静默降级 = 第二份在途请求表，必须显式失败');
    assert.ok(!/createAIUserQuestions\(\{\s*service: opts/.test(panel),
        '服务实例不能由面板自建（R6：new *Service 只许在组合根）');
});
