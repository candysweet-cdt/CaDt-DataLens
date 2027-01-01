// explorer-menu-more.test.ts —— 文件/目录右键菜单瘦身：
// 文件：低频项（以只读打开 / 引用该文件 / 在新窗口打开 / 独立窗口查看 / 阅读此文件 / 计算哈希）
// 收进底部「更多…」二级菜单，主层只留「打开 / 用默认应用打开」两个常规出口；
// 目录：作为书籍阅读 / 设为文件树根目录 / 结构化目录 收进「更多…」（2026-12-12 作者口径）；
// 「复制路径」文件与目录都留在主层（2026-12-16 作者口径：目录的复制路径也是高频动作）。
// 文件树右键不再提供「刷新」（外部变更走文件系统通知差量刷新，显式全量重建仍是工具栏按钮）。
// 文件的「复制路径」保留主从菜单默认子项：点主项直达绝对路径（defaultSub: 'absolute'）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createExplorerOps} from '../../src/explorer/explorer-ops.ts';

function menuFor(info: any, extraDeps: Record<string, any> = {}) {
    let items: any[] | null = null;
    const deps: Record<string, any> = {
        ctxMenu: {open: (list: any[], x: number, y: number, options: unknown) => {
            assert.deepEqual([x, y, options], [10, 10, {variant: 'command'}]);
            items = list;
        }},
        explorer: {
            getSelection: () => [],
            getRoot: () => 'D:/ws',
            refresh: () => {},
        },
        settings: {},
        gitStateCache: {map: new Map()},
        workspaceFolder: 'D:/ws',
        aiReferenceFileMenuItems: () => [],
        openPath: () => {},
        openInNewWindows: () => {},
        openWithDefaultApp: () => {},
        showPathInFolder: () => {},
        showFileProperties: () => {},
        showGitDiff: () => {},
        openDiffDialog: () => {},
        openFolderWorkspace: () => {},
        copyStructuredDir: () => {},
        exportStructuredDir: () => {},
        copyText: () => {},
        flash: () => {},
        readingMode: null,
        openRenameEntryDialog: () => {},
        newFileTypeMenuItems: () => [],
        backend: {
            OpenLightView: async () => {},
            ComputeFileHash: async () => ({}),
        },
        ...extraDeps,
    };
    const mod = (createExplorerOps as any)(deps);
    mod.showExplorerMenu(info, 10, 10, null);
    return items as any[];
}

const labels = (items: any[]) => items.filter((i) => i && i.label).map((i) => i.label);

test('文件菜单：六项收进底部「更多…」，顶层不再平铺', () => {
    const items = menuFor({path: 'D:/ws/a.md', name: 'a.md', isDir: false}, {
        readingMode: {openSingleFile: () => {}},
        // 引用该文件由 AI 面板宿主提供（默认桩返回空数组，这里给一个真实项）
        aiReferenceFileMenuItems: () => [{label: '引用该文件', icon: 'sparkles', action: () => {}}],
    });
    const top = labels(items);
    for (const label of ['以只读打开', '引用该文件', '在新窗口中打开', '在独立窗口查看（轻量）', '阅读此文件', '计算哈希…']) {
        assert.equal(top.includes(label), false, '顶层不应再平铺「' + label + '」');
    }
    // 主层只留「打开」与「用默认应用打开」两个常规出口
    assert.ok(top.includes('打开'));
    assert.ok(top.includes('用默认应用打开'));
    const more = items.find((i) => i.label === '更多…');
    assert.ok(more, '菜单最底部应有「更多…」');
    assert.equal(items[items.length - 1], more, '「更多…」应是菜单最后一项');
    assert.deepEqual(labels(more.submenu), ['以只读打开', '引用该文件', '在新窗口中打开', '在独立窗口查看（轻量）', '阅读此文件', '计算哈希…']);
});

test('文件快捷栏：重命名单选，剪切复制作用于整批，删除和插件动作留在主层', () => {
    const file = {path: 'D:/ws/a.md', name: 'a.md', isDir: false};
    const single = menuFor(file);
    const row = single[0].row;
    assert.deepEqual(row.map(({shortLabel, icon, shortcut}) => [shortLabel, icon, shortcut]), [
        ['剪切', 'cut', 'Ctrl+X'], ['复制', 'copy', 'Ctrl+C'], ['粘贴', 'paste', 'Ctrl+V'], ['重命名', 'rename', undefined],
    ]);
    assert.ok(row.every(item => !item.disabled && !labels(single).includes(item.label)));
    const selected = [file, {path: 'D:/ws/b.md', name: 'b.md', isDir: false}];
    const writes: any[] = [];
    const items = menuFor(file, {
        explorer: {getSelection: () => selected, setCutPaths: () => {}},
        backend: {CopyFilesToClipboard: (...args) => writes.push(args)},
        pluginFileActionsFor: () => [{label: '示例', run: () => {}}],
    });
    assert.ok(items[0].row.find(item => item.icon === 'rename').disabled);
    items[0].row.find(item => item.icon === 'cut').action();
    items[0].row.find(item => item.icon === 'copy').action();
    const paths = selected.map(item => item.path);
    assert.deepEqual(writes, [[paths, true], [paths, false]]);
    assert.ok(labels(items).includes('插件：示例'));
    assert.ok(labels(items).includes('比较这两个文件…'));
    const remove = items.find(item => item.label === '删除');
    assert.ok(remove.danger && remove.shortcut === 'Delete' && !remove.disabled);
});

test('只读模式仅放行快捷栏的复制，临时根使用无快捷栏的安全菜单', () => {
    const deps = {settings: {readOnlyMode: true}};
    const dir = {path: 'D:/ws/sub', name: 'sub', isDir: true};
    const items = menuFor(dir, deps);
    assert.deepEqual(labels(items[0].row.filter(item => !item.disabled)), ['复制']);
    for (const label of ['新建', '删除']) assert.ok(items.find(item => item.label === label).disabled);
    const scratch = menuFor({...dir, scratch: true}, deps);
    assert.ok(!scratch.some(item => item.row));
    assert.deepEqual(labels(scratch), ['新建临时文件', '刷新', '在文件管理器中显示', '存储与清理…']);
    assert.ok(scratch[0].disabled);
});

test('文件菜单：不再提供「刷新」', () => {
    const items = menuFor({path: 'D:/ws/a.json', name: 'a.json', isDir: false});
    assert.equal(labels(items).includes('刷新'), false);
    const more = items.find((i) => i.label === '更多…');
    assert.equal(labels(more.submenu).includes('刷新'), false);
});

test('目录菜单：三项收进底部「更多…」，顶层不再平铺，也没有「刷新」', () => {
    const items = menuFor({path: 'D:/ws/sub', name: 'sub', isDir: true}, {
        readingMode: {openBook: () => {}},
    });
    const top = labels(items);
    for (const label of ['作为书籍阅读', '设为文件树根目录', '结构化目录']) {
        assert.equal(top.includes(label), false, '顶层不应再平铺「' + label + '」');
    }
    assert.equal(top.includes('刷新'), false);
    const more = items.find((i) => i.label === '更多…');
    assert.ok(more, '目录菜单也应有「更多…」');
    assert.equal(items[items.length - 1], more, '「更多…」应是菜单最后一项');
    assert.deepEqual(labels(more.submenu), ['作为书籍阅读', '设为文件树根目录', '结构化目录']);
    // 结构化目录仍带「复制 / 导出」两个动作（作为「更多…」下的子菜单）
    const structured = more.submenu.find((i: any) => i.label === '结构化目录');
    assert.ok(structured && Array.isArray(structured.submenu), '结构化目录应保留子菜单');
    assert.deepEqual(structured.submenu.map((s: any) => s.label), ['复制', '导出…']);
    // 目录的主层仍保留高频项（含「复制路径」）
    assert.deepEqual(labels(items[0].row), ['剪切', '复制', '粘贴', '重命名…']);
    for (const label of ['新建', '用默认应用打开', '删除', '复制路径', '在文件管理器中显示', '属性…']) {
        assert.ok(top.includes(label), '目录主层应保留「' + label + '」');
    }
});

test('「复制路径」是主从菜单默认项：文件与目录都在主层直达绝对路径', () => {
    const fileItems = menuFor({path: 'D:/ws/a.json', name: 'a.json', isDir: false});
    const copyPath = fileItems.find((i) => i.label === '复制路径');
    assert.ok(copyPath, '文件菜单应有「复制路径」主项');
    assert.equal(copyPath.defaultSubKey, 'explorer-copy-path');
    assert.equal(copyPath.defaultSub, 'absolute');
    assert.equal(copyPath.submenu[0].subId, 'absolute');
    assert.equal(copyPath.submenu[0].label, '绝对路径');

    const dirItems = menuFor({path: 'D:/ws/sub', name: 'sub', isDir: true});
    const dirCopyPath = dirItems.find((i) => i.label === '复制路径');
    assert.ok(dirCopyPath, '目录的「复制路径」应位于主层');
    assert.equal(dirCopyPath.defaultSubKey, 'explorer-copy-path');
    assert.equal(dirCopyPath.defaultSub, 'absolute');
    assert.equal(dirCopyPath.submenu[0].subId, 'absolute');
});
