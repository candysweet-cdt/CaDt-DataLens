// 停靠分栏「连续挤压收起」的判定护栏（方案 docs/finished-plans/ai-panel-squeeze-collapse.md §6.1）。
//
// 判定是纯函数（src/ai/panel/pure-misc.ts），DOM 与手势状态机在 compose/panel-factory.ts。
// 这里钉住三件「调一个数就会悄悄坏掉」的事：
//   B1 收起点：宽度/编辑区宽压到阈值以下才算 collapse（松手落账只看它）；
//   B2 滞回：进入候选后要拉回到展开阈值才解除，边界上来回微拖不许抖；
//   B3 两侧互斥：AI 侧塌缩与编辑区侧塌缩的宽度区间不重叠，不可能同时命中。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {stripTypes} from '../_helpers/source-normalize.ts';
import {
    decideSqueeze,
    SQUEEZE_MIN_WIDTH,
    SQUEEZE_AI_COLLAPSE_PX,
    SQUEEZE_AI_EXPAND_PX,
    SQUEEZE_EDITOR_COLLAPSE_PX,
    SQUEEZE_EDITOR_EXPAND_PX,
} from '../../src/ai/panel/pure-misc.ts';

// ---------- B1：正常区间 ----------

test('正常区间：两侧都健康时既不挤压也不收起', () => {
    const out = decideSqueeze({active: '', width: 500, editorWidth: 900});
    assert.equal(out.active, '');
    assert.equal(out.collapse, false);
});

test('AI 侧：280 是稳定下限，压到 279 只进入挤压段，不算收起', () => {
    assert.equal(decideSqueeze({active: '', width: SQUEEZE_MIN_WIDTH - 1, editorWidth: 900}).collapse, false);
    // 越过收起点本身就是收起候选
    assert.equal(decideSqueeze({active: '', width: SQUEEZE_AI_COLLAPSE_PX, editorWidth: 900}).active, 'ai');
    assert.equal(decideSqueeze({active: '', width: SQUEEZE_AI_COLLAPSE_PX, editorWidth: 900}).collapse, true);
    assert.equal(decideSqueeze({active: '', width: 0, editorWidth: 900}).collapse, true);
});

test('编辑区侧：剩余宽度压到阈值以下才收起，AI 面板本身仍很宽', () => {
    const collapsed = decideSqueeze({active: '', width: 1200, editorWidth: SQUEEZE_EDITOR_COLLAPSE_PX});
    assert.equal(collapsed.active, 'editor');
    assert.equal(collapsed.collapse, true);
    const notYet = decideSqueeze({active: '', width: 1100, editorWidth: SQUEEZE_EDITOR_COLLAPSE_PX + 1});
    assert.equal(notYet.collapse, false);
});

// ---------- B2：滞回 ----------

test('AI 侧滞回：已进入候选后拉回到展开阈值前保持候选，但不落账收起', () => {
    const inBand = decideSqueeze({active: 'ai', width: SQUEEZE_AI_COLLAPSE_PX + 20, editorWidth: 900});
    assert.equal(inBand.active, 'ai');
    assert.equal(inBand.collapse, false);
    // 越展开阈值才解除候选
    assert.equal(decideSqueeze({active: 'ai', width: SQUEEZE_AI_EXPAND_PX, editorWidth: 900}).active, '');
});

test('编辑区侧滞回：同一套带宽逻辑', () => {
    const inBand = decideSqueeze({active: 'editor', width: 1200, editorWidth: SQUEEZE_EDITOR_COLLAPSE_PX + 20});
    assert.equal(inBand.active, 'editor');
    assert.equal(inBand.collapse, false);
    assert.equal(decideSqueeze({active: 'editor', width: 1100, editorWidth: SQUEEZE_EDITOR_EXPAND_PX}).active, '');
});

test('滞回只在同一侧生效：候选是 ai 时编辑区变窄按编辑区自己的阈值判', () => {
    const out = decideSqueeze({active: 'ai', width: 1200, editorWidth: 40});
    assert.equal(out.active, 'editor');
    assert.equal(out.collapse, true);
});

// ---------- B3：两侧互斥 ----------

test('两侧互斥：任何输入下 active 至多一侧，且只在对应阈值内 collapse', () => {
    const widths = [0, 20, 56, 57, 96, 150, 279, 280, 500, 900, 1200];
    for (const width of widths) {
        for (const editorWidth of [0, 40, 64, 65, 104, 200, 900]) {
            const out = decideSqueeze({active: '', width, editorWidth});
            if (out.active === 'ai') assert.ok(width <= SQUEEZE_AI_COLLAPSE_PX, 'ai 候选必须 width ≤ 收起点');
            if (out.active === 'editor') assert.ok(editorWidth <= SQUEEZE_EDITOR_COLLAPSE_PX, 'editor 候选必须 editorWidth ≤ 收起点');
            assert.ok(out.collapse === false || out.active !== '', 'collapse 必须有对应的候选侧');
        }
    }
});

test('非法输入归零：负数/NaN 宽度按 0 处理，不抛出', () => {
    const out = decideSqueeze({active: '', width: NaN as any, editorWidth: -20});
    assert.equal(out.active, 'ai');
    assert.equal(out.collapse, true);
    // 缺字段同样按 0 处理（0 宽 = 已塌缩）
    assert.equal(decideSqueeze({} as any).collapse, true);
});

// ---------- 交互护栏：按下只「预开 0 宽」，展开只发生在 pointerup / 拖动 ----------
// 2026-12-09 用户实测两轮回归：
//   ① 按下就 openPanel(true) 让「鼠标一点」立刻展开（还没拖就变布局）；
//   ② 把 open 挪到第一次 move 又带来「拖出瞬间的延迟感」（open 里的同步重活卡一帧）。
// 规则：startResize 只做零可见变化的预开（0 宽 + 锁宽裁剪），重活提前做完；展开仍由
// move（跟手长出来）或 endResize（未位移松手）触发。

const factorySource = stripTypes(readFileSync(new URL('../../src/ai/compose/panel-factory.ts', import.meta.url), 'utf8'));

function sliceFunction(source: string, marker: string): string {
    const start = source.indexOf(marker);
    assert.notEqual(start, -1, '找不到函数：' + marker);
    const rest = source.slice(start + marker.length);
    const next = rest.search(/\n {4}(?:async )?function /);
    return next < 0 ? source.slice(start) : source.slice(start, start + marker.length + next);
}

test('startResize 只预开 0 宽：挂锁宽类、不设可见宽度、不走恢复', () => {
    const body = sliceFunction(factorySource, 'function startResize');
    assert.ok(/prestored/.test(body), 'startResize 必须登记 prestored（预开标记）');
    assert.ok(/ai-squeezing/.test(body) && /width = '0px'/.test(body),
        '预开必须是 0 宽 + .ai-squeezing（视觉不可见，重活提前做完）');
    assert.equal(/restoreCollapsedSide/.test(body), false, 'startResize 不得直接恢复可见宽度');
    assert.equal(/SQUEEZE_MIN_WIDTH \+ 'px'/.test(body), false, 'startResize 不得把面板直接放到最小宽度（会闪）');
});

test('prestore 仍要区分填写方向：编辑区预开走 collapse(false) + 面板暂占满', () => {
    const body = sliceFunction(factorySource, 'function startResize');
    assert.ok(/editorCollapse\.collapse\(false\)/.test(body), '编辑区预开必须先让容器回来');
    assert.ok(/maxWidth/.test(body), '编辑区预开要让面板暂占满（编辑区 0 宽）');
});

test('move 里的提交不做事：不重新 open、不再恢复，只清 restore', () => {
    const body = sliceFunction(factorySource, 'function beginRestoredGesture');
    assert.equal(/openPanel\(/.test(body), false, '第一次 move 不许再做 open 重活（会卡一帧 = 延迟感）');
    assert.equal(/editorCollapse\.collapse\(/.test(body), false, '第一次 move 不许展开编辑区');
    assert.ok(/editorWidening/.test(body), '编辑区展开方向必须单独判定（与 AI 侧相反）');
    assert.ok(/drag\.restore = ''/.test(body), '提交后必须清掉 restore（后续走常规 resize）');
});

test('endResize 点击分支：预开过直接给宽度，未预开走统一恢复；推反了退回收起态', () => {
    const endBody = sliceFunction(factorySource, 'function endResize');
    assert.ok(/drag\.prestored/.test(endBody), '点击展开必须区分「预开过」与「未预开」两条路');
    assert.ok(/!cancelled && !drag\.moved/.test(endBody), '点击展开必须排除取消与已位移手势');
    assert.ok(/windowCtl\.open\(false\)/.test(endBody), '预开但没展开（推反 / 取消）必须关回去，不留 0 宽面板');
    assert.ok(/ai-squeeze-rail/.test(endBody), '退回收起态要恢复竖条标记');
});

test('拖拽全程刷新底部浮层：move 跟手排、end 收尾按最终宽度再排', () => {
    // 回归：只改 panel 宽度不重排浮层时，「回到底部」按钮的 left 停在拖动前量到的
    // composer 中心——挤压收起再展开后按钮偏在一边、不在中间（2026-12-10）。
    const moveBody = sliceFunction(factorySource, 'function moveResize');
    assert.ok(/geom\.positionOverlays\(\)/.test(moveBody), 'moveResize 必须跟手刷新浮层（按钮随分栏宽度居中）');
    const endBody = sliceFunction(factorySource, 'function endResize');
    assert.ok(/geom\.positionOverlays\(\)/.test(endBody), 'endResize 收尾必须按落账宽度再排一次浮层');
    const restoreBody = sliceFunction(factorySource, 'function restoreCollapsedSide');
    assert.ok(/geom\.positionOverlays\(\)/.test(restoreBody), 'restoreCollapsedSide 恢复后必须重排浮层');
});

test('挤压锁宽豁免 JS 定位浮层：回到底部按钮与 slash 不被顶到 280px', () => {
    // 回归：`#ai-panel.ai-squeezing > * { min-width: 280px }` 会把 26px 的回到底部
    // 按钮拉成扁椭圆（2026-12-10 实测：拖动窄宽时按钮变形，松手恢复圆形）。
    const css = readFileSync(new URL('../../src/styles/ai.css', import.meta.url), 'utf8');
    assert.ok(/#ai-panel\.ai-squeezing > \* \{ min-width: 280px; \}/.test(css), '锁宽基线规则必须在');
    assert.ok(/#ai-panel\.ai-squeezing > #ai-scroll-btn,[\s\S]{0,120}#ai-panel\.ai-squeezing > #ai-slash \{ min-width: 0; \}/.test(css),
        '回到底部按钮与 slash 菜单必须豁免锁宽（JS 定位浮层不撑布局）');
});

test('编辑区挤压同样锁宽裁剪：move 挂类、end 必摘', () => {
    const moveBody = sliceFunction(factorySource, 'function moveResize');
    assert.ok(/ai-editor-squeezing/.test(moveBody), '编辑区挤压必须挂 .ai-editor-squeezing（内容锁宽，防逐字换行）');
    const endBody = sliceFunction(factorySource, 'function endResize');
    assert.ok(/classList\.remove\('ai-editor-squeezing'\)/.test(endBody), 'endResize 必须摘掉编辑区锁宽类，不能跨手势残留');
});
