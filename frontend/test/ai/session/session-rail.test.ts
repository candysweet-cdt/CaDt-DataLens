import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {readAllStyles} from '../../_helpers/css.ts';
import {shouldShowRail, railTicks, nextRailScroll, RAIL_MIN_WIDTH, RAIL_TEXT_WIDTH, RAIL_RESERVED_WIDTH}
    from '../../../src/ai/session/session-rail.ts';

// 会话消息导航滑轨：显隐条件、短横线布局、滚轮步进与视觉契约。

const twoRounds = {items: [{round: 1}, {round: 2}]};

test('shouldShowRail：多轮会话仍受开关和面板宽度约束', () => {
    assert.equal(shouldShowRail(true, RAIL_MIN_WIDTH, twoRounds), true);
    assert.equal(shouldShowRail(true, RAIL_MIN_WIDTH + 100, twoRounds), true);
    assert.equal(shouldShowRail(true, RAIL_MIN_WIDTH - 1, twoRounds), false);
    assert.equal(shouldShowRail(false, 2000, twoRounds), false);
    assert.equal(shouldShowRail('true', 2000, twoRounds), false);
});

test('shouldShowRail：空会话、单轮及单轮插话都隐藏滑轨', () => {
    assert.equal(shouldShowRail(true, 2000, null), false);
    assert.equal(shouldShowRail(true, 2000, {items: []}), false);
    assert.equal(shouldShowRail(true, 2000, {items: [{round: 1}]}), false);
    assert.equal(shouldShowRail(true, 2000, {items: [{round: 1}, {round: 1}]}), false);
});

test('阈值构成：正文理想宽 920 + 滑轨/滚动条/padding 占位', () => {
    assert.equal(RAIL_TEXT_WIDTH, 920, '正文理想宽度');
    // 22（消息区左右 padding）+ 8（滚动条）+ 20（滑轨 left 2 + 宽 18）
    assert.equal(RAIL_RESERVED_WIDTH, 50);
    assert.equal(RAIL_MIN_WIDTH, RAIL_TEXT_WIDTH + RAIL_RESERVED_WIDTH, '阈值 = 正文宽 + 占位');
    // 常见分屏（380 / 720 / 900）都不该出滑轨：那些宽度下它会盖到正文上
    for (const w of [380, 720, 900, 969]) {
        assert.equal(shouldShowRail(true, w, twoRounds), false, w + 'px 时滑轨会挤占正文');
    }
    assert.equal(shouldShowRail(true, 970, twoRounds), true);
});

test('shouldShowRail：支持自定义阈值', () => {
    assert.equal(shouldShowRail(true, 480, twoRounds, 480), true);
    assert.equal(shouldShowRail(true, 479, twoRounds, 480), false);
});

test('railTicks：每轮一条短横线，按固定像素间距排列', () => {
    const snapshot = {items: [
        {index: 0, round: 1, text: 'a', summary: 'A'},
        {index: 2, round: 2, text: 'b', summary: 'B'},
        {index: 5, round: 3, text: 'c', summary: 'C'},
    ], activeIndex: 5};
    const {ticks, contentHeight, gap} = railTicks(snapshot, 400);
    assert.equal(ticks.length, 3);
    assert.equal(gap, 8);
    // 刻度块（3 条 = 24px）在 400px 轨道里垂直居中：offset (400-24)/2 = 188
    assert.deepEqual(ticks.map((t) => t.top), [192, 200, 208]);
    assert.deepEqual(ticks.map((t) => t.index), [0, 2, 5]);
    assert.deepEqual(ticks.map((t) => t.summary), ['A', 'B', 'C']);
    assert.deepEqual(ticks.map((t) => t.active), [false, false, true]);
    assert.equal(contentHeight, 400, '内容不足一屏时铺满可视高度');
});

test('railTicks：单条消息在轨道中部，不再贴顶', () => {
    const {ticks, contentHeight} = railTicks({items: [{index: 0, round: 1, text: 'a'}], activeIndex: 0}, 400);
    assert.equal(ticks.length, 1);
    assert.equal(ticks[0].top, 200);
    assert.equal(ticks[0].active, true);
    assert.equal(contentHeight, 400);
});

test('railTicks：空快照返回空刻度', () => {
    assert.deepEqual(railTicks(null, 400).ticks, []);
    assert.deepEqual(railTicks({items: []}, 400).ticks, []);
});

test('railTicks：超过可视高度不抽稀，内容高度供滑轨滚动', () => {
    const items = [];
    for (let i = 0; i < 100; i += 1) items.push({index: i, round: i + 1, text: '第' + i, summary: ''});
    const {ticks, contentHeight} = railTicks({items, activeIndex: 97}, 40);
    assert.equal(ticks.length, 100, '每一轮都必须保留，不能为了塞进视口而抽稀');
    assert.equal(contentHeight, 800, '上下各留半个间距，末尾刻度也能完整露出');
    assert.equal(ticks[97].top, 780);
    assert.equal(ticks[97].active, true);
});

test('railTicks：显式 maxTicks 仅拉大间距，不减少刻度', () => {
    const items = [];
    for (let i = 0; i < 20; i += 1) items.push({index: i, round: i + 1, text: 't' + i});
    const {ticks, gap, contentHeight} = railTicks({items, activeIndex: -1}, 4000, 5);
    assert.equal(ticks.length, 20);
    assert.equal(gap, 998);
    assert.equal(contentHeight, 4000);
});

test('railTicks：插话项保留 steer 标记', () => {
    const {ticks} = railTicks({items: [
        {index: 0, round: 1, text: 'a'},
        {index: 1, round: 1, text: '插话', steer: true},
    ], activeIndex: -1}, 400);
    assert.deepEqual(ticks.map((t) => t.steer), [false, true]);
});

test('nextRailScroll：触控板逐像素（含小数），行和页模式按各自单位', () => {
    assert.equal(nextRailScroll(0, 1, 40, 796), 1);
    assert.equal(nextRailScroll(20, -0.25, 40, 796), 19.75);
    assert.equal(nextRailScroll(20, -1, 40, 796, 1), 12);
    assert.equal(nextRailScroll(20, 3, 40, 796, 2), 140);
    assert.equal(nextRailScroll(0, -100, 40, 796), 0);
    assert.equal(nextRailScroll(740, 100, 40, 796), 756);
    assert.equal(nextRailScroll(12, 100, 40, 40), 0);
    let top = 0;
    for (let i = 0; i < 40; i++) top = nextRailScroll(top, 1, 40, 796);
    assert.equal(top, 40);
});

test('railTicks：centerY 可把刻度块的居中基准推下面板级中心', () => {
    const items = [{index: 0, round: 1, text: 'a'}, {index: 1, round: 2, text: 'b'}];
    // 轨道内默认居中：span = 8 + 8 = 16，offset = (400-16)/2 = 192
    assert.deepEqual(railTicks({items, activeIndex: -1}, 400).ticks.map((t) => t.top), [196, 204]);
    // 面板中心相对轨道顶更靠下（300）时，刻度块中心也随之下移
    assert.deepEqual(railTicks({items, activeIndex: -1}, 400, 0, 300).ticks.map((t) => t.top), [296, 304]);
    // 目标超出轨道底部时钳在底部，不会把刻度挤出可视区
    assert.deepEqual(railTicks({items, activeIndex: -1}, 400, 0, 9999).ticks.map((t) => t.top), [388, 396]);
});

test('视觉契约：短横线、即时 tooltip、隐藏滑轨滚动条且固定在面板左缘', () => {
    const rail = readFileSync(new URL('../../../src/ai/session/session-rail.ts', import.meta.url), 'utf8');
    const css = readAllStyles();
    assert.match(rail, /node\.setAttribute\('data-tip-delay', '0'\)/, '悬停必须立即显示 tooltip');
    assert.match(rail, /node\.setAttribute\('data-tip-placement', 'right'\)/, '左缘滑轨的气泡必须向右展开');
    assert.match(css, /\.ai-session-rail \{[^}]*left:\s*2px;[^}]*width:\s*18px/s, '滑轨必须固定在面板左缘');
    assert.match(css, /\.ai-session-rail\.hidden\s*\{[^}]*display:\s*none/s,
        '滑轨隐藏必须组件级声明（同特异性下全局 .hidden 会被 .ai-session-rail 的 display:flex 反超）');
    assert.match(css, /\.ai-rail-tick::before \{[^}]*width:\s*12px;[^}]*height:\s*2px;[^}]*border-radius:\s*1px/s,
        '刻度必须是短横线而不是圆点（画在 ::before 上）');
    assert.match(css, /\.ai-rail-tick \{[^}]*height:\s*8px/s, '命中盒必须铺满整格间距，空隙也要能命中');
    assert.ok(!/\.ai-rail-track::before\s*\{/.test(css), '不再画从上到下的轨道细线');
    assert.ok(!/rotate\(45deg\)/.test(css.slice(css.indexOf('.ai-rail-tick'), css.indexOf('.ai-resize'))),
        '插话刻度也用横线，不再用菱形');
    assert.match(css, /\.ai-rail-track \{[^}]*overflow-y:\s*scroll;[^}]*scrollbar-width:\s*none/s, '滑轨内容必须可滚动但不显示第二条滚动条');
    assert.match(css, /\.ai-rail-tick::before \{[^}]*transition:\s*transform[^}]*\}/s,
        '聚光灯只缩放横线，不逐帧改变布局宽度');
    assert.match(rail, /node\.setAttribute\('data-tip-scrub', ''\)/);
    assert.match(css, /\.ai-rail-tick:hover::before,\s*\.ai-rail-tick:focus-visible::before,\s*\.ai-rail-tick-active::before \{\s*transform:\s*scaleX\(calc\(16 \/ 12\)\)/s,
        'hover 项与当前轮同一档突出，不额外加粗');
    assert.match(css, /\.ai-rail-track:hover \.ai-rail-tick-active:not\(:hover\):not\(:focus-visible\)::before/s,
        '鼠标浏览滑轨时当前轮高亮要取消，只留 hover 聚光灯');
    assert.match(css, /\.ai-rail-track:hover \.ai-rail-tick:hover \+ \.ai-rail-tick::before[^}]*transform:\s*scaleX\(calc\(14 \/ 12\)\)/s,
        'hover 项下一相邻刻度要适度变长');
    assert.match(css, /:has\(\+ \.ai-rail-tick:hover\)::before/s, 'hover 项上一相邻刻度也要适度变长');
    // 相邻项只变长不变亮：规则块里不得出现 background / opacity 提亮
    const neighbor = css.match(/\.ai-rail-track:hover \.ai-rail-tick:hover \+ \.ai-rail-tick::before,\s*\.ai-rail-track:hover \.ai-rail-tick:has\(\+ \.ai-rail-tick:hover\)::before\s*\{([^}]*)\}/s);
    assert.ok(neighbor, '缺少相邻刻度规则');
    assert.doesNotMatch(neighbor[1], /background|opacity/, '相邻刻度只变长，不变亮（不加 text 色/提透明度）');
    assert.match(css, /\.ai-rail-tick:hover::before,\s*\.ai-rail-tick:focus-visible::before,\s*\.ai-rail-track:hover \.ai-rail-tick:hover \+ \.ai-rail-tick::before,\s*\.ai-rail-track:hover \.ai-rail-tick:has\(\+ \.ai-rail-tick:hover\)::before\s*\{\s*transition:\s*none;/s,
        '沿滑轨划动时 hover 与聚光灯必须瞬时生效（--dur-1 只留给离开时缓出，否则高亮拖着指针走）');
});
