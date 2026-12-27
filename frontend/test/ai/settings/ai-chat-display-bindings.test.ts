// ai-chat-display-bindings.test.ts：真实 EventTarget 触发输入/滚轮，验证保存与刷新顺序。
import assert from 'node:assert/strict';
import test from 'node:test';
import {CHAT_VISUAL_MODE_OPTIONS, installChatDisplayBindings, type ChatDisplayBindingsDeps} from '../../../src/ai/settings/ai-chat-display-bindings.ts';

function input(value = '', checked = false) {
    return Object.assign(new EventTarget(), {value, checked}) as HTMLInputElement;
}
function fixture() {
    const panel = input();
    const controls = {
        sendKey: input(), longPaste: input(), displayMode: input(), chatFont: input('17'), chatFontVal: input('24'),
        chatFontEn: input(), chatFontCjk: input('宋体'), chatFontCode: input('mono'), toolChainStyle: input('quote'),
        chatVisualMode: input('rich'),
        alwaysCollapse: input('', true), turnMetaAll: input(), showUsage: input(), sessionRail: input(),
        showThinking: input(), showQuotaPill: input(), contextSlim: input(), cognition: input(), assistantCard: input(),
        inlineWidgets: input(), widgetHtml: input(), widgetModel: input(), widgetChart: input(), todosExpanded: input(), autoCollapseEditor: input(), expandEditorOnTab: input(),
    };
    const log: string[] = [];
    let size = 16;
    const deps: ChatDisplayBindingsDeps = {
        controls: controls as unknown as ChatDisplayBindingsDeps['controls'], panel,
        save: (key, value) => log.push(key + '=' + value), status: () => log.push('status'),
        chooseMode: (mode) => log.push('mode:' + mode), fontSize: () => size,
        changeFont: (value, options) => { size = Number(value); log.push('font:' + value + (options?.deferSave ? ':defer' : '')); },
        apply: () => log.push('apply'), redrawIfVisible: () => log.push('redraw'),
        refreshContext: () => log.push('context'), refreshSend: () => log.push('send'), refreshTodos: () => log.push('todos'),
    };
    return {controls, panel, log, install: () => installChatDisplayBindings(deps)};
}
function emit(node: EventTarget, kind = 'change', fields = {}) {
    const event = Object.assign(new Event(kind, {cancelable: true}), fields);
    node.dispatchEvent(event);
    return event.defaultPrevented;
}

test('可视化三种交互（含 HTML 活卡）独立保存并刷新，不改历史消息或总开关', () => {
    const f = fixture();
    const close = f.install();
    for (const control of [f.controls.widgetHtml,f.controls.widgetModel,f.controls.widgetChart]) emit(control);
    assert.deepEqual(f.log,['aiWidgetHtml=false','redraw','aiWidgetModel=false','redraw','aiWidgetChart=false','redraw']);
    close();
});

test('反复装卸 50 轮；单次操作只保存一次，关掉 A 不影响 B', () => {
    const a = fixture(), b = fixture();
    const closeB = b.install();
    for (let i = 0; i < 50; i++) {
        const closeA = a.install();
        emit(a.controls.showUsage);
        closeA();
        closeA();
        emit(a.controls.showUsage);
        emit(a.panel, 'wheel', {ctrlKey: true, deltaY: 1});
    }
    assert.deepEqual(a.log, Array.from({length: 50}, () => ['aiShowUsage=false', 'apply']).flat());
    emit(b.controls.showUsage);
    assert.deepEqual(b.log, ['aiShowUsage=false', 'apply']);
    closeB();
});

test('键盘、粘贴、悬浮窗动作：非法值回退；回弹不保存 float', () => {
    const {controls: c, install, log} = fixture();
    const off = install();
    emit(c.sendKey);
    c.sendKey.value = 'ctrl-enter';
    emit(c.sendKey);
    emit(c.longPaste);
    c.longPaste.value = 'off';
    emit(c.longPaste);
    c.longPaste.value = 'attachment';
    emit(c.longPaste);
    c.displayMode.value = 'float';
    emit(c.displayMode);
    assert.deepEqual(log, ['aiSendKey=enter','send','aiSendKey=ctrl-enter','send','aiLongPaste=attachment','status','aiLongPaste=off','status',
        'aiLongPaste=attachment','status','mode:float']);
    off();
});

test('字体输入与 Ctrl 滚轮：连续增减读实时值，只有可处理的事件阻止默认动作', () => {
    const {controls: c, panel, install, log} = fixture();
    const off = install();
    emit(c.chatFont, 'input');
    assert.equal(emit(c.chatFontVal, 'keydown', {key: 'Escape'}), false);
    assert.equal(emit(c.chatFontVal, 'keydown', {key: 'Enter'}), true);
    for (const bad of [{ctrlKey: false}, {deltaY: 0}, {metaKey: true}, {altKey: true}]) {
        assert.equal(emit(panel, 'wheel', {ctrlKey: true, deltaY: -1, ...bad}), false);
    }
    assert.equal(emit(panel, 'wheel', {ctrlKey: true, deltaY: -1}), true);
    assert.equal(emit(panel, 'wheel', {ctrlKey: true, deltaY: -1}), true);
    assert.equal(emit(panel, 'wheel', {ctrlKey: true, deltaY: 1}), true);
    emit(c.chatFontEn); emit(c.chatFontCjk); emit(c.chatFontCode);
    assert.deepEqual(log, ['font:17','font:24','font:25:defer','font:26:defer','font:25:defer',
        'aiChatFontEn=follow','apply','aiChatFontCjk=宋体','apply','aiChatCodeFont=mono','apply']);
    off();
});

test('显示开关：保留各自的刷新作用域，步骤样式不重绘整个消息区', () => {
    const {controls: c, install, log} = fixture();
    const off = install();
    for (const node of [c.alwaysCollapse,c.turnMetaAll,c.contextSlim,c.toolChainStyle,c.cognition,
        c.todosExpanded,c.autoCollapseEditor,c.expandEditorOnTab,c.sessionRail,c.inlineWidgets,c.assistantCard,
        c.showQuotaPill,c.showThinking]) emit(node);
    assert.deepEqual(log, ['aiAlwaysCollapse=true','redraw','status','aiShowEveryTurnMeta=false','apply','redraw',
        'aiContextSlim=false','context','aiToolChainStyle=quote','apply','status','aiCognition=false','status',
        'aiTodosDefaultExpanded=false','todos','status','aiAutoCollapseEditor=false','status','editorExpandOnNewTab=false','status',
        'aiSessionRail=false','apply','aiInlineWidgets=false','apply','aiAssistantCard=false','apply','aiShowQuotaPill=false','apply',
        'aiShowThinking=false','apply']);
    off();
});

test('新聊天默认配图：下拉改档即保存并提示；脏值回落较多；不重绘消息区（只影响之后新建的聊天）', () => {
    const {controls: c, install, log} = fixture();
    const off = install();
    c.chatVisualMode.value = 'sparse';
    emit(c.chatVisualMode);
    assert.equal(log[0], 'aiChatVisualMode=sparse');
    assert.equal(log[1], 'status', '给一句状态反馈');
    c.chatVisualMode.value = 'lots';
    emit(c.chatVisualMode);
    assert.equal(log[2], 'aiChatVisualMode=rich', '脏值不进设置');
    assert.ok(!log.includes('redraw') && !log.includes('apply'), '已有会话不受影响，不重绘');
    off();
});

test('CHAT_VISUAL_MODE_OPTIONS：四个档位、顺序固定、只有档位名', () => {
    assert.deepEqual(CHAT_VISUAL_MODE_OPTIONS, [
        {value: 'rich', label: '较多'}, {value: 'normal', label: '适中'},
        {value: 'sparse', label: '较少'}, {value: 'off', label: '禁用'},
    ]);
});
