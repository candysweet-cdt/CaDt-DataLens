// explorer-external-refresh.test.ts —— 文件监听刷新风暴的回归护栏。
//
// 背景（2026-12-13）：内置终端里 git clone，文件树直接卡死或加载不出来。实测批量建文件时
// 一路监听每秒推出 6000~7500 条 workspace-changed；界面线程一忙内核缓冲就溢出，而前端对
// 溢出的处理是「整树清空重建」——重建本身又是最重的界面操作，连续溢出时上一轮还没读完
// 就被下一轮作废，树一直是空的。
//
// 这里用最小 DOM 桩真跑 createExplorer，钉住刷新调度的四条纪律：
//   ① 单飞：同一时刻只有一轮刷新在飞，飞行期间的事件不并发、不丢；
//   ② 补刷：重读在飞时到达的变化，读完后要补上（否则树停在旧内容）；
//   ③ 溢出就地刷新：重读已展开目录，不清空整树、不丢滚动位置与节点对象；
//   ④ 跟不上就退避：持续事件流下重读次数有上限，事件一停立刻恢复。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createExplorer} from '../../src/explorer/explorer.ts';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function waitUntil(cond: () => boolean, timeout: number): Promise<boolean> {
    const deadline = Date.now() + timeout;
    return new Promise((resolve) => {
        const tick = () => {
            if (cond() || Date.now() >= deadline) resolve(cond());
            else setTimeout(tick, 5);
        };
        tick();
    });
}

// ---- 最小 DOM 桩（同 explorer-diff.test.ts，多存了事件监听以便拿节点句柄）----
function makeEl(tag = 'div') {
    const children: any[] = [];
    const listeners: Record<string, any[]> = {};
    const node: any = {
        tagName: String(tag).toUpperCase(),
        className: '', dataset: {}, innerHTML: '', title: '',
        disabled: false, tabIndex: -1, draggable: false,
        scrollTop: 0, clearCount: 0, children, listeners,
        classList: {add() {}, remove() {}, toggle() {}, contains() { return false; }},
        replaceChildren(...items: any[]) {
            this.textContent = '';
            this.append(...items);
        },
        append(...items: any[]) { for (const item of items) this.appendChild(item); },
        appendChild(item: any) {
            if (item && item.tagName === 'FRAGMENT' && Array.isArray(item.children)) {
                children.push(...item.children);
                return item;
            }
            children.push(item);
            return item;
        },
        insertBefore() {}, setAttribute() {},
        addEventListener(type: string, fn: any) { (listeners[type] ||= []).push(fn); },
        focus() {}, scrollIntoView() {}, remove() {},
        contains() { return false; }, closest() { return null; },
        querySelector() { return null; }, querySelectorAll() { return []; },
    };
    let text = '';
    Object.defineProperty(node, 'textContent', {
        get() { return text; },
        set(v) {
            text = String(v);
            // renderTree 的 body.textContent = '' 是整树清空重绘的标志
            if (!v) { children.length = 0; node.clearCount++; }
        },
    });
    return node;
}

function installDom() {
    (globalThis as any).document = {
        createElement: (tag: string) => makeEl(tag),
        createDocumentFragment: () => makeEl('fragment'),
        addEventListener() {},
    };
    (globalThis as any).window = {addEventListener() {}};
    (globalThis as any).requestAnimationFrame = () => 1;
}

function findRow(node: any, path: string): any {
    for (const child of node.children || []) {
        if (child.dataset && child.dataset.path === path) return child;
        const hit = findRow(child, path);
        if (hit) return hit;
    }
    return null;
}

// ---- 假磁盘 ----
// 每个目录一份清单。readDir 在**调用那一刻**取快照（真实的目录读取也是如此），
// 所以读取在飞期间才落盘的文件要等下一次读取才看得到。每次读取耗时 delay 毫秒。
function makeDisk(delay = 0) {
    const listing = new Map<string, any[]>();
    const stat = {reads: [] as string[], inFlight: 0, peak: 0};
    const named = (path: string, isDir: boolean) => ({name: path.slice(path.lastIndexOf('/') + 1), path, isDir, mtime: 1, size: 1});
    listing.set('/ws', [named('/ws/dirA', true), named('/ws/dirB', true), named('/ws/a.txt', false)]);
    listing.set('/ws/dirA', [named('/ws/dirA/dirA1', true), named('/ws/dirA/a1.txt', false)]);
    listing.set('/ws/dirA/dirA1', [named('/ws/dirA/dirA1/x.txt', false)]);
    listing.set('/ws/dirB', [named('/ws/dirB/b.txt', false)]);
    const readDir = async (path: string) => {
        stat.reads.push(path);
        stat.inFlight++;
        stat.peak = Math.max(stat.peak, stat.inFlight);
        const snapshot = [...(listing.get(path) || [])];
        await sleep(delay);
        stat.inFlight--;
        if (!listing.has(path)) throw new Error('no such dir ' + path);
        return {entries: snapshot, truncated: false, mtime: 100};
    };
    return {listing, stat, readDir, entry: named, delay};
}

type Disk = ReturnType<typeof makeDisk>;

async function mount(disk: Disk) {
    installDom();
    const body = makeEl();
    const nodes = new Map<string, any>();
    const api: any = createExplorer({
        body, readDir: disk.readDir, dirMtime: async () => 100,
        // 回调形状见 treeRow：onContextMenu({kind, name, path, …}, x, y, node)
        onContextMenu: (info: any, _x: any, _y: any, node: any) => {
            nodes.set(info.path, node);
        },
    });
    api.setRoot('/ws');
    api.setVisible(true);
    // 等 setRoot 的首轮读取（延迟 delay）落到树上
    await sleep(disk.delay + 30);
    return {api, body, nodes};
}

// 像用户一样点开一个目录（走 toggleNode），等这一级读完
async function expand({api, body, nodes}: any, disk: Disk, path: string) {
    findRow(body, path).listeners.contextmenu[0]({preventDefault() {}, stopPropagation() {}, clientX: 0, clientY: 0});
    api.toggleNode(nodes.get(path));
    await sleep(disk.delay + 30);
}

test('溢出：就地重读已展开目录，不清空整树、不丢滚动位置与节点对象', async () => {
    const disk = makeDisk();
    const ctx = await mount(disk);
    await expand(ctx, disk, '/ws/dirA');
    await expand(ctx, disk, '/ws/dirA/dirA1');
    const {api, body, nodes} = ctx;
    const dirA1 = nodes.get('/ws/dirA/dirA1');
    body.scrollTop = 540;
    const clearBefore = body.clearCount;
    const readsBefore = disk.stat.reads.length;

    // 刷新有 120ms 防抖：等它到点再断言
    api.handleExternalChanges({root: '/ws', overflow: true, paths: []});
    await sleep(200);

    assert.deepEqual(disk.stat.reads.slice(readsBefore), ['/ws', '/ws/dirA', '/ws/dirA/dirA1'],
        '应重读根与每个已展开目录，且只读这些');
    assert.equal(body.clearCount, clearBefore, '磁盘内容没变就不该重绘，更不该整树清空');
    assert.equal(body.scrollTop, 540, '滚动位置必须保留');
    assert.equal(nodes.get('/ws/dirA/dirA1'), dirA1, '节点对象必须复用（展开态 / 加载态都在它身上）');
    assert.ok(dirA1.expanded && dirA1.loaded, '已展开目录读完后仍是展开态');

    // 溢出期间磁盘上真的多了文件：重绘恰好一次，新文件出现，滚动位置仍在
    disk.listing.set('/ws/dirA/dirA1', [disk.entry('/ws/dirA/dirA1/x.txt', false), disk.entry('/ws/dirA/dirA1/y.txt', false)]);
    // 刷新有 120ms 防抖：等它到点再断言
    api.handleExternalChanges({root: '/ws', overflow: true, paths: []});
    await sleep(200);
    assert.equal(body.clearCount, clearBefore + 1, '结构变了只重绘一次');
    assert.ok(findRow(body, '/ws/dirA/dirA1/y.txt'), '新文件应出现在树里');
    assert.equal(body.scrollTop, 540);
});

test('溢出：收起但已缓存的目录不读盘，作废后下次展开重读', async () => {
    const disk = makeDisk();
    const ctx = await mount(disk);
    await expand(ctx, disk, '/ws/dirB');
    assert.ok(findRow(ctx.body, '/ws/dirB/b.txt'));
    ctx.api.toggleNode(ctx.nodes.get('/ws/dirB')); // 收回去：有缓存
    const readsBefore = disk.stat.reads.length;

    ctx.api.handleExternalChanges({root: '/ws', overflow: true, paths: []});
    await sleep(200);

    assert.deepEqual(disk.stat.reads.slice(readsBefore), ['/ws'], '收起的目录不该在溢出时读盘');
    assert.equal(findRow(ctx.body, '/ws/dirB/b.txt'), null, '收起后缓存已作废，不渲染旧内容');
    assert.equal(ctx.nodes.get('/ws/dirB').loaded, false);

    ctx.api.toggleNode(ctx.nodes.get('/ws/dirB')); // 再点开：重新读盘
    await sleep(60);
    assert.ok(disk.stat.reads.slice(readsBefore).includes('/ws/dirB'), '再次展开应重读该目录');
    assert.ok(findRow(ctx.body, '/ws/dirB/b.txt'));
});

test('连续溢出：上一轮没回来时再来的不叠加成多轮重建', async () => {
    const disk = makeDisk(40);
    const {api, body} = await mount(disk);
    const clearBefore = body.clearCount;
    const readsBefore = disk.stat.reads.length;

    for (let i = 0; i < 10; i++) {
        api.handleExternalChanges({root: '/ws', overflow: true, paths: []});
        await sleep(5);
    }
    await sleep(700);

    const reads = disk.stat.reads.length - readsBefore;
    // 每轮读根一次；修之前每次溢出都起一轮重建（在途的那轮被作废），这里会是 10 次上下
    assert.ok(reads >= 1 && reads <= 4, `10 次连续溢出应合并成一两轮就地刷新，实际读了 ${reads} 次`);
    assert.equal(body.clearCount, clearBefore, '内容没变：整个过程不该清空一次整树');
    assert.equal(findRow(body, '/ws/a.txt') !== null, true, '树始终是满的，不该有空根的瞬间');
});

test('单飞：同一时刻只有一轮刷新在飞，飞行期间的事件不丢', async () => {
    const disk = makeDisk(50);
    const {api, body} = await mount(disk);
    const readsBefore = disk.stat.reads.length;

    for (let i = 0; i < 30; i++) {
        api.handleExternalChanges({root: '/ws', paths: ['a.txt']});
        await sleep(8);
    }
    await sleep(1500);

    // 240ms 的事件流：每轮读根一次；并发开会表现为根目录同时在飞多次
    assert.ok(disk.stat.peak <= 1, `根目录同一时刻只该有一次读取在飞，实际峰值 ${disk.stat.peak}`);
    assert.ok(disk.stat.reads.length - readsBefore >= 1, '事件流期间至少刷新过一次');
    assert.equal(findRow(body, '/ws/a.txt') !== null, true);
});

test('补刷：刚点开的目录还在读时来了变化，读完后要补上', async () => {
    const disk = makeDisk(200); // 读取慢：展开发起的读取在飞 200ms
    const ctx = await mount(disk);
    const {api, body, nodes} = ctx;
    findRow(body, '/ws/dirA').listeners.contextmenu[0]({preventDefault() {}, stopPropagation() {}, clientX: 0, clientY: 0});
    api.toggleNode(nodes.get('/ws/dirA')); // 读取开始（快照里还没有 new.txt）
    await sleep(10);
    disk.listing.set('/ws/dirA', [disk.entry('/ws/dirA/dirA1', true), disk.entry('/ws/dirA/a1.txt', false), disk.entry('/ws/dirA/new.txt', false)]);
    api.handleExternalChanges({root: '/ws', paths: ['dirA/new.txt']});
    await sleep(10);

    await waitUntil(() => findRow(body, '/ws/dirA/new.txt') !== null, 2000);
    assert.ok(findRow(body, '/ws/dirA/new.txt'),
        '在飞的读取拿到的是落盘前的快照：这次变化必须补刷，否则树永远停在旧内容');
});

test('退避：刷新跟不上事件时重读次数有上限，事件一停立刻恢复', async () => {
    const disk = makeDisk(60);
    const {api} = await mount(disk);
    const before = disk.stat.reads.length;

    const end = Date.now() + 2000;
    while (Date.now() < end) {
        api.handleExternalChanges({root: '/ws', paths: ['a.txt']});
        await sleep(10);
    }
    const stormReads = disk.stat.reads.length - before;
    // 不退避是「120ms 防抖 + 60ms 读取」一轮，2 秒约 11 轮；退避后防抖逐轮翻倍封顶 1s，约 4 轮
    assert.ok(stormReads >= 2 && stormReads <= 7, `持续事件流 2 秒应退避到少数几轮，实际读了 ${stormReads} 次`);

    await sleep(1200); // 等退避中的最后一轮落地
    const settled = disk.stat.reads.length;
    const t0 = Date.now();
    api.handleExternalChanges({root: '/ws', paths: ['a.txt']});
    await waitUntil(() => disk.stat.reads.length > settled, 2000);
    const lag = Date.now() - t0;
    assert.ok(lag < 400, `事件停了应回到 120ms 基础间隔，实际等了 ${lag}ms 才刷新`);
});

// ---- 源码护栏：三条纪律的接线 ----
const src = readFileSync(new URL('../../src/explorer/explorer.ts', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function fnBody(signature: string) {
    const start = src.indexOf(signature);
    assert.ok(start >= 0, '找不到函数：' + signature);
    const end = src.indexOf('\n    }\n', start);
    assert.ok(end > start, '函数体截取失败：' + signature);
    return src.slice(start, end);
}

test('溢出分支走就地刷新：不丢弃整棵树、不作废在途读取', () => {
    assert.ok(src.includes('if (overflow) {\n            await refreshExpandedInPlace();'),
        '溢出分支应调用 refreshExpandedInPlace');
    const body = fnBody('async function refreshExpandedInPlace() {');
    assert.doesNotMatch(body, /tree = null;/, '溢出刷新不得把树清空（那正是「加载不出来」的画面）');
    assert.doesNotMatch(body, /treeSeq\+\+/, '溢出刷新不得换代：换代会让别的在途读取全部作废');
    assert.match(body, /refreshNodeChildren\(node, true\)/, '必须强制重读（溢出时 mtime 判断不可信）');
    assert.doesNotMatch(src, /rebuildTreeKeepingExpansion/, '整树重建入口不应再存在');
});

test('监听刷新单飞：在飞时再来的事件不开第二轮', () => {
    const body = fnBody('async function flushExternalChanges() {');
    assert.match(body, /if \(externalFlushing\) return;/, '缺少在飞守卫');
    assert.match(body, /externalFlushing = true;[\s\S]*await applyExternalChanges\(\);[\s\S]*externalFlushing = false;/,
        '在飞标记必须包住整轮刷新');
});

test('监听刷新不丢变化：重读在飞的目录记下来轮补刷', () => {
    const apply = fnBody('async function applyExternalChanges() {');
    assert.match(apply, /node\.loading \|\| node\.loadPromise \|\| node\.refreshing\) \{\s*retry\.push\(node\.path\);/,
        '忙碌的目录不能直接跳过，要记进 retry');
    assert.match(apply, /for \(const path of retry\) externalDirs\.add\(path\);/, 'retry 的目录要回到标脏集合');
    const inplace = fnBody('async function refreshExpandedInPlace() {');
    assert.match(inplace, /retry\.push\(node\.path\);/, '溢出刷新同样不能跳过忙碌的目录');
});

test('监听刷新退避：有积压才翻倍，没有积压立刻回到基础间隔', () => {
    const body = fnBody('async function flushExternalChanges() {');
    assert.match(body, /if \(externalDirs\.size \|\| externalOverflow\) \{[\s\S]*?externalDelay \* 2/,
        '只有收尾时仍有积压才退避');
    assert.match(body, /\(Date\.now\(\) - started\) \* 2/, '退避不得低于本轮耗时的两倍');
    assert.match(body, /Math\.min\(EXTERNAL_REFRESH_MAX_MS/, '退避必须封顶');
    assert.match(body, /else \{\s*externalDelay = EXTERNAL_REFRESH_MS;/, '没有积压要回到基础间隔');
});
