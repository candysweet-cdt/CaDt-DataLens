// plugin-tools-page.test.ts —— 「插件工具」从权限页拆为独立设置页的接线守卫。
//
// 背景：权限页原同时容纳命令审批 / 分类器 / 插件工具授权，内容过长拥挤。
// 把「插件工具」三层授权（全局总闸 / 插件级 / 工具级）拆到独立页，
// 挂在「安全与权限」section 的「权限」下方。控件 id 保持不变（ai-opt-plugin-tools /
// ai-plugin-tools-list / ai-plugin-tools-empty），渲染逻辑仍在 ai-permission-settings.ts，
// 只是 DOM 换了归属页。漏接线的代价是静默降级——切到新页列表不刷新、插件页跳转按钮
// 停在旧锚点、错误提示指错位置，都不会报错，所以必须有守卫。

import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {ICONS} from '../../src/core/icons.ts';
import {stripTypes} from '../_helpers/source-normalize.ts';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => readFileSync(join(root, rel), 'utf8');

const htmlSrc = read('index.html');
const uiSrc = read('src/settings/settings-ui.ts');
const pluginsPaneSrc = read('src/settings/panes/settings-pane-plugins.ts');
const panelSrc = stripTypes(read('src/ai/ai-panel.ts'));
// 插件工具的执行端已随 AP-16c 迁到 tools/ai-external-tool-exec.ts：
// 「未授权或当前档位不可用」这条用户可见文案跟过去了。
const pluginExecSrc = read('src/ai/tools/ai-external-tool-exec.ts');
const pluginsSrc = read('src/plugin/plugins.ts');

// 抽出 settings-pane[data-pane=...] 的内容片段（到下一个 settings-pane 为止）。
// 必须锚定 settings-pane，否则会先命中左侧导航按钮上的同名 data-pane。
function paneBody(src, pane) {
    const start = src.indexOf('class="settings-pane hidden" data-pane="' + pane + '"');
    if (start < 0) return '';
    const open = src.indexOf('>', start);
    const next = src.indexOf('class="settings-pane', open);
    return next < 0 ? src.slice(open) : src.slice(open, next);
}

test('index.html：安全与权限 section 有「插件工具」导航项，紧跟权限之后', () => {
    const navPattern = /<button[^>]*class="snav-item"[^>]*data-pane="plugin-tools"[^>]*>([\s\S]*?)<\/button>/;
    const match = htmlSrc.match(navPattern);
    assert.ok(match, '必须有 data-pane="plugin-tools" 的导航按钮');
    assert.ok(match[1].includes('插件工具'), '导航文案为「插件工具」');
    assert.ok(match[0].includes('data-icon="puzzle"'), '导航图标用 puzzle');
    assert.ok(ICONS.puzzle, 'puzzle 图标必须已在 core/icons.js 注册');
    // 顺序：权限项在插件工具项之前（「放在【权限】下面」）
    const permAt = htmlSrc.indexOf('data-pane="permissions"');
    const toolAt = htmlSrc.indexOf('data-pane="plugin-tools"');
    assert.ok(permAt > 0 && toolAt > permAt, '插件工具导航须排在权限导航之后');
});

test('index.html：插件工具有独立 pane，且三个控件 id 完整迁入', () => {
    const body = paneBody(htmlSrc, 'plugin-tools');
    assert.ok(body, '必须有 data-pane="plugin-tools" 的独立 pane');
    for (const id of ['ai-opt-plugin-tools', 'ai-plugin-tools-list', 'ai-plugin-tools-empty', 'setgrp-plugin-tools']) {
        assert.ok(body.includes('id="' + id + '"'), '插件工具 pane 必须含控件 ' + id);
    }
    assert.ok(body.includes('允许插件向 AI 提供工具'), '保留总闸标题');
});

test('index.html：权限页不再含插件工具节（避免两处重复渲染）', () => {
    const body = paneBody(htmlSrc, 'permissions');
    assert.ok(body, '权限 pane 仍存在');
    assert.ok(!body.includes('ai-opt-plugin-tools'), '权限页不应再有插件工具总闸控件');
    assert.ok(!body.includes('ai-plugin-tools-list'), '权限页不应再有插件工具列表');
    assert.ok(!body.includes('>插件工具<'), '权限页不应再有「插件工具」组标题');
});

test('settings-ui.js：切到插件工具页时随 AI 设置刷新一次授权列表', () => {
    assert.ok(/pane === 'plugin-tools'/.test(uiSrc),
        'selectSettingsPane 的 AI 刷新分支必须包含 plugin-tools，否则切页后列表停在初值');
});

test('插件页跳转按钮指向新页与新锚点', () => {
    // 2026-12-12：「工具权限」从卡面按钮收进 ⋯ 菜单。菜单挂在 body 下，收不到设置对话框
    // 根容器上的 data-open-pane 点击委托，所以改成直接调 deps.openSettings 并手动做锚点高亮。
    assert.ok(/deps\.openSettings\('plugin-tools'\)/.test(pluginsPaneSrc),
        '插件卡片的「工具权限」菜单项须打开 plugin-tools 页');
    assert.ok(/setgrp-plugin-tools/.test(pluginsPaneSrc),
        '跳转锚点须为新页的 setgrp-plugin-tools');
    assert.ok(!/data-open-pane', 'permissions'/.test(pluginsPaneSrc),
        '不应再跳旧的 permissions 页');
});

test('插件工具页：全选启用 / 全部取消 批量按钮与接线齐备', () => {
    const body = paneBody(htmlSrc, 'plugin-tools');
    assert.ok(body.includes('id="ai-plugin-tools-all-on"'), '须有「全选启用」按钮');
    assert.ok(body.includes('id="ai-plugin-tools-all-off"'), '须有「全部取消」按钮');

    const permSrc = read('src/ai/security/ai-permission-settings.ts');
    assert.ok(/ai-plugin-tools-all-on/.test(permSrc) && /ai-plugin-tools-all-off/.test(permSrc),
        '渲染函数须绑定两个批量按钮');
    assert.ok(/setPluginToolsAuth\(/.test(permSrc), '批量按钮须走 setPluginToolsAuth 纯函数');
    assert.ok(/全选此插件/.test(permSrc), '每个插件头部须有「全选此插件」按钮');
});

test('用户可见文案统一指向「安全与权限 → 插件工具」', () => {
    assert.ok(!/设置 → AI → 权限 → 插件工具/.test(panelSrc), 'ai-panel.ts 错误提示不应再指旧路径');
    assert.ok(!/设置 → AI → 权限 → 插件工具/.test(pluginsSrc), 'plugins.js 注释不应再指旧路径');
    assert.ok(!/设置 → AI → 权限 → 插件工具/.test(pluginExecSrc), '执行端错误提示不应再指旧路径');
    assert.ok(/安全与权限 → 插件工具/.test(pluginExecSrc), '执行端错误提示须指向新路径');
});
