// 编辑器右键：用真实菜单模型验证选区、只读和格式分支，另用 Chromium 覆盖悬停与默认动作。
// 不启动应用、不触碰系统剪贴板，编辑器与文件操作均使用测试桩。
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {createEditorMenus} from '../../src/editor/menus/editor-menus.ts';
import {createJsonPathCopy} from '../../src/editor/tools/json-path-copy.ts';
import {rememberDefaultSub, resolveDefaultSub} from '../../src/core/ui/contextmenu.ts';
import {inBrowser} from '../_helpers/ui-browser.ts';

function fixture() {
    let items: any[] = [];
    const calls: any[] = [];
    const ace = {
        getSelectedText: () => 'b\na',
        getCursorPosition: () => ({row: 1, column: 1}),
        getSelectionRange: () => ({start: {row: 0, column: 0}, end: ace.getCursorPosition()}),
        session: {getLine: (i: number) => ['b', 'a'][i], replace: (_: any, text: string) => calls.push(text)},
        Range: class {}, focus() {},
    };
    const deps: any = {
        file: {path: 'demo.go', name: 'demo.go', format: {id: 'go', rawOnly: true}},
        editor: {aceEditor: ace}, currentMode: 'code', settings: {}, workspaceFolder: 'test',
        ctxMenu: {open: (list: any[]) => { items = list; }},
        aiEditorReferenceMenuItems: () => deps.file.path ? [{label: ace.getSelectedText() ? '引用选区' : '引用该文件'}] : [],
        createScratchFile: (...args: any[]) => calls.push(args),
        runController: {isSupported: () => deps.file.name.endsWith('.go')},
    };
    deps.canCopyJsonPath = createJsonPathCopy(deps).canCopyJsonPath;
    const menu = createEditorMenus(deps);
    function open() {
        items = [];
        menu.showEditorMenu(10, 20);
        assert.ok(items.length && !items[0].sep && !items.at(-1).sep);
        assert.ok(!items.some((item, i) => item.sep && items[i - 1]?.sep));
        return items.filter(i => i.label).map(i => i.label);
    }
    const find = (label: string) => items.find(i => i.label === label);
    return {open, find, deps, ace, calls, buttons: () => items[0].row};
}

test('Go 多行选区：四个快捷按钮与七行命令；行操作与暂存仍作用于选区', () => {
    const {open, find, buttons, calls, ace} = fixture();
    assert.deepEqual(open(), ['引用选区', '代码截图', '存为临时文件', '查找…', '行操作', '运行', '更多操作']);
    assert.deepEqual(buttons().map(b => b.label), ['剪切', '复制', '粘贴', '全选']);
    assert.deepEqual(find('更多操作').submenu.filter(i => !i.sep).map(i => i.label),
        ['列选择模式', '折叠', '书签', '重新加载', '复制文件路径', '打开文件位置']);
    find('行操作').submenu[0].action();
    assert.equal(calls[0], 'a\nb');
    ace.getSelectedText = () => '';
    find('存为临时文件').action();
    assert.equal(calls[1][2].content, 'b\na');
});

test('无选区、止于下一行行首、只读与无路径不出现无效命令', () => {
    const {open, find, deps, ace, buttons} = fixture();
    ace.getCursorPosition = () => ({row: 1, column: 0});
    ace.getSelectedText = () => 'b\n';
    assert.ok(!open().includes('行操作'));
    ace.getSelectedText = () => '';
    ace.getCursorPosition = () => ({row: 0, column: 0});
    assert.deepEqual(open(), ['引用该文件', '代码截图', '查找…', '运行', '更多操作']);
    assert.deepEqual(buttons().map(b => !!b.disabled), [true, true, false, false]);
    ace.getSelectedText = () => 'b\na';
    ace.getCursorPosition = () => ({row: 1, column: 1});
    deps.file.readOnlyLocked = true;
    assert.deepEqual(open(), ['引用选区', '代码截图', '存为临时文件', '查找…', '更多操作']);
    assert.deepEqual(buttons().map(b => !!b.disabled), [true, false, true, false]);
    deps.settings.readOnlyMode = true;
    deps.file.path = null;
    assert.deepEqual(open(), ['代码截图', '查找…', '更多操作']);
    assert.ok(!find('更多操作').submenu.some(i => i.sep || i.label === '重新加载'));
});

test('JSON / JSONL 按能力显示路径与格式化，保留插件入口', () => {
    const {open, deps} = fixture();
    deps.pluginEditorMenuItems = () => [{sep: true}, {label: '插件操作'}];
    for (const id of ['json', 'jsonl']) {
        deps.file = {name: 'demo.' + id, path: 'demo.' + id, format: {id}};
        assert.deepEqual(open(), ['引用选区', '代码截图', '存为临时文件', '查找…', '复制 JSON 路径', '格式化', '行操作', '更多操作', '插件操作']);
        deps.file.readOnlyLocked = true;
        assert.deepEqual(open(), ['引用选区', '代码截图', '存为临时文件', '查找…', '复制 JSON 路径', '更多操作', '插件操作']);
    }
});

test('截图只记住复制或导出；折叠和书签固定当前项，收纳菜单不直达', () => {
    const {open, find, deps} = fixture();
    deps.toggleBookmark = () => {};
    deps.clearCurrentDocBookmarks = () => {};
    open();
    const store = new Map<string, string>();
    const memory = {get: (key: string) => store.get(key) ?? null, set: (key: string, value: string) => store.set(key, value)};
    const shot = find('代码截图');
    assert.equal(resolveDefaultSub(shot, memory).label, '复制为图片');
    assert.ok(rememberDefaultSub(shot, shot.submenu.find(i => i.label === '导出为 PNG…'), memory));
    assert.ok(!rememberDefaultSub(shot, shot.submenu.find(i => i.label === '带标题'), memory));
    assert.equal(resolveDefaultSub(shot, memory).label, '导出为 PNG…');
    const more = find('更多操作');
    assert.equal(resolveDefaultSub(more, memory), null);
    assert.equal(resolveDefaultSub(find('行操作'), memory), null);
    for (const [label, expected] of [['折叠', '折叠当前'], ['书签', '切换当前行书签']]) {
        const parent = more.submenu.find(i => i.label === label);
        for (const child of parent.submenu) {
            if (child.label !== expected) assert.equal(rememberDefaultSub(parent, child, memory), false);
        }
        assert.equal(resolveDefaultSub(parent, memory).label, expected);
    }
});

test('实际菜单：顶部横排、悬停侧开、单击直达、开关保持展开、普通菜单不继承编辑器外观', t => {
    const css = ['components/overlays.css', 'app.css'].map(file =>
        readFileSync(new URL('../../src/styles/' + file, import.meta.url), 'utf8')).join('\n');
    inBrowser(t, ['./src/editor/menus/editor-menus.ts', './src/core/ui/contextmenu.ts', './src/core/ui/overlay-stack.ts'], async (api, check) => {
        const menu = api.createContextMenu();
        const root: HTMLElement = menu.rootEl();
        const settings = {codeShotTitle: false};
        let copied = '', command = '';
        const editor = api.createEditorMenus({
            ctxMenu: menu, file: {path: 'demo.go', format: {rawOnly: true}}, settings, currentMode: 'code',
            editor: {aceEditor: {getSelectedText: () => 'a\nb', session: {}, execCommand: name => { command = name; },
                getSelectionRange: () => ({start: {row: 0}, end: {row: 1, column: 1}})}},
            toggleBookmark: () => { command = 'bookmark'; },
            aiEditorReferenceMenuItems: () => [], applySettings() {}, flash() {}, copyText: text => { copied = text; },
        });
        const find = (label: string) => Array.from(document.querySelectorAll<HTMLButtonElement>('.ctx-menu button'))
            .find(b => b.querySelector('.mi-label')?.textContent === label)!;
        const hover = (label: string) => find(label).dispatchEvent(new MouseEvent('mouseenter'));
        const esc = () => api.overlayStack.dispatchEscape(new KeyboardEvent('keydown', {key: 'Escape'}));
        editor.showEditorMenu(innerWidth - 1, innerHeight - 1);
        const buttons = Array.from(root.querySelectorAll<HTMLElement>('.menu-btn'));
        check(buttons.length === 4 && buttons.every(b => b.offsetTop === buttons[0].offsetTop), '四键必须同排');
        check(getComputedStyle(buttons[0]).flexDirection === 'column' && buttons[1].title.includes('Ctrl+C'), '图文上下排列并提示快捷键');
        const more = find('更多操作');
        check(more.getAttribute('aria-expanded') === 'false', '容器初始收起');
        hover('更多操作');
        check(more.getAttribute('aria-expanded') === 'true', '悬停同步展开状态');
        check(find('书签').closest('.ctx-sub.ctx-command') && root.contains(more), '悬停保留主菜单并侧开');
        hover('书签');
        check(find('书签总览…') && document.querySelectorAll('.ctx-sub').length === 2, '三级菜单');
        check(!command, '悬停不执行');
        find('书签').click();
        check(command === 'bookmark' && !menu.isOpen(), '点击书签只切换当前行');
        check(more.getAttribute('aria-expanded') === 'false', '关闭整组后原锚点状态复原');
        editor.showEditorMenu(12, 12);
        find('更多操作').click();
        find('折叠').click();
        check(command === 'fold' && !menu.isOpen(), '点击折叠只折叠当前');
        editor.showEditorMenu(innerWidth - 1, innerHeight - 1);
        find('行操作').click();
        const lines = find('升序排序').closest<HTMLElement>('.ctx-sub')!;
        check(lines.offsetTop + lines.offsetHeight <= innerHeight, '行操作只展开，子菜单贴合视口');
        esc();
        check(!menu.isOpen() && !document.querySelector('.ctx-sub'), 'Esc 收起整组菜单');
        editor.showEditorMenu(12, 12);
        hover('代码截图');
        check(find('代码截图').querySelector('.mi-default-hint')?.textContent.includes('复制为图片'), '主项提示默认动作');
        find('带标题').click();
        check(settings.codeShotTitle && find('带标题').getAttribute('aria-pressed') === 'true', '开关不关菜单');
        find('复制').click();
        check(!menu.isOpen() && copied === 'a\nb', '快捷操作执行并关闭');
        menu.open([{label: '复制', title: '复制图片', submenu: [{label: '图片', action() {}}]}],
            innerWidth - 1, innerHeight - 1, {variant: 'compact', focusFirst: true});
        const copy = find('复制');
        check(root.offsetWidth < 236 && root.getBoundingClientRect().right <= innerWidth, '短菜单按内容收窄且不溢出');
        check(copy.title === '复制图片' && document.activeElement === copy, '首项焦点及完整提示');
        const arrow = (key: string) => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', {key, bubbles: true}));
        arrow('ArrowRight');
        check(find('图片').closest('.ctx-sub.ctx-command.ctx-compact') && document.activeElement === find('图片'), '子菜单继承轻量外观并聚焦');
        arrow('ArrowLeft');
        check(document.activeElement === copy && copy.getAttribute('aria-expanded') === 'false', '键盘退回父项');
        esc();
        check(!root.matches('.ctx-command, .ctx-compact'), '复用前清除两种样式');
        menu.open([{label: '普通菜单', submenu: [{label: '子项'}]}], 12, 12);
        hover('普通菜单');
        check(!document.querySelector('.ctx-command') && document.querySelector('.ctx-sub'), '普通菜单仍悬停展开且不继承命令菜单样式');
        esc();
    }, css);
});
