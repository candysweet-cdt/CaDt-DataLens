// capture-flyout.test.ts：截图工具条的数据模型——工具清单、形状 / 画笔档位、二级菜单里放什么、
// 「选中即出选项」（node:test，纯函数）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    ARROW_HEADS_META, LINE_STYLE_META, MASK_KIND_META, MASK_STYLE_META, PEN_KIND_META, SHAPE_KIND_META, TOOL_META,
    flyoutModel, flyoutStructureKey, hasFlyout, sliderLabel, sliderValue, toolIcon, toolOfShape,
} from '../../src/capture/toolbar/capture-flyout.ts';
import type {CaptureState, Tool} from '../../src/capture/capture-state.ts';
import {
    beginDraw, beginSelection, endDraw, endSelection, initialCaptureState, selectShape, setPenKind, setShapeKind, setTool, updateDraw, updateSelection,
} from '../../src/capture/capture-state.ts';
import {beginTextShape, BRUSH_RANGE, FONT_RANGE, HIGHLIGHT_RANGE, MARKER_RANGE, MASK_RANGE, SHAPE_KINDS, STROKE_RANGE, maskRegionFromDrag} from '../../src/capture/capture-shapes.ts';

const state = initialCaptureState({w: 800, h: 600});
const WITHOUT_PICK = {picked: false, actions: false, penKinds: false, lineStyle: false, heads: false, textBg: false};

/** 选区 (100,100)–(400,300) 里画一笔（从 a 拖到 b）。 */
function withStroke(tool: Tool, a: {x: number; y: number}, b: {x: number; y: number}) {
    const selected = endSelection(updateSelection(beginSelection(state, {x: 100, y: 100}), {x: 400, y: 300}), {x: 400, y: 300});
    return endDraw(updateDraw(beginDraw(setTool(selected, tool), a), b));
}

test('工具清单：选择 / 形状 / 箭头 / 画笔 / 序号标 / 文字 / 马赛克 / 橡皮擦，单键互不重复；选择与橡皮擦没有二级菜单', () => {
    assert.deepEqual(TOOL_META.map((meta) => meta.tool), ['move', 'shape', 'arrow', 'pen', 'marker', 'text', 'mosaic', 'eraser']);
    assert.equal(new Set(TOOL_META.map((meta) => meta.key)).size, TOOL_META.length);
    for (const meta of TOOL_META) {
        assert.equal(hasFlyout(meta.tool), meta.tool !== 'move' && meta.tool !== 'eraser', meta.tool);
        assert.equal(meta.chevron, hasFlyout(meta.tool), meta.tool + ' 带二级菜单的才画小箭头');
    }
});

test('形状与画笔档位：档位各对应一个图标；工具按钮显示当前档位', () => {
    assert.deepEqual(SHAPE_KIND_META.map((meta) => meta.kind), [...SHAPE_KINDS]);
    assert.deepEqual(SHAPE_KIND_META.map((meta) => meta.icon), ['square', 'circle', 'line', 'square-fill', 'circle-fill']);
    assert.deepEqual(PEN_KIND_META.map((meta) => meta.kind), ['pen', 'highlighter']);
    assert.equal(toolIcon('shape', 'line'), 'line');
    assert.equal(toolIcon('shape', 'ellipse-fill'), 'circle-fill');
    assert.equal(toolIcon('shape', state.shapeKind), 'square');
    assert.equal(toolIcon('pen', 'line'), 'pen', '画笔默认档位');
    assert.equal(toolIcon('pen', 'rect', 'highlighter'), 'highlight', '荧光笔档位换图标');
    assert.equal(toolIcon('marker', 'rect'), 'number');
    assert.equal(toolIcon('eraser', 'rect'), 'eraser');
    assert.deepEqual(LINE_STYLE_META.map((meta) => meta.style), ['solid', 'dash']);
    assert.deepEqual(ARROW_HEADS_META.map((meta) => meta.heads), ['single', 'double']);
});

test('flyoutModel：形状 = 档位 + 线型 + 粗细 + 颜色；箭头 = 线型 + 头数 + 粗细 + 颜色；画笔 = 档位 + 粗细 + 颜色', () => {
    const shape = flyoutModel(setTool(state, 'shape'));
    assert.deepEqual(shape, {
        tool: 'shape', ...WITHOUT_PICK, kinds: true, lineStyle: true, slider: {label: '粗细', ...STROKE_RANGE, value: state.strokeCss},
        brush: null, color: true, mask: false, canClear: false,
    });
    const arrow = flyoutModel(setTool(state, 'arrow'));
    assert.equal(arrow.kinds, false);
    assert.equal(arrow.lineStyle, true);
    assert.equal(arrow.heads, true, '只有箭头有单头 / 双头');
    assert.equal(shape.heads, false);
    const penState = setTool(state, 'pen');
    const pen = flyoutModel(penState);
    assert.deepEqual([pen.penKinds, pen.lineStyle, pen.slider?.label, pen.color], [true, false, '粗细', true]);
    const highlighter = flyoutModel(setPenKind(penState, 'highlighter'));
    assert.deepEqual(highlighter.slider, {label: '笔宽', ...HIGHLIGHT_RANGE, value: state.highlightCss}, '荧光笔档位调的是笔宽');
    assert.notEqual(flyoutStructureKey(pen), flyoutStructureKey(highlighter), '两档的滑杆范围不同（1–20 与 8–40）：换档要重建滑杆');
    assert.equal(flyoutStructureKey(flyoutModel(setTool(state, 'shape'))), flyoutStructureKey(flyoutModel(setShapeKind(state, 'line'))), '形状档位是同一行里的选中态，不重建');
});

test('flyoutModel：序号标 = 大小 + 颜色；文字 = 大小 + 颜色 + 底色开关；选择 / 橡皮擦没有选项', () => {
    const marker = flyoutModel(setTool(state, 'marker'));
    assert.deepEqual(marker.slider, {label: '大小', ...MARKER_RANGE, value: state.markerCss});
    assert.equal(marker.color, true);
    const text = flyoutModel(setTool(state, 'text'));
    assert.deepEqual(text.slider, {label: '大小', ...FONT_RANGE, value: state.fontSizeCss});
    assert.deepEqual([text.color, text.textBg], [true, true]);
    assert.equal(marker.textBg, false);
    for (const tool of ['move', 'eraser'] as const) {
        assert.deepEqual(flyoutModel(setTool(state, tool)), {
            tool, ...WITHOUT_PICK, kinds: false, slider: null, brush: null, color: false, mask: false, canClear: false,
        }, tool);
    }
});

test('flyoutModel（马赛克）：落法与效果两组单选；涂抹时多一根笔刷滑杆；强度标签随效果换', () => {
    const mosaic = setTool(state, 'mosaic');
    const region = flyoutModel(mosaic);
    assert.equal(region.mask, true);
    assert.equal(region.color, false);
    assert.equal(region.brush, null, '区域没有笔刷');
    assert.deepEqual(region.slider, {label: '像素', ...MASK_RANGE, value: mosaic.maskCss});
    assert.equal(region.canClear, false, '还没有遮罩可清除');
    assert.deepEqual(MASK_KIND_META.map((meta) => meta.kind), ['region', 'stroke']);
    assert.deepEqual(MASK_STYLE_META.map((meta) => meta.style), ['pixel', 'blur']);
    const smear = flyoutModel({...mosaic, maskKind: 'stroke'});
    assert.deepEqual(smear.brush, {label: '笔刷', ...BRUSH_RANGE, value: mosaic.brushCss});
    const blur = flyoutModel({...mosaic, maskStyle: 'blur'});
    assert.equal(blur.slider?.label, '强度', '模糊的强度是半径');
    const drawn = {...mosaic, shapes: [maskRegionFromDrag({x: 0, y: 0}, {x: 10, y: 10}, 'pixel', 4)]};
    assert.equal(flyoutModel(drawn).canClear, true);
});

test('选中即出选项：二级菜单跟着选中的标注走，末尾出删除 / 复制；与当前工具不是一类时首行出类型图标', () => {
    assert.equal(toolOfShape({type: 'rect', x: 0, y: 0, w: 1, h: 1, color: '#000', width: 2, fill: false}), 'shape');
    assert.equal(toolOfShape({type: 'ellipse', x: 0, y: 0, w: 1, h: 1, color: '#000', width: 2, fill: false}), 'shape');
    assert.equal(toolOfShape({type: 'line', x1: 0, y1: 0, x2: 1, y2: 1, color: '#000', width: 2}), 'shape');
    assert.equal(toolOfShape({type: 'arrow', x1: 0, y1: 0, x2: 1, y2: 1, color: '#000', width: 2}), 'arrow');
    assert.equal(toolOfShape(beginTextShape({x: 0, y: 0}, '#000', 20)), 'text');
    assert.equal(toolOfShape(maskRegionFromDrag({x: 0, y: 0}, {x: 1, y: 1}, 'pixel', 4)), 'mosaic');
    // 当前工具是画笔，选中的是一段文字：菜单出的是文字的选项
    const selected = endSelection(updateSelection(beginSelection(state, {x: 100, y: 100}), {x: 400, y: 300}), {x: 400, y: 300});
    const withText: CaptureState = {...setTool(selected, 'pen'), shapes: [beginTextShape({x: 20, y: 20}, '#000', 24)], selected: 0};
    const model = flyoutModel(withText);
    assert.deepEqual([model.tool, model.picked, model.actions], ['text', true, true]);
    assert.deepEqual(model.slider, {label: '大小', ...FONT_RANGE, value: withText.fontSizeCss});
    assert.equal(model.penKinds, false, '不是画笔的档位');
    // 同一类（画笔工具下选中一条荧光笔笔迹）：不出类型图标，滑杆调笔宽
    const hl: CaptureState = {...withText, tool: 'pen', penKind: 'highlighter', shapes: [{type: 'pen', points: [0, 0, 10, 10], color: '#000', width: 16, highlight: true}]};
    const same = flyoutModel(hl);
    assert.deepEqual([same.tool, same.picked, same.actions], ['pen', false, true]);
    assert.deepEqual(same.slider, {label: '笔宽', ...HIGHLIGHT_RANGE, value: hl.highlightCss});
    // 滑杆显示的是「动了它会改到谁」的取值：选中了一条线宽与工具档位不同的笔迹 / 图形，滑杆停在它的线宽上
    // （以前一律取工具档位：选中的矩形线宽 10、滑杆停在 4，一拖先跳回滑杆的位置），缩放比大于 1 时换算回 CSS 口径。
    const thick: CaptureState = {...hl, shapes: [{type: 'pen', points: [0, 0, 10, 10], color: '#000', width: 30, highlight: true}]};
    assert.equal(flyoutModel(thick).slider?.value, 30);
    assert.equal(flyoutModel(thick, 1.5).slider?.value, 20, '物理像素 30 ÷ 1.5 = 20 CSS px');
    const fat: CaptureState = {...setTool(selected, 'shape'), shapes: [{type: 'rect', x: 0, y: 0, w: 100, h: 50, color: '#000', width: 20, fill: false}], selected: 0, strokeCss: 4};
    assert.deepEqual([flyoutModel(fat).slider?.value, flyoutModel(fat, 2).slider?.value], [20, 10], '选中矩形的线宽，而不是工具档位 4');
    assert.equal(flyoutModel(selectShape(fat, null)).slider?.value, 4, '取消选中：回到工具档位');
    // 取消选中：回到当前工具自己的选项
    assert.deepEqual([flyoutModel(selectShape(withText, null)).tool, flyoutModel(selectShape(withText, null)).actions], ['pen', false]);
    // 橡皮擦下即使还选着标注，也不出菜单
    assert.equal(flyoutModel({...withText, tool: 'eraser'}).tool, 'eraser');
    // 刚画完的一笔自动选中：菜单末尾同样有删除 / 复制
    assert.equal(flyoutModel(withStroke('arrow', {x: 150, y: 150}, {x: 250, y: 150})).actions, true);
});

test('结构键：只有结构变了才换（滑杆的取值变了不换，拖滑杆时不会重建）', () => {
    const a = flyoutStructureKey(flyoutModel(setTool(state, 'pen')));
    assert.equal(a, flyoutStructureKey(flyoutModel({...setTool(state, 'pen'), strokeCss: 12})));
    assert.notEqual(a, flyoutStructureKey(flyoutModel(setTool(state, 'arrow'))), '换了工具要重建');
    const mosaic = setTool(state, 'mosaic');
    assert.notEqual(flyoutStructureKey(flyoutModel(mosaic)), flyoutStructureKey(flyoutModel({...mosaic, maskKind: 'stroke'})), '多了笔刷滑杆要重建');
    assert.notEqual(flyoutStructureKey(flyoutModel(mosaic)), flyoutStructureKey(flyoutModel({...mosaic, maskStyle: 'blur'})), '强度标签换了要重建');
    assert.equal(flyoutStructureKey(flyoutModel(setShapeKind(state, 'line'))), flyoutStructureKey(flyoutModel(setShapeKind(state, 'rect'))), '形状档位是同一行里的选中态，不重建');
    assert.equal(flyoutStructureKey(flyoutModel(mosaic)), flyoutStructureKey(flyoutModel({...mosaic, shapes: [{type: 'text', x: 0, y: 0, text: 'a', color: '#000', size: 12}]})), '「清除」可用与否只是禁用态，不重建');
    // 选中 / 取消选中：末尾多出删除 / 复制，首行可能多出类型图标，都要重建
    const pen = setTool(state, 'pen');
    const picked: CaptureState = {...pen, shapes: [beginTextShape({x: 0, y: 0}, '#000', 20)], selected: 0};
    const bare = flyoutStructureKey(flyoutModel(pen));
    const sameTool = flyoutStructureKey(flyoutModel({...picked, tool: 'text'}));
    assert.notEqual(bare, sameTool, '多出删除 / 复制');
    assert.notEqual(sameTool, flyoutStructureKey(flyoutModel(picked)), '多出类型图标');
    assert.equal(flyoutModel({...picked, tool: 'text'}).picked, false, '同一类：不出类型图标');
});

test('滑杆读数与取值：整数读数，上来的数值收进范围', () => {
    assert.equal(sliderLabel(4), '4');
    assert.equal(sliderLabel(6.4), '6');
    const spec = {label: '粗细', ...STROKE_RANGE, value: 4};
    assert.equal(sliderValue(spec, 0.2), STROKE_RANGE.min);
    assert.equal(sliderValue(spec, 999), STROKE_RANGE.max);
    assert.equal(sliderValue(spec, 7.6), 8);
});
