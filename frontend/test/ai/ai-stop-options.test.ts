// 停止按钮「仅停止主会话」悬浮选项的接线护栏。
// DOM / 弹层栈依赖 WebView2，node 里无法派发真实鼠标事件，按项目惯例用源码断言钉住：
// ① 触发条件（有在飞流 + 有 running background 子代理）；② 停主会话时透传 keepBackground；
// ③ 弹层经 overlay-stack 注册、定位走 placePopover；④ 默认点击行为零变化。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypes} from '../_helpers/source-normalize.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const mod = read('../../src/ai/chat/ai-stop-options.ts');
const panel = stripTypes(read('../../src/ai/ai-panel.ts'));
// B17：stopGeneration 函数体迁进 compose/turn-factory.ts，切片改指实现体
const turn = read('../../src/ai/compose/turn-factory.ts');
const subagents = read('../../src/ai/agent/ai-subagents.ts');
const settingsCss = read('../../src/styles/settings.css');

test('ai-stop-options.ts：有流且存在后台子代理才弹层，无后台子代理不弹（「停止并压缩」选项已删）', () => {
    const fn = mod.match(/function tryOpen\(\) \{[\s\S]*?\n    \}/);
    assert.ok(fn, 'tryOpen 应存在');
    assert.match(fn[0], /runningBackgroundCountOf\(currentSessionId\(\)\)/, '按当前会话查后台子代理数');
    assert.match(fn[0], /if \(!hasLiveStream\(\) \|\| count <= 0\) return/, '无在飞流或无后台子代理时不弹层');
    assert.match(fn[0], /if \(handle\) return;/, '已打开时不重复 open');
    assert.doesNotMatch(mod, /compactAfterStop/, '不再透传「停止并压缩」选项');
    assert.doesNotMatch(mod, /停止并压缩/, '选项文案已删除');
    assert.doesNotMatch(mod, /停止后等待安全收尾/, '无后台子代理时的说明文案已删除');
});

test('ai-stop-options.js：按钮点击只停主会话，透传 keepBackground:true', () => {
    assert.match(mod, /btnLabel\.textContent = '仅停止主会话'/, '实体按钮文案');
    assert.match(mod, /btnHint\.textContent = '保留后台'/, '右侧提示说明保留后台子代理');
    assert.match(mod, /btn\.addEventListener\('click', onMainOnly\);/);
    assert.match(mod, /btn\.removeEventListener\('click', onMainOnly\);/);
    const click = mod.match(/function onMainOnly\(\) \{[\s\S]*?\n    \}/);
    assert.ok(click, '按钮 click 监听应存在');
    assert.match(click[0], /stopGeneration\(undefined, true, \{keepBackground: true\}\)/,
        'byUser=true 保持 stop 生命周期语义，keepBackground 保留后台子代理');
});

test('ai-stop-options.js：弹层注册进 overlay-stack，定位走 placePopover，关闭收口 dispose', () => {
    assert.match(mod, /import \{overlayStack\} from '\.\.\/\.\.\/core\/ui\/overlay-stack\.ts';/);
    assert.match(mod, /import \{placePopover\} from '\.\.\/\.\.\/core\/ui\/popover-position\.ts';/);
    assert.match(mod, /overlayStack\.open\(\{/, '必须经全局弹层栈注册');
    assert.match(mod, /kind: 'popover'/, 'popover 档位');
    assert.match(mod, /closeOnOutsideClick: true/, '外点关闭走栈');
    assert.match(mod, /anchors: \[stopBtn\]/, '停止按钮作为锚点，点它不算外点');
    assert.match(mod, /placePopover\(popover, stopBtn, \{gap: 8, align: 'center'\}\)/, '定位走唯一来源并居中对齐停止按钮');
    assert.match(mod, /h\.dispose\(\)/, '关闭收敛到 handle.dispose');
    assert.doesNotMatch(mod, /document\.addEventListener\('keydown'/, '不另挂 Esc 监听（栈统一分发）');
    assert.doesNotMatch(mod, /z-index/, '不手写弹层 z-index（档位由栈分配）');
});

test('ai-stop-options 浮层视觉：标准 popover 表面 + 菜单行按钮，不再灰底白块', () => {
    const cssBlock = settingsCss.match(/\.ai-stop-options \{[^}]*\}/);
    assert.ok(cssBlock, '.ai-stop-options 样式块应存在');
    assert.match(cssBlock[0], /background: var\(--panel2\)/, '底色直接用 --panel2');
    assert.match(cssBlock[0], /border: 1px solid var\(--popover-line\)/, '描边走 --popover-line');
    assert.doesNotMatch(cssBlock[0], /color-mix/, '不把文字色混进卡片底色');
    const btnBlock = settingsCss.match(/\.ai-stop-options-btn \{[^}]*\}/);
    assert.ok(btnBlock, '.ai-stop-options-btn 样式块应存在');
    assert.match(btnBlock[0], /border: none/, '按钮是菜单行而非白底描边块');
    assert.match(settingsCss, /\.ai-stop-options-btn:hover \{ background: var\(--surface-3\); \}/, 'hover 抬表面色阶');
});

test('ai-stop-options.js：悬浮期间摘掉 data-tip，关闭后恢复（避免双气泡）', () => {
    assert.match(mod, /stopBtn\.removeAttribute\('data-tip'\)/, '打开时摘掉原生 tooltip');
    assert.match(mod, /stopBtn\.setAttribute\('data-tip', savedTip\)/, '关闭后恢复');
});

test('ai-stop-options：hover 延时打开（不在点发送后原地立刻弹）', () => {
    assert.match(mod, /OPEN_DELAY_MS = \d+/, '打开延时常量');
    assert.match(mod, /stopBtn\.addEventListener\('mouseenter', scheduleOpen\)/, 'mouseenter 走延时打开');
    assert.match(mod, /stopBtn\.removeEventListener\('mouseenter', scheduleOpen\)/);
    assert.match(mod, /cancelOpen\(\);/, '离开时取消待打开的弹层');
});

test('ai-panel.ts：停止按钮默认点击行为零变化 + 创建悬浮选项（依赖走 getter）', () => {
    const bindings = stripTypes(read('../../src/ai/chat/ai-input-bindings.ts'));
    assert.match(bindings, /releaseButtons = bindTurnButtons\(el,\s*send,\s*stopAll\)/);
    assert.match(bindings, /el\.stop\?\.addEventListener\('click', stop\)/);
    assert.match(bindings, /function stopAll\(\) \{ stop\.stopGeneration\(undefined, true\); \}/);
    assert.match(bindings, /createStopOptions\(\{stopBtn: el\.stop, \.\.\.stop\}/);
    assert.match(bindings, /releaseButtons\?\.\(\)/);
    assert.match(bindings, /el\.stop\?\.removeEventListener\('click', stop\)/);
    const input=read('../../src/ai/chat/ai-input-stack.ts');
    assert.match(input,/stop:\{stopGeneration,currentSessionId/);
    assert.match(panel, /runningBackgroundCountOf: \(id\) => subagentsMod\.runningBackgroundCountOf\(id\)/,
        '后台子代理数经 subagentsMod 惰性转发');
    assert.match(input, /hasLiveStream:\(\)=>!!streams\.get\(currentSessionId\(\)\)/, '在飞流判定走 getter');
});

test('ai-panel.ts：stopGeneration 透传 options 给 stopSubAgentsOf，缺省行为不变', () => {
    const fn = turn.match(/function stopGeneration\(target\?: any, byUser\?: boolean, options\?: any\): void \{[\s\S]*?\n    \}/);
    assert.ok(fn, 'stopGeneration 应接受第三参 options');
    assert.match(fn[0], /stopSubAgentsOf\(sessionId, options\)/, 'options 透传给子代理域');
});

test('ai-subagents.js：stopSubAgentsOf 支持 keepBackground，runningBackgroundCountOf 已导出', () => {
    // options 声明为可选：面板停止路径只传 sessionId（函数体 `!!(options && ...)` 兜底）
    const fn = subagents.match(/function stopSubAgentsOf\(sessionId: any, options\?: any\) \{[\s\S]*?\n    \}/);
    assert.ok(fn, 'stopSubAgentsOf 应支持 options');
    assert.match(fn[0], /shouldStopSubOnSessionStop\(sub, sessionId, keepBackground\)/, '判定走纯函数单一来源');
    assert.match(subagents, /function runningBackgroundCountOf\(sessionId: any\) \{/, '计数函数存在');
    assert.match(subagents, /activeSubCount, runningBackgroundCountOf,/, '已导出供面板转发');
});
