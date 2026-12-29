// 换侧按钮箭头方向护栏：AI 面板停靠右侧时箭头显示 <，停靠左侧时显示 >。
// 用纯 CSS 水平镜像实现（默认 scaleX(-1)，#top-row.ai-left 时恢复），方向状态与停靠侧
// 共用同一个 .ai-left 类（ai-panel.ts 的 applyPanelSide 设置），天然同步，不碰 ai-panel.ts。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {readAllStyles} from '../_helpers/css.ts';

const css = readAllStyles();
const html = readFileSync(new URL('../../index.html', import.meta.url), 'utf8');

test('换侧按钮默认（面板在右）箭头镜像为 <', () => {
    assert.match(css, /#ai-side-btn \.ai-side-arrow\s*\{[^}]*transform:\s*scaleX\(-1\)/s,
        '默认态必须水平镜像，把箭头 > 翻成 <（面板在右）');
});

test('停靠左侧时箭头恢复为 >', () => {
    assert.match(css, /#top-row\.ai-left #ai-side-btn \.ai-side-arrow\s*\{[^}]*transform:\s*none/s,
        '面板在左时恢复不镜像，箭头显示 >');
});

test('只翻箭头本身，不动外框与竖线', () => {
    assert.doesNotMatch(css, /#ai-side-btn svg\s*\{[^}]*transform:/s,
        '不能整体镜像 svg——外框与竖线（面板边界）位置不随停靠侧变');
    assert.match(css, /#ai-side-btn \.ai-side-arrow\s*\{[^}]*transform-box:\s*fill-box/s,
        '箭头须绕自身包围盒翻转（transform-box: fill-box），不位移');
});

test('图标 DOM 保持朝右字形，方向由 CSS 而非 JS 改写', () => {
    const at = html.indexOf('id="ai-side-btn"');
    assert.ok(at >= 0, '应能找到 #ai-side-btn');
    const chunk = html.slice(at, at + 800);
    assert.match(chunk, /class="ai-side-arrow" d="M9\.6 6\.6 11\.4 8\.4 9\.6 10\.2"/,
        '箭头 path 保持朝右的 > 字形，且带 ai-side-arrow 类供 CSS 精确定位');
});

test('换侧按钮只在标签页与 AI 面板并排时显示：只剩 AI 面板（占满 / 收起 / 全屏 / 浮窗）隐藏', () => {
    const expectations: [string, string][] = [
        ['\\.ai-dock-fill', '无活动文档时面板占满内容区（ai-dock-fill）'],
        ['\\.ai-editor-collapsed', '编辑区收起时（ai-editor-collapsed）'],
        ['#ai-panel\\.ai-fullscreen', '全屏覆盖内容区时'],
        ['body\\.ai-float-window', '独立悬浮窗里'],
    ];
    // 取所有命中 #ai-side-btn 且声明 display:none 的规则块，只在这批块里逐条确认状态
    const blocks = css.match(/[^{}]*#ai-side-btn[^{}]*\{[^}]*display:\s*none[^}]*\}/gs) || [];
    const hideRule = blocks.join('\n');
    for (const [sel, why] of expectations) {
        assert.match(hideRule, new RegExp(sel + '[^,{]*(?:,[^,{]*)*#ai-side-btn'), `隐藏规则缺状态：${why}`);
    }
});
