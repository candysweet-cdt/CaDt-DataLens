// global-keydown.test.ts：全局快捷键分发的行为契约。
//
// 为什么需要它：这 333 行原先是一整个 window keydown 回调，拆成多个分段函数时
// 最容易破坏的是「顺序语义」——同一个键可能命中多个动作，靠 if/else 的先后决定
// 谁生效；以及「何时 preventDefault / 何时放行」。两者错了都不会报错，只会表现
// 为「某个快捷键突然失灵」或「在输入框里打字被吞」。
//
// 覆盖四类上下文：普通输入框、弹层（quickSwitch / palette）、对话框、文件树。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createGlobalKeydown} from '../../src/shell/global-keydown.ts';

function keyEvent(kb, opts = {}) {
    const e = {
        key: '',
        code: '',
        ctrlKey: false,
        altKey: false,
        shiftKey: false,
        metaKey: false,
        repeat: false,
        _kb: kb,
        _pd: false,
        _sp: false,
        preventDefault() { this._pd = true; },
        stopPropagation() { this._sp = true; },
        ...opts,
    };
    return e;
}

function makeHarness(overrides = {}) {
    const calls = [];
    const taps = [];
    const call = (name) => (...args) => calls.push([name, ...args]);
    const deps = {
        isGlobalSearchOpen: () => false,
        shiftDoubleTap: {onKeyDown: () => taps.push(1)},
        keymap: {
            combo: (e) => e._kb,
            is: (kb, action) => kb === action,
        },
        isDialogOpen: () => false,
        isTypingTarget: () => false,
        isPlainTextEntryTarget: () => false,
        isPlainTextUndoTarget: () => false,
        quickSwitch: {open: false},
        handleQuickSwitchKey: () => false,
        toggleQuickSwitch: call('toggleQuickSwitch'),
        palette: {isOpen: () => false, toggle: call('paletteToggle')},
        menuKeyMap: {},
        showMenuBar: call('showMenuBar'),
        openMenuByKind: call('openMenuByKind'),
        openGlobalSearch: call('openGlobalSearch'),
        toggleSidebar: call('toggleSidebar'),
        isGitAvailable: () => false,
        gitPopOpenCommit: call('gitCommit'),
        gitPopUpdateProject: call('gitUpdate'),
        gitPopPush: call('gitPush'),
        gitPopNewBranch: call('gitBranch'),
        runController: {run: call('run'), stop: call('stop')},
        startRunProject: call('runProject'),
        toggleDockView: call('dockView'),
        toggleSidebarView: call('sidebarView'),
        toggleAIPanel: call('aiPanel'),
        pickBrowserElement: call('pickBrowserElement'),
        openInNewWindows: call('newWindows'),
        jumpBookmark: call('jumpBookmark'),
        openBookmarkList: call('bookmarkList'),
        toggleBookmark: call('toggleBookmark'),
        treeShortcutSelection: () => null,
        deleteExplorerEntries: call('deleteEntries'),
        setFileClipboard: call('setClipboard'),
        pasteFileClipboard: call('pasteClipboard'),
        openGotoDialog: call('gotoLine'),
        jsonPathCopy: {canCopyJsonPath: () => false, copyJsonPath: call('copyJsonPath')},
        navHistory: {canBack: () => false, canForward: () => false, back: call('navBack'), forward: call('navForward')},
        formatDocument: call('format'),
        openBrowserTab: call('browserTab'),
        openMemoTab: call('memoTab'),
        saveAs: call('saveAs'),
        save: call('save'),
        openNewWindow: call('newWindow'),
        reopenClosedTab: call('reopen'),
        openJsonQuery: call('jsonQuery'),
        newDocument: call('newDoc'),
        requestCloseDoc: call('closeDoc'),
        openSettings: call('settings'),
        terminalUI: {open: false},
        toggleTerminalPanel: call('terminalPanel'),
        isDeveloperMode: () => false,
        openDialog: call('openDialog'),
        handleExplorerUndoKey: () => false,
        doUndo: call('undo'),
        doRedo: call('redo'),
        getActiveElement: () => null,
        els: {findInput: null},
        openFindBar: call('findBar'),
        zoomImageBy: call('zoomImage'),
        zoomCsvTable: call('zoomCsv'),
        zoomSvgRenderBy: call('zoomSvg'),
        isSvgDoc: () => false,
        expandAllWithGuard: call('expandAll'),
        collapseAllEditor: call('collapseAll'),
        toggleFocusedNode: call('toggleNode'),
        hasEditor: () => true,
        overlayStack: {dispatchEscape: () => false, size: () => 0},
        closeTopDialog: call('closeDialog'),
        pluginCommandEnv: () => ({}),
        matchCommandShortcut: () => null,
        getPluginCommands: () => [],
        runPluginCommand: call('pluginCmd'),
        getFile: () => null,
        getMode: () => 'tree',
        getSettings: () => ({readOnlyMode: false}),
        getExplorer: () => null,
        flash: call('flash'),
        getRuntime: () => null,
        isTerminalWindowMode: () => false,
        ...overrides,
    };
    return {deps, calls, taps, handler: createGlobalKeydown(deps)};
}

test('全局搜索打开时不分发任何键', () => {
    const {deps, calls, handler} = makeHarness({isGlobalSearchOpen: () => true});
    const e = keyEvent('file.save');
    handler(e);
    assert.ok(!e._pd);
    assert.deepEqual(calls, []);
    assert.equal(deps.quickSwitch.open, false);
});

test('单独按 Shift：只喂双击 Shift 状态机，不进入分发', () => {
    const {taps, handler} = makeHarness();
    handler(keyEvent('', {key: 'Shift'}));
    assert.equal(taps.length, 1, 'Shift 必须喂给双击状态机');
});

test('quickSwitch 打开时吞掉其他键，且不再分发内置动作', () => {
    const {deps, calls, handler} = makeHarness();
    deps.quickSwitch.open = true;
    const e = keyEvent('file.save');
    handler(e);
    assert.ok(e._sp, '快速切换打开时必须 stopPropagation');
    assert.ok(!calls.some((c) => c[0] === 'save'), '弹层打开时不能触发保存');
});

test('palette 打开时直接放行给 palette（不 preventDefault、不触发动作）', () => {
    const {deps, calls, handler} = makeHarness();
    deps.palette.isOpen = () => true;
    const e = keyEvent('file.save');
    handler(e);
    assert.ok(!e._pd);
    assert.ok(!calls.some((c) => c[0] === 'save'));
});

test('对话框打开时 view.quickSwitch 不触发', () => {
    const {calls, handler} = makeHarness({isDialogOpen: () => true});
    handler(keyEvent('view.quickSwitch'));
    assert.ok(!calls.some((c) => c[0] === 'toggleQuickSwitch'));
});

test('内置动作命中：Ctrl+S 触发保存并拦截默认行为', () => {
    const {calls, handler} = makeHarness();
    const e = keyEvent('file.save', {key: 's', ctrlKey: true});
    handler(e);
    assert.ok(e._pd && e._sp);
    assert.deepEqual(calls, [['save']]);
});

test('文件树删除：无选中项时不拦截默认行为、不删除', () => {
    const {calls, handler} = makeHarness({treeShortcutSelection: () => null});
    const e = keyEvent('tree.delete', {key: 'Delete'});
    handler(e);
    assert.ok(!e._pd, '没有选中项时不能吞掉 Delete 键');
    assert.ok(!calls.some((c) => c[0] === 'deleteEntries'));

    const withSel = makeHarness({treeShortcutSelection: () => ['a.txt']});
    const e2 = keyEvent('tree.delete', {key: 'Delete'});
    withSel.handler(e2);
    assert.ok(e2._pd);
    assert.deepEqual(withSel.calls, [['deleteEntries', ['a.txt']]]);
});

test('文件树剪切在只读模式下只提示、不写剪贴板', () => {
    const {calls, handler} = makeHarness({
        treeShortcutSelection: () => ['a.txt'],
        getSettings: () => ({readOnlyMode: true}),
    });
    const e = keyEvent('tree.cut', {key: 'x', ctrlKey: true});
    handler(e);
    assert.ok(calls.some((c) => c[0] === 'flash'));
    assert.ok(!calls.some((c) => c[0] === 'setClipboard'));
});

test('撤销：纯文本输入目标与文件树优先，未被接管才走文档撤销', () => {
    const plain = makeHarness({isPlainTextUndoTarget: () => true});
    const e1 = keyEvent('edit.undo', {key: 'z', ctrlKey: true});
    plain.handler(e1);
    assert.ok(!e1._pd, '纯文本输入框的撤销必须放行给控件');
    assert.ok(!plain.calls.some((c) => c[0] === 'undo'));

    const tree = makeHarness({handleExplorerUndoKey: () => true});
    const e2 = keyEvent('edit.undo', {key: 'z', ctrlKey: true});
    tree.handler(e2);
    assert.ok(!tree.calls.some((c) => c[0] === 'undo'));

    const doc = makeHarness();
    const e3 = keyEvent('edit.undo', {key: 'z', ctrlKey: true});
    doc.handler(e3);
    assert.deepEqual(doc.calls, [['undo']]);
});

test('Escape：先给弹层栈，栈空时才兜底关设置对话框', () => {
    const stackHandled = makeHarness({overlayStack: {dispatchEscape: () => true, size: () => 1}});
    stackHandled.handler(keyEvent('', {key: 'Escape'}));
    assert.ok(!stackHandled.calls.some((c) => c[0] === 'closeDialog'), '栈接管了就不能兜底');

    const empty = makeHarness();
    empty.handler(keyEvent('', {key: 'Escape'}));
    assert.deepEqual(empty.calls, [['closeDialog']]);
});

test('插件快捷键：内置未命中且在输入框外才执行', () => {
    const cmd = {id: 'p1'};
    const hit = makeHarness({
        getPluginCommands: () => [cmd],
        matchCommandShortcut: () => cmd,
    });
    const e = keyEvent('none', {key: 'j', ctrlKey: true});
    hit.handler(e);
    assert.ok(e._pd && e._sp);
    assert.deepEqual(hit.calls, [['pluginCmd', cmd]]);

    const typing = makeHarness({
        isTypingTarget: () => true,
        getPluginCommands: () => [cmd],
        matchCommandShortcut: () => cmd,
    });
    typing.handler(keyEvent('none', {key: 'j', ctrlKey: true}));
    assert.ok(!typing.calls.some((c) => c[0] === 'pluginCmd'), '输入框里不能抢插件快捷键');
});

test('缩放：Ctrl+加号在图片模式下走图片缩放并拦截', () => {
    const file = {image: {}};
    const {calls, handler} = makeHarness({getFile: () => file, getMode: () => 'image'});
    const e = keyEvent('', {key: '+', ctrlKey: true});
    handler(e);
    assert.ok(e._pd);
    assert.deepEqual(calls, [['zoomImage', file, -1]]);
});


test('成员树内的 F2 不触发全局书签快捷键（留给成员树重命名）', () => {
    const {handler: handle, calls} = makeHarness();
    const memberTree = {closest: (sel) => (sel === '.workspace-member-tree' ? {} : null)};
    const e = keyEvent('edit.nextBookmark', {key: 'F2', target: memberTree});
    handle(e);
    assert.equal(calls.some(([name]) => name === 'jumpBookmark'), false, '成员树里按 F2 不能跳书签');
    assert.equal(e._pd, false, '不应 preventDefault，事件要继续冒泡给成员树');
    // 对照：普通目标下 F2 仍是书签快捷键
    const plain = keyEvent('edit.nextBookmark', {key: 'F2', target: {closest: () => null}});
    handle(plain);
    assert.ok(calls.some(([name]) => name === 'jumpBookmark'), '成员树外 F2 仍应触发书签');
    assert.equal(plain._pd, true);
});

test('成员树内的 Shift+F2 同样让位给成员树', () => {
    const {handler: handle, calls} = makeHarness();
    const memberTree = {closest: (sel) => (sel === '.workspace-member-tree' ? {} : null)};
    const e = keyEvent('edit.prevBookmark', {key: 'F2', shiftKey: true, target: memberTree});
    handle(e);
    assert.equal(calls.some(([name]) => name === 'jumpBookmark'), false);
    assert.equal(e._pd, false);
});
