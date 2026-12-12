// explorer-tree-empty-dir.test.ts —— 文件树空目录展开体验的回归护栏。
//
// 设计口径（与维护者确认）：**左侧箭头已移除**，目录的展开 / 收起靠文件夹图标
// 两态（folder / open-folder）表达；空目录没有可展开内容，图标恒为闭合态且
// 点击图标不触发展开，读到空目录强制折叠回收起态。
// 要修的从来不是这个设计，而是它的到达路径：
// ① 新建目录此刻必然为空，却以「未加载」态入树先渲染成可展开目录 → 用户点开 →
// 「加载中…行出现又消失（高度闪一下）→ 折叠回收起态」。
// 修复 = primeCreatedDir：创建后立刻真实读一次，按已加载空目录落树，闭合态从头就是准的。
// ② 首次加载（无子行）时渲染「加载中…」占位行，读到空目录时该行「出现又消失」
// 造成高度闪动（外部新建的空目录仍走点开发现路径，这是空目录设计的固有代价）。
// 修复 = 首次加载不渲染占位行；重载已有目录（子行在原位占高度）照旧显示。
// mergeChildren 的「清空强制折叠」纯函数行为在 explorer-diff.test.ts 锁定，
// 这里锁闭包内的渲染/加载逻辑与接线（源码断言，同 explorer-cad-dir.test.ts 惯例）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const readSrc = (rel) => readFileSync(join(here, '..', '..', rel), 'utf8');
const src = readSrc('src/explorer/explorer.ts');

function fnBody(srcText, signature, indent = '    ') {
    const start = srcText.indexOf(signature);
    assert.ok(start >= 0, '找不到函数：' + signature);
    const end = srcText.indexOf('\n' + indent + '}', start);
    assert.ok(end > start, '函数体截取失败：' + signature);
    return srcText.slice(start, end);
}

test('treeRow：目录图标按展开态切两态，不再渲染展开箭头（设计口径）', () => {
    const body = fnBody(src, 'function treeRow(node: any, forceOpen?: any)');
    assert.ok(!body.includes('sb-chev'), '文件树行不再渲染展开箭头');
    assert.match(body, /const showOpen = node\.isDir && !emptyDir && \(node\.expanded \|\| forceOpen\)/,
        '展开态 = 非空目录且（已展开或过滤强制展开）');
    assert.match(body, /showOpen \? ICONS\.folderOpen : ICONS\.folder/, '图标按状态切 folder / open-folder');
});

test('状态行：不再补箭头占位，对齐只留隐藏图标位', () => {
    const body = fnBody(src, 'function statusRow(text: any, isError?: any)');
    assert.ok(!body.includes('sb-chev'), '状态行不渲染箭头占位');
    assert.ok(body.includes("el('span', 'sb-icon')"), '保留隐藏图标位与文件名对齐');
});

test('loadNode / mergeChildren：读到空目录强制折叠回收起态（设计口径）', () => {
    const body = fnBody(src, 'async function loadNode(node: any, seq: any)');
    assert.ok(body.includes('if (!node.children.length) node.expanded = false;'),
        '空目录读完必须折叠，图标保持闭合态');
    assert.ok(src.includes('if (!next.length && node.expanded)'), 'mergeChildren 差量刷新同样强制折叠');
});

test('appendTreeRows：首次加载不渲染「加载中…」占位行，重载保留', () => {
    const body = fnBody(src, 'function appendTreeRows(node: any, parent: any)');
    assert.ok(body.includes("if (node.children.length) box.appendChild(statusRow('加载中…'));"),
        'loading 分支以 children.length 为开关：无子行（首次加载）不渲染，杜绝占位行出现又消失');
    assert.ok(!body.includes("'空文件夹'"), '不引入空目录占位行（设计口径：空目录以闭合图标呈现）');
});

test('primeCreatedDir：新建目录立即真实读一次，按已加载空目录落树', () => {
    const body = fnBody(src, 'async function primeCreatedDir(path: any)');
    assert.ok(body.includes('node.expanded = false;'), '先按收起态落树');
    assert.match(body, /if \(!node \|\| !node\.isDir \|\| node\.loaded\) return false;/, '只 prime 未加载的目录节点');
    assert.ok(body.includes('await loadNode(node, treeSeq);'), '走 loadNode 真读磁盘，不合成假空节点');
    assert.match(src, /\n        primeCreatedDir,/, '必须从 createExplorer 返回对象导出');
});

test('接线：explorer-ops 新建目录（含撤销重做）后调用 primeCreatedDir', () => {
    const ops = readSrc('src/explorer/explorer-ops.ts');
    assert.match(ops, /if \(isDir\) await deps\.explorer\.primeCreatedDir\(target\);/,
        'onSubmit 创建目录后要 prime');
    assert.match(ops, /if \(isDir\) await deps\.explorer\.primeCreatedDir\(created\);/,
        'redo 重建目录后也要 prime');
});
