// tab-enter-guard.test.ts —— 「界面切换淡入」五处接线的源码守卫。
//
// 背景（2026-12-08 动效盘点）：弹层与 AI 消息早有入场动画，但**布局级状态切换全是硬切**——
// 侧栏七块面板、底部 dock 四态、设置页 pane、标签条、git 图谱骨架屏，用户每天点几十次，
// 内容整块瞬切的观感比缺少 hover 反馈明显得多。这五处补淡入后，接线本身是静默的：
// CSS 规则被删 / 选择器写错 / JS 不再挂类名，都不会报错，只会「动画没了」。故钉成守卫。
//
// 契约：
// · 淡入一律只声明在「显示态」元素上（display:none ↔ 可见的翻转由浏览器重播动画），不需要 JS 配合；
// · 时长与缓动走 --dur-* / --ease-* 令牌（裸值另有 motion-token-guard 拦）；
// · 标签条是整段重建，故入场必须按 docId 差集挂 .tab-enter，否则每次切标签全体重播。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {readStyle} from '../_helpers/css.ts';

const srcRoot = fileURLToPath(new URL('../../src/', import.meta.url));
const groupsSrc = readFileSync(join(srcRoot, 'editor/editor-groups.ts'), 'utf8');
const appCss = readStyle('app');
const overlayCss = readStyle('overlay');

// ===== 1. 标签条：按差集挂 .tab-enter =====
test('buildGroup 只给「上次渲染没有的标签」挂 .tab-enter', () => {
    const body = sliceFn(groupsSrc, 'function buildGroup(');
    assert.match(body, /g\.lastTabIds/, '差集基准挂在分组对象上（宿主顶层可变状态另有 R5 守卫）');
    assert.match(body, /g\.lastTabIds\s*=\s*nowIds/, '本次渲染的集合要写回，否则下一次差集永远是空');
    assert.match(body, /classList\.add\('tab-enter'\)/, '新标签要挂 .tab-enter');
    // 首次渲染（prevIds 为空）不挂：启动阶段整窗都在出现，再让标签淡入只是噪声。
    assert.match(body, /if\s*\(prevIds\s*&&\s*!prevIds\.has\(/, '首次渲染必须不挂类（prevIds 判空要在前面）');
});

test('分组快照不带 lastTabIds（运行时状态不落进会话存档）', () => {
    const body = sliceFn(groupsSrc, 'function groupSnapshot(');
    assert.doesNotMatch(body, /lastTabIds/, '这个字段一序列化就会污染会话存档与跨窗同步');
});

test('app.css 有 .tab.tab-enter 淡入，且标签 hover/active 有颜色过渡', () => {
    const enter = appCss.match(/\.tab\.tab-enter\s*\{([^}]*)\}/);
    assert.ok(enter, '丢了这条规则，buildGroup 挂的类就是空转（静默失效）');
    assert.match(enter[1], /animation:\s*ui-fade-in\s+var\(--dur-\d\)\s+var\(--ease-out\)/, '入场要走令牌');
    const tab = appCss.match(/\.tab\s*\{\s*transition:([^;]*);/);
    assert.ok(tab && /background-color/.test(tab[1]) && /color/.test(tab[1]),
        '标签 hover / 激活态要有颜色过渡，只留 transform 的话悬停仍是硬切');
});

// ===== 2. 侧栏面板切换 =====
test('侧栏七块面板有切换淡入', () => {
    const rule = appCss.match(/aside\[data-sidebar-view\][^{]*\{([^}]*)\}/);
    assert.ok(rule, '找不到侧栏面板的淡入规则');
    assert.match(rule[1], /animation:\s*ui-fade-in\s+var\(--dur-\d\)\s+var\(--ease-out\)/);
    for (const id of ['#sb-body', '#git-panel', '#structure-panel', '#ai-sessions-panel', '#app-pages-panel', '#database-panel', '#maven-panel']) {
        assert.ok(rule[0].includes(id), `侧栏淡入漏了 ${id}`);
    }
});

// ===== 3. 底部 dock 四态 =====
test('dock 四态切换有淡入，且不碰高度', () => {
    const idx = appCss.indexOf('#terminal-panel :is(');
    assert.ok(idx >= 0, '找不到 dock 视图切换的淡入规则');
    const rule = appCss.slice(idx, appCss.indexOf('}', idx) + 1);
    assert.match(rule, /animation:\s*ui-fade-in\s+var\(--dur-\d\)\s+var\(--ease-out\)/);
    for (const id of ['.term-head', '#term-body', '#debug-view', '#run-view', '#git-graph-view']) {
        assert.ok(rule.includes(id), `dock 淡入漏了 ${id}`);
    }
    assert.doesNotMatch(rule, /height/, 'dock 高度由拖拽把手写死，动它会和拖拽跟手打架');
});

// ===== 4. 设置页 pane =====
test('设置页 pane 切换有淡入', () => {
    const rule = appCss.match(/\.settings-pane\s*\{([^}]*)\}/);
    assert.ok(rule && /animation:\s*ui-fade-in\s+var\(--dur-\d\)\s+var\(--ease-out\)/.test(rule[1]),
        '设置页 pane 切换缺淡入');
});

// ===== 5. 骨架屏 → 内容 =====
test('git 图谱骨架屏淡出靠 allow-discrete，缺特性时退化成瞬切', () => {
    const show = overlayCss.match(/\.gg-skeleton\s*\{([^}]*)\}/);
    assert.ok(show, '找不到 .gg-skeleton 规则');
    assert.match(show[1], /transition:[^;]*display\s+var\(--dur-\d\)\s+allow-discrete/,
        '骨架屏摘除走 display:none，不让 display 参与过渡就淡不出来');
    assert.match(show[1], /transition:[^;]*opacity\s+var\(--dur-\d\)\s+var\(--ease-out\)/);
    assert.match(overlayCss, /\.gg-skeleton\.hidden\s*\{[^}]*opacity:\s*0/, '隐藏态要有 opacity:0，否则淡出没有目标值');
    assert.match(overlayCss, /@starting-style\s*\{\s*\.gg-skeleton\s*\{\s*opacity:\s*0\s*;\s*\}\s*\}/,
        '缺 @starting-style 首帧就是实心，骨架屏出现时没有淡入');
});

// 切出顶层函数体（editor-groups.ts 的域函数都在 0 缩进的 `function` 层）。
function sliceFn(text: string, signature: string): string {
    const start = text.indexOf(signature);
    assert.ok(start >= 0, '找不到函数：' + signature);
    const rest = text.slice(start);
    const end = rest.search(/\n\}\n/);
    assert.ok(end > 0, '函数体收尾没找到：' + signature);
    return rest.slice(0, end);
}
