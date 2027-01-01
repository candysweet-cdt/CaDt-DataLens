// ai-session-reload.test.ts：四条正文重读入口 + 目录 watch（B27）。
//
// 这批的重点不是行数，而是**重读中的写口只剩租约**：任何人想进都要先拿到
// beginSessionReload 的释放函数，消费者只能读 isSessionReloading。所以每条用例
// 都同时看两半——「这次重读做了什么」与「租约占没占到、放没放掉」。
//
// 计时器用 node:test 的 mock timers（lease 等待 1.5s 退避），Promise 链用 tick() 手工推进。

import test from 'node:test';
import assert from 'node:assert/strict';
import {createAISessionReload, createAISessionWatch} from '../../../src/ai/session/ai-session-reload.ts';
import {beginSessionReload, isSessionReloading, forEachSessionReloading} from '../../../src/ai/session/ai-session-inflight.ts';
import {stripTypes} from '../../_helpers/source-normalize.ts';

/** 推进 Promise 微任务链（mock 掉的 setTimeout 不在此列）。 */
async function tick(rounds = 16) {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

// over 是各用例按需覆盖的钩子集合（每条用例只给其中几个键），桩没有完整形状可言
function makeEnv(over: any = {}) {
    const calls = {
        reload: [], reloadForce: [], vacuum: [], ensure: [],
        renderList: 0, renderMessages: [], updateComposer: 0, updateContextCount: 0,
        showNote: [], flash: [], tidyToast: [], flush: [], dropPages: [], unwatch: [],
        leaseStatus: 0, stat: 0, order: [],
    };
    const session = over.session || {id: 's1', _logStat: {size: 1}, _logCreated: true, messages: []};
    const backend = {
        AISessionStat: async () => { calls.stat += 1; return over.stat ? over.stat() : {exists: true, size: 2}; },
        AISessionLeaseStatus: async () => {
            calls.leaseStatus += 1;
            return over.lease ? over.lease() : {busy: false, acquired: false};
        },
        AISessionVacuum: async () => {
            if (over.holdVacuum) await over.holdVacuum;
            return over.vacuum ? over.vacuum() : {changed: true, movedArchived: 3, beforeBytes: 2 * 1048576, afterBytes: 1048576};
        },
        AISessionReadForce: async () => true,
        AISessionWatch: async () => true,
        AISessionUnwatch: async (id) => { calls.unwatch.push(id); return true; },
    };
    const deps = {
        backend,
        useDisk: () => over.useDisk !== false,
        sessions: {
            byId: (id) => (over.byId ? over.byId(id) : (id === session.id ? session : null)),
            activeId: () => (over.activeId === undefined ? session.id : over.activeId),
            current: () => (over.current === undefined ? session : over.current),
            isOpen: () => over.isOpen !== false,
        },
        store: {
            ready: () => over.storeReady !== false,
            sameLogStat: (a, b) => JSON.stringify(a) === JSON.stringify(b),
            reload: async (s) => {
                calls.reload.push(s); calls.order.push('reload');
                if (over.reloadThrows) throw new Error('reload-boom');
                return s;
            },
            reloadForce: async (s) => {
                calls.reloadForce.push(s); calls.order.push('reloadForce');
                return over.forceOk !== false;
            },
            vacuumArchive: async (s) => {
                calls.vacuum.push(s); calls.order.push('vacuum');
                    return over.vacuumResult || {changed: true, movedArchived: 3, beforeBytes: 2 * 1048576, afterBytes: 1048576};
            },
        },
        isBusy: (id) => !!(over.busy && over.busy.includes(id)),
        ui: {
            sideVisible:over.sideVisible,refreshSide:over.refreshSide,
            flash: (message, isError) => { calls.flash.push({message, isError: !!isError}); },
            renderList: () => { calls.renderList += 1; calls.order.push('renderList'); },
            renderMessages: (keep) => { calls.renderMessages.push(keep); calls.order.push('renderMessages'); },
            updateComposer: () => { calls.updateComposer += 1; },
            updateContextCount: () => { calls.updateContextCount += 1; },
            showNote: (text) => { calls.showNote.push(text); },
            tidyToast: (id, result) => { calls.tidyToast.push({id, result}); },
        },
        flushNotices: (id) => { calls.flush.push(id); calls.order.push('flush'); },
        dropSidecarPages: (id) => { calls.dropPages.push(id); calls.order.push('dropPages'); },
        // 补水成功会把 stub 标记清掉（面板的 ensureSessionLoaded 也这么做），
        // 不清就会在 vacuumArchive 的「恢复后重入」处无限递归。
        ensureLoaded: async (s) => {
            calls.ensure.push(s);
            if (over.ensureOk === false) return false;
            s._stub = false;
            return true;
        },
    };
    return {mod: createAISessionReload(deps), deps, calls, session};
}

// paths 只在附件用例里给：多数调用点只关心 id，第二参数必须可缺省
const payload = (id = 's1', paths?: any) => ({kind: 'ai-session', key: id, paths});

// ── 租约本身 ───────────────────────────────────────────────────────────────

test('租约：同一会话只能有一个持有者，释放幂等且只撤自己那次', () => {
    const first = beginSessionReload('lease-a');
    assert.equal(typeof first, 'function');
    assert.equal(beginSessionReload('lease-a'), null, '已重读时第二次进入被拒');
    assert.equal(isSessionReloading('lease-a'), true);
    const seen = [];
    forEachSessionReloading((id) => seen.push(id));
    assert.deepEqual(seen, ['lease-a']);
    first();
    assert.equal(isSessionReloading('lease-a'), false, '释放后可再进');
    first();
    assert.equal(isSessionReloading('lease-a'), false, '重复释放幂等');

    const second = beginSessionReload('lease-a');
    assert.ok(second);
    first(); // 迟到释放：不得删掉后来者刚拿到的租约（Set 版做不到这个区分）
    assert.equal(isSessionReloading('lease-a'), true);
    second();
    assert.equal(isSessionReloading('lease-a'), false);
    assert.equal(beginSessionReload(''), null, '空 id 不发租约');
});

// ── handleResourceChange ───────────────────────────────────────────────────

test('资源变更：日志 stat 变了才重读，列表刷两次，收尾在重绘后冲刷信箱', async () => {
    const {mod, calls} = makeEnv();
    await mod.handleResourceChange(payload());
    assert.equal(calls.reload.length, 1);
    assert.deepEqual(calls.renderMessages, [true], '当前会话重绘保持滚动锚');
    assert.equal(calls.renderList, 1, '非当前会话的分支不该走，这里是当前会话');
    assert.deepEqual(calls.flush, ['s1']);
    assert.ok(calls.order.indexOf('flush') > calls.order.indexOf('renderMessages'),
        '信箱必须在重读与重绘之后才冲刷（它可能正在等这次结果）');
    assert.equal(isSessionReloading('s1'), false, '收尾释放租约');
});

test('资源变更：stat 没变不重读，也不刷正文', async () => {
    const session = {id: 's1', _logStat: {exists: true, size: 1}, _logCreated: true, messages: []};
    const {mod, calls} = makeEnv({session, stat: () => ({exists: true, size: 1})});
    await mod.handleResourceChange(payload());
    assert.equal(calls.reload.length, 0);
    assert.deepEqual(calls.renderMessages, []);
    assert.deepEqual(calls.flush, [], '没重读就没有收尾要冲刷');
});

test('资源变更：不是当前查看的会话只刷列表', async () => {
    const {mod, calls} = makeEnv({activeId: 'other'});
    await mod.handleResourceChange(payload());
    assert.equal(calls.renderList, 1);
    assert.equal(calls.reload.length, 0);
    assert.equal(calls.stat, 0, '连 stat 都不查');
});

test('资源变更：附件写入（图片/视频）不触发重放', async () => {
    const {mod, calls} = makeEnv();
    await mod.handleResourceChange(payload('s1', ['D:/ws/.cadt/gen/a.png']));
    assert.equal(calls.reload.length, 0);
    assert.equal(calls.stat, 0);
});

test('资源变更：回合占用时直接跳过（不登记租约、不查 stat）', async () => {
    const {mod, calls} = makeEnv({busy: ['s1']});
    await mod.handleResourceChange(payload());
    assert.equal(calls.reload.length, 0);
    assert.equal(calls.stat, 0);
    assert.equal(isSessionReloading('s1'), false);
});

test('资源变更：本进程持有回合租约时按 1.5s 退避重试，用尽后放弃', async (t) => {
    t.mock.timers.enable({apis: ['setTimeout']});
    const {mod, calls} = makeEnv({lease: () => ({busy: true, acquired: false})});
    await mod.handleResourceChange(payload());
    assert.equal(calls.reload.length, 0, '租约未释放，一次都不重读');
    assert.equal(calls.leaseStatus, 1);
    // retries=4 → 最多 4 次退避（4/3/2/1），第 5 次 lease 检查后放弃
    for (let i = 0; i < 4; i += 1) {
        t.mock.timers.tick(1500);
        await tick();
    }
    assert.equal(calls.leaseStatus, 5, '初始 1 次 + 4 次重试');
    assert.equal(calls.reload.length, 0);
    assert.equal(calls.flash.length, 0, '等待租约不算失败，不弹提示');
});

test('资源变更：目标已被另一窗口删除时提示且绝不重读', async () => {
    const {mod, calls} = makeEnv({stat: () => ({exists: false})});
    await mod.handleResourceChange(payload());
    assert.equal(calls.reload.length, 0, '空日志会清 _logCreated，随后 Append 会把目录重建出来');
    assert.equal(calls.flash[0].message, '该会话已被删除');
    assert.equal(calls.flash[0].isError, true);
    assert.equal(calls.renderList, 1);
});

test('资源变更：同 id 被新对象替换时重读落到新实例上', async () => {
    const stale = {id: 's1', _logStat: {size: 1}, _logCreated: true, messages: []};
    const fresh = {id: 's1', _logStat: {size: 1}, _logCreated: true, messages: []};
    let handed = 0;
    const {mod, calls} = makeEnv({
        session: stale,
        // 第一次 byId 给旧对象（入口），之后给新对象（切走再切回，会话实例被重建过）
        byId: (id) => {
            handed += 1;
            if (id !== 's1') return null;
            return handed === 1 ? stale : fresh;
        },
    });
    await mod.handleResourceChange(payload());
    assert.equal(calls.reload.length, 1);
    assert.equal(calls.reload[0], fresh,
        '结果必须写回当前实例——写回旧对象时界面还是旧正文');
});

test('资源变更：重读抛错也释放租约，下一次还能进', async () => {
    const {mod, calls} = makeEnv({reloadThrows: true});
    await assert.rejects(() => mod.handleResourceChange(payload()), /reload-boom/);
    assert.equal(isSessionReloading('s1'), false, 'finally 释放');
    assert.deepEqual(calls.flush, ['s1']);
});

// ── retryTidy ──────────────────────────────────────────────────────────────

test('重试整理：重读期间挡住资源变更，结束后放行', async () => {
    let releaseVacuum;
    const hold = new Promise((resolve) => { releaseVacuum = resolve; });
    const {mod, calls, session} = makeEnv({holdVacuum: hold});
    const running = mod.retryTidy(session);
    await tick();
    assert.equal(isSessionReloading('s1'), true, 'vacuum + 重读全程持有租约');

    await mod.handleResourceChange(payload());
    assert.equal(calls.reload.length, 0, '资源通知被租约挡住，不并发整份重读');

    releaseVacuum();
    await running;
    assert.equal(isSessionReloading('s1'), false);
    assert.deepEqual(calls.flush, ['s1']);
});

test('重试整理：整理后仍超限时切「临时加载」提示态，不报失败', async () => {
    const {mod, calls, session} = makeEnv({vacuum: () => ({liveDominant: true})});
    await mod.retryTidy(session);
    assert.equal(session._liveDominant, true);
    assert.equal(session._tidyFailed, false);
    assert.equal(calls.reload.length, 0, 'live 段本身超限，重读也没用');
    assert.equal(calls.flash.length, 0);
    assert.deepEqual(calls.renderMessages, [true]);
});

test('重试整理：session-too-large 也转提示态而不是失败文案', async () => {
    const {mod, calls, session} = makeEnv({
        vacuum: () => { throw new Error('session-too-large: 120 MB'); },
    });
    await mod.retryTidy(session);
    assert.equal(session._liveDominant, true);
    assert.equal(calls.flash.length, 0, '这不是失败，是「应当临时加载」');
});

test('重试整理：忙时拒绝并提示，不占租约', async () => {
    const {mod, calls, session} = makeEnv({busy: ['s1']});
    await mod.retryTidy(session);
    assert.equal(calls.flash[0].message, '该会话正在运行，请先停止再重试整理');
    assert.equal(calls.vacuum.length, 0);
    assert.equal(isSessionReloading('s1'), false);
});

test('重试整理：changed 时先失效侧车分页再弹整理 toast', async () => {
    const {mod, calls, session} = makeEnv();
    await mod.retryTidy(session);
    assert.deepEqual(calls.dropPages, ['s1']);
    assert.equal(calls.tidyToast.length, 1);
    assert.ok(calls.order.indexOf('dropPages') < calls.order.indexOf('renderMessages'),
        '旧分页必须在重绘前失效');
});

// ── forceLoad ──────────────────────────────────────────────────────────────

test('临时加载：存储返回 false 时也释放租约', async () => {
    const {mod, calls, session} = makeEnv({forceOk: false});
    await mod.forceLoad(session);
    assert.equal(calls.reloadForce.length, 1);
    assert.equal(isSessionReloading('s1'), false);
    assert.deepEqual(calls.flush, ['s1']);
    assert.equal(calls.showNote.length, 0, '没载入就不提示「已载入」');
});

test('临时加载：失败提示文案带原因，租约同样释放', async () => {
    const env = makeEnv();
    const session = env.session;
    env.deps.store.reloadForce = async () => { throw new Error('io-fail'); };
    const mod2 = createAISessionReload(env.deps);
    await mod2.forceLoad(session);
    assert.match(env.calls.flash[0].message, /临时加载失败：io-fail/);
    assert.equal(isSessionReloading('s1'), false);
});

// ── vacuumArchive ──────────────────────────────────────────────────────────

test('瘦身归档：stub 先补水，成功后才重入并拿租约', async () => {
    const {mod, calls, session} = makeEnv();
    session._stub = true;
    await mod.vacuumArchive(session);
    assert.equal(calls.ensure.length, 1);
    assert.equal(calls.vacuum.length, 1, '补水后重入原入口');
    assert.equal(calls.dropPages[0], 's1');
    assert.match(calls.flash[0].message, /已瘦身归档：3 条移入侧车/);
    assert.equal(isSessionReloading('s1'), false);
});

test('瘦身归档：补水失败就不再继续', async () => {
    const {mod, calls, session} = makeEnv({ensureOk: false});
    session._stub = true;
    await mod.vacuumArchive(session);
    assert.equal(calls.vacuum.length, 0);
});

test('瘦身归档：拿不到租约时跳过，不覆盖别人的登记', async () => {
    const other = beginSessionReload('s1');
    assert.ok(other, '另一条重读路径正持有');
    const {mod, calls, session} = makeEnv();
    await mod.vacuumArchive(session);
    assert.equal(calls.vacuum.length, 0, '旧实现会无条件 add 并覆盖这份登记');
    assert.equal(isSessionReloading('s1'), true, '别人的租约还在');
    other();
});

test('瘦身归档：失败走 flash，不抛给调用方', async () => {
    const env = makeEnv();
    env.deps.store.vacuumArchive = async () => { throw new Error('vacuum-fail'); };
    const mod = createAISessionReload(env.deps);
    await mod.vacuumArchive({id: 's1', _logStat: {size: 1}});
    assert.match(env.calls.flash[0].message, /瘦身归档失败：vacuum-fail/);
    assert.equal(isSessionReloading('s1'), false);
});

// ── watch ──────────────────────────────────────────────────────────────────

test('watch：同 id 在飞和已就绪均只订一次', async () => {
    const calls = {watch: [], unwatch: []};
    let resolveFirst;
    const first = new Promise((resolve) => { resolveFirst = resolve; });
    const watch = createAISessionWatch({
        useDisk: () => true,
        backend: {
            AISessionWatch: (id) => { calls.watch.push(id); return first; },
            AISessionUnwatch: async (id) => { calls.unwatch.push(id); return true; },
        },
    });
    watch.sync('a');
    assert.deepEqual(calls.watch, ['a']);
    watch.sync('a');
    assert.deepEqual(calls.watch, ['a'], '在飞不能重复订阅');
    resolveFirst(true);
    await tick();
    watch.sync('a');
    assert.deepEqual(calls.watch, ['a'], '已就绪不再重订');
});

test('watch：切走后上一条的迟到回执不把新会话标成就绪', async () => {
    const calls = {watch: [], unwatch: []};
    let resolveFirst;
    let resolveSecond;
    const first = new Promise((resolve) => { resolveFirst = resolve; });
    const second = new Promise((resolve) => { resolveSecond = resolve; });
    const watch = createAISessionWatch({
        useDisk: () => true,
        backend: {
            // b 也保持 pending：否则 b 自己的回执会把 ready 置 true，掩盖 a 的误标。
            AISessionWatch: (id) => {
                calls.watch.push(id);
                return id === 'a' ? first : second;
            },
            AISessionUnwatch: async (id) => { calls.unwatch.push(id); return true; },
        },
    });
    watch.sync('a');
    watch.sync('b');
    assert.deepEqual(calls.unwatch, [], '等待 A 注册完成再解绑，避免后发注册残留');
    resolveFirst(true);
    await tick();
    assert.deepEqual(calls.unwatch, ['a']);
    assert.deepEqual(watch.state(), {id: 'b', ready: false}, 'a 的迟到回执不得把 b 标成就绪');
    resolveSecond(true);
    await tick();
    assert.deepEqual(watch.state(), {id: 'b', ready: true}, 'b 自己的回执才置就绪');
});

test('watch：内存态与空 id 都解绑，dispose 是同一出口', async () => {
    const calls = {unwatch: []};
    let useDisk = true;
    const watch = createAISessionWatch({
        useDisk: () => useDisk,
        backend: {
            AISessionWatch: async () => true,
            AISessionUnwatch: async (id) => { calls.unwatch.push(id); return true; },
        },
    });
    watch.sync('a');
    useDisk = false;
    watch.sync('a');
    await tick();
    assert.deepEqual(calls.unwatch, ['a'], '内存态没有目录可 watch，必须解绑');
    assert.deepEqual(watch.state(), {id: '', ready: false});

    useDisk = true;
    watch.sync('b');
    watch.sync('');
    await tick();
    assert.deepEqual(calls.unwatch, ['a', 'b']);
    watch.sync('c');
    watch.dispose();
    await tick();
    assert.deepEqual(calls.unwatch, ['a', 'b', 'c']);
    assert.deepEqual(watch.state(), {id: '', ready: false});
});

test('watch：后端没有 watch 能力时只记 id、不抛', () => {
    const watch = createAISessionWatch({useDisk: () => true, backend: {}});
    watch.sync('a');
    assert.deepEqual(watch.state(), {id: 'a', ready: false});
    watch.dispose();
    assert.deepEqual(watch.state(), {id: '', ready: false});
});

// ── 接线守卫（B27）─────────────────────────────────────────────────────────
//
// 行为由上面的用例保证；这里钉的是「面板不许再自己管重读状态」——
// 一旦有人图省事把 `sessionReloading.add` 加回来，第二张表就出现了。

const PANEL = new URL('../../../src/ai/ai-panel.ts', import.meta.url);
const INFLIGHT = new URL('../../../src/ai/session/ai-session-inflight.ts', import.meta.url);
const COMPACT = new URL('../../../src/ai/session/ai-compact-flow.ts', import.meta.url);

test('B27 接线：面板不再持有可写重读表，四条入口都经同域模块', async () => {
    const {readFileSync} = await import('node:fs');
    const panel = stripTypes(readFileSync(PANEL, 'utf8'));
    assert.ok(!/\bsessionReloading\b/.test(panel),
        '面板里又出现 sessionReloading：重读状态必须只由 inflight 模块的租约表达');
    assert.ok(!/\breloadingSessions\s*\(/.test(panel), 'reloadingSessions 暴露口已删，不许再取容器');
    assert.match(panel, /createAISessionReload\(\{/, '面板必须装配重读模块');
    const selection = readFileSync(new URL('../../../src/ai/session/ai-session-selection.ts', import.meta.url), 'utf8');
    assert.match(panel, /createAISessionSelection\(\{/);
    assert.match(selection, /createAISessionWatch\(deps\.watch\)/, '选择层唯一装配 watch');
    // 四条入口：一个转发 + 三个直接指向模块方法
    assert.match(panel, /return sessionReload\.handleResourceChange\(payload\);/, '资源变更只许转发');
    assert.match(panel, /sessionReload\.retryTidy\(session\)/, '重试整理走模块');
    assert.match(panel, /sessionReload\.forceLoad\(session\)/, '临时加载走模块');
    assert.match(panel, /sessionReload\.vacuumArchive\(\.\.\.args\)/, '瘦身归档走模块');
    assert.match(panel, /selection\.dispose\(\)/);
    assert.match(selection, /sessionWatch\.dispose\(\)/, '退出时必须解绑 watch');
});

test('B27 接线：inflight 只发租约，不再导出可写 Set', async () => {
    const {readFileSync} = await import('node:fs');
    const src = readFileSync(INFLIGHT, 'utf8');
    assert.ok(!/export function reloadingSessions/.test(src), 'reloadingSessions 必须删掉');
    assert.match(src, /export function beginSessionReload/, '进入口');
    assert.match(src, /export function isSessionReloading/, '查询口');
    assert.match(src, /export function forEachSessionReloading/, '遍历口（淘汰保护用）');
});

test('B27 接线：压缩流的「正在读取变更」也改走查询口', async () => {
    const {readFileSync} = await import('node:fs');
    const src = readFileSync(COMPACT, 'utf8');
    assert.match(src, /isSessionReloading\(session\.id\)/);
    assert.ok(!/sessionReloading\.has/.test(src), '旧 Set 写法必须清干净');
});

test('watch：A→B→A 同 id 两代串行，旧回执不能放行新 A，卸载后不复活', async () => {
    const resolvers: Array<() => void> = [];
    const events: string[] = [];
    const watch = createAISessionWatch({
        useDisk: () => true,
        backend: {
            AISessionWatch: (id) => {
                events.push('+' + id);
                if (id === 'A') return new Promise<void>((ok) => resolvers.push(ok));
                return Promise.resolve();
            },
            AISessionUnwatch: (id) => { events.push('-' + id); },
        },
    });
    watch.sync('A');
    watch.sync('B');
    watch.sync('A');
    watch.sync('A');
    await tick();
    assert.deepEqual(events, ['+A', '+B', '-B']);
    resolvers[0]();
    await tick();
    assert.deepEqual(events, ['+A', '+B', '-B', '-A', '+A']);
    assert.deepEqual(watch.state(), {id: 'A', ready: false});
    watch.dispose();
    watch.dispose();
    watch.sync('B');
    resolvers[1]();
    await tick();
    assert.deepEqual(watch.state(), {id: '', ready: false});
    assert.deepEqual(events, ['+A', '+B', '-B', '-A', '+A', '-A']);
});

test('watch：只有失败已落定才重试，包含后端同步抛错和异步拒绝', async () => {
    let attempts = 0;
    const watch = createAISessionWatch({
        useDisk: () => true,
        backend: {AISessionWatch() {
            attempts++;
            if (attempts === 1) throw new Error('not mounted');
            if (attempts === 2) return Promise.reject(new Error('no directory'));
            return Promise.resolve();
        }},
    });
    for (let i = 1; i <= 3; i++) {
        watch.sync('A');
        await tick();
        assert.equal(attempts, i);
        assert.equal(watch.state().ready, i === 3);
    }
    watch.dispose();
});

test('侧车同尺寸换代和第一次生成也进入有保护的重读；仅 live 改动保留侧车缓存', async () => {
    const previous = {exists: true, size: 12, archiveExists: true, archiveSize: 10, archiveRevision: 'one'};
    const env = makeEnv({
        session: {id: 's1', _logCreated: true, _logStat: previous, messages: [], _archiveSidecarTotal: 0},
        stat: () => ({...previous, archiveRevision: 'two'}),
    });
    await env.mod.handleResourceChange(payload('s1', ['archive.v1.jsonl']));
    assert.deepEqual(env.calls.dropPages, ['s1']);
    assert.deepEqual(env.calls.reload, [env.session]);
    const live = makeEnv({
        session: {id: 's1', _logCreated: true, _logStat: previous, messages: []},
        stat: () => ({...previous, size: 34}),
    });
    await live.mod.handleResourceChange(payload('s1', ['session.v1.jsonl']));
    assert.deepEqual(live.calls.dropPages, []);
    assert.deepEqual(live.calls.reload, [live.session]);
});

test('普通标签独立监听磁盘，主面板停留在别处时不重绘主面板',async()=>{
    const refreshed:string[]=[];
    const {mod,calls}=makeEnv({activeId:'other',current:null,sideVisible:(id:string)=>id==='s1',refreshSide:(id:string)=>refreshed.push(id)});
    await mod.handleResourceChange({...payload(),kind:'ai-session-tab'});
    assert.equal(calls.reload.length,1);
    assert.deepEqual(calls.renderMessages,[]);
    assert.deepEqual(refreshed,['s1']);
});
