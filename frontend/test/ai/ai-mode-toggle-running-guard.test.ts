// 会话运行中禁用「计划 / 隔离」用户入口的接线护栏。
//
// 需求：会话正在运行时，composer 的「计划」「隔离」两个 pill 与权限菜单里
// 对应的两项都不能给用户点（纯 UI 防误触）；AI 自己调工具进入两种模式不受影响——
// 底层 setPlanMode 的 force / worktree.blockFor 的 allowRunning 守卫保持原样。
// 依赖真实 DOM / 后端，只能在源码层面锁住这些接线点（同 ai-plan-worktree.test.ts 惯例）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {readAllStyles} from '../_helpers/css.ts';
import {stripTypes} from '../_helpers/source-normalize.ts';
import {expandStaticIcons} from '../../scripts/static-icons.ts';
import {ICONS} from '../../src/core/icons.ts';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const panel = stripTypes(read('../../src/ai/ai-panel.ts'));
// B10：权限菜单构造器搬进 settings/ai-settings-menus.ts（菜单项本体在那，主文件只剩端口接线）
const menus = read('../../src/ai/settings/ai-settings-menus.ts');
// B17：syncModeTogglesRunning / setStreamingUI 函数体迁进 compose/turn-factory.ts
const turn = read('../../src/ai/compose/turn-factory.ts');
const worktree = read('../../src/ai/tools/ai-worktree.ts');
// B39：setPlanMode 的函数体搬进 session/ai-session-permission-actions.ts（主文件只剩转发）
const permissionActions = read('../../src/ai/session/ai-session-permission-actions.ts');
const css = readAllStyles();
const html = expandStaticIcons(read('../../index.html'));

test('底栏仅显示开启的会话模式，按钮使用固定图标和短名称', () => {
    for (const [id, label] of [['ai-plan', '计划'], ['ai-worktree', '隔离']]) {
        const button = html.match(new RegExp(`id="${id}"[^>]*>[\\s\\S]*?</button>`))?.[0];
        assert.ok(button, `找不到 ${id}`);
        assert.match(button, /class="ai-pill ai-mode-pill"/);
        assert.match(button, /<svg[^>]*aria-hidden="true"/);
        assert.ok(button.includes(ICONS[id === 'ai-plan' ? 'compass' : 'folder']));
        assert.match(button, new RegExp(`<span>${label}</span>`));
    }
    assert.match(css, /\.ai-mode-pill \{ display: none; \}/);
    assert.match(css, /\.ai-mode-pill\.active \{\s*display: inline-flex;/);
    assert.match(worktree, /toggle\.classList\.toggle\('active', on\)/);
});

function sliceFunction(source, marker) {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, '找不到函数：' + marker);
    const rest = source.slice(start + marker.length);
    const next = rest.search(/\n {4}(?:async )?function /);
    return next < 0 ? source.slice(start) : source.slice(start, start + marker.length + next);
}

test('syncModeTogglesRunning：按当前会话的流/压缩判运行，同时禁用两个 pill', () => {
    const fn = sliceFunction(turn, 'function syncModeTogglesRunning(): void {');
    assert.match(fn, /const session = currentSession\(\)/);
    assert.match(fn, /isSessionBusy\(session\.id\)/, '口径与底层守卫一致：流或压缩在跑（isSessionBusy）');
    // 用 disabled 完整禁用（鼠标 / 键盘 / 读屏都拦），灰显外观由 CSS 覆盖
    assert.match(fn, /el\.plan\.disabled = running/);
    assert.match(fn, /el\.worktreeToggle\.disabled = running/);
});

test('worktree 底层 isRunning 守卫与 UI 锁同口径（含压缩态）', () => {
    // 压缩期间 streamOf 为空、isSessionBusy 为真；若底层只用 streamOf，键盘可绕过 mode 锁建/弃隔离区。
    assert.match(panel, /isRunning:\s*\(sessionId\)\s*=>\s*isSessionBusy\(sessionId\)/,
        'worktree 守卫必须含压缩态，与 syncModeTogglesRunning 同口径');
    assert.doesNotMatch(panel, /isRunning:\s*\(sessionId\)\s*=>\s*!!streamOf\(sessionId\)/,
        '不许退回只判 stream 的旧口径');
});

test('setStreamingUI 在流开始/结束都调用 syncModeTogglesRunning', () => {
    const fn = sliceFunction(turn, 'function setStreamingUI(): void {');
    assert.match(fn, /syncModeTogglesRunning\(\)/, '流态变化必须同步两个 pill 的禁用态');
});

test('权限菜单「计划模式」「隔离工作区」两项运行中 disabled', () => {
    // B10：构造器在 settings/ai-settings-menus.ts；主文件只把宿主的 isSessionBusy 透传进去。
    const fn = sliceFunction(menus, 'function showPermissionMenu(');
    assert.match(panel, /isSessionBusy: \(id\) => isSessionBusy\(id\)/,
        '菜单端口必须接宿主的 isSessionBusy（与两个 pill 同口径，不许另造判定）');
    // 菜单里算运行中的口径与 pill 同源
    assert.match(fn, /isSessionBusy\(session\.id\)/);
    const planItem = fn.slice(fn.indexOf("label: '计划模式'"), fn.indexOf("label: '隔离工作区'"));
    assert.match(planItem, /disabled: running/, '计划模式项要禁用');
    const wtItem = fn.slice(fn.indexOf("label: '隔离工作区'"));
    assert.match(wtItem, /disabled: running/, '隔离工作区项要禁用');
});

test('底层 AI 路径不受影响：force / allowRunning 两个绕过开关仍在', () => {
    const setPlan = sliceFunction(permissionActions, 'function setPlanMode(');
    assert.match(setPlan, /force !== true/, 'AI 工具仍可用 force 切计划模式');
    const createForSession = sliceFunction(worktree, 'async function createForSession(');
    assert.match(createForSession, /opts && opts\.allowRunning/, 'AI 工具仍可用 allowRunning 建隔离区');
});

test('CSS 的 disabled 态不灰显：保留语义但外观正常', () => {
    // 用 disabled 完整禁用（鼠标 / 键盘 / 读屏），但 CSS 覆盖掉灰显——用户嫌灰显难看。
    const rule = css.match(/\.ai-pill:disabled\s*\{[^}]*\}/);
    assert.ok(rule, '找不到 .ai-pill:disabled 规则');
    assert.match(rule[0], /cursor:\s*not-allowed/);
    assert.doesNotMatch(rule[0], /opacity:/, '不许灰显');
    assert.doesNotMatch(rule[0], /color:\s*var\(--muted\)/, '不许改灰文字色');
    // 亮色主题同样不灰显（只保留 cursor）
    const lightRule = css.match(/html\[data-theme="light"\] \.ai-composer \.ai-pill:disabled[^{]*\{[^}]*\}/);
    assert.ok(lightRule, '亮色主题也要有 disabled 覆盖');
});
