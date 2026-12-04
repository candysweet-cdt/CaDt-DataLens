// 插件插桩点接线护栏（S6）：三个 waterfall 点必须真的接进回合循环，且失败不打断对话。
// 这些行为依赖真实插件总线与 Wails 后端，单测跑不到；按仓库惯例用源码切片锁住接线点。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypes} from '../_helpers/source-normalize.mjs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const panel = stripTypes(read('../../src/ai/ai-panel.ts'));
// ai-panel 的装配参数已搬 shell/ai-panel-deps.ts（2026-12），断言要连它一起读
const main = read('../../src/main.ts') + read('../../src/shell/ai-panel-deps.ts');
// TE1/TE2：回合的「发请求 / 收尾」在 ai/turn/ai-round-runner.ts（事件分发仍在 panel）
const runner = read('../../src/ai/turn/ai-round-runner.ts');

test('面板注入 hookBus getter，延迟求值（总线 loadPlugins 后才初始化）', () => {
    assert.match(panel, /const hookBusOf = \(\) => \{/);
    assert.match(panel, /opts\.hookBus/);
});

test('fireHook 走 waterfall 且吞错，不打断回合', () => {
    const start = panel.indexOf('function fireHook(');
    assert.notEqual(start, -1, '找不到 fireHook');
    const end = panel.indexOf('\n    function ', start + 10);
    const fn = panel.slice(start, end < 0 ? undefined : end);
    assert.match(fn, /bus\.waterfall\(/);
    assert.match(fn, /catch/);
    assert.match(fn, /return value/);
});

test('三个插桩点：agent/pre-step / agent/request / agent/request-error 都接进回合循环', () => {
    // 两个点仍在 startRound 体内，但它已迁进 ai-round-runner.ts
    const startRound = runner.slice(
        runner.indexOf('function startRound(target: any) {'),
        runner.indexOf('function finishStreamError('),
    );
    assert.match(startRound, /(?:deps\.)?fireHook\('agent\/pre-step'/);
    assert.match(startRound, /(?:deps\.)?fireHook\('agent\/request'/);
    // request-error 在 finishStreamError 里
    const errStart = runner.indexOf('function finishStreamError(');
    const errEnd = runner.indexOf('\n    function ', errStart + 10);
    const errFn = runner.slice(errStart, errEnd < 0 ? undefined : errEnd);
    assert.match(errFn, /(?:deps\.)?fireHook\('agent\/request-error'/);
});

test('main.js 把 getPluginHookBus 以 getter 注入面板', () => {
    assert.match(main, /getPluginHookBus/);
    // 注入值经 host 取（2026-12 装配参数搬迁），惰性要求不变
    assert.match(main, /hookBus: \(\) => (?:host\.)?getPluginHookBus\(\)/);
});

test('agent/request 的钩子返回值必须是数组才采用（防插件污染请求）', () => {
    const start = runner.indexOf("fireHook('agent/request'");
    const chunk = runner.slice(start, start + 400);
    assert.match(chunk, /Array\.isArray\(hooked\)/);
});
