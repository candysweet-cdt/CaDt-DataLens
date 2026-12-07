// jsonpath-at.test.ts：core/jsonpath.js 的 jsonPathAt（光标 → 路径反向扫描器）。
// 全部 1 基行列；路径记法与 buildJsonLineMap / queryJsonPath 同源（键一律 ['key'] 括号记法），
// 复制出的路径必须能被 parseJsonPath 原样吃下（闭环用 queryJsonPath 往返校验）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {jsonPathAt, parseJsonPath, queryJsonPath, buildJsonLineMap} from '../../src/core/json/jsonpath.ts';

// index 对照：0:{ 1..7:"users" 8:: 9:[ 10:{ 11..16:"name" 17:: 18..24:"alice"
//   25:, 26..31:"tags" 32:: 33:[ 34..36:"a" 37:, 38..40:"b" 41:] 42:} 43:,
//   44:{ 45..50:"name" 51:: 52..55:"bob" 56:} 57:] 58:, 59..65:"count" 66:: 67:2 68:}
const DOC = '{"users":[{"name":"alice","tags":["a","b"]},{"name":"bob"}],"count":2}';

/** 闭环辅助：路径必须能被查询引擎原样解析并命中对应值（整份是合法 JSON 时用）。 */
function assertRoundTrip(text, line, col, expectedPath, expectedValue) {
    const at = jsonPathAt(text, line, col);
    assert.ok(at, `jsonPathAt(${line},${col}) 不应返回 null`);
    assert.equal(at.path, expectedPath, `(${line},${col}) 路径不符`);
    parseJsonPath(at.path); // 不 throw 即记法合法
    const hits = queryJsonPath(JSON.parse(text), at.path);
    assert.ok(hits.length >= 1, '路径应至少命中一处');
    assert.deepEqual(hits[0].value, expectedValue);
}

test('对象键上取路径：键 token 内任意列（含两个引号）都含该键', () => {
    // "users" 键 token = index 1..7 → 列 2..8
    for (const col of [2, 5, 8]) {
        assert.equal(jsonPathAt(DOC, 1, col).path, "$['users']", `列 ${col} 应落在 $['users']`);
    }
    // 冒号上：键已落地
    assert.equal(jsonPathAt(DOC, 1, 9).path, "$['users']");
    // "name" 键 token = index 11..16 → 列 12..17
    assert.equal(jsonPathAt(DOC, 1, 14).path, "$['users'][0]['name']");
});

test('嵌套值上取路径：数组下标 + 键链完整', () => {
    // "alice" 值 = index 18..24
    assertRoundTrip(DOC, 1, 21, "$['users'][0]['name']", 'alice');
    // "b" 值 = index 38..40
    assertRoundTrip(DOC, 1, 40, "$['users'][0]['tags'][1]", 'b');
    // "bob" 值 = index 52..55
    assertRoundTrip(DOC, 1, 53, "$['users'][1]['name']", 'bob');
    // count 标量值 = index 67
    assertRoundTrip(DOC, 1, 68, "$['count']", 2);
});

test('容器标点上取路径：开括号停在容器层，逗号停在最后一个已完成的成员', () => {
    assert.equal(jsonPathAt(DOC, 1, 1).path, '$'); // 根 {
    assert.equal(jsonPathAt(DOC, 1, 10).path, "$['users']"); // 数组 [
    assert.equal(jsonPathAt(DOC, 1, 11).path, "$['users'][0]"); // 第一元素 {
    assert.equal(jsonPathAt(DOC, 1, 25).path, "$['users'][0]['name']"); // 值后逗号
    assert.equal(jsonPathAt(DOC, 1, 43).path, "$['users'][0]['tags']"); // 收括号上：最深仍在开的容器
    assert.equal(jsonPathAt(DOC, 1, 44).path, "$['users'][0]"); // 元素后逗号
});

test('元素间空白：[ 后未开始元素停在容器层；逗号后算进行中的下一个元素', () => {
    assert.equal(jsonPathAt('[ 1]', 1, 2).path, '$');
    assert.equal(jsonPathAt('[1,  2]', 1, 4).path, '$[1]');
    assert.equal(jsonPathAt('[1,  2]', 1, 6).path, '$[1]');
});

test('半截 JSON：到光标为止的路径 + truncated 标注，不报错不 null', () => {
    // 编到一半的对象：光标在 b 的对象尾逗号上 → 最近完成键是 b
    assert.deepEqual(jsonPathAt('{"a":{"b":1,', 1, 11), {path: "$['a']['b']", truncated: true});
    // 未闭合的数组：光标在 2 上
    assert.deepEqual(jsonPathAt('{"list":[1,2', 1, 12), {path: "$['list'][1]", truncated: true});
    // 编到一半的字符串值：路径仍给出（值在键 a 下）
    assert.deepEqual(jsonPathAt('{"a": "hel', 1, 10), {path: "$['a']", truncated: true});
    // 悬挂逗号：光标在逗号上 → 最近完成元素
    assert.deepEqual(jsonPathAt('[1,', 1, 3), {path: '$[0]', truncated: true});
});

test('越界返回 null；行尾后一格（光标吸在行尾 / 文件尾）合法', () => {
    assert.equal(jsonPathAt('', 1, 1), null);
    assert.equal(jsonPathAt('   ', 1, 2), null);
    assert.equal(jsonPathAt(DOC, 1, 200), null); // 列越界
    assert.equal(jsonPathAt(DOC, 9, 1), null); // 行越界
    // 文件尾（最后一个 } 之后一格）→ 根路径
    assert.deepEqual(jsonPathAt('{"a":1}', 1, 8), {path: '$', truncated: false});
});

test('转义字符串内的光标：键名按反转义后的真名输出（JSONPath 记法内重新转义）', () => {
    const doc = '{"a\\"b":{"c\\nd":1}}';
    assertRoundTrip(doc, 1, 4, "$['a\"b']", {'c\nd': 1});
    assertRoundTrip(doc, 1, 13, "$['a\"b']['c\\nd']", 1);
});

test('多行文档：行号参与定位，路径跨行正确；CRLF 不影响', () => {
    const doc = '{\n  "a": {\n    "b": 2\n  }\n}';
    assertRoundTrip(doc, 3, 10, "$['a']['b']", 2); // 第 3 行的 2
    assert.equal(jsonPathAt(doc, 2, 7).path, "$['a']"); // 第 2 行 "a" 键上
    const crlf = doc.replace(/\n/g, '\r\n');
    assertRoundTrip(crlf, 3, 10, "$['a']['b']", 2);
});

test('JSONL：按行独立解析，路径不带行号；空白行返回 null', () => {
    const doc = '{"id":1,"name":"x"}\n{"id":2,"tags":["p"]}\n';
    const at1 = jsonPathAt(doc, 1, 8, {jsonl: true});
    assert.equal(at1.path, "$['id']");
    assert.deepEqual(queryJsonPath(JSON.parse(doc.split('\n')[0]), at1.path)[0].value, 1);
    const at2 = jsonPathAt(doc, 2, 18, {jsonl: true});
    assert.equal(at2.path, "$['tags'][0]");
    assert.deepEqual(queryJsonPath(JSON.parse(doc.split('\n')[1]), at2.path)[0].value, 'p');
    assert.equal(jsonPathAt(doc, 3, 1, {jsonl: true}), null);
    // 非 jsonl 口径下同文档第 2 行也能取（全文模式）
    assert.equal(jsonPathAt(doc, 2, 18).truncated, false);
});

test('与 buildJsonLineMap 双向对得上：路径 → 行列 → 路径', () => {
    const doc = '{"a":{"b":[10,20]}}';
    const map = buildJsonLineMap(doc);
    assert.ok(map.size > 0);
    const pos = map.get("$['a']['b'][1]");
    assert.ok(pos, '行映射应含 $[\'a\'][\'b\'][1]');
    const back = jsonPathAt(doc, pos.line, pos.column);
    assert.equal(back.path, "$['a']['b'][1]");
});

test('大文档口径：MB 级扫描毫秒级（状态栏热路径的量级护栏）', () => {
    // ~1.2 MB：512 项数组，每项一个键
    const item = '{"k":"v0123456789abcdef"},';
    const doc = '[' + item.repeat(512) + '{"k":"tail"}]';
    const started = process.hrtime.bigint();
    const at = jsonPathAt(doc, 1, doc.length - 4); // 尾部
    const ms = Number(process.hrtime.bigint() - started) / 1e6;
    assert.equal(at.path, "$[512]['k']");
    assert.ok(ms < 80, `扫描耗时 ${ms.toFixed(1)}ms，应 < 80ms`);
});

test('审查回归：空数组上的光标不登记不存在的下标', () => {
    // ']' 在值位置不算元素起点——[] 上光标应停在 $，回查 queryJsonPath 才能命中
    const at = jsonPathAt('[]', 1, 2);
    assert.equal(at.path, '$');
    assert.equal(at.truncated, true);
    assert.deepEqual(jsonPathAt('[1]', 1, 3), {path: '$[0]', truncated: false}); // 有元素时收括号正常
});
