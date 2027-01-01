// ai-boot-idempotent.test.ts —— 启动与交互绑定的**幂等护栏**（方案第 9 条验收）。
//
// boot() 的实现在 ai-panel 闭包里（依赖 DOM 与 Wails 后端），只能做源码断言。
// 它守的是两类「重复执行会出事」的路径：
//   B1 连调两次 boot() 只启动一次——否则 init() 里的监听、订阅、定时器会全部翻倍；
//   B2 输入框的 keydown 只绑定一处——否则按一次 Enter 会发送两条消息。
// 这两条都是「删掉一行守卫就静默出事」的类型，值得单独钉住。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypes} from '../_helpers/source-normalize.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const panel = stripTypes(read('../../src/ai/ai-panel.ts'));

function sliceFunction(source, marker) {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, '找不到函数：' + marker);
    const rest = source.slice(start + marker.length);
    const next = rest.search(/\n {4}(?:async )?function /);
    return next < 0 ? source.slice(start) : source.slice(start, start + marker.length + next);
}

// ---------- B1：boot 幂等 ----------

test('boot() 幂等：函数第一行是 done 守卫，且守卫前后紧邻置位', () => {
    const body = sliceFunction(panel, 'function boot() {');
    // 守卫必须在最前（在 init() 之前），否则第一次的副作用已经发生了再拦没意义
    const guardAt = body.indexOf('if (bootState.done) return;');
    const setAt = body.indexOf('bootState.done = true;');
    const initAt = body.indexOf('init();');
    assert.ok(guardAt > 0, '缺少 done 守卫：连调两次 boot() 会把 init 里的监听与订阅全部翻倍');
    assert.ok(setAt > guardAt, '守卫之后必须立刻置位，中间不许插别的动作');
    assert.ok(initAt > setAt, 'init() 必须在置位之后——否则重入时守卫还没生效');
    // 守卫与置位之间不许夹别的语句（防止后来者把副作用插进这个窗口）
    const between = body.slice(guardAt + 'if (bootState.done) return;'.length, setAt).trim();
    assert.equal(between, '', '守卫与置位之间不许有别的语句');
});

test('boot() 的启动顺序：init → 配置就绪 → 会话就绪后恢复排队消息', () => {
    const body = sliceFunction(panel, 'function boot() {');
    const initAt = body.indexOf('init();');
    const cfgAt = body.indexOf('whenConfigReady()');
    const sessAt = body.indexOf('whenSessionsReady()');
    assert.ok(initAt > 0 && cfgAt > initAt && sessAt > cfgAt,
        '顺序：init() → whenConfigReady() → whenSessionsReady()');
    // 排队消息恢复必须等会话就绪（要能按 id 校验「还在且未归档」）
    const tail = body.slice(sessAt);
    assert.match(tail, /queueMod\.restorePersistedQueue\(/, '缺排队消息快照恢复');
    assert.match(tail, /updateMailboxChip\(\)/, '恢复走 queue 模块内部渲染，胶囊角标要手动刷一次');
    assert.match(tail, /session && !session\.archivedAt \? session : null/,
        '恢复时按 id 校验：已删 / 已归档的条目要过滤掉');
});

test('boot() 末尾初始化 HUD（子代理/后台任务的头盔显示）', () => {
    const body = sliceFunction(panel, 'function boot() {');
    assert.match(body, /subagentsMod\.initHud\(\);/, '缺 HUD 初始化');
});

// ---------- B2：输入框 keydown 只绑定一处 ----------

test('输入框 keydown 只绑定一处：按一次 Enter 不会发送两条', () => {
    const input = panel + stripTypes(read('../../src/ai/chat/ai-input-bindings.ts'));
    assert.match(panel, /inputBindings\.mount\(\)/);
    assert.match(panel, /sessionNav\.view\.mount\([^)]*inputBindings/);
    assert.match(panel, /sessionNav\.view\.dispose\(\)/);
    const hits = [...input.matchAll(/el\.input\.addEventListener\('keydown'/g)];
    assert.equal(hits.length, 1, '输入框 keydown 必须只有一处注册（多一处就是两次发送）');
    assert.match(input, /el\.input\.addEventListener\('keydown', handleComposerKey\);/,
        '注册的处理函数必须是 composer 的 handleComposerKey');
});

test('composer 的 Enter 处理：IME 组词与键盘重复都先拦下', () => {
    // 实现已在 chat/ai-composer.ts（keydown 从那里转发回宿主）
    const composer = read('../../src/ai/chat/ai-composer.ts');
    assert.match(composer, /e\.isComposing \|\| e\.keyCode === 229/, '输入法组词中的回车不是发送');
    assert.match(composer, /e\.repeat/, '长按产生的重复 keydown 不许重复发送');
    assert.match(composer, /submitInFlight/, '提交要有防重入锁');
});

// ---------- 交互绑定：只注册一次 ----------

test('交互绑定集中在 bindPanelInteractions，且由 init 调一次', () => {
    const initBody = sliceFunction(panel, 'function init() {');
    assert.match(initBody, /bindPanelInteractions\(\)/, 'init 必须调交互绑定');
    // 绑定只能被 init 调（别处再调一次就是双份监听）
    const calls = [...panel.matchAll(/(?<!function )bindPanelInteractions\(\)/g)];
    assert.equal(calls.length, 1, 'bindPanelInteractions() 只许被调用一次（定义处不算）');
});

test('document 级 keydown 只有一处全局注册（Esc / 快捷键的地基）', () => {
    // 面板内自管的小浮层 Esc 监听搬进 panel/ai-panel-popover-bindings.ts，
    // 所以计数要**跨这两个文件合计**——只看主文件会让守卫在搬家后静默失效（计数从 1 变 0）。
    const popover = read('../../src/ai/panel/ai-panel-popover-bindings.ts');
    const hits = [...panel.matchAll(/document\.addEventListener\('keydown'/g)];
    const popoverHits = [...popover.matchAll(/addEventListener\('keydown'/g)];
    assert.equal(hits.length + popoverHits.length, 1, 'document 级 keydown 必须且只能有一处');
    assert.equal(hits.length, 0, '主文件不该再有 document keydown（已迁到 popover 绑定模块）');
});
