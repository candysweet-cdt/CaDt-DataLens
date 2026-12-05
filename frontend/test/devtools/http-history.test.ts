// http-history.test.ts：接口调试页历史与收藏（devtools/http/http-history.js）。
// 重点：脱敏往返（敏感头不落明文）、连续去重、LRU 上限与收藏豁免。
// Node 测试环境无 localStorage，kv 读写自动降级（kv-store 兜底）——这里测纯函数层。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    HISTORY_LIMIT,
    SECRET_PLACEHOLDER,
    BODY_TEXT_LIMIT,
    loadHistory,
    saveHistory,
    appendHistory,
    maskEntry,
    isMaskedValue,
    togglePinned,
    removeEntry,
    clearHistory,
} from '../../src/devtools/http/http-history.ts';

// 页面层的原始请求配置（未脱敏、无 ts）——与 HistoryEntry 的落盘形状不同，
// overrides 是可选的局部覆盖，故两边都用 any（appendHistory 只读 id/method/url/headers/body）。
function config(overrides: any = {}): any {
    return {
        id: overrides.id || 'http-test',
        method: overrides.method || 'GET',
        url: overrides.url || 'https://api.example.com/',
        headers: overrides.headers || [{name: 'Accept', value: 'json'}],
        body: overrides.body || {kind: 'none'},
    };
}

test('maskEntry：敏感头替换占位符并标记 hasSecret；非敏感头原样', () => {
    // 桩条目缺 HistoryEntry 的 ts（maskEntry 不读它，只做脱敏克隆），形状对不上故显式 any
    const masked = maskEntry({
        id: 'e1', method: 'GET', url: 'https://x/', pinned: false,
        headers: [
            {name: 'Authorization', value: 'Bearer super-secret'},
            {name: 'Accept', value: 'json'},
            {name: 'X-Custom-Token', value: 'abc'},
            {name: 'X-Empty-Auth', value: ''}, // 空值不替换（没有可泄露的内容）
        ],
        body: {kind: 'none'},
    } as any);
    assert.equal(masked.headers[0].value, SECRET_PLACEHOLDER);
    assert.equal(masked.headers[1].value, 'json');
    assert.equal(masked.headers[2].value, SECRET_PLACEHOLDER);
    assert.equal(masked.headers[3].value, '');
    assert.equal(masked.hasSecret, true);
    assert.ok(isMaskedValue(SECRET_PLACEHOLDER));
    assert.ok(!isMaskedValue('json'));
});

test('maskEntry：body.text 超 64KB 截断', () => {
    const big = 'x'.repeat(BODY_TEXT_LIMIT + 100);
    // 同前：桩条目缺 ts，maskEntry 不读它，故显式 any
    const masked = maskEntry({id: 'e', headers: [], body: {kind: 'raw', text: big}} as any);
    assert.equal(masked.body.text.length, BODY_TEXT_LIMIT);
});

test('maskEntry 不修改原对象（纯函数）', () => {
    const original = {id: 'e', headers: [{name: 'Authorization', value: 'secret'}], body: {kind: 'none'}};
    // 同前：桩条目缺 ts（这里只为验证「不改原对象」），故显式 any
    maskEntry(original as any);
    assert.equal(original.headers[0].value, 'secret');
});

test('appendHistory：脱敏入库、同 method+URL 原位覆盖（不同 URL 各自成条）', () => {
    let list = appendHistory([], config({id: 'a', url: 'https://x/1'}));
    assert.equal(list.length, 1);
    assert.equal(list[0].headers[0].value, 'json'); // 已脱敏链路（本条无敏感头）
    assert.equal(list[0].ts > 0, true);

    list = appendHistory(list, config({id: 'b', url: 'https://x/2'}));
    assert.equal(list.length, 2);
    // 相同 method+URL（b）：原位覆盖成新条目，不新增、不挪顶
    list = appendHistory(list, config({id: 'c', url: 'https://x/2'}));
    assert.equal(list.length, 2);
    assert.equal(list[0].id, 'c');
    assert.equal(list[1].id, 'a');
});

test('appendHistory：LRU 上限与收藏豁免', () => {
    let list = [];
    for (let i = 0; i < HISTORY_LIMIT + 10; i++) {
        list = appendHistory(list, config({id: `e${i}`, url: `https://x/${i}`}));
    }
    assert.equal(list.length, HISTORY_LIMIT);
    assert.equal(list[0].id, `e${HISTORY_LIMIT + 9}`); // 最新在前
    assert.equal(list[list.length - 1].id, `e10`); // 最老的 10 条被丢

    // 收藏条目豁免：把两条置顶收藏后再压入，收藏不丢、溢出的 1 条从未收藏尾部裁掉
    list = list.map((e) => (e.id === 'e10' || e.id === 'e11' ? {...e, pinned: true} : e));
    list = appendHistory(list, config({id: 'newest', url: 'https://x/new'}));
    assert.equal(list.find((e) => e.id === 'e10').pinned, true);
    assert.equal(list.length, HISTORY_LIMIT);
    const unpinnedCount = list.filter((e) => !e.pinned).length;
    assert.equal(unpinnedCount, HISTORY_LIMIT - 2);
});

test('togglePinned / removeEntry / clearHistory：返回新数组不改原数组', () => {
    const original = [config({id: 'a'}), config({id: 'b'})];
    const pinned = togglePinned(original, 'a');
    assert.equal(original[0].pinned, undefined);
    assert.equal(pinned[0].pinned, true);
    const removed = removeEntry(pinned, 'a');
    assert.equal(removed.length, 1);
    assert.equal(original.length, 2);
    assert.deepEqual(clearHistory(), []);
    // Node 无 localStorage：loadHistory 恒空数组、saveHistory 不抛
    assert.deepEqual(loadHistory(), []);
    // 只验证「不抛」：桩条目不是完整 HistoryEntry，故显式 any
    assert.equal(saveHistory([{id: 'x'}] as any), undefined);
});
