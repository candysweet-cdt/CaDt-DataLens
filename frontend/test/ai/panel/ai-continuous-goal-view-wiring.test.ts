// 持续模式的交互入口不能另写 Esc / 外点关闭，也不能使用裸控件。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
const read = (p: string) => readFileSync(new URL('../../../src/' + p, import.meta.url), 'utf8');
const html = readFileSync(new URL('../../../index.html', import.meta.url), 'utf8');
const view = read('ai/panel/ai-continuous-goal-view.ts');
const css = read('styles/ai/continuous-goal.css');

test('持续模式入口由图标工厂创建，浮层走共用栈与表单工厂', () => {
    assert.doesNotMatch(html, /id="ai-continuous-goal"/, '头部动态插入，不往静态页新增裸按钮');
    assert.match(view, /createIconButton\(\{icon: 'infinity', accessibleName: '持续模式'/);
    assert.match(read('core/icons.ts'), /'infinity': '/);
    assert.match(view, /attachDismissibleLayer\(\{id: 'ai-continuous-goal-popover', kind: 'popover', element: el, anchor: button, outside: true, close\}/);
    assert.match(view, /createTextarea\(\{rows/);
    assert.doesNotMatch(view, /keydown|pointerdown|addEventListener\('key|innerHTML|alert\(/);
    assert.match(css, /\.ai-goal-popover \{[^}]*position: fixed/);
    assert.match(css, /\.ai-goal-popover \{[^}]*max-height: min\(76vh, 600px\)/);
    assert.match(read('styles/ai.css'), /@import '\.\/ai\/continuous-goal\.css';/);
});

test('面板接线按钮绑定与切换会话刷新存在，生命周期释放视图', () => {
    const host = read('ai/ai-panel.ts');
    assert.match(host, /const goalRuntime = createContinuousGoalDomain\(\{/);
    assert.match(host, /goalRuntime\.dispose\(\)/);
    const panel = read('ai/compose/panel-goal-runtime.ts');
    assert.match(panel, /createContinuousGoalView\(\{/);
    assert.match(panel, /selection\.subscribe\(\(\) => continuousGoalView\?\.refresh\?\.\(\)\)/);
    assert.match(panel, /unsubscribe\(\);\s*try \{ for\(const view of views\) view\.dispose\(\); views\.clear\(\); \} finally \{ continuousGoalHost\.dispose\(\); \}/);
    assert.match(view, /if \(layer && layer\.sessionId !== session\?\.id\) close\(\)/);
    assert.match(view, /for \(const control of el\.querySelectorAll<[^>]+>\('\.goal-action, textarea'\)\) control\.disabled = busy/);
    assert.match(panel, /!goalWaitingReason\(session\)/, '审批或提问未决时不得提交完成');
    const turn = read('ai/compose/turn-factory.ts');
    assert.match(turn, /ports\.stop\.haltGoal\(sessionId\)/, '用户/安全停止必须立即撤销持续目标计时器');
    assert.match(read('ai/session/ai-session-lifecycle.ts'), /deps\.goal\?\.halt\(session\.id\)/, '归档和删除必须停住目标');
});
