// turn-start-ui-events.test.mjs —— 起轮模块 ↔ 宿主 UI 分派表的对账守卫（R5-2）。
//
// 与 round-ui-events 同构，但是**另一个独立清单**：起轮的 messages-dirty 带 keepScroll，
// 回合执行器的那个恒为重建，两边强行合表会把差异藏进参数默认值。
//
// 三条断言：两边集合相等 / 模块发出的 type 必须已声明 / deps 里不许再有渲染回调。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const startModule = readFileSync(new URL('../../../src/ai/turn/ai-turn-start.ts', import.meta.url), 'utf8');
const panel = readFileSync(new URL('../../../src/ai/ai-panel.js', import.meta.url), 'utf8');

function declaredTypes() {
    const start = startModule.indexOf('export type TurnStartUiEvent =');
    assert.notEqual(start, -1, '找不到 TurnStartUiEvent 类型声明');
    const end = startModule.indexOf('\n\n', start);
    return [...startModule.slice(start, end).matchAll(/\{type: '([a-z-]+)'/g)].map((m) => m[1]);
}

function dispatchKeys() {
    const start = panel.indexOf('const turnStartUiDispatch = {');
    assert.notEqual(start, -1, '找不到 turnStartUiDispatch 分派表');
    const end = panel.indexOf('\n    };', start);
    assert.notEqual(end, -1, '分派表没有正常结束');
    return [...panel.slice(start, end).matchAll(/'([a-z-]+)':\s*\(/g)].map((m) => m[1]);
}

test('每个起轮 UI 事件都要在宿主分派表里有处理者（两边集合相等）', () => {
    const declared = declaredTypes().sort();
    const handled = dispatchKeys().sort();
    assert.deepEqual(declared.filter((t) => !handled.includes(t)), [],
        '这些事件模块会发，但宿主没有处理者（会静默不刷新）');
    assert.deepEqual(handled.filter((t) => !declared.includes(t)), [], '这些分派项没有对应事件');
});

test('事件粒度下限：8 个通知点不能合并成更少的事件', () => {
    assert.equal(declaredTypes().length, 8);
    assert.equal(new Set(declaredTypes()).size, 8);
});

test('模块发出的 type 字面量都在联合类型里（防拼写漂移）', () => {
    const declared = new Set(declaredTypes());
    const emitted = [...startModule.matchAll(/ui\.notify\(\{type: '([a-z-]+)'/g)].map((m) => m[1]);
    assert.ok(emitted.length >= 8, '模块里至少应有 8 处 notify 调用');
    assert.deepEqual([...new Set(emitted.filter((t) => !declared.has(t)))], []);
});

// update* 里有一个不是渲染回调：updateSessionTitleFromText 是「从首条消息推断并写回标题」，
// 属于标题域的状态变更（R5-4 并入 title 契约）。它在这里显式豁免，别当成漏网之鱼。
const NOT_A_RENDER_CALLBACK = new Set(['updateSessionTitleFromText']);

test('起轮模块不得再把渲染函数当依赖传', () => {
    const start = startModule.indexOf('export type AITurnStartDeps = {');
    const end = startModule.indexOf('\n};', start);
    const keys = [...startModule.slice(start, end).matchAll(/^\s{4}([A-Za-z_$][\w$]*)\??:/gm)].map((m) => m[1]);
    const offenders = keys.filter((k) => /^(render|update|patch|set)[A-Z]/.test(k) && !NOT_A_RENDER_CALLBACK.has(k));
    assert.deepEqual(offenders, []);
    assert.ok(keys.includes('ui'));
});
