// plugin-tools-page.test.ts —— 「授权与下发」（插件 AI 工具三层授权）的接线守卫。
//
// 沿革：权限页拆出独立 pane（设置 → 安全与权限 → 插件工具）→ 2026-12-12 整卡并入
// 应用页面「插件中心 → 插件配置」段（原 pane 与侧栏入口一并删除）。
// 控件 id 保持原样（ai-opt-plugin-tools / ai-plugin-tools-list / ai-plugin-tools-empty），
// 渲染逻辑仍在 ai-permission-settings.ts 的 renderPluginToolSettings。
//
// 漏接线的代价是静默降级：卡片迁走后没人调渲染 → 总闸停在 index.html 的静态未勾、
// 列表空白（用户侧表现＝「看不到已授权的工具」），编译与构建都不会报。所以这里钉死
// 「DOM 在哪里 / 谁触发渲染 / 谁负责暴露渲染口」三段接线。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {stripTypes} from '../_helpers/source-normalize.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => readFileSync(join(root, rel), 'utf8');

const htmlSrc = read('index.html');
const uiSrc = read('src/settings/settings-ui.ts');
const pluginsPaneSrc = read('src/settings/panes/settings-pane-plugins.ts');
const mainSrc = read('src/main.ts');
const panelSrc = stripTypes(read('src/ai/ai-panel.ts'));
// 插件工具的执行端已随 AP-16c 迁到 tools/ai-external-tool-exec.ts：
// 「未授权或当前档位不可用」这条用户可见文案跟过去了。
const pluginExecSrc = read('src/ai/tools/ai-external-tool-exec.ts');
const pluginsSrc = read('src/plugin/plugins.ts');
const aiCss = read('src/styles/ai.css');

/** 抽出 <section data-pl-sec="config"> 的内容片段（到下一个 section / 停靠区结束）。 */
function configSection(src) {
    const start = src.indexOf('data-pl-sec="config"');
    if (start < 0) return '';
    const open = src.indexOf('>', start);
    const ends = ['data-pl-sec="market"', '</div>\n<!--'].map((mark) => src.indexOf(mark, open)).filter((at) => at > 0);
    const end = ends.length ? Math.min(...ends) : src.length;
    return src.slice(open, end);
}

test('设置侧不再有「插件工具」pane 与导航项', () => {
    assert.ok(!/data-pane="plugin-tools"/.test(htmlSrc),
        'data-pane="plugin-tools" 又回来了：授权与下发已并入 插件中心 → 插件配置');
    assert.ok(!/<button[^>]*class="snav-item"[^>]*data-pane="plugin-tools"/.test(htmlSrc),
        '设置侧栏又挂上了「插件工具」入口（它指向的 pane 已不存在）');
    assert.ok(!/pane === 'plugin-tools'/.test(uiSrc),
        'selectSettingsPane 的 AI 刷新分支不该再含已删除的 plugin-tools pane');
});

test('控件整卡停在 #plugin-park 的「插件配置」段', () => {
    const body = configSection(htmlSrc);
    assert.ok(body, '#plugin-park 里应有 data-pl-sec="config" 的段');
    for (const id of [
        'setgrp-plugin-tools', 'ai-opt-plugin-tools', 'ai-plugin-tools-list',
        'ai-plugin-tools-empty', 'ai-plugin-tools-summary',
        'ai-plugin-tools-all-on', 'ai-plugin-tools-all-off',
    ]) {
        assert.ok(body.includes('id="' + id + '"'), '「插件配置」段必须含控件 ' + id);
    }
    assert.ok(body.includes('允许插件向 AI 提供工具'), '保留总闸标题');
    // 节点必须留在停靠区里：搬节点不重建，setupPluginsSettings 与 renderPluginToolSettings 都按 id 找它
    assert.ok(!/id="ai-plugin-tools-list"/.test(htmlSrc.replace(body, '')),
        '授权列表只能有一处（重复一份会与 ai-permission-settings 的 getElementById 抢第一个命中）');
});

test('目录条改版：位置 picker 在前，路径条末尾的图标按钮打开目录', () => {
    const body = configSection(htmlSrc);
    const modeAt = body.indexOf('id="plugin-path-mode"');
    const dirAt = body.indexOf('id="plugin-dir-line"');
    const openAt = body.indexOf('id="plugin-open-dir"');
    assert.ok(modeAt > 0 && dirAt > modeAt, '位置 picker 必须排在目录路径之前');
    assert.ok(openAt > dirAt, '打开目录按钮必须挂在路径条右端（路径之后）');
    assert.ok(/<button[^>]*id="plugin-open-dir"[^>]*aria-label="打开插件目录"/.test(body),
        '打开目录做成图标按钮，必须有 aria-label（不然是无名按钮）');
    assert.ok(/id="plugin-dir-line"[^>]*>|<span class="plc-dir-path" id="plugin-dir-line"/.test(body),
        '目录路径行仍在（renderPluginsPane / renderPluginConfig 按 id 回填）');
    // 图标按钮：静态 DOM 留空，图标在 setupPluginsSettings 时用 iconSvg 注入
    assert.ok(/openDirBtn\.innerHTML = iconSvg\('folder'/.test(pluginsPaneSrc),
        '打开目录按钮的 folder 图标必须在 setupPluginsSettings 里注入');
    assert.ok(/line\.dataset\.tip = text/.test(pluginsPaneSrc),
        '目录路径会被省略号截断，完整路径要挂 data-tip');
});

test('进入「插件配置」段时按配置渲染授权卡（面板惰性初始化）', () => {
    const at = pluginsPaneSrc.indexOf('async function renderPluginConfig(');
    assert.ok(at > 0, 'renderPluginConfig 必须存在（切进配置段时刷新目录与位置）');
    const body = pluginsPaneSrc.slice(at, pluginsPaneSrc.indexOf('\n}', at));
    assert.ok(/renderPluginToolAuth\(\)/.test(body),
        '配置段必须触发 ai-panel 的 renderPluginToolAuth——漏了就是总闸未勾、列表空白的静默降级');
    assert.ok(/ensureAiPanel/.test(body),
        '取面板必须经 ensureAiPanel（用户没开过 AI 面板时直接读 aiPanel 是 null）');
    assert.ok(/get ensureAiPanel\(\) \{ return ensureAiPanel; \}/.test(mainSrc),
        'main.ts 必须把 ensureAiPanel 注入写作域 deps（配置段经 plugDeps 原型链取它）');
    assert.ok(/renderPluginToolAuth: \(\) => settingsDomain\.settingsDialog\.renderPluginToolSettings\(\)/.test(panelSrc),
        'ai-panel 必须把 renderPluginToolAuth 接到渲染函数本体（不是另写一份渲染）');
});

test('卡片的「工具权限」菜单项改为页内切段，不再开设置弹层', () => {
    const at = pluginsPaneSrc.indexOf('function openToolPermissions(');
    assert.ok(at > 0, 'openToolPermissions 必须存在（⋯ 菜单的「工具权限」入口）');
    const body = pluginsPaneSrc.slice(at, pluginsPaneSrc.indexOf('\n}', at));
    assert.ok(/showCenterSegment\('config'\)/.test(body),
        '「工具权限」必须切到页内「插件配置」段');
    assert.ok(/setgrp-plugin-tools/.test(body),
        '跳转后须高亮定位到 setgrp-plugin-tools');
    assert.ok(!/openSettings\('plugin-tools'\)/.test(pluginsPaneSrc),
        '不应再打开已删除的 plugin-tools 设置页');
});

test('批量按钮与渲染函数接线保持（全选启用 / 全部取消 / 全选此插件）', () => {
    const permSrc = read('src/ai/security/ai-permission-settings.ts');
    assert.ok(/ai-plugin-tools-all-on/.test(permSrc) && /ai-plugin-tools-all-off/.test(permSrc),
        '渲染函数须绑定两个批量按钮');
    assert.ok(/setPluginToolsAuth\(/.test(permSrc), '批量按钮须走 setPluginToolsAuth 纯函数');
    assert.ok(/全选此插件/.test(permSrc), '每个插件头部须有「全选此插件」按钮');
});

test('授权列表高度规则跟着卡片走（旧 pane 选择器已失效）', () => {
    assert.ok(/\.pl-sec\[data-pl-sec="config"\] \.ai-approved-list \{ max-height: 340px; \}/.test(aiCss),
        '列表放宽的规则须换到配置段的容器上（否则退回基础 90px，长列表被压成一条缝）');
    assert.ok(!/settings-pane\[data-pane="plugin-tools"\]/.test(aiCss),
        '还留着已删除 pane 的样式选择器');
});

test('用户可见文案统一指向「插件中心 → 插件配置」', () => {
    assert.ok(!/设置 → 安全与权限 → 插件工具/.test(pluginExecSrc), '执行端提示不应再指旧路径');
    assert.ok(!/设置 → 安全与权限 → 插件工具/.test(pluginsSrc), 'plugins.ts 注释不应再指旧路径');
    assert.ok(/插件中心 → 插件配置/.test(pluginExecSrc), '执行端提示须指向新路径');
});
