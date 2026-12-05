// http-request.test.ts：接口调试页请求配置纯函数层（devtools/http/http-request.js）。
// URL↔Query 双向同步、Auth 翻译、敏感头判定、normalizeRequestConfig 归一化与校验。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    HTTP_METHODS,
    normalizeMethod,
    splitUrlQuery,
    joinUrlQuery,
    deriveAuth,
    isSensitiveHeader,
    normalizeRequestConfig,
    responseMediaType,
    TIMEOUT_DEFAULT_MS,
    TIMEOUT_MIN_MS,
    TIMEOUT_MAX_MS,
} from '../../src/devtools/http/http-request.ts';

// normalizeRequestConfig 返回判别式联合（{ok:true,config} | {ok:false,error}）；测试门
// strictNullChecks:false 下不按 ok 收窄，直接取 .error / .config 会报「属性不存在」。
// 这里用一个返回 any 的取值器（行为与直接调用完全一致），断言正则与预期值一律不动。
const norm = (raw: any): any => normalizeRequestConfig(raw);

test('normalizeMethod：大写归一、空值回 GET、自定义 token 放行', () => {
    assert.equal(normalizeMethod('get'), 'GET');
    assert.equal(normalizeMethod('  post '), 'POST');
    assert.equal(normalizeMethod(''), 'GET');
    assert.equal(normalizeMethod(null), 'GET');
    assert.equal(normalizeMethod('PROPFIND'), 'PROPFIND');
});

test('splitUrlQuery / joinUrlQuery：往返稳定、编码安全、空参数', () => {
    const url = 'https://api.example.com/path';
    assert.deepEqual(splitUrlQuery(url), {base: url, params: []});
    const withQuery = 'https://api.example.com/path?a=1&b=%E4%B8%AD';
    const parsed = splitUrlQuery(withQuery);
    assert.equal(parsed.base, 'https://api.example.com/path');
    assert.deepEqual(parsed.params, [{name: 'a', value: '1'}, {name: 'b', value: '中'}]);
    // 往返：解码后再编码回同一 URL
    assert.equal(joinUrlQuery(parsed.base, parsed.params), withQuery);
    // 空名参数跳过；值含 & = 不破坏结构
    assert.equal(joinUrlQuery('https://x/', [{name: '', value: 'drop'}, {name: 'k', value: 'v&w'}]), 'https://x/?k=v%26w');
    // fragment 不进查询串
    assert.deepEqual(splitUrlQuery('https://x/p?after#frag').params, [{name: 'after', value: ''}]);
});

test('deriveAuth：Bearer / Basic（UTF-8 安全）/ API Key 的 header 与 query 两落点', () => {
    assert.deepEqual(deriveAuth(null), {headers: [], query: []});
    assert.deepEqual(deriveAuth({kind: 'none'}), {headers: [], query: []});
    assert.deepEqual(
        deriveAuth({kind: 'bearer', token: 'tk'}),
        {headers: [{name: 'Authorization', value: 'Bearer tk'}], query: []},
    );
    const basic = deriveAuth({kind: 'basic', username: 'user', password: 'pass'});
    assert.equal(basic.headers[0].name, 'Authorization');
    assert.match(basic.headers[0].value, /^Basic [A-Za-z0-9+/=]+$/);
    // 'u:p' 的标准 base64 是 dTpw
    assert.deepEqual(deriveAuth({kind: 'basic', username: 'u', password: 'p'}).headers, [{name: 'Authorization', value: 'Basic dTpw'}]);
    assert.deepEqual(
        deriveAuth({kind: 'apikey', key: 'X-Key', value: 'v', position: 'header'}),
        {headers: [{name: 'X-Key', value: 'v'}], query: []},
    );
    assert.deepEqual(
        deriveAuth({kind: 'apikey', key: 'apiKey', value: 'v', position: 'query'}),
        {headers: [], query: [{name: 'apiKey', value: 'v'}]},
    );
});

test('isSensitiveHeader：硬编码清单 + 启发式（测试逐条锁定）', () => {
    const yes = ['Authorization', 'authorization', 'COOKIE', 'Proxy-Authorization', 'X-Api-Key',
        'X-Token', 'x-secret-value', 'db-password', 'apikey', 'X-Auth-Token', 'access_token'];
    for (const name of yes) assert.ok(isSensitiveHeader(name), `${name} 应判敏感`);
    const no = ['Content-Type', 'Accept', 'X-Custom', 'cache-control', ''];
    for (const name of no) assert.ok(!isSensitiveHeader(name), `${name} 不应判敏感`);
});

test('normalizeRequestConfig：URL 校验、Auth 折叠、timeout 钳制、默认值', () => {
    const ok = normalizeRequestConfig({
        method: 'post',
        url: 'https://api.example.com/list?page=2',
        headers: [{name: 'Accept', value: 'application/json'}, {name: '', value: '丢弃'}],
        auth: {kind: 'bearer', token: 'tk'},
        body: {kind: 'raw', text: '{"a":1}'},
        timeoutMs: 5, // 低于下限 → 钳到最小值（1 秒）
        followRedirects: false,
        verifyTls: false,
    });
    assert.ok(ok.ok);
    assert.equal(ok.config.method, 'POST');
    assert.equal(ok.config.url, 'https://api.example.com/list?page=2');
    assert.deepEqual(ok.config.headers, [
        {name: 'Accept', value: 'application/json'},
        {name: 'Authorization', value: 'Bearer tk'},
    ]);
    assert.deepEqual(ok.config.body, {kind: 'raw', text: '{"a":1}'});
    assert.equal(ok.config.timeoutMs, TIMEOUT_MIN_MS);
    assert.equal(ok.config.followRedirects, false);
    assert.equal(ok.config.verifyTls, false);
    assert.match(ok.config.id, /^http-/);
});

test('normalizeRequestConfig：失败路径（空 URL / 非 http / 超时钳上限）', () => {
    assert.equal(normalizeRequestConfig({url: ''}).ok, false);
    assert.equal(normalizeRequestConfig({url: 'ftp://x/'}).ok, false);
    assert.match(norm({url: 'example.com'}).error, /http/);
    const clamped = norm({url: 'https://x/', timeoutMs: 99999999});
    assert.equal(clamped.config.timeoutMs, TIMEOUT_MAX_MS);
});

test('normalizeRequestConfig：body 各类型归一化（空名过滤 / 二进制路径）', () => {
    const parts = norm({
        url: 'https://x/',
        body: {kind: 'formdata', parts: [{name: ' a ', value: 'v'}, {name: '', value: 'x'}, {name: 'f', filePath: 'C:/a.txt'}]},
    }).config.body;
    assert.deepEqual(parts.parts, [
        {name: 'a', value: 'v', filePath: undefined},
        {name: 'f', value: undefined, filePath: 'C:/a.txt'},
    ]);
    const unknown = norm({url: 'https://x/', body: {kind: 'weird'}});
    assert.deepEqual(unknown.config.body, {kind: 'none'});
});

test('responseMediaType：从响应头取 Content-Type 的 mediaType（大小写不敏感）', () => {
    assert.equal(responseMediaType({headers: [{name: 'content-type', value: 'Application/JSON; charset=utf-8'}]}), 'application/json');
    assert.equal(responseMediaType({headers: []}), '');
    assert.equal(responseMediaType(null), '');
});

test('HTTP_METHODS 清单与实现一致（下拉顺序锁定）', () => {
    assert.deepEqual(HTTP_METHODS, ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']);
});

// ── 环境变量占位（v2 ②）──────────────────────────────────────────────────
import {applyEnvironmentVars, applyEnvironmentToConfig} from '../../src/devtools/http/http-request.ts';

test('applyEnvironmentVars：{{key}} 替换、缺失保留字面量并去重回报、非字符串安全', () => {
    const vars = [{key: 'baseUrl', value: 'https://api.example.com'}, {key: 'empty', value: ''}];
    assert.equal(
        applyEnvironmentVars('{{baseUrl}}/users/{{page}}', vars).text,
        'https://api.example.com/users/{{page}}',
    );
    const r = applyEnvironmentVars('{{baseUrl}}/{{baseUrl}}/{{missing}}', vars);
    assert.equal(r.text, 'https://api.example.com/https://api.example.com/{{missing}}');
    assert.deepEqual(r.missing, ['missing']);
    // 空值变量是「存在」，替换为空串
    assert.equal(applyEnvironmentVars('X{{empty}}Y', vars).text, 'XY');
    assert.equal(applyEnvironmentVars('无占位', vars).text, '无占位');
    assert.deepEqual(applyEnvironmentVars(null, vars).missing, []);
});

test('applyEnvironmentToConfig：URL / 头值 / Auth 字段 / body 文本与字段值全路径替换', () => {
    const raw = {
        url: '{{baseUrl}}/login',
        headers: [{name: 'Authorization', value: 'Bearer {{token}}'}],
        auth: {kind: 'basic', username: '{{user}}', password: '{{pass}}'},
        body: {kind: 'raw', text: '{"apiKey":"{{apiKey}}"}'},
    };
    const vars = [{key: 'baseUrl', value: 'https://api.example.com'}, {key: 'token', value: 'tk1'},
        {key: 'user', value: 'u1'}, {key: 'pass', value: 'p1'}, {key: 'apiKey', value: 'k1'}];
    // applyEnvironmentToConfig 的返回里 config 声明为 object（刻意不收窄），
    // 用例要逐字段比对替换结果，故用 any 承接；断言值一律不动。
    const r: any = applyEnvironmentToConfig(raw, vars);
    assert.deepEqual(r.missing, []);
    assert.equal(r.config.url, 'https://api.example.com/login');
    assert.equal(r.config.headers[0].value, 'Bearer tk1');
    assert.equal(r.config.auth.username, 'u1');
    assert.equal(r.config.auth.password, 'p1');
    assert.equal(r.config.body.text, '{"apiKey":"k1"}');
    // 原对象不被修改
    assert.equal(raw.url, '{{baseUrl}}/login');
});

test('applyEnvironmentToConfig：urlencoded / formdata 字段值替换 + 缺失汇总去重', () => {
    const raw = {
        url: 'https://x/',
        body: {kind: 'formdata', parts: [{name: 'a', value: '{{v1}}'}, {name: 'b', value: '{{v2}}'}]},
    };
    // 同前：config 声明为 object，用例要读 body.parts，故用 any 承接
    const r: any = applyEnvironmentToConfig(raw, [{key: 'v1', value: 'A'}]);
    assert.deepEqual(r.config.body.parts, [{name: 'a', value: 'A'}, {name: 'b', value: '{{v2}}'}]);
    assert.deepEqual(r.missing, ['v2']);
});
