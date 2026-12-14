// bridge-git-refresh.test.ts：createBridgeGit 的刷新驱动（src/bridge/views/bridge-git.ts）。
//
// 这一层是胶水：事件进来 → 防抖 → 刷新 → 结果落到共享的 gitStateCache。节奏的算式在
// git-poll-cadence.ts 另有纯函数测试；这里钉的是「谁触发、谁被过滤、结果没变时跳不跳、
// 没取到时显示什么」这类只有把工厂真的跑起来才看得见的行为。
//
// 环境：假 window / document + 假 runtime（EventsOn 被接管，测试直接往里投事件）+ mock 定时器
//（setTimeout 与 Date 一起推进，防抖算式两边口径才一致）。
import test, {mock} from 'node:test';
import assert from 'node:assert/strict';
import {createAppEventBridge, setAppEventBridge} from '../../src/core/app-events.ts';
import {createBridgeGit} from '../../src/bridge/views/bridge-git.ts';

const REPO = 'D:\\repo';
const REPO_FWD = 'D:/repo';

type Entry = [path: string, state: string];

// statusOf 造一份 GitTreeStatus。指纹用「HEAD + 条目」的拼接代替（真实后端是 FNV）：
// 这里只需要「内容变 → 指纹变、内容不变 → 指纹不变」。
function statusOf(entries: Entry[], head = 'h1'): any {
    return {
        available: true, root: REPO, branch: 'main', head,
        rev: head + '|' + entries.map((e) => e.join('=')).join(';'),
        entries: entries.map(([path, state]) => ({path: REPO_FWD + '/' + path, state})),
    };
}

// 微任务冲刷：工厂里的刷新全是 await 出来的 Promise 链，一个宏任务足够让它走完。
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function makeHarness(t: any, opts: any = {}) {
    // 假时钟从真实的当前时间起走：模块里用 0 表示「还没有一阵改动在等」，而 mock 定时器的
    // Date 默认从 0 起走，首个事件的时刻恰好也是 0，会把这个哨兵值撞掉（真实浏览器里不可能）。
    const realNow = Date.now();
    mock.timers.enable({apis: ['setTimeout', 'Date'], now: realNow});
    const g = globalThis as any;
    // 假环境用完恢复原值（而不是直接删）：这些键有的可能是运行时自带的
    const globals = ['window', 'document', 'MutationObserver', 'addEventListener', '__consoleWindowMode'];
    const originals = new Map<string, PropertyDescriptor | undefined>();
    for (const key of globals) originals.set(key, Object.getOwnPropertyDescriptor(g, key));
    t.after(() => {
        mock.timers.reset();
        for (const key of globals) {
            const desc = originals.get(key);
            if (desc) Object.defineProperty(g, key, desc);
            else delete g[key];
        }
    });
    const listeners = new Map<string, (...args: any[]) => void>();
    const rtSubs = new Map<string, (...args: any[]) => void>();
    g.window = globalThis;
    g.addEventListener = (type: string, fn: (...args: any[]) => void) => { listeners.set(type, fn); };
    g.document = {
        visibilityState: 'visible',
        querySelectorAll: () => [],
        addEventListener: (type: string, fn: (...args: any[]) => void) => { listeners.set(type, fn); },
    };
    g.MutationObserver = class { observe() {} };
    setAppEventBridge(createAppEventBridge({
        rt: {EventsOn: (name: string, cb: (...args: any[]) => void) => { rtSubs.set(name, cb); }},
        windowName: null,
    }));

    const calls = {status: 0, crumbs: 0, panel: 0, aiEntry: 0, gutter: [] as string[], watch: [] as string[]};
    let next: any = opts.status;
    const docs: any[] = opts.docs || [];
    const backend: any = {
        GitStatusFor: async () => {
            calls.status++;
            return typeof next === 'function' ? next() : next;
        },
    };
    if (!opts.noWatch) {
        backend.WatchGitRoot = async (root: string) => {
            calls.watch.push(root);
            if (opts.watchFails) throw new Error('当前平台不支持文件系统通知');
            return null;
        };
    }
    const deps: any = {
        backend,
        workspaceFolder: opts.root === undefined ? REPO : opts.root,
        file: null,
        renderWorkspaceCrumbs: () => { calls.crumbs++; },
        docs,
        scheduleGitGutter: (doc: any) => { calls.gutter.push(doc.path); },
        currentSidebarView: () => 'git',
        settings: {showSidebar: true, sidebarView: 'git', treeRefreshInterval: opts.interval === undefined ? 3 : opts.interval},
        els: {gitChanges: {}},
        renderGitPanel: () => { calls.panel++; },
        flash: () => {},
        openVirtualDoc: () => ({}),
        aiPanel: {refreshGitEntry: () => { calls.aiEntry++; }},
        switchSidebarView: () => {},
        initCodeFoldHover: () => {},
    };
    const mod: any = (createBridgeGit as any)(deps);
    return {
        mod, calls, listeners, deps,
        emit: (name: string, payload: any) => { const cb = rtSubs.get(name); if (cb) cb(payload); },
        // 投一个「工作区里 src/ 下有文件变了」的事件（最常见的那种有关事件）
        touch: (paths: string[] = ['src\\a.ts']) => {
            const cb = rtSubs.get('workspace-changed');
            if (cb) cb({root: REPO, paths, removed: [], present: paths, overflow: false});
        },
        setNext: (value: any) => { next = value; },
    };
}

test('首轮刷新落到界面并登记仓库根监听；指纹没变的那一轮整轮跳过', async (t) => {
    const h = makeHarness(t, {status: statusOf([['src/a.ts', 'modified'], ['build', 'ignored']])});
    await settle();
    assert.equal(h.calls.status, 1);
    assert.equal(h.mod.gitStateCache.map.get(REPO_FWD + '/src/a.ts'), 'modified');
    assert.equal(h.mod.gitStateCache.ignoredSet.has(REPO_FWD + '/build'), true);
    assert.equal(h.mod.gitStateCache.head, 'h1');
    assert.equal(h.mod.gitStateCache.repoRoot, REPO);
    assert.deepEqual(h.calls.watch, [REPO], '拿到仓库根后登记仓库根监听');
    assert.deepEqual([h.calls.crumbs, h.calls.panel, h.calls.aiEntry], [1, 1, 1], '结果应用到界面一次');

    // 监听覆盖后兜底是 60 秒一次：59.999 秒内不该再扫
    mock.timers.tick(59999);
    await settle();
    assert.equal(h.calls.status, 1);
    mock.timers.tick(1);
    await settle();
    assert.equal(h.calls.status, 2, '60 秒兜底轮询');
    assert.deepEqual([h.calls.crumbs, h.calls.panel, h.calls.aiEntry], [1, 1, 1],
        '指纹没变：不重贴角标、不重渲面板、不打扰 AI 面板');

    h.setNext(statusOf([['src/a.ts', 'modified'], ['src/new.ts', 'untracked'], ['build', 'ignored']]));
    h.touch(['src\\new.ts']);
    mock.timers.tick(400);
    await settle();
    assert.equal(h.calls.status, 3, '文件事件 → 防抖 400ms 后刷新');
    assert.equal(h.mod.gitStateCache.map.get(REPO_FWD + '/src/new.ts'), 'untracked');
    assert.deepEqual([h.calls.crumbs, h.calls.panel, h.calls.aiEntry], [2, 2, 2], '内容变了才重新应用');
});

test('截断元数据进入缓存：总数与 truncated 保留，旧后端缺字段时按 entries 计数', async (t) => {
    const h = makeHarness(t, {
        interval: 0,
        status: {
            available: true, root: REPO, branch: 'main', head: 'h1', rev: 'r1',
            changesTotal: 5000, untrackedTotal: 2000, truncated: true,
            entries: [
                {path: REPO_FWD + '/src/a.ts', state: 'modified'},
                {path: REPO_FWD + '/src/u.ts', state: 'untracked'},
            ],
        },
    });
    await settle();
    assert.deepEqual(
        [h.mod.gitStateCache.changesTotal, h.mod.gitStateCache.untrackedTotal, h.mod.gitStateCache.truncated],
        [5000, 2000, true],
    );

    // 旧后端 / mock 没带新字段：按实际 entries 计数，truncated 为 false
    h.setNext(statusOf([['src/a.ts', 'modified'], ['src/u.ts', 'untracked'], ['build', 'ignored']]));
    h.touch();
    mock.timers.tick(400);
    await settle();
    assert.deepEqual(
        [h.mod.gitStateCache.changesTotal, h.mod.gitStateCache.untrackedTotal, h.mod.gitStateCache.truncated],
        [1, 1, false],
    );
});

test('文件事件触发刷新；被忽略条目之下的事件、别的根的事件不触发；overflow 必须刷', async (t) => {
    // 间隔设成「关闭」：没有兜底轮询，下面的计数只反映事件
    const h = makeHarness(t, {status: statusOf([['src/a.ts', 'modified'], ['build', 'ignored']]), interval: 0});
    await settle();
    assert.equal(h.calls.status, 1);
    mock.timers.tick(600000);
    await settle();
    assert.equal(h.calls.status, 1, '「关闭」= 不排兜底轮询');

    h.touch(['build\\out\\a.o', 'build\\out\\b.o']);
    mock.timers.tick(2000);
    await settle();
    assert.equal(h.calls.status, 1, '全落在被忽略条目之下（构建产物）：不扫');

    h.emit('workspace-changed', {root: 'E:\\other-repo', paths: ['src\\x.ts'], overflow: false});
    mock.timers.tick(2000);
    await settle();
    assert.equal(h.calls.status, 1, '别的根的事件与本窗口的仓库无关');

    h.emit('workspace-changed', {root: REPO, paths: ['build\\out\\c.o'], overflow: true});
    mock.timers.tick(400);
    await settle();
    assert.equal(h.calls.status, 2, 'overflow = 不知道丢了什么，必须扫');

    // 仓库根监听的事件（git-changed）；根的大小写 / 分隔符写法不同也是同一个仓库
    h.emit('git-changed', {root: 'd:/repo', paths: ['src\\a.ts'], overflow: false});
    mock.timers.tick(400);
    await settle();
    assert.equal(h.calls.status, 3);
});

test('事件一直不停时从首个事件起最多等 3 秒（防抖不能被饿死，也不能到点就刷）', async (t) => {
    const h = makeHarness(t, {status: statusOf([['src/a.ts', 'modified']]), interval: 0});
    await settle();
    // 每 100ms 一个事件，始终没有 400ms 的静默
    for (let i = 0; i < 29; i++) {
        h.touch();
        mock.timers.tick(100);
        await settle();
    }
    assert.equal(h.calls.status, 1, '最大等待（3 秒）未到：先不刷');
    h.touch();
    mock.timers.tick(100); // 此刻 = 首个事件 + 3 秒
    await settle();
    assert.equal(h.calls.status, 2, '到了最大等待必须刷一次');
});

test('刷新在飞时来的事件不丢：上一次结束后紧接着补刷', async (t) => {
    const h = makeHarness(t, {status: statusOf([['src/a.ts', 'modified']]), interval: 0});
    await settle();
    let release: (() => void) | null = null;
    h.setNext(() => new Promise((resolve) => { release = () => resolve(statusOf([['src/a.ts', 'modified']])); }));
    h.touch();
    mock.timers.tick(400);
    await settle();
    assert.equal(h.calls.status, 2, '第一次刷新已发起、还挂着');
    h.touch();
    mock.timers.tick(400);
    await settle();
    assert.equal(h.calls.status, 2, '在飞：不并发再发');
    release!();
    await settle();
    assert.equal(h.calls.status, 2, '刚结束不立刻接着刷');
    // 最小间隔 = 2×上次耗时（这次刷新挂了 400ms）：再等 400ms 才补刷欠下的那阵事件
    mock.timers.tick(400);
    await settle();
    assert.equal(h.calls.status, 3, '把欠下的那阵事件补刷');
    release!();
    await settle();
});

test('兜底：仓库根监听登记不成 / 老后端没有该绑定时，回到「设置间隔」的轮询', async (t) => {
    const failing = makeHarness(t, {status: statusOf([]), watchFails: true, interval: 3});
    await settle();
    mock.timers.tick(2999);
    await settle();
    assert.equal(failing.calls.status, 1);
    mock.timers.tick(1);
    await settle();
    assert.equal(failing.calls.status, 2, '登记失败：按设置间隔（3 秒）兜底');
    failing.deps.workspaceFolder = '';
    await failing.mod.refreshGitStatus();
    mock.timers.reset();

    const legacy = makeHarness(t, {status: statusOf([]), noWatch: true, interval: 5});
    await settle();
    assert.deepEqual(legacy.calls.watch, [], '老后端：不调用不存在的绑定，也不抛错');
    mock.timers.tick(5000);
    await settle();
    assert.equal(legacy.calls.status, 2, '老后端：按设置间隔（5 秒）兜底');
});

test('行级色条只给「状态变了」或「HEAD 变了且本来就是修改态」的文档重排', async (t) => {
    const a = REPO_FWD + '/src/a.ts';
    const b = REPO_FWD + '/src/b.ts';
    const c = REPO_FWD + '/src/c.ts';
    const h = makeHarness(t, {status: statusOf([['src/a.ts', 'modified'], ['src/b.ts', 'modified']]), docs: [{path: a}, {path: b}, {path: c}], interval: 0});
    await settle();
    assert.deepEqual(h.calls.gutter.slice().sort(), [a, b], '首轮：a、b 是修改态');
    h.calls.gutter.length = 0;

    // 提交了别的东西：HEAD 变了，a、b 仍是修改态（对比基线变了，要重排）；c 没改动，不排
    h.setNext(statusOf([['src/a.ts', 'modified'], ['src/b.ts', 'modified']], 'h2'));
    h.touch(['.git\\refs\\heads\\main']);
    mock.timers.tick(400);
    await settle();
    assert.deepEqual(h.calls.gutter.slice().sort(), [a, b], 'HEAD 变了：修改态的文档重排');
    h.calls.gutter.length = 0;

    // a 被还原：它的状态变了（要清掉色条）
    h.setNext(statusOf([['src/b.ts', 'modified']], 'h3'));
    h.touch();
    mock.timers.tick(400);
    await settle();
    assert.deepEqual(h.calls.gutter.slice().sort(), [a, b], 'a 状态变了 + b 的 HEAD 变了');
    h.calls.gutter.length = 0;

    // 同一份结果再来一轮：整轮跳过
    h.touch();
    mock.timers.tick(400);
    await settle();
    assert.deepEqual(h.calls.gutter, [], '指纹没变：不排色条');
});

test('这次没取到状态（stale）：保留现有显示并标出「可能过期」，绝不显示成「工作区干净」', async (t) => {
    const h = makeHarness(t, {status: statusOf([['src/a.ts', 'modified']]), interval: 0});
    await settle();
    assert.equal(h.mod.gitStateCache.stale, false);
    h.setNext({available: true, root: REPO, branch: 'main', stale: true, entries: []});
    h.touch();
    mock.timers.tick(400);
    await settle();
    assert.equal(h.calls.status, 2);
    assert.equal(h.mod.gitStateCache.map.get(REPO_FWD + '/src/a.ts'), 'modified', '没取到 ≠ 干净');
    assert.equal(h.calls.crumbs, 1, '显示不动');
    assert.equal(h.mod.gitStateCache.stale, true, '标出过期');
    assert.equal(h.calls.panel, 2, '过期标记变了：面板重渲一次（提示位出现「显示的是上一次的结果」）');

    // stale 但带着后端换入的上一份好结果、指纹相同：整轮跳过（过期标记没变，不重渲）
    h.setNext({...statusOf([['src/a.ts', 'modified']]), stale: true});
    h.touch();
    mock.timers.tick(400);
    await settle();
    assert.equal(h.calls.status, 3);
    assert.deepEqual([h.calls.crumbs, h.calls.panel], [1, 2]);
    assert.equal(h.mod.gitStateCache.map.get(REPO_FWD + '/src/a.ts'), 'modified');

    // 恢复正常、内容没变：只把过期标记摘掉（面板重渲一次让提示消失）
    h.setNext(statusOf([['src/a.ts', 'modified']]));
    h.touch();
    mock.timers.tick(400);
    await settle();
    assert.equal(h.calls.status, 4);
    assert.equal(h.mod.gitStateCache.stale, false);
    assert.deepEqual([h.calls.crumbs, h.calls.panel], [1, 3]);
});

test('首次加载就取不到状态：可用但标出过期、条目为空（面板据此不写「工作区干净」）', async (t) => {
    const h = makeHarness(t, {status: {available: true, root: REPO, branch: 'main', stale: true, entries: []}, interval: 0});
    await settle();
    assert.deepEqual([h.mod.gitStateCache.available, h.mod.gitStateCache.stale, h.mod.gitStateCache.map.size], [true, true, 0]);
    h.setNext(statusOf([['src/a.ts', 'modified']]));
    h.touch();
    mock.timers.tick(400);
    await settle();
    assert.deepEqual([h.mod.gitStateCache.stale, h.mod.gitStateCache.map.size], [false, 1], '取到之后过期标记清掉');
});

test('窗口隐藏时不扫，恢复可见时补刷欠下的；切回窗口时状态太旧才补', async (t) => {
    const h = makeHarness(t, {status: statusOf([['src/a.ts', 'modified']]), interval: 0});
    await settle();
    (globalThis as any).document.visibilityState = 'hidden';
    h.touch();
    mock.timers.tick(1000);
    await settle();
    assert.equal(h.calls.status, 1, '隐藏期间不扫');
    (globalThis as any).document.visibilityState = 'visible';
    h.listeners.get('visibilitychange')!();
    await settle();
    assert.equal(h.calls.status, 2, '恢复可见：补刷隐藏期间欠下的事件');

    h.listeners.get('focus')!();
    await settle();
    assert.equal(h.calls.status, 2, '10 秒内切回窗口：不重复扫');
    mock.timers.tick(10001);
    h.listeners.get('focus')!();
    await settle();
    assert.equal(h.calls.status, 3, '状态超过 10 秒：补一次');

    // 监听覆盖 + 没有欠账 + 状态不旧：恢复可见不再白扫一遍
    (globalThis as any).document.visibilityState = 'hidden';
    mock.timers.tick(5000);
    (globalThis as any).document.visibilityState = 'visible';
    h.listeners.get('visibilitychange')!();
    await settle();
    assert.equal(h.calls.status, 3, '监听覆盖时，10 秒内恢复可见不重复扫');
});

test('监听覆盖不到（纯轮询兜底）时沿用旧行为：隐藏期间不扫、一恢复可见就补一次', async (t) => {
    const h = makeHarness(t, {status: statusOf([['src/a.ts', 'modified']]), noWatch: true, interval: 3});
    await settle();
    (globalThis as any).document.visibilityState = 'hidden';
    mock.timers.tick(3000);
    await settle();
    assert.equal(h.calls.status, 1, '隐藏期间轮询也暂停');
    (globalThis as any).document.visibilityState = 'visible';
    h.listeners.get('visibilitychange')!();
    await settle();
    assert.equal(h.calls.status, 2, '没有事件可依赖：恢复可见立刻补刷');
});

test('工作区关闭 / 目录不再是仓库：释放仓库根监听', async (t) => {
    const h = makeHarness(t, {status: statusOf([['src/a.ts', 'modified']]), interval: 0});
    await settle();
    assert.deepEqual(h.calls.watch, [REPO]);
    // 同一个目录不再是仓库（.git 被删）：旧的仓库根不能再拿来认事件
    h.setNext({available: false, reason: '不在 git 仓库内', entries: []});
    h.touch();
    mock.timers.tick(400);
    await settle();
    assert.equal(h.mod.gitStateCache.repoRoot, '', '不可用：仓库根清空');
    assert.deepEqual(h.calls.watch, [REPO, ''], '仓库根监听随之停掉');
    assert.equal(h.mod.gitStateCache.available, false);

    // 再次登记后又关闭工作区
    h.setNext(statusOf([['src/a.ts', 'modified']]));
    await h.mod.refreshGitStatus();
    assert.deepEqual(h.calls.watch, [REPO, '', REPO]);
    h.deps.workspaceFolder = '';
    await h.mod.refreshGitStatus();
    assert.deepEqual(h.calls.watch, [REPO, '', REPO, ''], '关闭工作区：登记空串 = 停掉仓库根监听');
    assert.equal(h.mod.gitStateCache.available, false);
});

test('辅助窗（调试台 / 终端 / 便签等）：只有启动那一次刷新，之后既不轮询也不响应事件、不登记监听', async (t) => {
    (globalThis as any).__consoleWindowMode = true;
    const aux = makeHarness(t, {status: statusOf([['src/a.ts', 'modified']]), interval: 3});
    await settle();
    assert.equal(aux.calls.status, 1, '启动时的初始刷新沿用改造前的行为');
    mock.timers.tick(60000);
    await settle();
    aux.touch();
    mock.timers.tick(1000);
    await settle();
    assert.deepEqual([aux.calls.status, aux.calls.watch.length], [1, 0]);
});
