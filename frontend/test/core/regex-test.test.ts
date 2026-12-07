// regex-test.test.ts：core/regex-test.js 纯函数测试（node:test，无 DOM、无 Worker）。
// Worker 消息壳（devtools/regex-worker.js）的行为用同一 runRegexJob 口径锁定；
// 超时 terminate 是 UI 层编排，属手工验收项（灾难性回溯用例在 node 里会真卡死，不入单测）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    REGEX_FLAGS,
    DEFAULT_MATCH_LIMIT,
    normalizeRegexFlags,
    compileRegex,
    collectMatches,
    runRegexJob,
} from '../../src/devtools/regex-test.ts';
import {handleRegexJob} from '../../src/devtools/regex-worker.ts';

// ── flags ────────────────────────────────────────────────────────────────

test('normalizeRegexFlags：去重保序、未知标志报错', () => {
    assert.deepEqual(normalizeRegexFlags('gm'), {ok: true, flags: 'gm'});
    assert.deepEqual(normalizeRegexFlags('ggim'), {ok: true, flags: 'gim'});
    assert.equal(normalizeRegexFlags('gx').ok, false);
    // 判别式联合在测试门（strictNullChecks:false）下不收窄，读 error 字段按 any 接
    const badFlags: any = normalizeRegexFlags('gx');
    assert.match(badFlags.error, /不支持的标志/);
    assert.equal(normalizeRegexFlags('').ok, true);
    assert.equal(normalizeRegexFlags(undefined).ok, true);
});

test('REGEX_FLAGS：路线图 §4.2 的六开关，缺一个都不行', () => {
    assert.deepEqual(REGEX_FLAGS.map((f) => f.flag), ['g', 'i', 'm', 's', 'u', 'y']);
});

// ── 编译 ────────────────────────────────────────────────────────────────

test('compileRegex：非法 pattern 返回可读错误不 throw；空正则拦截', () => {
    const bad = compileRegex('([a', '');
    assert.equal(bad.ok, false);
    assert.ok(bad.error && bad.error.length > 0);
    assert.equal(compileRegex('', 'g').ok, false);
    assert.equal(compileRegex('abc', '').ok, true);
    const u = compileRegex('\\p{Script=Han}+', 'u');
    assert.equal(u.ok, true); // u flag 支持 \p{...}（非 u 下 V8 按 Annex B 当字面量放行，不据此判错）
    assert.equal(compileRegex('*', '').ok, false); // Nothing to repeat：两种模式都非法
});

// ── 收集 ────────────────────────────────────────────────────────────────

test('collectMatches：全局逐个、非全局只取第一个、粘性只锚起点', () => {
    assert.deepEqual(collectMatches(new RegExp('\\d+', 'g'), 'a1b22c333').matches.map((m) => m.text),
        ['1', '22', '333']);
    assert.equal(collectMatches(new RegExp('\\d+'), 'a1b22c333').matches.length, 1);
    assert.equal(collectMatches(new RegExp('\\d+', 'g'), 'a1b22c333').truncated, false);
    const anchored = collectMatches(new RegExp('ab', 'y'), 'abcab');
    assert.equal(anchored.matches.length, 1);
    assert.equal(anchored.matches[0].index, 0);
    const miss = collectMatches(new RegExp('\\d+', 'y'), 'a1b22');
    assert.equal(miss.matches.length, 0); // 粘性锚在 0，'a' 非数字即失败（不像 g 会继续往后找）
});

test('collectMatches：零宽命中不死循环', () => {
    // /a*/g 在 "bbb" 上会产生 4 个零宽命中——旧的 lastIndex 不推进会永久挂起
    const {matches} = collectMatches(new RegExp('a*', 'g'), 'bbb');
    assert.equal(matches.length, 4);
    assert.ok(matches.every((m) => m.text === ''));
});

test('collectMatches：limit 截断并标注 truncated', () => {
    const {matches, truncated} = collectMatches(new RegExp('a', 'g'), 'aaaaaa', 2);
    assert.equal(matches.length, 2);
    assert.equal(truncated, true);
    assert.equal(collectMatches(new RegExp('a', 'g'), 'aa', 2).truncated, false);
    assert.equal(DEFAULT_MATCH_LIMIT, 500);
});

test('collectMatches：捕获组缺失输出空值 + present=false，不伪造', () => {
    const {matches} = collectMatches(new RegExp('(a)(z)?', 'g'), 'axa');
    assert.equal(matches.length, 2);
    assert.deepEqual(matches[0].groups, [{value: 'a', present: true}, {value: '', present: false}]);
    assert.deepEqual(matches[1].groups, [{value: 'a', present: true}, {value: '', present: false}]);
});

test('collectMatches：命名捕获组归一化；缺失值为空串', () => {
    const {matches} = collectMatches(new RegExp('(?<year>\\d{4})-(?<month>\\d{2})?', 'g'), '2024-11x');
    assert.equal(matches.length, 1);
    assert.deepEqual(matches[0].named, {year: '2024', month: '11'});
    const noNamed = collectMatches(new RegExp('(a)', 'g'), 'a').matches;
    assert.equal(noNamed[0].named, null);
});

test('collectMatches：u flag 下 emoji 按码点命中；m/s flag 生效', () => {
    const emoji = collectMatches(new RegExp('.', 'gu'), '🙂x');
    assert.equal(emoji.matches[0].text, '🙂');
    assert.equal(emoji.matches[0].index, 0);
    const multi = collectMatches(new RegExp('^b$', 'gm'), 'a\nb\nc');
    assert.equal(multi.matches[0].text, 'b');
    assert.equal(multi.matches[0].index, 2);
    const dotAll = collectMatches(new RegExp('a.b', 'gs'), 'a\nb');
    assert.equal(dotAll.matches[0].text, 'a\nb');
});

// ── 作业（Worker 消息口径）───────────────────────────────────────────────

test('runRegexJob：id 透传、命中 + 替换预览一次返回；$& / $1 与原生一致', () => {
    const msg = {id: 7, pattern: '(\\w+)@(\\w+)', flags: 'g', text: 'a@b c@d', replacement: '[$&|$1@$2]'};
    const out = runRegexJob(msg);
    assert.equal(out.id, 7);
    assert.equal(out.ok, true);
    assert.equal(out.count, 2);
    // 原生 String.replace 做对照（语义同源的证据，不是复制实现）
    assert.equal(out.replacementText, 'a@b c@d'.replace(new RegExp('(\\w+)@(\\w+)', 'g'), '[$&|$1@$2]'));
    assert.equal(out.replacementText, '[a@b|a@b] [c@d|c@d]');
});

test('runRegexJob：非全局替换只换第一处（原生口径）', () => {
    // runRegexJob 返回 ok 判别式联合，未先断言 ok 时读字段要按 any 接
    const out: any = runRegexJob({pattern: 'a', flags: '', text: 'aaa', replacement: 'x'});
    assert.equal(out.replacementText, 'xaa');
});

test('runRegexJob：非法正则 / 空 flags 字符报错不 throw；replacement 为 null 不做替换', () => {
    const bad: any = runRegexJob({id: 3, pattern: '(', flags: 'g', text: 'x'});
    assert.deepEqual(bad, {id: 3, ok: false, error: bad.error});
    assert.match(bad.error, /./);
    const noReplace: any = runRegexJob({pattern: 'a', flags: 'g', text: 'aa', replacement: null});
    assert.equal(noReplace.replacementText, null);
});

test('runRegexJob：limit 钳制到 1..5000', () => {
    // runRegexJob 返回 ok 判别式联合，未先断言 ok 时读 count/truncated 要按 any 接
    const out: any = runRegexJob({pattern: 'a', flags: 'g', text: 'aaaa', limit: 99999});
    assert.equal(out.count, 4); // 上限 5000 但命中共 4
    const one: any = runRegexJob({pattern: 'a', flags: 'g', text: 'aaaa', limit: 0});
    assert.equal(one.count, 1);
    assert.equal(one.truncated, true);
});

test('Worker 消息壳 handleRegexJob 与 runRegexJob 同一口径', () => {
    const msg = {id: 9, pattern: '\\d+', flags: 'g', text: 'a1b2'};
    assert.deepEqual(handleRegexJob(msg), runRegexJob(msg));
});

test('审查回归：仅 sticky（y 无 g）时替换预览从起点开始，不被 collectMatches 的 lastIndex 污染', () => {
    // collectMatches 推进了 lastIndex；String.replace 对仅 sticky 不重置——复用会错位成 'ab'
    // 原生语义：仅 sticky 替换锚点处一处 → 'ba'；污染版（复用推进过 lastIndex 的正则）错位成 'ab'
    const out: any = runRegexJob({pattern: 'a', flags: 'y', text: 'aa', replacement: 'b'});
    assert.equal(out.replacementText, 'ba');
    assert.equal('aa'.replace(new RegExp('a', 'y'), 'b'), 'ba'); // 原生对照
    const stickyGlobal: any = runRegexJob({pattern: 'a', flags: 'gy', text: 'aa', replacement: 'b'});
    assert.equal(stickyGlobal.replacementText, 'bb');
});
