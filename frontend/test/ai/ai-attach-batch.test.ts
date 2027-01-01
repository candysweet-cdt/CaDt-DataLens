// ai-attach-batch.test.ts：AI 面板批量附件（拖入多文件）——去重/汇总的纯逻辑 + 接线护栏。
//
// 纯逻辑部分直接在 node 跑；「拖放按钮到 composer」的接线（面板转发、暴露给 main.js）用源码断言钉住，
// 与 ai-composer-esc.test.ts 同款做法（DOM 事件在 node 里派发不了）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {join, dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

import {dedupeAttachPaths, attachSummary, clipboardAttachPaths} from '../../src/ai/chat/ai-attach-batch.ts';
import {stripTypes} from '../_helpers/source-normalize.ts';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src');
const read = (rel) => readFileSync(join(SRC, rel), 'utf8');

test('dedupeAttachPaths：批内与已有附件一起去重，保序、大小写不敏感、反斜杠归一', () => {
    const out = dedupeAttachPaths(
        ['D:\\a.png', 'd:/A.PNG', '', 'D:\\b.md', null],
        ['d:\\b.MD'],
    );
    assert.deepEqual(out.paths, ['D:\\a.png']);
    assert.equal(out.skipped, 4, '重复 1 + 空 1 + 已有 1 + null 1');
});

test('dedupeAttachPaths：没有已有附件时全部保留顺序', () => {
    const out = dedupeAttachPaths(['a.txt', 'b.png', 'c.mp4']);
    assert.deepEqual(out.paths, ['a.txt', 'b.png', 'c.mp4']);
    assert.equal(out.skipped, 0);
});

test('attachSummary：单条成功不打扰，多条或确有跳过才提示', () => {
    assert.equal(attachSummary(1, 0), '');
    assert.equal(attachSummary(0, 0), '');
    assert.equal(attachSummary(3, 0), '已附加 3 个文件');
    assert.equal(attachSummary(2, 5), '已附加 2 个文件，跳过 5 个');
    assert.equal(attachSummary(0, 2), '已附加 0 个文件，跳过 2 个');
});

test('clipboardAttachPaths：目录剔除、缺失计数、脏条目忽略', () => {
    const out = clipboardAttachPaths({
        entries: [
            {path: 'D:\\a.png', name: 'a.png', isDir: false},
            {path: 'D:\\dir', name: 'dir', isDir: true},
            {path: '   ', name: '空路径'},
            null,
        ],
        cut: false,
        missing: 2,
    });
    assert.deepEqual(out.paths, ['D:\\a.png']);
    assert.equal(out.dirs, 1, '目录不能当附件，单独计数');
    assert.equal(out.missing, 2, '剪贴板里列出但已不存在的条数透传');
});

test('clipboardAttachPaths：绑定缺失 / 空剪贴板 / 负 missing 一律归空', () => {
    assert.deepEqual(clipboardAttachPaths(null), {paths: [], dirs: 0, missing: 0});
    assert.deepEqual(clipboardAttachPaths({}), {paths: [], dirs: 0, missing: 0});
    assert.deepEqual(clipboardAttachPaths({entries: [], missing: -3}), {paths: [], dirs: 0, missing: 0});
});

test('接线：composer 的 Ctrl+V 与右键「粘贴」都先读系统剪贴板文件列表', () => {
    const src = read('ai/chat/ai-composer.ts');
    assert.match(src, /import \{dedupeAttachPaths, attachSummary, clipboardAttachPaths\} from '\.\/ai-attach-batch\.ts';/,
        '剪贴板文件列表归一走单一实现，不在 composer 里重写');

    const reader = src.match(/async function clipboardFilePaths\(\): Promise<string\[\]> \{[\s\S]*?\n    \}/);
    assert.ok(reader, 'clipboardFilePaths 应存在');
    assert.match(reader[0], /backend\.ReadClipboardFiles/, '靠后端回读 CF_HDROP（DataTransfer 的 File 没有路径）');
    assert.match(reader[0], /clipboardAttachPaths\(files\)/, '目录 / 已不存在条目由纯函数剔掉');

    const fn = src.match(/async function attachClipboardFiles\(pastedSlots\?:ComposerAtom\[\]\): Promise<boolean> \{[\s\S]*?\n    \}/);
    assert.ok(fn, 'attachClipboardFiles 应存在');
    assert.match(fn[0], /await clipboardFilePaths\(\)/);
    assert.match(fn[0], /await attachPaths\(paths,\{pastedSlots\}\)/, '与拖放 / 文件对话框同一条附件链，并复用贴图占位');

    // 原地编辑区 / 展开编辑页共用：按路径建附件但**不写输入区**（附件归它们自己的容器）
    const listFn = src.match(/async function attachmentItemsFromClipboard\(opts\?: any\): Promise<unknown\[\]> \{[\s\S]*?\n    \}/);
    assert.ok(listFn, 'attachmentItemsFromClipboard 应存在');
    assert.match(listFn[0], /await attachmentFromPath\(path, opts\)/, '与 pickAttachmentFiles 同一构造口径');
    assert.match(src, /\n        attachmentItemsFromClipboard,/, '必须导出给面板');
    const inline = read('ai/chat/ai-inline-edit-controller.ts');
    assert.match(inline, /fromClipboardFiles: \(opts: unknown\) => Promise<unknown\[\]>;/, '原地编辑区端口声明');
    assert.match(inline, /await deps\.composer\.fromClipboardFiles\(\{currentImages\}\)/, '原地编辑区粘贴先读文件列表');
    const expand = read('ai/compose/composer-expand-factory.ts');
    assert.match(expand, /bridgeComposerExpandAttachClipboard:/, '展开编辑页也有同一个入口');
    const expandView = read('bridge/views/bridge-composer-expand-view.ts');
    assert.ok(
        expandView.indexOf('snapshotPasteFiles(data)') < expandView.indexOf('await panel.bridgeComposerExpandAttachClipboard('),
        '展开编辑页同样先抓 File 快照再 await（否则贴图内容整批丢）',
    );
    assert.match(expandView, /bridgeComposerExpandAttachFromDataTransfer\(doc\.composerExpand, pasted\)/);
    const memo = read('bridge/memo/bridge-memo-view.ts');
    assert.match(memo, /async function clipboardImageFiles\(\): Promise<any\[\]>/, '便签面板右键「粘贴图片」先读文件列表');
    assert.match(memo, /deps\.backend\.ReadImageAsDataURL\(path\)/, '按路径读图（复制图片文件没有位图可回读）');

    const paste = src.match(/async function handleInputPaste\(e: any\) \{[\s\S]*?\n    \}/);
    assert.ok(paste, 'handleInputPaste 应存在');
    assert.match(paste[0], /if \(await attachClipboardFiles\(slots\)\) return;/, 'Ctrl+V：复用占位，优先按文件路径附加');

    const menu = src.match(/async function pasteIntoEditable\(target: any, isCurrent\?: \(\) => boolean\) \{[\s\S]*?\n    \}/);
    assert.ok(menu, 'pasteIntoEditable 应存在');
    assert.match(menu[0], /target === el\.input && await attachClipboardFiles\(\)/,
        '右键「粘贴」：无文字时先读文件列表（复制图片文件时 GetClipboardImage 读不到）');
});

test('接线：composer 提供 attachPaths（顺序附加 / 触上限后同类静默跳过 / 汇总一次）', () => {
    const src = read('ai/chat/ai-composer.ts');
    const fn = src.match(/async function attachPaths\(paths: any, opts\?: any\) \{[\s\S]*?\n    \}/);
    assert.ok(fn, 'attachPaths 应存在');
    assert.match(fn[0], /dedupeAttachPaths\(paths, existing\)/, '先按路径去重（含已有附件）');
    const process = src.match(/async function processAttachmentBatch\([\s\S]*?\n    \}/);
    assert.ok(process && fn[0].includes('await processAttachmentBatch('));
    assert.match(process[0], /if \(blocked\.has\(kind\)\) \{/, '某类触上限后同批同类静默跳过，不再逐条报错');
    assert.match(process[0], /const summary = attachSummary\(attached, skipped\);/, '结束只汇总一次');
    assert.match(src, /\n        attachPaths,/, 'attachPaths 必须导出给面板');
    // 图片 / 视频附件带 path：批内去重靠它（粘贴来的图片没有 path，不影响）
    assert.match(src, /prepared\.path = path;/, '按路径构造的图片附件要记 path 供去重');
    assert.match(src, /return \{kind: 'video', label: payload\.name, path, \.\.\.payload\};/, '视频附件同样记 path');
});

test('接线：面板转发 attachPaths、main.js 处理群聊视图与自动开面板', () => {
    const panel = stripTypes(read('ai/ai-panel.ts'));
    assert.match(panel, /const attachPaths = \(\.\.\.args\) => composerMod\.attachPaths\(\.\.\.args\);/, '经 composerMod 惰性转发');
    assert.match(panel, /\n        attachPaths,/, '对外暴露（main.js 的拖放路由要用）');

    // 宿主桥已搬 shell/ai-panel-host.ts（P），行为契约不变
    const main = read('main.ts') + read('shell/ai-panel-host.ts');
    assert.match(main, /function attachPathsToAI\(paths/, '有拖放→附件的入口');
    assert.match(main, /panel\.open\(true\);/, '面板关着时先打开');
    assert.match(main, /panel\.attachPaths\(list,\{dropPoint\}\)/, '走面板暴露的批量附加并保留拖入坐标');
    assert.match(main, /ai-group-mode/, '群聊视图（#ai-panel.ai-group-mode）单独判定');
});
