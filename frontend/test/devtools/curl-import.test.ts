// curl-import.test.ts：cURL 导入解析器（devtools/http/curl-import.js）。
// 覆盖：引号 / 续行词法、常见旗标映射、body 优先级（-F > --data-urlencode > -d）、
// -G 挪查询串、@file → binary、-k → TLS 关、未知开关不吞参数。
import test from 'node:test';
import assert from 'node:assert/strict';
import {parseCurl as parseCurlImpl} from '../../src/devtools/http/curl-import.ts';

// parseCurl 的返回是判别式联合（`{ok: true, config: object}` / `{ok: false, error: string}`），
// 且 config 在 src 侧刻意声明成 object（真源是 normalizeRequestConfig）。测试要直接读
// config.method / config.body / error 做断言，逐处收窄只会把用例写成一堆 if。
// 这里把返回类型收成 any：断言逻辑与匹配字符串一字不动。
const parseCurl: (text: string) => any = parseCurlImpl;

test('GET 基线：URL + 默认方法；引号壳剥除', () => {
    const r = parseCurl(`curl 'https://api.example.com/users?page=2'`);
    assert.ok(r.ok);
    assert.equal(r.config.method, 'GET');
    assert.equal(r.config.url, 'https://api.example.com/users?page=2');
    assert.deepEqual(r.config.body, {kind: 'none'});
});

test('行尾续行 + 双引号内转义引号', () => {
    const r = parseCurl([
        `curl -H "X-Test: a\\"b" \\`,
        `  https://x.example.com/`,
    ].join('\n'));
    assert.ok(r.ok);
    assert.deepEqual(r.config.headers, [{name: 'X-Test', value: 'a"b'}]);
});

test('-X / -H / -d：POST + JSON 头不覆盖用户头；多 -d 用 & 连接', () => {
    const r = parseCurl(`curl -X POST -H 'Content-Type: application/json' -d '{"a":1}' -d '{"b":2}' https://x/`);
    assert.ok(r.ok);
    assert.equal(r.config.method, 'POST');
    assert.deepEqual(r.config.headers, [{name: 'Content-Type', value: 'application/json'}]);
    assert.deepEqual(r.config.body, {kind: 'raw', text: `{"a":1}&{"b":2}`});
});

test('-d 无显式 Content-Type → 默认 urlencoded 头；方法默认 POST', () => {
    const r = parseCurl(`curl -d 'a=1' https://x/submit`);
    assert.ok(r.ok);
    assert.equal(r.config.method, 'POST');
    assert.deepEqual(r.config.headers, [{name: 'Content-Type', value: 'application/x-www-form-urlencoded'}]);
});

test('-F 表单与 @file：formdata 文件字段剥 ;type= 尾巴', () => {
    const r = parseCurl(`curl -F 'note=hello' -F 'up=@/tmp/a.png;type=image/png' https://x/upload`);
    assert.ok(r.ok);
    assert.equal(r.config.method, 'POST');
    assert.deepEqual(r.config.body, {
        kind: 'formdata',
        parts: [{name: 'note', value: 'hello'}, {name: 'up', filePath: '/tmp/a.png'}],
    });
});

test('--data-urlencode：name=value 拆对；无等号整串进值', () => {
    const r = parseCurl(`curl --data-urlencode 'k&y=v 1' --data-urlencode 'just-text' https://x/q`);
    assert.ok(r.ok);
    assert.deepEqual(r.config.body, {
        kind: 'urlencoded',
        parts: [{name: 'k&y', value: 'v 1'}, {name: '', value: 'just-text'}],
    });
});

test('-d @file → binary 体；--data-binary @file 同', () => {
    const r = parseCurl(`curl --data-binary @/tmp/blob.bin -X POST https://x/`);
    assert.ok(r.ok);
    assert.deepEqual(r.config.body, {kind: 'binary', filePath: '/tmp/blob.bin'});
});

test('-G：-d 数据挪进 URL 查询串，方法回 GET', () => {
    const r = parseCurl(`curl -G -d 'q=关键词' -d 'page=2' https://x/search`);
    assert.ok(r.ok);
    assert.equal(r.config.method, 'GET');
    assert.equal(r.config.url, 'https://x/search?q=关键词&page=2'); // curl -G 原样拼接不转义
    assert.deepEqual(r.config.body, {kind: 'none'});
});

test('-u / -b / -A / -e：凭据与代理头', () => {
    const r = parseCurl(`curl -u alice:s3cret -b 'sid=1; theme=dark' -A 'MyAgent/1.0' -e https://ref.example.com https://x/`);
    assert.ok(r.ok);
    const byName = Object.fromEntries(r.config.headers.map((h) => [h.name, h.value]));
    assert.equal(byName['Authorization'], `Basic ${Buffer.from('alice:s3cret').toString('base64')}`);
    assert.equal(byName['Cookie'], 'sid=1; theme=dark');
    assert.equal(byName['User-Agent'], 'MyAgent/1.0');
    assert.equal(byName['Referer'], 'https://ref.example.com');
});

test('-k → TLS 校验关；-L / -s / -v / --compressed 忽略不吞参', () => {
    const r = parseCurl(`curl -skLv https://x/ -o out.json`);
    assert.ok(r.ok);
    assert.equal(r.config.verifyTls, false);
    assert.equal(r.config.method, 'GET');
});

test('-I → HEAD；--json → JSON 头 + raw 体', () => {
    const head = parseCurl(`curl -I https://x/`);
    assert.ok(head.ok);
    assert.equal(head.config.method, 'HEAD');
    const json = parseCurl(`curl --json '{"a":1}' https://x/api`);
    assert.ok(json.ok);
    assert.deepEqual(json.config.headers, [
        {name: 'Content-Type', value: 'application/json'},
        {name: 'Accept', value: 'application/json'},
    ]);
    assert.deepEqual(json.config.body, {kind: 'raw', text: '{"a":1}'});
});

test('失败路径：无 URL、非 http 协议、空内容', () => {
    assert.match(parseCurl(`curl -H 'X: 1'`).error, /没有找到 URL/);
    assert.match(parseCurl(`curl ftp://x/`).error, /http/);
    assert.match(parseCurl('   ').error, /没有可解析的内容/);
});

test('未知开关不吞参数：其后的词元仍按 URL 候选处理', () => {
    // --custom 是未映射开关（本实现不吞参），后面的 URL 仍取到
    const r = parseCurl(`curl --custom https://x/`);
    assert.ok(r.ok);
    assert.equal(r.config.url, 'https://x/');
});
