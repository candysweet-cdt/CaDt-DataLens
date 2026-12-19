// more-menu.test.ts：活动栏「更多」弹层的视图分组契约（menu-items.ts 的 viewMoreSections 与
// 主菜单「视图」共用的单一来源）——主菜单「视图」顶层只留高频直开项（视图模式 / 侧边栏 /
// 终端 / AI 面板），编辑类收进 侧边栏 / 编辑器 / AI / 窗口 子菜单；「更多」里不含视图模式与
// AI 面板显示方式，面板 / 编辑器 / 窗口按层分组。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createMenuItems} from '../../src/shell/titlebar/menu-items.ts';
import {buildMoreMenuItems} from '../../src/shell/titlebar/activity-bar.ts';

const noop = () => {};

function menuDeps(overrides: Record<string, any> = {}) {
    const values: Record<string, any> = {
        currentMode: () => 'text',
        docs: () => [],
        file: () => ({format: {id: 'audio'}, splitActive: false, sqlActive: false, binary: false, path: 'x.wav'}),
        keymap: () => ({style: 'candysweet'}),
        getShortcut: () => 'Shift+F11',
        viewOptionsFor: () => [['audio', '音频视图'], ['binary', '二进制视图'], ['text', '文本视图']],
        viewDisabled: () => false,
        terminalUI: () => ({open: false}),
        getDockView: () => 'terminal',
        developerMode: () => true,
        settings: () => ({
            showSidebar: true, sidebarMode: 'tree', codeWrap: false, writingMode: false,
            alwaysOnTop: false, aiPanelOpen: true, aiFloatMode: 'dock',
        }),
        currentSidebarView: () => 'chats',
        readingMode: () => ({isActive: () => false, toggle: noop}),
        rtFullscreen: () => false,
        aiPanel: () => ({isOpen: () => true}),
        editor: () => ({collapseAll: noop}),
        isEditorCollapsed: () => false,
        ...overrides,
    };
    // 其余动作型 deps（toggleSidebar / switchMode …）未被读取值，给 noop 兜底：视图分组只碰上面这些。
    return new Proxy(values, {get: (target, key) => (key in target ? (target as any)[key] : noop)});
}

const labelsOf = (items: any[]) => items.map((it) => (it.sep ? '|' : it.label));

test('主菜单「视图」顶层只留高频直开项，其余收进 侧边栏 / 编辑器 / AI / 窗口 子菜单', () => {
    const {menuItems} = createMenuItems(menuDeps() as any) as any;
    const items = menuItems('view');
    assert.deepEqual(labelsOf(items), [
        '快速切换…', '书签总览', '|',
        '音频视图', '二进制视图', '文本视图', '|',
        '侧边栏', '终端面板', '调试控制台', 'AI 助手面板', '|',
        '编辑器', 'AI', '窗口',
    ]);
    const sub = (label: string) => labelsOf(items.find((it: any) => it.label === label).submenu);
    assert.deepEqual(sub('侧边栏'), ['文件侧边栏', '文件列表', '文件树', '|', '结构视图', 'AI 会话']);
    assert.deepEqual(sub('编辑器'), ['自动换行', '写作模式', '阅读模式', '|', '展开全部', '收起全部', '|', '收起编辑区']);
    assert.deepEqual(sub('窗口'), ['全屏', '窗口置顶']);
    assert.deepEqual(sub('AI'), ['指向网页元素…', 'AI 面板显示方式']);
    // 容器项不声明 defaultSubKey：点主项只展开子菜单
    for (const label of ['侧边栏', '编辑器', 'AI', '窗口']) {
        assert.equal(items.find((it: any) => it.label === label).defaultSubKey, undefined);
    }
});

test('viewMoreSections：面板 / 编辑器 / 窗口分组，视图模式与 AI 面板显示方式被排除', () => {
    const {viewMoreSections} = createMenuItems(menuDeps() as any) as any;
    const s = viewMoreSections();
    assert.deepEqual(labelsOf(s.quick), ['快速切换…', '书签总览']);
    assert.deepEqual(labelsOf(s.panels), [
        '文件侧边栏', '文件列表', '文件树', '|', '结构视图', 'AI 会话', '|', '终端面板', '调试控制台',
    ]);
    assert.deepEqual(labelsOf(s.editor), [
        '自动换行', '写作模式', '阅读模式', '|', '展开全部', '收起全部', '|', '收起编辑区',
    ]);
    assert.deepEqual(labelsOf(s.window), ['全屏', '窗口置顶']);
    assert.deepEqual(labelsOf(s.ai), ['AI 助手面板', '指向网页元素…']);
    const all = Object.values(s).flatMap((items: any) => labelsOf(items));
    for (const banned of ['视图模式', '音频视图', '二进制视图', '文本视图', 'AI 面板显示方式', '停靠', '悬浮']) {
        assert.equal(all.includes(banned), false, `更多菜单分组不应包含「${banned}」`);
    }
    // 勾选状态仍按当前设置现算（分组只是搬了层级，不是静态拷贝）
    assert.equal(s.panels.find((it: any) => it.label === '文件树').checked, true);
    assert.equal(s.editor.find((it: any) => it.label === '自动换行').checked, false);
    assert.equal(s.ai.find((it: any) => it.label === 'AI 助手面板').checked, true);
});

test('非开发者模式下 面板 子菜单不出现调试控制台', () => {
    const {viewMoreSections} = createMenuItems(menuDeps({developerMode: () => false}) as any) as any;
    assert.deepEqual(labelsOf(viewMoreSections().panels), [
        '文件侧边栏', '文件列表', '文件树', '|', '结构视图', 'AI 会话', '|', '终端面板',
    ]);
});

test('buildMoreMenuItems 接上 viewMoreSections：顶层 8 行、不含视图模式与 AI 面板显示方式', () => {
    const {viewMoreSections} = createMenuItems(menuDeps() as any) as any;
    const items = buildMoreMenuItems({
        viewSections: viewMoreSections,
        settings: {showSidebar: true},
        openAppPageTab: noop,
    });
    assert.deepEqual(labelsOf(items), [
        '快速切换…', '书签总览', '|',
        '面板', '编辑器', '窗口', '|',
        'AI 助手面板', '指向网页元素…', '|',
        '应用页面',
    ]);
    const walk = (arr: any[]): string[] => arr.flatMap((it) => it.sep ? [] : [
        String(it.label),
        ...(it.submenu ? walk(it.submenu) : []),
    ]);
    const all = walk(items);
    assert.equal(all.includes('视图模式'), false);
    assert.equal(all.includes('音频视图'), false);
    assert.equal(all.includes('AI 面板显示方式'), false);
    // 收进子菜单的条目一个没丢：面板 / 编辑器 / 窗口 里仍可点到
    for (const kept of ['文件侧边栏', '结构视图', '终端面板', '自动换行', '收起编辑区', '全屏', '窗口置顶']) {
        assert.ok(all.includes(kept), `「${kept}」应仍在更多弹层（子菜单）里`);
    }
});
