// humanize.test.ts：core/humanize.js 的纯逻辑测试（node:test，无 DOM）。
// 覆盖 formatBytes（默认/紧凑两种口径）、formatCount（千分位）、formatFullTime、relativeTime（各时间档与边界）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {formatBytes, formatCount, formatFullTime, relativeTime, formatIso8601, formatRfc2822, parseTimestamp, parseDateTimeString} from '../../src/core/humanize.ts';

test('formatBytes 默认口径：B/KB/MB/GB/TB，≥100 取整、其余 1 位', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(512), '512 B');
    assert.equal(formatBytes(1024), '1.0 KB');
    assert.equal(formatBytes(2200 * 1024), '2.1 MB');
    assert.equal(formatBytes(1128 * 1024 * 1024), '1.1 GB');
    assert.equal(formatBytes(4 * 1024 * 1024 * 1024 * 1024), '4.0 TB');
    // 非数字入参是被测点（旧实现只防御一层）→ 放宽形参
    assert.equal(formatBytes('bad' as any), '0 B');
    assert.equal(formatBytes(-5), '0 B');
});

test('formatBytes 紧凑口径：无空格、去尾零', () => {
    assert.equal(formatBytes(0, {compact: true}), '0B');
    assert.equal(formatBytes(512, {compact: true}), '512B');
    assert.equal(formatBytes(1024, {compact: true}), '1KB');
    assert.equal(formatBytes(12.3 * 1024, {compact: true}), '12.3KB');
    assert.equal(formatBytes(5 * 1024 * 1024, {compact: true}), '5MB');
});

test('formatCount：千分位，非法/负数按 0、小数向零截断', () => {
    const cases = [
        [0, '0'],
        [1, '1'],
        [999, '999'],
        [1000, '1,000'],
        [1234, '1,234'],
        [12345, '12,345'],
        [1234567, '1,234,567'],
        ['1234', '1,234'],
        [-5, '0'],
        ['bad', '0'],
        [12.9, '12'],
        [Infinity, '0'],
        [-Infinity, '0'],
        [NaN, '0'],
        [null, '0'],
        ['', '0'],
        [1e21, '0'], // 科学计数法统一按 0，不让千分位正则产出乱码
    ];
    for (const [input, expected] of cases) {
        assert.equal(formatCount(input), expected, `formatCount(${JSON.stringify(input)})`);
    }
});

test('formatFullTime：YYYY-MM-DD HH:mm:ss，非法 Date 回退「—」', () => {
    assert.equal(formatFullTime(new Date(2020, 0, 2, 3, 4, 5)), '2020-01-02 03:04:05');
    assert.equal(formatFullTime(new Date('nope')), '—');
});

test('relativeTime：刚刚 / 分钟 / 小时 / 天 / 回退完整时间', () => {
    const now = Date.now();
    assert.equal(relativeTime(now - 30_000), '刚刚');
    assert.equal(relativeTime(now - 5 * 60_000), '5 分钟前');
    assert.equal(relativeTime(now - 2 * 3_600_000), '2 小时前');
    assert.equal(relativeTime(now - 3 * 86_400_000), '3 天前');
    // 超过 7 天回退完整时间（不再出现「400 天前」）
    assert.match(relativeTime(now - 30 * 86_400_000), /^\d{4}-\d{2}-\d{2} /);
    // 未来时间也回退完整时间，而不是「刚刚」
    assert.match(relativeTime(now + 3_600_000), /^\d{4}-\d{2}-\d{2} /);
    assert.equal(relativeTime(0), '—');
});

// ── 工具箱时间戳引擎（formatIso8601 / formatRfc2822 / parseTimestamp / parseDateTimeString）────
// 时间解析与多格式输出的唯一实现在 humanize.js（codec.js 只做行编排），这里锁口径。

test('formatIso8601 / formatRfc2822：确定性 UTC 输出，非法回「—」', () => {
    const ts = Date.UTC(2024, 10, 29, 0, 20, 0);
    assert.equal(formatIso8601(ts), '2024-11-29T00:20:00.000Z');
    assert.equal(formatRfc2822(ts), 'Fri, 29 Nov 2024 00:20:00 GMT');
    assert.equal(formatIso8601(new Date('nope')), '—');
    assert.equal(formatRfc2822(new Date('nope')), '—');
});

test('parseTimestamp：10/13/16 位自动判位，负值按档位、epoch 0 特例，其余拒绝', () => {
    assert.equal(parseTimestamp('1732839600'), Date.UTC(2024, 10, 29, 0, 20, 0));
    assert.equal(parseTimestamp('1732839600000'), Date.UTC(2024, 10, 29, 0, 20, 0));
    assert.equal(parseTimestamp('1732839600000000'), Date.UTC(2024, 10, 29, 0, 20, 0));
    assert.equal(parseTimestamp('-1732839600'), -Date.UTC(2024, 10, 29, 0, 20, 0));
    assert.equal(parseTimestamp('-86400'), null);        // 5 位不在档位
    assert.equal(parseTimestamp('0'), 0);                // epoch 0 特例
    assert.equal(parseTimestamp('12345'), null);          // 档位外
    assert.equal(parseTimestamp('1732839600.5'), null);   // 小数
    assert.equal(parseTimestamp('1,732'), null);          // 分隔符
    assert.equal(parseTimestamp(''), null);
    assert.equal(parseTimestamp(null), null);
});

test('parseDateTimeString：ISO 走自带时区；本地串按本地时区手动拆字段', () => {
    const iso = parseDateTimeString('2024-11-29T00:20:00Z');
    assert.ok(iso && iso.getTime() === Date.UTC(2024, 10, 29, 0, 20, 0));
    const local = parseDateTimeString('2024-11-29 08:20:05');
    assert.ok(local);
    // 本地串拆字段：年月日时分秒按本地时区组装（跨时区稳定断言字段而非绝对值）
    assert.deepEqual(
        [local.getFullYear(), local.getMonth(), local.getDate(), local.getHours(), local.getMinutes(), local.getSeconds()],
        [2024, 10, 29, 8, 20, 5],
    );
    const noSec = parseDateTimeString('2024-11-29 08:20');
    assert.ok(noSec && noSec.getHours() === 8 && noSec.getMinutes() === 20);
    assert.equal(parseDateTimeString('2024-13-01 00:00:00'), null); // 非法月份（Date 溢出会被显式拒绝吗？）
    assert.equal(parseDateTimeString('垃圾'), null);
    assert.equal(parseDateTimeString(''), null);
});
