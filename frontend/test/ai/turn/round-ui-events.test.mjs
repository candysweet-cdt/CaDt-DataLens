// round-ui-events.test.mjs —— 回合执行器 ↔ 宿主 UI 分派表的对账守卫（R2）。
//
// R2 把 18 个 UI 回调收成 deps.ui.notify(event)。收益是「一处可枚举的清单」，
// 代价是新增事件时**两边都得改**——而宿主的分派表用 `dispatch[e.type] && ...` 兜底，
// 漏登记不会报错，只会静默不刷新（这正是最难查的一类 bug）。
//
// 三条断言：
//   ① 联合类型里的每个 type，分派表里必须有同名键（反之亦然）——两边集合必须相等；
//   ② 模块里发出的 type 字面量必须都在联合类型里（防手滑写成 'session-list'）；
//   ③ 数量下限 18：防止有人「简化」成两三个事件把粒度做没了。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const runner = readFileSync(new URL('../../../src/ai/turn/ai-round-runner.ts', import.meta.url), 'utf8');
const panel = readFileSync(new URL('../../../src/ai/ai-panel.js', import.meta.url), 'utf8');

/** 联合类型里声明的 type（只取 RoundUiEvent 那一段）。 */
function declaredTypes() {
    const start = runner.indexOf('export type RoundUiEvent =');
    assert.notEqual(start, -1, '找不到 RoundUiEvent 类型声明');
    const end = runner.indexOf('\n\n', start);
    const block = runner.slice(start, end);
    return [...block.matchAll(/\{type: '([a-z-]+)'/g)].map((m) => m[1]);
}

/** 宿主分派表的键。 */
function dispatchKeys() {
    const start = panel.indexOf('const roundUiDispatch = {');
    assert.notEqual(start, -1, '找不到 roundUiDispatch 分派表');
    const end = panel.indexOf('\n    };', start);
    assert.notEqual(end, -1, '分派表没有正常结束');
    const block = panel.slice(start, end);
    return [...block.matchAll(/'([a-z-]+)':\s*\(/g)].map((m) => m[1]);
}

test('每个 UI 事件都必须在宿主分派表里有处理者（两边集合相等）', () => {
    const declared = declaredTypes().sort();
    const handled = dispatchKeys().sort();
    const missing = declared.filter((t) => !handled.includes(t));
    const orphan = handled.filter((t) => !declared.includes(t));
    assert.deepEqual(missing, [], '这些事件模块会发，但宿主没有处理者（会静默不刷新）');
    assert.deepEqual(orphan, [], '这些分派项没有对应事件（模块已不再发，属于死代码）');
});

test('事件粒度下限：18 个通知点不能合并成更少的事件', () => {
    // 18 是 R2 归并前的 D 类键数（19 个调用点里 messages-dirty 复用两次）。
    assert.equal(declaredTypes().length, 18);
    assert.equal(new Set(declaredTypes()).size, 18, '事件名不能重复');
});

test('模块发出的 type 字面量都在联合类型里（防拼写漂移）', () => {
    const declared = new Set(declaredTypes());
    const emitted = [...runner.matchAll(/ui\.notify\(\{type: '([a-z-]+)'/g)].map((m) => m[1]);
    assert.ok(emitted.length >= 18, '模块里至少应有 18 处 notify 调用');
    const unknown = [...new Set(emitted.filter((t) => !declared.has(t)))];
    assert.deepEqual(unknown, [], '模块发出了未在 RoundUiEvent 里声明的事件类型');
});

test('模块不得再把渲染函数当依赖传（R2 的硬约束）', () => {
    // deps 里出现 render*/update*/patch*/set* 就是「宿主下属」，不是模块。
    const start = runner.indexOf('export type AIRoundRunnerDeps = {');
    const end = runner.indexOf('\n};', start);
    const block = runner.slice(start, end);
    const offenders = [...block.matchAll(/^\s{4}([A-Za-z_$][\w$]*)\??:/gm)]
        .map((m) => m[1])
        .filter((k) => /^(render|update|patch|set)[A-Z]/.test(k));
    assert.deepEqual(offenders, []);
    assert.match(block, /ui: \{notify: \(event: RoundUiEvent\) => void\}/, 'D 类必须收成这唯一一个出口');
});

// R3：「是不是活动会话」的判定从模块挪到宿主分派表——两侧都握着这个事实，
// 模块没必要先读一次 id 再比。这条守卫锁住「比较仍然发生在宿主」。
test('session-watch：活动会话判定仍在宿主侧（模块只报 sessionId）', () => {
    const start = panel.indexOf("'session-watch':");
    assert.notEqual(start, -1, '分派表里找不到 session-watch');
    const line = panel.slice(start, panel.indexOf('\n', start));
    assert.match(line, /activeSessionId\(\) === e\.sessionId/, '必须先比较再同步监视');
    assert.match(line, /syncSessionWatch\(e\.sessionId\)/);
    // 模块侧只发事实，不许再读 activeSessionId
    assert.doesNotMatch(runner, /deps\.activeSessionId/, '模块不该再依赖 activeSessionId');
});
