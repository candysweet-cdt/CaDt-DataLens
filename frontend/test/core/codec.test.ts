// codec.test.ts：core/codec.js 纯函数测试（node:test，无 DOM）。
// 时间相关断言只依赖 UTC / 固定构造（new Date(Date.UTC(...))），不依赖运行机时区。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    timestampLinesToFormats,
    dateTimeLinesToEpoch,
    base64EncodeUtf8,
    base64DecodeUtf8,
    urlEncode,
    urlDecode,
    textToHex,
    hexToText,
    unicodeEscape,
    unicodeUnescape,
    decodeJwt,
} from '../../src/devtools/codec.ts';
import {formatIso8601} from '../../src/core/humanize.ts';

// ── 时间戳：行批量 ───────────────────────────────────────────────────────

test('timestampLinesToFormats：10/13/16 位自动判位，ISO 输出确定性', () => {
    const ms = Date.UTC(2024, 10, 29, 0, 20, 0); // 1732839600000
    const text = ['1732839600', '1732839600000', `${1732839600000}000`].join('\n'); // 秒 / 毫秒 / 微秒
    const results = timestampLinesToFormats(text, 'iso');
    assert.equal(results.length, 3);
    for (const r of results) {
        assert.ok(r.ok, `行 ${r.index} 应成功: ${r.value}`);
        assert.equal(r.value, formatIso8601(ms));
    }
});

test('timestampLinesToFormats：失败行不中断、行号对齐、空行跳过', () => {
    const results = timestampLinesToFormats('not-a-number\n\n1732839600', 'iso');
    assert.equal(results.length, 3);
    assert.equal(results[0].ok, false);
    assert.match(results[0].value, /无法识别/);
    assert.equal(results[1].ok, true);
    assert.equal(results[1].value, ''); // 空行 → 空输出保持对齐
    assert.equal(results[2].ok, true);
});

test('timestampLinesToFormats：负值与 0（位数在档位 / epoch 0 特例）、越界拒绝', () => {
    assert.equal(timestampLinesToFormats('-1732839600', 'iso')[0].ok, true);  // 负值同样按 10 位档
    assert.equal(timestampLinesToFormats('-86400', 'iso')[0].ok, false);      // 5 位不在档位
    assert.equal(timestampLinesToFormats('0', 'iso')[0].ok, true);            // epoch 0 特例
    assert.equal(timestampLinesToFormats('1732839600.5', 'iso')[0].ok, false);
    assert.equal(timestampLinesToFormats('1,732,839,600', 'iso')[0].ok, false);
    assert.equal(timestampLinesToFormats('12345', 'iso')[0].ok, false); // 5 位不在档位
});

test('timestampLinesToFormats：各格式分支可用（local/relative 走 humanize 不炸）', () => {
    for (const fmt of ['local', 'iso', 'rfc2822', 'relative']) {
        // 循环变量被推断成 string，内核参数是四档联合 → 单点放宽
        const r = timestampLinesToFormats('1732839600', fmt as any)[0];
        assert.ok(r.ok && r.value.length > 0, `格式 ${fmt} 应有输出`);
    }
});

test('dateTimeLinesToEpoch：ISO（带 Z）确定性；本地串按本机时区（只验形状）', () => {
    const iso = dateTimeLinesToEpoch('2024-11-29T00:20:00Z', 's')[0];
    assert.ok(iso.ok);
    assert.equal(iso.value, '1732839600');
    const ms = dateTimeLinesToEpoch('2024-11-29T00:20:00.000Z', 'ms')[0];
    assert.equal(ms.value, '1732839600000');
    const local = dateTimeLinesToEpoch('2024-11-29 08:20:00', 'ms')[0];
    assert.ok(local.ok);
    assert.match(local.value, /^\d{13}$/);
    assert.equal(dateTimeLinesToEpoch('垃圾数据', 's')[0].ok, false);
});

// ── base64 ──────────────────────────────────────────────────────────────

test('base64：中文往返、标准样例、base64url 容错', () => {
    assert.equal(base64EncodeUtf8('hello'), 'aGVsbG8=');
    assert.equal(base64DecodeUtf8('aGVsbG8='), 'hello');
    const cn = '中文测试数据 🎉';
    const round = base64DecodeUtf8(base64EncodeUtf8(cn));
    assert.equal(round, cn);
    // URL 安全字符与缺省 padding
    const urlSafe = base64EncodeUtf8('???>?').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    assert.equal(base64DecodeUtf8(urlSafe), '???>?');
    assert.equal(base64DecodeUtf8('aGVs bG8='), null); // 内部空白不容忍（只 trim 首尾）
});

test('base64：非法输入返回 null（不 throw）', () => {
    assert.equal(base64DecodeUtf8('not*valid!'), null);
    assert.equal(base64DecodeUtf8('A'), null); // 长度 %4 === 1
    assert.equal(base64DecodeUtf8(''), '');    // 空串合法 → 空文本
});

test('base64：大文本分块往返（64KB+，覆盖 String.fromCharCode 分块路径）', () => {
    const big = '汉字混合ABC123'.repeat(6000); // ~90KB
    const encoded = base64EncodeUtf8(big);
    assert.ok(encoded && encoded.length > 100000);
    assert.equal(base64DecodeUtf8(encoded), big);
});

// ── URL / Hex ───────────────────────────────────────────────────────────

test('url：编码解码往返、中文、非法序列拒绝', () => {
    assert.equal(urlEncode('a b&c=中文'), 'a%20b%26c%3D%E4%B8%AD%E6%96%87');
    assert.equal(urlDecode('a%20b%26c%3D%E4%B8%AD%E6%96%87'), 'a b&c=中文');
    assert.equal(urlDecode('100%'), null);       // 孤立 %
    assert.equal(urlDecode('%E4%B8'), null);     // 截断的 UTF-8 序列
    assert.equal(urlDecode('abc'), 'abc');
    assert.equal(urlEncode(''), '');
});

test('hex：往返、容错空白、奇数长度拒绝', () => {
    assert.equal(textToHex('AB', true), '41 42');
    assert.equal(hexToText('41 42'), 'AB');
    assert.equal(hexToText('4142'), 'AB');
    assert.equal(hexToText('41 4'), null);   // 奇数长度
    assert.equal(hexToText('zz'), null);     // 非法字符
    const cn = '中文 hex 往返';
    assert.equal(hexToText(textToHex(cn)), cn);
});

// ── Unicode escape ──────────────────────────────────────────────────────

test('unicode：转义还原往返、代理对、\\u{...} 读法', () => {
    assert.equal(unicodeEscape('A中'), 'A\\u4e2d');
    assert.equal(unicodeUnescape('A\\u4e2d'), 'A中');
    // 增补平面 🎉 = \ud83c\udf89 代理对
    assert.equal(unicodeEscape('🎉'), '\\ud83c\\udf89');
    assert.equal(unicodeUnescape('\\ud83c\\udf89'), '🎉');
    assert.equal(unicodeUnescape('\\u{1f389}'), '🎉');
    assert.equal(unicodeUnescape('\\u{110000}'), null); // 超出 Unicode 范围
    assert.equal(unicodeUnescape('\\u12'), null);       // 残缺
    assert.equal(unicodeUnescape('无转义'), null);      // 无 \u 直接返回 null
    assert.equal(unicodeEscape('ascii kept', true), '\\u0061\\u0073\\u0063\\u0069\\u0069\\u0020\\u006b\\u0065\\u0070\\u0074');
});

// ── JWT ────────────────────────────────────────────────────────────────

test('decodeJwt：两段 / 三段解析，签名存在性标记，坏输入报错', () => {
    const header = base64EncodeUtf8(JSON.stringify({alg: 'HS256', typ: 'JWT'})).replace(/=+$/, '');
    const payload = base64EncodeUtf8(JSON.stringify({sub: 'u1', exp: 1732839600})).replace(/=+$/, '');
    const withSig = decodeJwt(`${header}.${payload}.c2ln`);
    assert.ok(withSig.ok);
    assert.equal(withSig.header.alg, 'HS256');
    assert.equal(withSig.payload.sub, 'u1');
    assert.equal(withSig.signaturePresent, true);
    const noSig = decodeJwt(`${header}.${payload}`);
    assert.ok(noSig.ok);
    assert.equal(noSig.signaturePresent, false);
    assert.equal(decodeJwt('only.one.part.extra').ok, false);
    assert.equal(decodeJwt('!!!.###').ok, false);
    assert.equal(decodeJwt('').ok, false);
});
