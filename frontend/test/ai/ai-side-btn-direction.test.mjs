// 换侧按钮箭头方向护栏：AI 面板停靠右侧时箭头显示 <，停靠左侧时显示 >。
// 用纯 CSS 水平镜像实现（默认 scaleX(-1)，#top-row.ai-left 时恢复），方向状态与停靠侧
// 共用同一个 .ai-left 类（ai-panel.js 的 applyPanelSide 设置），天然同步，不碰 ai-panel.js。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const css = readFileSync(new URL('../../src/style.css', import.meta.url), 'utf8');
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
