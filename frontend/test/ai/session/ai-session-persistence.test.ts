// ai-session-persistence.test.ts —— 会话持久化控制器（B35）的行为验收。
//
// 这里不测「有没有调用某个函数」，而是按任务书三组行为跑真实控制器：
//   1) 旧缓存迁移：首次迁移 / 已有磁盘 id / 迁移记录 / 重启重跑 / 部分写失败补齐 / 到期清理；
//   2) 失败回退：首次磁盘读失败、迁移写失败、旧缓存配额错误、启动期待写与显式 legacy 启动；
//   3) 重读不丢数据：起轮对象、已补水正文、内存领先消息与 mid、较晚 meta、两次读盘交错。
//
// 夹具口径：磁盘用内存 meta 表 + 正文表模拟（toStubs 按 store 同名字段构造），KV 用 Map 模拟
// 现有存储键，注册表用真实 createSessionRegistry。列表状态注入隔离实例——生产仍直连
// ai-session-list-state 的唯一状态，这里只是避免同一进程多次 bootstrap 共用 loaded/ready。

import test from 'node:test';
import assert from 'node:assert/strict';

import {createAISessionPersistence} from '../../../src/ai/session/ai-session-persistence.ts';
import {createSessionRegistry} from '../../../src/ai/session/ai-session-registry.ts';
import {buildSessionMeta} from '../../../src/ai/session/ai-session-store.ts';
import {
    AI_SESSIONS_KEY,
    AI_SESSION_MIGRATED_AT_KEY,
    AI_SESSION_MIGRATED_IDS_KEY,
    AI_STORAGE_MODE_KEY,
} from '../../../src/ai/core/ai-constants.ts';

/** 推进 Promise 微任务链（控制器里有多层 then）。 */
async function settle(rounds = 20) {
    for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function makeListState() {
    let list = [];
    let loaded = false;
    let ready = null;
    return {
        init: (next) => { list = Array.isArray(next) ? next : []; },
        replace: (next) => { list = Array.isArray(next) ? next : []; },
        isLoaded: () => loaded,
        markLoaded: () => { loaded = true; },
        ready: () => ready,
        armReady: (promise) => { ready = promise; return ready; },
        list: () => list,
    };
}

/** 磁盘 meta → 占位会话（与 ai-session-disk 的 toStubs 同口径，字段名保持一致）。 */
function toStub(meta) {
    const session = Object.assign({}, meta, {
        _stub: true,
        _metaDisk: meta,
        _msgCount: Math.max(0, Number(meta.messageCount) || 0),
        _archivedCount: Math.max(0, Number(meta.archivedCount) || 0),
        _turnTs: Math.max(0, Number(meta.turnTs) || 0),
        _endTs: Math.max(0, Number(meta.endTs) || 0),
        messages: [],
        archived: [],
    });
    return session;
}

// options 是一张用例自选的开关表（kv / metas / failLoads / loadMetas / activeId …），
// 各用例只给用得上的几个键，默认值 {} 会推断成 {} 导致读键全报错，形参标 any。
function makeEnv(options: any = {}) {
    const calls = {
        rewrite: [], persist: [], invalidate: [], order: [], flush: 0, configSave: 0,
        flash: [], failure: [], note: [], commit: [], boot: [], reloadApplied: [], makeSession: 0,
    };
    const kvMap = new Map();
    const seedKv = options.kv || {};
    for (const key of Object.keys(seedKv)) {
        const value = seedKv[key];
        kvMap.set(key, typeof value === 'string' ? value : JSON.stringify(value));
    }
    const kv = {
        get: (key) => (kvMap.has(key) ? kvMap.get(key) : null),
        getJson: (key, fallback) => {
            if (!kvMap.has(key)) return fallback;
            const value = kvMap.get(key);
            if (typeof value !== 'string') return value;
            try { return JSON.parse(value); } catch (e) { return fallback; }
        },
        set: (key, text) => {
            if (options.kvSetFails) return false; // 配额满 / 隐私模式
            kvMap.set(key, text);
            return true;
        },
        setJson: (key, value) => { kvMap.set(key, JSON.stringify(value)); return true; },
        remove: (key) => kvMap.delete(key),
    };

    const disk = {
        metas: (options.metas || []).map((meta) => Object.assign({}, meta)),
        bodies: new Map(),
        failLoads: Number(options.failLoads) || 0,
        failRewriteIds: new Set(options.failRewriteIds || []),
        loadMetas: options.loadMetas || null, // 受控 Promise 用例覆盖
    };
    const store = {
        loadMetas: async (opts) => {
            if (disk.loadMetas) return disk.loadMetas(opts);
            if (disk.failLoads > 0) { disk.failLoads -= 1; throw new Error('disk-unavailable'); }
            return disk.metas.map((meta) => Object.assign({}, meta));
        },
        toStubs: (metas) => (metas || []).map(toStub),
        rewriteSession: async (session) => {
            calls.rewrite.push(session.id);
            if (disk.failRewriteIds.has(session.id)) return; // 正常返回、写入已失败（store 的真实行为）
            disk.bodies.set(session.id, session);
            disk.metas = disk.metas.filter((meta) => meta.id !== session.id).concat(buildSessionMeta(session));
        },
        whenIdle: async (id) => (disk.failRewriteIds.has(id)
            ? {ok: false, error: 'disk-full'}
            : {ok: true}),
        flush: async () => { calls.flush += 1; },
        persistSession: async (session) => {
            calls.persist.push(session.id);
            disk.metas = disk.metas.filter((meta) => meta.id !== session.id).concat(buildSessionMeta(session));
        },
        invalidateMessage: (session, message) => {
            calls.invalidate.push(message && message._mid);
            calls.order.push('invalidate');
        },
    };

    const listState = makeListState();
    const registry = createSessionRegistry({
        get: () => listState.list(),
        set: (next) => listState.replace(next),
    });

    const active = {id: options.activeId || ''};
    const guard = {
        blockReload: false,
        blockReplace: false,
        starting: new Set(),
    };

    let freshSeq = 0;
    const persistence = createAISessionPersistence({
        store,
        registry: {list: () => listState.list(), replaceAll: (next) => registry.replaceAll(next)},
        kv,
        sessions: {
            activeId: () => active.id,
            byId: (id) => listState.list().find((session) => session.id === id) || null,
            current: () => listState.list().find((session) => session.id === active.id) || listState.list()[0] || null,
            isOpen: () => options.isOpen !== false,
        },
        guard: {
            blockReload: () => !!guard.blockReload,
            blockReplace: () => !!guard.blockReplace,
            isStartingTurn: (id) => guard.starting.has(id),
        },
        host: {
            // 桩只造「空会话兜底」够用的几个键，凑不齐 AISessionPersistenceRecord 的必填面，
            // 返回值放宽到 any（断言只看 id / messages 这些）。
            makeSession: (): any => {
                calls.makeSession += 1;
                return {id: 'fresh-' + (++freshSeq), title: '新会话', messages: [], archived: [], updatedAt: 0};
            },
            commitSelection: (id) => { calls.commit.push(id); active.id = id; },
            onBootLoaded: (outcome) => { calls.boot.push(outcome); },
            onReloadApplied: (result) => { calls.reloadApplied.push(result); },
        },
        ui: {
            flash: (text, isError) => { calls.flash.push({text, isError}); },
            failure: (title, detail, opts) => { calls.failure.push({title, detail, opts}); },
            showNote: (text, isError) => { calls.note.push({text, isError}); },
        },
        config: {save: () => { calls.configSave += 1; }},
        listState,
    });

    /** 模拟宿主 boot()：先同步灌入启动列表，再等首次加载。 */
    async function boot() {
        listState.init(persistence.loadInitialSessions());
        await persistence.whenReady();
        return persistence;
    }

    return {persistence, calls, kv, kvMap, disk, store, registry, listState, active, guard, boot};
}

// over 覆盖表：多数用例不传（走默认夹具），形参必须有默认值且标 any。
function legacySession(over: any = {}) {
    return Object.assign({
        id: 'L1',
        title: '旧会话',
        workspace: 'D:/w',
        createdAt: 1000,
        updatedAt: 2000,
        messages: [{role: 'user', content: '保留正文', _mid: 'm1'}],
        archived: [{role: 'assistant', content: '归档内容', _mid: 'a1'}],
    }, over || {});
}

test('后台写盘错误在消息中心注明所属会话，节流与前台各自独立',()=>{
    const {persistence,registry,calls}=makeEnv({activeId:'B'});
    registry.replaceAll([legacySession({id:'A',title:'任务甲'}),legacySession({id:'B',title:'任务乙'})]);
    persistence.notifyStoreError('超限','A');
    persistence.notifyStoreError('超限','A');
    assert.equal(calls.flash.length,0);
    assert.equal(calls.failure.length,1);
    assert.equal(calls.failure[0].opts.sessionId,'A');
    assert.match(calls.failure[0].detail,/任务甲/);
    persistence.notifyStoreError('磁盘已满','B');
    assert.equal(calls.failure.length,2);
    assert.equal(calls.flash.length,1);
    assert.match(calls.flash[0].text,/任务乙/);
});

// 同上：磁盘 meta 夹具的覆盖表，默认空对象。
function diskMeta(over: any = {}) {
    return Object.assign({
        id: 'D1',
        title: '磁盘会话',
        workspace: 'D:/w',
        createdAt: 3000,
        updatedAt: 4000,
        messageCount: 2,
        archivedCount: 0,
    }, over || {});
}

// ---------- 旧缓存迁移 ----------

test('首次迁移：正文与归档随会话落到磁盘，列表无重复且记入迁移记录', async () => {
    const env = makeEnv({kv: {[AI_SESSIONS_KEY]: [legacySession()]}});
    await env.boot();

    assert.equal(env.calls.rewrite.length, 1, '没有迁移写入');
    const migrated = env.disk.bodies.get('L1');
    assert.equal(migrated.messages.length, 1, '迁移必须保留正文');
    assert.equal(migrated.archived.length, 1, '迁移必须保留归档');
    assert.deepEqual(env.listState.list().map((session) => session.id), ['L1'], '迁移后列表应来自磁盘 meta，且无重复');
    assert.deepEqual(env.kv.getJson(AI_SESSION_MIGRATED_IDS_KEY, []), ['L1'], '确认写入后应标记迁移 id');
    assert.ok(env.kv.get(AI_SESSION_MIGRATED_AT_KEY), '首次迁移应记下迁移时间（到期清理的起点）');
    assert.deepEqual(env.calls.boot.map((o) => o.source), ['disk']);
    assert.equal(env.calls.boot[0].migrated, 1);
});

test('已有磁盘 id 与迁移记录里的 id 都不再写，重启重跑无重复', async () => {
    const env = makeEnv({
        kv: {
            [AI_SESSIONS_KEY]: [legacySession({id: 'D1'}), legacySession({id: 'L2'})],
            [AI_SESSION_MIGRATED_IDS_KEY]: ['L2'],
        },
        metas: [diskMeta({id: 'D1'})],
    });
    await env.boot();
    assert.deepEqual(env.calls.rewrite, [], '磁盘已有 D1、L2 已在迁移记录：一条都不该重写');
    assert.deepEqual(env.listState.list().map((session) => session.id), ['D1']);

    // 重启：同一份 KV / 磁盘，新控制器（列表状态也重来）
    const again = makeEnv({
        kv: {
            [AI_SESSIONS_KEY]: [legacySession({id: 'D1'}), legacySession({id: 'L2'})],
            [AI_SESSION_MIGRATED_IDS_KEY]: ['L2'],
        },
        metas: env.disk.metas,
    });
    await again.boot();
    assert.deepEqual(again.calls.rewrite, []);
    assert.deepEqual(again.listState.list().map((session) => session.id), ['D1'], '重跑不能多出会话');
});

test('部分迁移失败：失败 id 不提前标记，重启补齐且已完成的 id 不重复覆盖', async () => {
    const legacy = [legacySession({id: 'A'}), legacySession({id: 'B'})];
    const env = makeEnv({
        kv: {[AI_SESSIONS_KEY]: legacy},
        failRewriteIds: ['B'],
    });
    await env.boot();

    assert.deepEqual(env.calls.rewrite, ['A', 'B'], '两条都应尝试');
    assert.deepEqual(env.kv.getJson(AI_SESSION_MIGRATED_IDS_KEY, []), ['A'],
        'B 写入失败（whenIdle 报错）不能提前标记为已完成');
    assert.deepEqual(env.listState.list().map((session) => session.id), ['A'], '磁盘只有 A');
    assert.ok(env.kv.get(AI_SESSIONS_KEY), '迁移未完成时旧缓存必须保留（重试依据）');

    // 重启：B 恢复可写，A 已在迁移记录里 → 只补 B
    const again = makeEnv({
        kv: {
            [AI_SESSIONS_KEY]: env.kv.get(AI_SESSIONS_KEY),
            [AI_SESSION_MIGRATED_IDS_KEY]: env.kv.get(AI_SESSION_MIGRATED_IDS_KEY),
        },
        metas: env.disk.metas,
    });
    await again.boot();
    assert.deepEqual(again.calls.rewrite, ['B'], '只补失败的 B，A 不重复覆盖');
    assert.deepEqual(again.listState.list().map((session) => session.id).sort(), ['A', 'B']);
    assert.deepEqual(again.kv.getJson(AI_SESSION_MIGRATED_IDS_KEY, []).sort(), ['A', 'B']);
});

test('迁移写失败但旧缓存已过期：按既有策略清理，磁盘清空后旧会话不复活', async () => {
    const oldAt = String(Date.now() - 31 * 86400000);
    const env = makeEnv({
        kv: {
            [AI_SESSIONS_KEY]: [legacySession({id: 'L1'})],
            [AI_SESSION_MIGRATED_AT_KEY]: oldAt,
            [AI_SESSION_MIGRATED_IDS_KEY]: ['L1'],
        },
        metas: [],
    });
    await env.boot();

    assert.equal(env.kv.get(AI_SESSIONS_KEY), null, '超过保留期的旧缓存应被清理');
    assert.equal(env.kv.get(AI_SESSION_MIGRATED_IDS_KEY), null, '迁移记录一并清理');
    assert.deepEqual(env.calls.rewrite, [], '旧缓存已删除：没有可迁移数据');
    assert.deepEqual(env.listState.list().map((session) => session.id), ['fresh-1'],
        '磁盘为空 = 真的空，只建兜底会话，不复活旧会话');
});

// ---------- 失败回退 ----------

test('首次磁盘读失败：回退 legacy、旧缓存仍可用、待写落入旧缓存并给出用户提示', async () => {
    const env = makeEnv({
        kv: {[AI_SESSIONS_KEY]: [legacySession()]},
        failLoads: 1,
    });
    env.listState.init(env.persistence.loadInitialSessions());
    // 启动期写请求（例如去重、审批裁定）先于读盘完成
    env.persistence.persist();
    assert.equal(env.persistence.hasPendingPersist(), true);

    await env.persistence.whenReady();

    assert.equal(env.persistence.isFallback(), true);
    assert.equal(env.persistence.effectiveMode(), 'legacy');
    assert.equal(env.persistence.useDisk(), false);
    assert.equal(env.persistence.hasPendingPersist(), false, '待写标记必须有去处');
    assert.equal(env.calls.configSave > 0, true, '旧缓存写完仍要触发配置写入钩子');
    assert.ok(env.kv.get(AI_SESSIONS_KEY), '磁盘不可用时旧缓存不许清理');
    assert.match(String(env.kv.get(AI_SESSIONS_KEY)), /旧会话/, '待写请求应把当前列表写进旧缓存');
    assert.deepEqual(env.listState.list().map((session) => session.id), ['L1']);
    assert.equal(env.calls.flash.some((item) => /回退到本地缓存/.test(item.text)), true, '原有用户可见提示不能丢');
    assert.equal(env.calls.failure.some((item) => item.title === '会话磁盘存储不可用'), true);
    assert.deepEqual(env.calls.boot.map((o) => o.source), ['fallback']);
});

test('旧缓存写入遇配额错误：沿用原有 showNote 提示，且按冷却节流', async () => {
    const env = makeEnv({
        kv: {[AI_STORAGE_MODE_KEY]: 'legacy', [AI_SESSIONS_KEY]: [legacySession()]},
        kvSetFails: true,
    });
    await env.boot();
    env.persistence.persist();
    env.persistence.persist();
    assert.equal(env.calls.note.length, 1, '配额错误只提示一次（30s 冷却）');
    assert.match(env.calls.note[0].text, /会话保存失败/);
});

test('显式 legacy 启动：不读磁盘；恢复磁盘后下一次启动正常走磁盘', async () => {
    let loads = 0;
    const env = makeEnv({
        kv: {[AI_STORAGE_MODE_KEY]: 'legacy', [AI_SESSIONS_KEY]: [legacySession()]},
        loadMetas: async () => { loads += 1; return []; },
    });
    await env.boot();
    assert.equal(loads, 0, 'legacy 直通不该触碰磁盘');
    assert.deepEqual(env.calls.boot.map((o) => o.source), ['legacy']);
    assert.deepEqual(env.listState.list().map((session) => session.id), ['L1']);

    const next = makeEnv({metas: [diskMeta()]});
    await next.boot();
    assert.deepEqual(next.calls.boot.map((o) => o.source), ['disk']);
    assert.equal(next.persistence.useDisk(), true);
});

test('legacy 旧缓存里的历史 temp 档案不复活（启动加载过滤）', async () => {
    const env = makeEnv({
        kv: {
            [AI_STORAGE_MODE_KEY]: 'legacy',
            [AI_SESSIONS_KEY]: [legacySession({id: 'L1'}), legacySession({id: 'T1', temp: true})],
        },
    });
    await env.boot();
    assert.deepEqual(env.listState.list().map((session) => session.id), ['L1'],
        '历史临时会话档案不能从旧缓存带回来');
});

test('磁盘成功分支消化启动期待写：替换后按真实列表写一次', async () => {
    const env = makeEnv({metas: [diskMeta()]});
    env.listState.init(env.persistence.loadInitialSessions());
    env.persistence.persist();
    assert.equal(env.persistence.hasPendingPersist(), true);
    await env.persistence.whenReady();
    assert.equal(env.persistence.hasPendingPersist(), false);
    assert.deepEqual(env.calls.persist, ['D1'], '待写请求在真实列表就绪后落盘');
});

test('单会话落盘跳过未变会话及过期对象，关窗仍全量冲刷', async () => {
    const env = makeEnv({metas: [diskMeta(), diskMeta({id: 'D2'})]});
    await env.boot();
    const target = env.listState.list().find(s => s.id === 'D2');
    env.persistence.persist({...target});
    assert.deepEqual(env.calls.persist, []);
    env.persistence.persist(target);
    assert.deepEqual(env.calls.persist, ['D2']);
    env.persistence.flushOnPageHide();
    assert.deepEqual(env.calls.persist.slice(1).sort(), ['D1', 'D2']);
});

// ---------- 重读不丢数据 ----------

function hydratedFrom(env, id, over) {
    const session = env.listState.list().find((item) => item.id === id);
    assert.ok(session, '找不到会话：' + id);
    session._stub = false;
    Object.assign(session, over || {});
    return session;
}

test('打开面板：meta 没变不触发整份替换', async () => {
    const env = makeEnv({metas: [diskMeta()]});
    await env.boot();
    const before = env.listState.list()[0];
    const beforeList = env.listState.list();
    const result = await env.persistence.reloadOnOpen();
    assert.equal(result.status, 'unchanged');
    assert.equal(env.listState.list(), beforeList, '没有变化不该换数组');
    assert.equal(env.listState.list()[0], before, '没有变化不该换对象');
    assert.equal(env.calls.flush, 0, 'meta 快速比较通过后不该走 flush 重路');
});

test('打开面板：起轮对象、已补水正文、领先消息与 mid、较晚 meta 全部保住', async (t) => {
    t.mock.timers.enable({apis: ['Date'], now: 500_000});
    const env = makeEnv({metas: [diskMeta({id: 'D1'}), diskMeta({id: 'D2', title: '起轮中'})]});
    await env.boot();
    t.mock.timers.tick(3000); // 越过打开面板的 2s 节流
    // D1：已补水 + 读盘期间改过 meta（较晚写入）+ 内存正文领先磁盘
    const live = hydratedFrom(env, 'D1', {
        title: '读盘期间改名',
        _metaWrittenAt: Date.now() + 10000,
        messages: [{_mid: 'm1'}, {_mid: 'm2'}, {_mid: 'm3'}],
        archived: [],
        _mids: ['m1', 'm2', 'm3'],
        _archivedMids: [],
        changes: [{path: 'a.js'}],
        todos: [{id: 't1'}],
        summary: '内存摘要',
        // 上一次写盘失败留下的待重写标记：overlay 不许清掉它
        _needsRewrite: true,
    });
    env.active.id = 'D1';
    // D2：正在起轮（流尚未注册），替换时必须保留同一对象
    const starting = hydratedFrom(env, 'D2', {messages: [{_mid: 's1', role: 'user', content: '起轮消息'}], _mids: ['s1']});
    env.guard.starting.add('D2');

    const result = await env.persistence.reloadOnOpen();

    assert.equal(result.status, 'replaced');
    const after = env.listState.list();
    const d1 = after.find((session) => session.id === 'D1');
    assert.equal(d1, live, '已补水会话必须保留同一对象（视图与流都指着它）');
    assert.equal(d1.title, '读盘期间改名', '较晚写入的 meta 不能被更早的磁盘快照回盖');
    assert.equal(d1.messages.length, 3, '已补水正文不能被磁盘占位抹平');
    assert.deepEqual(d1._mids, ['m1', 'm2', 'm3'], 'mid 必须随正文一起保留');
    assert.equal(d1._needsRewrite, true, '已存在的待重写标记不能被读盘抹掉');
    const d2 = after.find((session) => session.id === 'D2');
    assert.equal(d2, starting, '起轮中的会话必须还是同一对象');
    assert.equal(d2.messages.length, 1);
    // 磁盘链里已补水会话由 overlay 保留同一对象，正文本身不会被覆盖；
    // 「差异补写」发生在 legacy 重读与磁盘会话退回占位的场景（下一条用例直接验证）。
    assert.equal(env.calls.reloadApplied.length, 1, '提交结果要交给宿主收尾');
});

test('legacy 重读：内存正文领先旧缓存时标记重写并重新落盘', async () => {
    const env = makeEnv({
        kv: {
            [AI_STORAGE_MODE_KEY]: 'legacy',
            [AI_SESSIONS_KEY]: [legacySession({id: 'L1', messages: [{_mid: 'm1'}]})],
        },
    });
    await env.boot();
    const live = hydratedFrom(env, 'L1', {
        messages: [{_mid: 'm1'}, {_mid: 'm2'}, {_mid: 'm3'}],
        _mids: ['m1', 'm2', 'm3'],
    });
    env.active.id = 'L1';
    const result = await env.persistence.reloadOnOpen();
    assert.equal(result.status, 'replaced');
    const after = env.listState.list()[0];
    assert.deepEqual(env.calls.reloadApplied, [result], 'legacy 与磁盘重读都只投影一次');
    assert.equal(after.messages.length, 3, '内存领先的消息不能被旧快照覆盖');
    assert.equal(after._needsRewrite, true, '差异要标记重写');
    const persisted = JSON.parse(String(env.kv.get(AI_SESSIONS_KEY)));
    assert.equal(persisted[0].messages.length, 3, '重写标记后应把差异补回旧缓存');
});

test('打开面板：两次读盘交错时旧快照不得回盖新提交', async (t) => {
    t.mock.timers.enable({apis: ['Date'], now: 1_000_000});
    const pending = [];
    const env = makeEnv({metas: [diskMeta({id: 'D1'})]});
    env.disk.loadMetas = () => Promise.resolve([diskMeta({id: 'D1'})]);
    await env.boot();
    t.mock.timers.tick(3000); // 越过节流

    // 之后两次打开：读盘由受控 Promise 排队（每次 reload 有「比较用」与「flush 后」两读）
    env.disk.loadMetas = () => new Promise((resolve) => { pending.push(resolve); });
    const first = env.persistence.reloadOnOpen();
    const second = env.persistence.reloadOnOpen();
    assert.equal(pending.length, 2, '两次打开都发起了读盘');

    // 后发先至：新快照先提交（先满足比较读，再满足 flush 后的重读）
    const fresh = [diskMeta({id: 'D1', title: '新标题'}), diskMeta({id: 'D9', title: '新会话'})];
    pending[1](fresh);
    await settle();
    assert.equal(pending.length, 3, '判出差异后要走 flush + 重读 meta');
    pending[2](fresh);
    await settle();
    assert.equal(env.listState.list().some((session) => session.id === 'D9'), true, '新快照应已提交');

    // 旧快照迟到：必须丢弃
    pending[0]([diskMeta({id: 'D1', title: '旧标题'})]);
    await settle();
    const [r1, r2] = await Promise.all([first, second]);
    assert.equal(r2.status, 'replaced');
    assert.equal(r1.status, 'stale', '迟到的读盘结果要判过期');
    assert.equal(env.listState.list().find((session) => session.id === 'D1').title, '新标题',
        '旧快照不许回盖新提交');
    assert.equal(env.listState.list().some((session) => session.id === 'D9'), true);
});

test('打开面板：读盘完成后才进入生成/编辑保护，结果丢弃且不原地改会话', async (t) => {
    t.mock.timers.enable({apis: ['Date'], now: 2_000_000});
    const env = makeEnv({metas: [diskMeta({id: 'D1'})]});
    env.disk.loadMetas = () => Promise.resolve([diskMeta({id: 'D1'})]);
    await env.boot();
    t.mock.timers.tick(3000);
    const live = hydratedFrom(env, 'D1', {title: '内存标题', messages: [{_mid: 'm1'}], _mids: ['m1']});

    // 读盘返回后、overlay 之前才进入生成：保护闸必须在原地改写之前生效
    env.disk.loadMetas = async () => {
        const metas = [diskMeta({id: 'D1', title: '磁盘标题'})];
        env.guard.blockReplace = true;
        return metas;
    };
    const result = await env.persistence.reloadOnOpen();
    assert.equal(result.status, 'skipped');
    assert.equal(result.reason, 'busy');
    assert.equal(live.title, '内存标题', 'overlayHydrated 不能在保护闸之前跑');
    assert.equal(env.listState.list()[0], live);
});

test('打开面板：磁盘空列表不算失败，运行期不替换内存列表', async (t) => {
    t.mock.timers.enable({apis: ['Date'], now: 3_000_000});
    const env = makeEnv({metas: [diskMeta()]});
    await env.boot();
    t.mock.timers.tick(3000);
    const before = env.listState.list();
    env.disk.loadMetas = async () => [];
    // 空列表与内存不一致 → 走 flush 重路，但最终 stubs 为空，不替换
    const result = await env.persistence.reloadOnOpen();
    assert.equal(result.status, 'unchanged');
    assert.equal(result.reason, 'empty');
    assert.equal(env.listState.list(), before, '空列表不能把内存会话清掉');
});

test('打开面板：已选会话消失走选择提交（宿主一次提交）', async (t) => {
    t.mock.timers.enable({apis: ['Date'], now: 4_000_000});
    const env = makeEnv({metas: [diskMeta({id: 'D1'})]});
    await env.boot();
    env.active.id = 'D1';
    t.mock.timers.tick(3000);
    env.calls.commit.length = 0; // 启动期选择兜底不算本次重读
    env.disk.loadMetas = async () => [diskMeta({id: 'D9', title: '替代会话'})];
    const result = await env.persistence.reloadOnOpen();
    assert.equal(result.status, 'replaced');
    assert.deepEqual(env.calls.commit, ['D9'], '选择兜底只经宿主的提交口发布一次');
});

test('审批正文变更：先 invalidate 再持久化', async () => {
    const env = makeEnv({metas: [diskMeta()]});
    await env.boot();
    const session = env.listState.list()[0];
    const message = Object.assign({}, session, {_mid: 'ap1'});
    env.persistence.persistApproval(session, message);
    assert.deepEqual(env.calls.invalidate, ['ap1']);
    assert.equal(env.calls.persist.length > 0, true, 'invalidate 之后必须落盘');
});

test('当次加载共用同一个 Promise（ready 的消费者只等一次）', async () => {
    const env = makeEnv({metas: [diskMeta()]});
    env.listState.init(env.persistence.loadInitialSessions());
    const a = env.persistence.whenReady();
    const b = env.persistence.whenReady();
    assert.equal(a, b);
    await a;
});
