// named-session-store 护栏：单键数组读写往返、重命名/删除、超限淘汰、配额失败返回 false
// 且不破坏旧快照、损坏 JSON 回退空列表、总字节超限拒绝写入。
import test from 'node:test';
import assert from 'node:assert/strict';
import {createNamedSessionStore} from '../../src/shell/sessions/named-session-store.ts';
import {NAMED_TAB_SESSIONS_KEY} from '../../src/core/storage-keys.ts';
import {NAMED_SESSION_BYTES_MAX, NAMED_SESSION_LIMIT, NAMED_SESSION_VERSION} from '../../src/shell/sessions/tab-session-codec.ts';

function installFakeStorage(overrides = {}) {
    const map = new Map();
    // 测试桩只实现 getItem/setItem/removeItem 三件事，不是完整 Storage（length/clear/key 不参与）
    (globalThis as any).localStorage = {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: (k, v) => map.set(k, String(v)),
        removeItem: (k) => map.delete(k),
        ...overrides,
    };
    return map;
}

function snap(id, updatedAt, name) {
    return {
        version: NAMED_SESSION_VERSION, id, name: name || id, createdAt: updatedAt, updatedAt,
        workspace: '', groups: [{paths: [], virtuals: [], active: ''}], split: null,
        modes: {}, views: {}, virtuals: [],
    };
}

test('upsert / list / get / rename / remove：读写往返', () => {
    const map = installFakeStorage();
    const logs = [];
    const store = createNamedSessionStore((level, msg) => logs.push([level, msg]));
    assert.deepEqual(store.list(), []);
    assert.equal(store.upsert(snap('s-1', 100, '上午')), true);
    assert.equal(store.upsert(snap('s-2', 200, '下午')), true);
    assert.deepEqual(store.list().map((s) => s.id), ['s-2', 's-1'], '按 updatedAt 倒序');
    assert.equal(store.get('s-1').name, '上午');
    assert.equal(store.rename('s-1', '改名'), true);
    assert.equal(store.get('s-1').name, '改名');
    assert.equal(store.remove('s-2'), true);
    assert.deepEqual(store.list().map((s) => s.id), ['s-1']);
    assert.equal(map.has(NAMED_TAB_SESSIONS_KEY), true);
    assert.equal(logs.length, 0);
});

test('upsert：超过上限按 updatedAt 淘汰最旧', () => {
    installFakeStorage();
    const store = createNamedSessionStore(() => {});
    for (let i = 0; i < NAMED_SESSION_LIMIT + 3; i += 1) {
        assert.equal(store.upsert(snap('s-' + i, i + 1, undefined)), true);
    }
    const all = store.list();
    assert.equal(all.length, NAMED_SESSION_LIMIT);
    assert.ok(!all.some((s) => s.id === 's-0'), '最旧被淘汰');
    assert.ok(all.some((s) => s.id === 's-' + (NAMED_SESSION_LIMIT + 2)), '最新保留');
});

test('配额失败：写不进返回 false，旧快照不被破坏，且记 warn', () => {
    const map = installFakeStorage();
    const logs = [];
    const store = createNamedSessionStore((level, msg) => logs.push([level, msg]));
    assert.equal(store.upsert(snap('s-1', 100, undefined)), true);
    const before = map.get(NAMED_TAB_SESSIONS_KEY);
    // 切换成「setItem 抛错」的存储，保留已有内容
    // 测试桩只实现 getItem/setItem/removeItem 三件事，不是完整 Storage（length/clear/key 不参与）
    (globalThis as any).localStorage = {
        getItem: (k) => (map.has(k) ? map.get(k) : null),
        setItem: () => { const e = new Error('quota'); e.name = 'QuotaExceededError'; throw e; },
        removeItem: (k) => map.delete(k),
    };
    assert.equal(store.upsert(snap('s-2', 200, undefined)), false);
    assert.equal(map.get(NAMED_TAB_SESSIONS_KEY), before, '旧快照原样保留');
    assert.ok(logs.some((l) => l[0] === 'warn' && /写入失败/.test(l[1])));
});

test('损坏 JSON / 非数组：回退空列表不抛；结构坏的快照被过滤', () => {
    const map = installFakeStorage();
    map.set(NAMED_TAB_SESSIONS_KEY, '{bad json');
    const store = createNamedSessionStore(() => {});
    assert.deepEqual(store.list(), []);
    map.set(NAMED_TAB_SESSIONS_KEY, JSON.stringify([{bad: true}, snap('ok', 1, undefined)]));
    assert.deepEqual(store.list().map((s) => s.id), ['ok'], '坏条目被过滤');
});

test('结构校验失败 / rename 不存在的 id：返回 false', () => {
    installFakeStorage();
    const store = createNamedSessionStore(() => {});
    assert.equal(store.upsert({bad: true}), false);
    assert.equal(store.rename('nope', 'x'), false);
});

test('总字节超限：upsert 拒绝写入且旧快照不变，但 remove/rename 仍可自救', () => {
    const map = installFakeStorage();
    const logs = [];
    const store = createNamedSessionStore((level, msg) => logs.push([level, msg]));
    assert.equal(store.upsert(snap('small', 1, undefined)), true);
    const before = map.get(NAMED_TAB_SESSIONS_KEY);

    // 构造一个单条就超 2MB 的快照（name 字段塞大文本）
    const huge = snap('huge', 2, undefined);
    huge.name = 'X'.repeat(NAMED_SESSION_BYTES_MAX + 100);
    assert.equal(store.upsert(huge), false, '超限应拒绝');
    assert.equal(map.get(NAMED_TAB_SESSIONS_KEY), before, '旧快照不被破坏');
    assert.ok(logs.some((l) => l[0] === 'warn' && /总字节超限/.test(l[1])));

    // 手工塞入超限存量，验证 remove/rename 不被上限卡死（自救路径）
    map.set(NAMED_TAB_SESSIONS_KEY, JSON.stringify([huge]));
    assert.equal(store.remove('huge'), true, '删除超限快照必须成功');
    assert.deepEqual(store.list(), []);
    map.set(NAMED_TAB_SESSIONS_KEY, JSON.stringify([huge]));
    assert.equal(store.rename('huge', '短名'), true, '重命名超限存量必须成功');
    assert.equal(store.get('huge').name, '短名');
});
