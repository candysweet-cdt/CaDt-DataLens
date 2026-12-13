// explorer-filter-scan.test.ts —— 文件树「过滤文件名」全局扫描的护栏。
//
// 背景：反馈——过滤原本只匹配已加载（展开过）的节点，懒加载树里从未展开过的
// 目录永远搜不到。现在过滤激活时走 walkForFilter（导出的纯异步计划函数）后台补读未加载
// 目录：带上限（目录数 / 深度 / 条目总数）、跳过 LIST_SKIP_DIRS、换根 / 清空过滤即中止。
// 命中判定仍由 treeFilterHit 按缓存做，「命中目录按展开渲染」沿用 appendTreeRows 既有链路。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {walkForFilter} from '../../src/explorer/explorer.ts';

const here = dirname(fileURLToPath(import.meta.url));
const readSrc = (rel) => readFileSync(join(here, '..', '..', rel), 'utf8');

// fakeFs：模拟懒加载树。diskChildren 是 path → 原始条目表；load 只在节点未加载时
// 「读盘」（记录读盘次数），已加载 / 加载中的节点直接回缓存，与 filterLoadNode 同语义。
function fakeFs(diskChildren) {
    const reads = [];
    const load = async (node) => {
        if (node.loaded) return node.children || [];
        if (node.loading) return node.children || []; // 加载中不重复读盘（loadPromise 去重）
        reads.push(node.path);
        node.children = (diskChildren.get(node.path) || []).map((entry) => ({
            name: entry.name,
            path: node.path + '/' + entry.name,
            isDir: !!entry.isDir,
            loaded: !entry.isDir,
            children: entry.isDir ? [] : null,
        }));
        node.loaded = true;
        return node.children;
    };
    return {load, reads};
}

const dir = (name) => ({name, isDir: true});
const file = (name) => ({name, isDir: false});
const rootNode = () => ({name: 'ws', path: 'D:/ws', isDir: true, loaded: false, children: []});

const neverCancel = () => false;

test('walkForFilter：未加载目录被逐层读入，读进来的缓存可供过滤命中', async () => {
    const disk = new Map([
        ['D:/ws', [dir('data'), file('README.md')]],
        ['D:/ws/data', [file('sales.csv')]],
    ]);
    const {load, reads} = fakeFs(disk);
    const root = rootNode();
    const result = await walkForFilter({
        roots: [root], load, skipDir: () => false,
        dirCap: 100, depthCap: 12, entryCap: 8000, isCancelled: neverCancel,
    });
    assert.deepEqual(reads, ['D:/ws', 'D:/ws/data'], '根与未加载子目录各读一次');
    assert.equal(result.truncated, false);
    assert.equal(root.children[0].children[0].name, 'sales.csv', '孙辈文件已进缓存，treeFilterHit 可命中');
});

test('walkForFilter：已加载目录不重复读盘', async () => {
    const disk = new Map([['D:/ws', [file('a.json')]]]);
    const {load, reads} = fakeFs(disk);
    const root = rootNode();
    root.children = [{name: 'a.json', path: 'D:/ws/a.json', isDir: false, loaded: true, children: null}];
    root.loaded = true;
    await walkForFilter({
        roots: [root], load, skipDir: () => false,
        dirCap: 100, depthCap: 12, entryCap: 8000, isCancelled: neverCancel,
    });
    assert.deepEqual(reads, [], '根已加载：零读盘（重复 kick 不产生 IO）');
});

test('walkForFilter：skipDir 命中的目录不进扫描预算', async () => {
    const disk = new Map([
        ['D:/ws', [dir('node_modules'), dir('src')]],
        ['D:/ws/node_modules', [dir('pkg'), file('ignore-me.txt')]],
        ['D:/ws/src', [file('app.json')]],
    ]);
    const {load, reads} = fakeFs(disk);
    const root = rootNode();
    const result = await walkForFilter({
        roots: [root], load, skipDir: (name) => name === 'node_modules',
        dirCap: 100, depthCap: 12, entryCap: 8000, isCancelled: neverCancel,
    });
    assert.ok(!reads.includes('D:/ws/node_modules'), '忽略目录不读盘');
    assert.equal(result.truncated, false);
});

test('walkForFilter：目录数上限触顶置 truncated（结果可能不完整）', async () => {
    const disk = new Map([
        ['D:/ws', [dir('d1'), dir('d2'), dir('d3')]],
        ['D:/ws/d1', [file('x.txt')]],
        ['D:/ws/d2', [file('x.txt')]],
        ['D:/ws/d3', [file('x.txt')]],
    ]);
    const {load} = fakeFs(disk);
    const root = rootNode();
    const result = await walkForFilter({
        roots: [root], load, skipDir: () => false,
        dirCap: 2, depthCap: 12, entryCap: 8000, isCancelled: neverCancel,
    });
    assert.equal(result.truncated, true, '3 个目录只容得下 2 次读盘，如实标记截断');
    assert.equal(result.visited, 2);
});

test('walkForFilter：条目总数上限触顶置 truncated，预算耗尽不再读盘', async () => {
    // 预算要在「还有目录没读」时耗尽才有截断意义：根 3 个文件 + 1 个子目录，entryCap=3
    const disk = new Map([
        ['D:/ws', [file('f1'), file('f2'), file('f3'), dir('sub')]],
        ['D:/ws/sub', [file('g1')]],
    ]);
    const {load, reads} = fakeFs(disk);
    const result = await walkForFilter({
        roots: [rootNode()], load, skipDir: () => false,
        dirCap: 100, depthCap: 12, entryCap: 3, isCancelled: neverCancel,
    });
    assert.equal(result.truncated, true);
    assert.deepEqual(reads, ['D:/ws'], 'sub 目录因条目预算耗尽不再读盘');
});

test('walkForFilter：深度到顶且下面还有目录时置 truncated', async () => {
    // 构造一条深度为 3 的目录链，depthCap=2：第三层不深入
    const disk = new Map([
        ['D:/ws', [dir('l1')]],
        ['D:/ws/l1', [dir('l2')]],
        ['D:/ws/l1/l2', [dir('l3')]],
        ['D:/ws/l1/l2/l3', [file('deep.txt')]],
    ]);
    const {load, reads} = fakeFs(disk);
    const root = rootNode();
    const result = await walkForFilter({
        roots: [root], load, skipDir: () => false,
        dirCap: 100, depthCap: 2, entryCap: 8000, isCancelled: neverCancel,
    });
    assert.equal(result.truncated, true, 'l2 下还有 l3 没深入，必须标记不完整');
    assert.ok(!reads.includes('D:/ws/l1/l2/l3'), '第三层目录不读盘');
});

test('walkForFilter：深度预算内读完且无更深目录时不误报截断', async () => {
    // depthCap=2：根（depth0）与其子目录（depth1）都在预算内读盘，子目录只有文件
    // → 没有任何被丢弃的层级，truncated 必须为 false
    const disk = new Map([
        ['D:/ws', [dir('only-files-here')]],
        ['D:/ws/only-files-here', [file('a.txt')]],
    ]);
    const {load} = fakeFs(disk);
    const result = await walkForFilter({
        roots: [rootNode()], load, skipDir: () => false,
        dirCap: 100, depthCap: 2, entryCap: 8000, isCancelled: neverCancel,
    });
    assert.equal(result.truncated, false);
});

test('walkForFilter：取消后立即中止且不标记截断（清空过滤 / 换根语义）', async () => {
    const disk = new Map([['D:/ws', [dir('d1')]], ['D:/ws/d1', [dir('d2')]]]);
    let loadCalls = 0;
    const {load} = fakeFs(disk);
    const wrappedLoad = async (node) => {
        loadCalls++;
        return load(node);
    };
    const result = await walkForFilter({
        roots: [rootNode()], load: wrappedLoad, skipDir: () => false,
        dirCap: 100, depthCap: 12, entryCap: 8000,
        isCancelled: () => loadCalls >= 1,
    });
    assert.equal(result.truncated, false, '被取消的扫描作废结果，不显示「已达上限」');
    assert.equal(result.visited, 1, '第一次读盘后就中止');
});

// ---- 接线守卫：explorer.js 源码层面保证扫描真的被触发、状态真的被提示 ----

test('接线：setFilter 在树模式触发 kickFilterScan，渲染链路有扫描状态提示', () => {
    const src = readSrc('src/explorer/explorer.ts');
    assert.match(src, /function setFilter\(text: any\)[\s\S]{0,600}?kickFilterScan\(\)/,
        'setFilter 的树分支必须触发全局扫描');
    assert.match(src, /正在扫描全部目录/, '扫描进行中要有状态行');
    assert.match(src, /已达扫描上限，结果可能不完整/, '截断要有提示，不静默丢结果');
    // 截断状态在扫描收尾被回填（then 分支），不再需要时随扫描重启复位
    assert.match(src, /filterScanTruncated = !!\(result && result\.truncated\)/);
});

test('接线：刷新 / 切回树模式都会重新补扫；溢出不重建所以不用补扫', () => {
    const src = readSrc('src/explorer/explorer.ts');
    // 树清空重建的两条路径（用户刷新按钮、列表切回树）都不能漏 kick，否则过滤开着但
    // 结果只剩根一层。文件监听溢出曾经是第三条（整树重建）：现在改成就地重读已展开目录
    // （refreshExpandedInPlace），已加载的缓存原样保留、收起的作废后由扫描按需重读，
    // 所以不再需要补扫。
    const kickCount = (src.match(/kickFilterScan\(\);/g) || []).length;
    assert.ok(kickCount >= 3, `setFilter + 两个重建路径都要触发，实际 ${kickCount} 处`);
    assert.match(src, /if \(filterText\) kickFilterScan\(\);/, '重建路径统一带 filterText 守卫');
    const inplaceAt = src.indexOf('async function refreshExpandedInPlace() {');
    assert.ok(inplaceAt > 0, '缺少溢出后的就地刷新函数');
    const inplace = src.slice(inplaceAt, src.indexOf('\n    }\n', inplaceAt));
    assert.doesNotMatch(inplace, /kickFilterScan|tree = null/, '溢出就地刷新不该重建整树或重启扫描');
    // 在途扫描的取消条件：换根（treeSeq）/ 清空过滤 / 切列表模式
    assert.match(src, /const cancelled = \(\) => seq !== treeSeq \|\| !filterText \|\| mode !== 'tree' \|\| !tree;/);
});
