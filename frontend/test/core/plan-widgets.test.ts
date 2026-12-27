// plan-widgets.test.ts：计划文档预览的可视化围栏判定（core/render/plan-widgets.ts）。
// 覆盖两件事：① 只有虚拟计划文档才开（普通文档 / 落盘计划文件 / 配图禁用 / 总开关关闭都不开）；
// ② env.aiWidgets 确实决定围栏是否升级成 .ai-widget 占位（与 AI 回答同一开关，对照 widget.test.ts 的口径）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {planWidgetEnvOf} from '../../src/core/render/plan-widgets.ts';
import {createMarkdownRenderer} from '../../src/core/render/markdown.ts';

test('planWidgetEnvOf：只认虚拟计划文档，其余一律按普通文档渲染', () => {
    const on = {aiInlineWidgets: true};
    assert.deepEqual(planWidgetEnvOf({viewKind: 'plan', path: null}, on), {aiWidgets: true});
    assert.equal(planWidgetEnvOf({viewKind: 'document', path: null}, on), null, '普通虚拟文档不开');
    assert.equal(planWidgetEnvOf({viewKind: 'plan', path: 'C:/ws/.cadt/plan/session-a.md'}, on), null, '批准后落盘的计划文件是真文件标签，不开');
    assert.equal(planWidgetEnvOf({path: 'a.md'}, on), null, '普通文件不开');
    assert.equal(planWidgetEnvOf(null, on), null);
    assert.equal(planWidgetEnvOf({viewKind: 'plan', path: null, planVisualOff: true}, on), null, '来源会话禁用配图：不开');
    assert.equal(planWidgetEnvOf({viewKind: 'plan', path: null}, {aiInlineWidgets: false}), null, '总开关关闭：不开');
});

test('aiWidgets env 决定围栏是否升级成卡片占位（与 AI 回答同一开关）', () => {
    const {markdownRenderer} = createMarkdownRenderer();
    const src = '```svg\n<svg viewBox="0 0 10 10"><rect width="10" height="10"/></svg>\n```\n\n```html\n<div>hi</div>\n```\n';
    const on = markdownRenderer.render(src, {src, aiWidgets: true});
    assert.match(on, /data-widget-lang="svg"/, '开：svg 围栏升级成占位');
    assert.match(on, /data-widget-lang="html"/, '开：html 围栏升级成占位');
    assert.match(on, /data-widget-mode="html"/, '开：html 走活卡形态');
    const off = markdownRenderer.render(src, {src});
    assert.doesNotMatch(off, /ai-widget/, '关：保持普通代码块');
    assert.match(off, /language-svg/, '关：仍是高亮的源码块');
});
