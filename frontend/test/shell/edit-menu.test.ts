// shell/edit-menu：输入面右键编辑菜单（openEditMenu）与全局兜底（bindEditableContextMenuFallback）。
// 兜底的契约：defaultPrevented（已有自定义菜单接管）或目标不是输入面时不出手；
// 出手时 preventDefault + 打开应用编辑菜单——WebView2 原生编辑菜单由此全局消失。
import test from 'node:test';
import assert from 'node:assert/strict';
import {openEditMenu, editableHasSelection, execEditable, pasteTextIntoEditable, bindEditableContextMenuFallback} from '../../src/core/ui/edit-menu.ts';

// 轻量 DOM 桩：模块只在 window 缺 select 能力时才摸 window.getSelection
// lib.dom 的 window / document 是完整接口，桩只是 duck-typed 子集，故整块替换。
(globalThis as any).window = {getSelection: () => null};

// 编辑目标 / 后端 / 事件的桩都是 duck-typed 子集（只实现被测函数摸到的成员），
// 而 src 的 EditableTarget 要求 focus/selection/value/setRangeText/dispatchEvent 齐全、
// backend 是完整 Backend，故统一经 tgt() 转 any 传入。
const tgt = (t: any): any => t;

function makeEvent(x = 10, y = 20): any {
    return {clientX: x, clientY: y, preventDefault() { this.defaultPrevented = true; }, defaultPrevented: false};
}

test('openEditMenu：四键同行，保留图标、快捷键和选区操作', () => {
    const commands: string[] = [];
    globalThis.document = {execCommand(cmd) { commands.push(cmd); return true; }} as any;
    let captured = null;
    openEditMenu((items, x, y, options) => { captured = {items, x, y, options}; }, makeEvent(11, 22),
        tgt({selectionStart: 2, selectionEnd: 5, focus() {}}));
    assert.equal(captured.x, 11);
    assert.equal(captured.y, 22);
    assert.deepEqual(captured.options, {variant: 'command'});
    assert.equal(captured.items.length, 1);
    const {row} = captured.items[0];
    assert.deepEqual(row.map(({label, shortLabel, icon, shortcut}) => [label, shortLabel, icon, shortcut]), [
        ['剪切', '剪切', 'cut', 'Ctrl+X'], ['复制', '复制', 'copy', 'Ctrl+C'],
        ['粘贴', '粘贴', 'paste', 'Ctrl+V'], ['全选', '全选', 'select-all', 'Ctrl+A'],
    ]);
    assert.equal(row[0].disabled, false, '有选区可剪切');
    assert.equal(row[1].disabled, false, '有选区可复制');
    for (const index of [0, 1, 3]) row[index].action();
    assert.deepEqual(commands, ['cut', 'copy', 'selectAll']);
});

test('openEditMenu：无选区时剪切/复制灰置', () => {
    let captured = null;
    openEditMenu((items) => { captured = items[0].row; }, makeEvent(), tgt({}));
    const cut = captured.find((item) => item.label === '剪切');
    const copy = captured.find((item) => item.label === '复制');
    assert.equal(cut.disabled, true);
    assert.equal(copy.disabled, true);
});

test('openEditMenu：options.paste 覆盖默认粘贴（composer 的图片/折叠分支）', () => {
    let captured = null;
    const customPaste = () => {};
    openEditMenu((items) => { captured = items[0].row; }, makeEvent(), tgt({}), {paste: customPaste});
    const paste = captured.find((item) => item.label === '粘贴');
    assert.equal(paste.action, customPaste);
});

test('openEditMenu：showContextMenu 非函数时静默（旧调用方不报错）', () => {
    assert.doesNotThrow(() => openEditMenu(null, makeEvent(), tgt({})));
});

test('editableHasSelection / execEditable：input 用 selectionStart 判定，命令走 execCommand', () => {
    assert.equal(editableHasSelection(tgt({selectionStart: 2, selectionEnd: 5})), true);
    assert.equal(editableHasSelection(tgt({selectionStart: 3, selectionEnd: 3})), false);
    assert.equal(editableHasSelection(tgt({})), false, '无数值选区回落 window.getSelection（桩返回 null）');
    let focused = false;
    let command = '';
    (globalThis as any).document = {
        execCommand(cmd) { command = cmd; return true; },
    };
    const target: any = {focus() { focused = true; }};
    assert.equal(execEditable(target, 'copy'), true);
    assert.equal(focused, true, '先聚焦再执行命令');
    assert.equal(command, 'copy');
});

test('pasteTextIntoEditable：回读后端剪贴板插入；无文字返回 false 不动目标', async () => {
    let inserted = '';
    globalThis.document = {
        execCommand(cmd, _silent, text) { if (cmd === 'insertText') { inserted = text; return true; } return false; },
    } as any;
    const target: any = {focus() {}, selectionStart: 1, selectionEnd: 3, value: 'abc'};
    const ok = await pasteTextIntoEditable(target, tgt({GetClipboardText: async () => 'hi'}));
    assert.equal(ok, true);
    assert.equal(inserted, 'hi');

    const target2: any = {focus() {}};
    const miss = await pasteTextIntoEditable(target2, tgt({GetClipboardText: async () => ''}));
    assert.equal(miss, false);
});

test('pasteTextIntoEditable：execCommand 不可用时回退 setRangeText 并派发 input', async () => {
    let inputFired = 0;
    globalThis.document = {execCommand: () => false} as any;
    const target: any = {
        focus() {},
        selectionStart: 1,
        selectionEnd: 3,
        value: 'abc',
        setRangeText(text, _s, _e, mode) { this.value = this.value.slice(0, 1) + text + this.value.slice(3); this._mode = mode; },
        dispatchEvent() { inputFired++; return true; },
    };
    const ok = await pasteTextIntoEditable(target, tgt({GetClipboardText: async () => 'XY'}));
    assert.equal(ok, true);
    assert.equal(target.value, 'aXY', '[1,3) 区间整体替换（bc 被 XY 换掉）');
    assert.equal(target._mode, 'end');
    assert.equal(inputFired, 1, '回退路径手动派发 input（composer 草稿检测依赖它）');
});

test('兜底：preventDefault 过（已有自定义菜单）不出手', () => {
    let handlers = [];
    globalThis.document = {addEventListener(_type, fn) { handlers.push(fn); }} as any;
    let opened = 0;
    bindEditableContextMenuFallback(() => { opened++; });
    const ctxHandler = handlers[handlers.length - 1];
    const event = makeEvent();
    event.defaultPrevented = true; // 域处理器已 preventDefault（已开自定义菜单）
    event.target = {closest: () => ({tagName: 'INPUT'})};
    ctxHandler(event);
    assert.equal(opened, 0, '接管过的右键不再兜底');
    assert.equal(event.defaultPrevented, true, '兜底不再改 preventDefault 状态');
});

test('兜底：目标不是输入面不出手；是输入面则 preventDefault + 打开菜单', () => {
    let handlers = [];
    globalThis.document = {addEventListener(_type, fn) { handlers.push(fn); }} as any;
    let opened = 0;
    let openedFirstItem = '';
    bindEditableContextMenuFallback((items) => { opened++; openedFirstItem = items[0].row[0].label; });
    const ctxHandler = handlers[handlers.length - 1];
    const miss = makeEvent();
    miss.target = {closest: () => null};
    ctxHandler(miss);
    assert.equal(opened, 0, '非输入面维持原行为');

    const hit = makeEvent();
    hit.target = {closest: () => ({tagName: 'INPUT'})};
    ctxHandler(hit);
    assert.equal(opened, 1);
    assert.equal(hit.defaultPrevented, true, '阻止原生菜单');
    assert.equal(openedFirstItem, '剪切', '菜单首项是剪切（撤销/重做已移出右键菜单）');
});
