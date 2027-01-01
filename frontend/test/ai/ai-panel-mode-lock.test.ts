// AI 面板显示形态（停靠分屏 / 全屏 / 悬浮）的改动权护栏。
//
// 用户硬规则：形态只能由用户在面板 […] 菜单 / 设置页 / 视图菜单切换。
// 曾出现过的两条越权路径都已删除，别再请回来：
//   1) 标题栏双击 → applyMode(..., true)：双击会话标题想选字都会静默把全屏写进设置；
//      现在双击仅在标题区空白处开合编辑区，不写面板形态。
//   2) 子代理详情 / 支线对话开标签页时 setMode('dock')：程序替用户改布局。
//      「编辑区收起 → 新标签页出现就展开」是 main.js 的 revealEditorForContent 的事，
//      与面板形态无关（判定与接线见 ai-auto-collapse.test.ts）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';
import {stripTypes} from '../_helpers/source-normalize.ts';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const read = (rel) => readFileSync(join(SRC, rel), 'utf8');

test('形态切换只走菜单和设置，标题区双击不能改形态', () => {
    const panel = stripTypes(read('ai/ai-panel.ts'));
    // B5 起设置页装配在 compose/settings-factory.ts：setMode 的 deps 注入随之迁入工厂；
    // B10 起「显示方式」三个菜单项随 showMoreMenu 搬进 settings/ai-settings-menus.ts。
    // B15 起形态落地（applyMode / setMode / 悬浮窗打开）搬进 compose/panel-factory.ts。
    // 计数面必须跟上（否则搬进工厂/域模块的引用会整片逃过守卫——与 deps-contract 扩口径同源）。
    const settingsFactory = read('ai/compose/settings-factory.ts');
    const menus = read('ai/settings/ai-settings-menus.ts');
    const panelFactory = read('ai/compose/panel-factory.ts');
    const wiring = panel + '\n' + settingsFactory + '\n' + menus + '\n' + panelFactory;
    assert.doesNotMatch(wiring, /addEventListener\('dblclick'/, '标题栏双击切形态已删除，不许回归');
    assert.doesNotMatch(read('ai/panel/ai-panel-chrome-bindings.ts'), /\b(?:applyMode|setMode)\(/, '标题区只控制分屏收起，不切换形态');
    assert.doesNotMatch(wiring, /toggleFullscreen\(/, 'toggleFullscreen 已删除');
    // 9 处：主文件提升转发壳（定义 + 转发）、设置页 deps 注入、菜单三项（停靠 / 全屏 / 悬浮窗）、
    // 设置域端口注入、工厂里的定义 + 写宿主 `mode` 的那一处。
    assert.equal([...wiring.matchAll(/setMode\(/g)].length, 9,
        'setMode 只该有定义 / 端口接线 / 菜单三项 / 设置页注入 / 工厂落地');
});

test('标签页出口不按面板形态改行为（全屏 / 停靠都照常打开）', () => {
    const panel = stripTypes(read('ai/ai-panel.ts'));
    assert.match(panel, /sideChatTabOutlet = !openSideChatTab \|\| window\.__aiFloatWindow \? null : \(spec\) => openSideChatTab\(spec\);/);
    assert.match(panel, /openAgentTab: !openAgentTab \|\| window\.__aiFloatWindow \? null : \(spec\) => openAgentTab\(spec\)/);
    assert.doesNotMatch(panel, /mode === 'fullscreen' \? null/, '不许再按形态改成面板内展示');
});

test('AI 侧不可写：动作与设置白名单都没有面板形态键', () => {
    const main = read('main.ts');
    const start = main.indexOf('const APP_SETTING_RULES = {');
    const rules = main.slice(start, main.indexOf('\n};', start));
    assert.doesNotMatch(rules, /^\s*aiFloatMode\s*:/m, '显示方式不许进 AI 可写白名单');
    assert.doesNotMatch(rules, /^\s*aiPanelSide\s*:/m, '停靠侧同样不许由 AI 改动');
    const actions = main.slice(main.indexOf('const APP_ACTIONS = ['), main.indexOf('];', main.indexOf('const APP_ACTIONS = [')));
    assert.doesNotMatch(actions, /ai_panel_mode|set_ai_panel_mode/, '不许把形态切换做成 AI 动作');
});
