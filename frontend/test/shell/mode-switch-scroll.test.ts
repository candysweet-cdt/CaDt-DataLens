// 视图切换滚动位置保持的纯函数测试（mode-switch.ts 顶部导出的映射与排除口径）。
// DOM 探测部分（captureSwitchScroll / restoreSwitchScroll）依赖真实编辑器容器，不在单测覆盖。
// 用法：npm run -s test:ui-shell（package.json 里显式列出本文件）
import test from 'node:test';
import assert from 'node:assert/strict';

import {isScrollExcludedMode, mapSwitchScrollTop, type SwitchScrollSnap} from '../../src/shell/mode-switch.ts';

function snap(kind: 'ace' | 'el', top: number, max: number): SwitchScrollSnap {
    return {kind, top, max};
}

test('mapSwitchScrollTop：同类容器用精确像素，跨容器按比例映射', () => {
    // code → text：都是同一文本的滚动容器，精确像素
    assert.equal(mapSwitchScrollTop(snap('ace', 500, 4000), 'el', 4000), 500);
    assert.equal(mapSwitchScrollTop(snap('el', 300, 2000), 'ace', 2000), 300);
    // preview（DOM）→ code（Ace）：内容高度不同，只有比例有意义
    assert.equal(mapSwitchScrollTop(snap('el', 1000, 4000), 'ace', 8000), 2000);
    assert.equal(mapSwitchScrollTop(snap('ace', 2000, 8000), 'el', 4000), 1000);
});

test('mapSwitchScrollTop：钳位与边界', () => {
    // 跨容器比例映射超出目标 max 时钳到 max（0.95 × 2000 = 1900 在界内，直接取映射值）
    assert.equal(mapSwitchScrollTop(snap('el', 3950, 4000), 'ace', 2000), 1975);
    assert.equal(mapSwitchScrollTop(snap('el', 3999, 4000), 'ace', 2000), 2000);
    // 目标不可滚（max<=0）回顶
    assert.equal(mapSwitchScrollTop(snap('el', 1500, 4000), 'ace', 0), 0);
    // 源从未滚过（max<=0，快照本不该出现，防御性处理）比例按 0
    assert.equal(mapSwitchScrollTop(snap('el', 0, 0), 'ace', 3000), 0);
    // 负值防御
    assert.equal(mapSwitchScrollTop(snap('ace', -5, 100), 'el', 200), 0);
    // 四舍五入
    assert.equal(mapSwitchScrollTop(snap('el', 1, 3), 'ace', 1000), 333);
});

test('isScrollExcludedMode：无内容坐标对应关系的视图与自带滚动同步的覆盖层不参与', () => {
    for (const mode of ['image', 'video', 'audio', 'binary', 'render', 'split', 'sql', 'patch']) {
        assert.ok(isScrollExcludedMode(mode), mode + ' 应排除');
    }
    // 插件自定义视图按模式串前缀排除
    assert.ok(isScrollExcludedMode('plugin:some-viewer'));
});

test('isScrollExcludedMode：文本族 / 预览 / 树 / 表格参与滚动保持', () => {
    for (const mode of ['code', 'text', 'preview', 'tree', 'table']) {
        assert.ok(!isScrollExcludedMode(mode), mode + ' 不应排除');
    }
});
