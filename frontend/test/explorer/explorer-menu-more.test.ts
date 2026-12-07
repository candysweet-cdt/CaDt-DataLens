// explorer-menu-more.test.ts —— 文件/目录右键菜单瘦身：
// 低频项（在新窗口打开 / 独立窗口查看 / 阅读此文件 / 计算哈希）收进底部「更多…」二级菜单；
// 文件树右键不再提供「刷新」（外部变更走文件系统通知差量刷新，显式全量重建仍是工具栏按钮）。
// 「复制路径」保留主从菜单默认子项：点主项直达绝对路径（defaultSub: 'absolute'）。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createExplorerOps} from '../../src/explorer/explorer-ops.ts';

function menuFor(info: any, extraDeps: Record<string, any> = {}) {
    let items: any[] | null = null;
    const deps: Record<string, any> = {
        ctxMenu: {open: (list: any) => { items = list; }},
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

test('文件菜单：四项收进底部「更多…」，顶层不再平铺', () => {
    const items = menuFor({path: 'D:/ws/a.md', name: 'a.md', isDir: false}, {
        readingMode: {openSingleFile: () => {}},
    });
    const top = labels(items);
    for (const label of ['在新窗口中打开', '在独立窗口查看（轻量）', '阅读此文件', '计算哈希…']) {
        assert.equal(top.includes(label), false, '顶层不应再平铺「' + label + '」');
    }
    const more = items.find((i) => i.label === '更多…');
    assert.ok(more, '菜单最底部应有「更多…」');
    assert.equal(items[items.length - 1], more, '「更多…」应是菜单最后一项');
    assert.deepEqual(labels(more.submenu), ['在新窗口中打开', '在独立窗口查看（轻量）', '阅读此文件', '计算哈希…']);
});

test('文件菜单：不再提供「刷新」', () => {
    const items = menuFor({path: 'D:/ws/a.json', name: 'a.json', isDir: false});
    assert.equal(labels(items).includes('刷新'), false);
    const more = items.find((i) => i.label === '更多…');
    assert.equal(labels(more.submenu).includes('刷新'), false);
});

test('目录菜单：没有可收纳项时不渲染空「更多…」，也没有「刷新」', () => {
    const items = menuFor({path: 'D:/ws/sub', name: 'sub', isDir: true});
    const top = labels(items);
    assert.equal(top.includes('更多…'), false);
    assert.equal(top.includes('刷新'), false);
});

test('「复制路径」仍是主从菜单默认项：首次直达绝对路径', () => {
    const items = menuFor({path: 'D:/ws/a.json', name: 'a.json', isDir: false});
    const copyPath = items.find((i) => i.label === '复制路径');
    assert.ok(copyPath, '应有「复制路径」主项');
    assert.equal(copyPath.defaultSubKey, 'explorer-copy-path');
    assert.equal(copyPath.defaultSub, 'absolute');
    assert.equal(copyPath.submenu[0].subId, 'absolute');
    assert.equal(copyPath.submenu[0].label, '绝对路径');
});
