// cron-next.test.ts：5 字段 cron 解析与下次执行（core/cron-next.js）。
// 语义与 internal/aischedule 的 aiParseCronSpec / aiCronMatchDate / aiCronNextAfter 互为镜像：
// `* , - /` 步进；周 0/7=周日；dom 与 dow 都受限取 OR；分钟粒度；366 天上限。
// 时间断言全部用本地时区构造（new Date(y, m, d, ...)），不依赖运行机时区。
import test from 'node:test';
import assert from 'node:assert/strict';
import {parseCronSpec, cronNextAfter, cronNextTimes} from '../../src/core/cron-next.ts';

// parseCronSpec 返回判别式联合（{ok:true,fields} | {ok:false,error}）；测试门 strictNullChecks:false
// 下不按 ok 收窄，直接取 .error 会报「属性不存在」。这里走一个取值器，接值处标 any：
// 解析成功时返回空串（断言自然失败），失败时原样给出 src 的文案——断言正则一律不动。
function specError(spec: string): string {
    // 桩：判别式联合在 strictNullChecks:false 下不收窄，接值处标 any 才能读 .error
    const parsed: any = parseCronSpec(spec);
    return parsed.ok ? '' : parsed.error;
}

test('解析：5 字段合法通过；字段数 / 步进 / 范围 / 数值 / 空字段报错（文案与 Go 侧同源）', () => {
    assert.ok(parseCronSpec('*/5 * * * *').ok);
    assert.ok(parseCronSpec('0 9 * * 1-5').ok);
    assert.ok(parseCronSpec('30 2 29 2 *').ok);
    assert.match(specError('* * * *'), /需要 5 个字段（分 时 日 月 周），实际 4 个/);
    assert.match(specError('a * * * *'), /第 1 个字段的数值无效/);
    assert.match(specError('*/0 * * * *'), /步进无效/);
    assert.match(specError('60 * * * *'), /超出范围 0-59/);
    assert.match(specError('* 24 * * *'), /超出范围 0-23/);
    assert.match(specError('* * 0 * *'), /超出范围 1-31/);
    assert.match(specError('* * * 13 *'), /超出范围 1-12/);
    assert.match(specError('5/ * * * *'), /步进无效/);
    assert.match(specError('  '), /需要 5 个字段/);
});

test('下次执行：分钟步进；严格晚于 after（after 恰好命中时不回给本分钟）', () => {
    const after = new Date(2024, 10, 29, 10, 32, 15); // 周五
    const next = cronNextAfter('*/5 * * * *', after);
    assert.deepEqual([next.getHours(), next.getMinutes()], [10, 35]);
    const exact = cronNextAfter('*/5 * * * *', new Date(2024, 10, 29, 10, 35, 0));
    assert.deepEqual([exact.getHours(), exact.getMinutes()], [10, 40]);
});

test('下次执行：范围与列表；跨日 / 跨月跳转', () => {
    const next = cronNextAfter('0 9 * * 1-5', new Date(2024, 10, 29, 10, 0, 0)); // 周五 10 点 → 下周一 9 点
    assert.deepEqual([next.getDay(), next.getHours(), next.getMinutes()], [1, 9, 0]);
    assert.deepEqual([next.getMonth(), next.getDate()], [11, 2]); // 2024-12-02 周一
    // 2 月 29 日（2028 闰年）：2027-12-31 之后下一次是 2028-02-29
    const leap = cronNextAfter('30 2 29 2 *', new Date(2027, 11, 31, 12, 0, 0));
    assert.deepEqual([leap.getFullYear(), leap.getMonth(), leap.getDate(), leap.getHours(), leap.getMinutes()], [2028, 1, 29, 2, 30]);
});

test('dom 与 dow 都受限取 OR（标准 cron 语义）：13 号或周五', () => {
    // 2024-11-29 是周五（dow 命中，dom 不命中）→ 当天命中
    const friday = cronNextAfter('0 0 13 * 5', new Date(2024, 10, 28, 12, 0, 0));
    assert.deepEqual([friday.getMonth(), friday.getDate()], [10, 29]);
    // 2024-12-01 之后：OR 语义下**每个周五**都命中，取最近的 2024-12-06（不是等 13 号）
    const both = cronNextAfter('0 0 13 * 5', new Date(2024, 11, 1, 12, 0, 0));
    assert.deepEqual([both.getMonth(), both.getDate(), both.getDay()], [11, 6, 5]);
    // 2024-12-14（周六）之后：dom=13 已过，下一个是周五 2024-12-20
    const nextFriday = cronNextAfter('0 0 13 * 5', new Date(2024, 11, 14, 0, 0, 0));
    assert.deepEqual([nextFriday.getMonth(), nextFriday.getDate(), nextFriday.getDay()], [11, 20, 5]);
});

test('周字段：7 与 0 都是周日；dow 单受限按周', () => {
    const next = cronNextAfter('30 12 * * 7', new Date(2024, 10, 29, 13, 0, 0)); // 11-29 周五 → 下个周日 12-01
    assert.deepEqual([next.getMonth(), next.getDate(), next.getDay()], [11, 1, 0]);
});

test('366 天上限：过窄表达式返回 null；cronNextTimes 返回递增序列', () => {
    assert.equal(cronNextAfter('0 0 30 2 *', new Date(2024, 0, 1)), null); // 2 月没有 30 号
    const times = cronNextTimes('*/10 * * * *', 3, new Date(2024, 10, 29, 8, 5, 0));
    assert.equal(times.length, 3);
    assert.deepEqual(times.map((t) => [t.getHours(), t.getMinutes()]), [[8, 10], [8, 20], [8, 30]]);
    assert.ok(times.every((t, i) => i === 0 || t > times[i - 1]));
    const bad = cronNextTimes('60 * * * *', 3, new Date(2024, 10, 29));
    assert.deepEqual(bad, []);
});

// ── 跳日优化回归（子代理审查 P0 实测路径：内层扫到次日 00:00 后不得再跳一天）────

test('跳日回归：`0 0 * * *` 从周五 10:30 → 周六 00:00（不再隔天跳）', () => {
    const next = cronNextAfter('0 0 * * *', new Date(2024, 10, 29, 10, 30, 0)); // 2024-11-29 周五
    assert.deepEqual([next.getMonth(), next.getDate(), next.getHours(), next.getMinutes()], [10, 30, 0, 0]);
});

test('跳日回归：`30 2 * * *` 从当天 10:00 → 次日 02:30', () => {
    const next = cronNextAfter('30 2 * * *', new Date(2024, 10, 29, 10, 0, 0));
    assert.deepEqual([next.getDate(), next.getHours(), next.getMinutes()], [30, 2, 30]);
});

test('跳日回归：`0 9 * * 1-5` 从周一 10:00 → 周二 09:00', () => {
    const next = cronNextAfter('0 9 * * 1-5', new Date(2024, 10, 25, 10, 0, 0)); // 2024-11-25 周一
    assert.deepEqual([next.getDay(), next.getHours(), next.getMinutes()], [2, 9, 0]);
});

test('cronNextTimes 连续性：`0 0 * * *` 三次结果是相邻三天（审查实测曾隔天跳）', () => {
    const times = cronNextTimes('0 0 * * *', 3, new Date(2024, 10, 29, 10, 30, 0));
    assert.equal(times.length, 3);
    assert.deepEqual(times.map((t) => t.getDate()), [30, 1, 2]); // 11-30 → 12-01 → 12-02
});

test('范围段严格口径对齐 Go：\'-5\' / \'1-\' / \'1-2-3\' 都报「范围无效」', () => {
    assert.match(specError('-5 * * * *'), /范围无效/);
    assert.match(specError('1- * * * *'), /范围无效/);
    assert.match(specError('* * 1-2-3 * *'), /范围无效/);
});
