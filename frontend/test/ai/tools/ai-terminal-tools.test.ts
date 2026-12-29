// ai-terminal-tools 测试：终端输出的 ANSI 清洗、read 整形与 list 合并（纯函数，无 DOM）。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    formatCommandDuration,
    formatTerminalList,
    formatTerminalRead,
    formatWaitDuration,
    friendlyRetryReason,
    normalizeTermText,
    stripAnsi,
    tailText,
    terminalSendLabel,
} from '../../../src/ai/tools/ai-terminal-tools.ts';

test('stripAnsi：颜色、光标移动、OSC 标题都去掉', () => {
    assert.equal(stripAnsi('\u001b[31mred\u001b[0m plain'), 'red plain');
    assert.equal(stripAnsi('\u001b]0;title\u0007PS C:\\>'), 'PS C:\\>');
    assert.equal(stripAnsi('a\u001b[2Kb'), 'ab');
    assert.equal(stripAnsi(null), '');
});

test('normalizeTermText：CRLF 归一、\\r 重绘取最后形态、去尾部空行', () => {
    assert.equal(normalizeTermText('a\r\nb\r\n'), 'a\nb');
    // 进度条：多次 \r 重绘同一行，只保留最后一次
    assert.equal(normalizeTermText('10%\r50%\r100%\n'), '100%');
    // ANSI 与重绘组合
    assert.equal(normalizeTermText('\u001b[32mok\u001b[0m\r\n\u001b[2Kdone\r'), 'ok\ndone');
});

test('formatTerminalRead：运行中 / 已退出 / 截断 / 空输出', () => {
    // 桩：formatTerminalRead 的 tailLines 形参必填，这里补 undefined（内部 Number(undefined) 即不按行取）
    const running = formatTerminalRead('term-1', {text: 'hello\r\n', exited: false}, 4000, undefined);
    assert.match(running, /终端 term-1（运行中）/);
    assert.match(running, /hello/);

    const exited = formatTerminalRead('term-2', {text: 'bye', exited: true, exitCode: 3}, 4000, undefined);
    assert.match(exited, /已退出，退出码 3/);
    assert.match(exited, /bye/);

    const truncated = formatTerminalRead('term-3', {text: 'x', truncated: true}, 1200, undefined);
    assert.match(truncated, /最近约 1200 个字符/);

    const empty = formatTerminalRead('term-4', {text: ''}, 4000, undefined);
    assert.match(empty, /暂无输出/);
});

test('tailText：取最后 N 行，丢尾部空行，非法 N 原样返回', () => {
    assert.equal(tailText('a\nb\nc\nd', 2), 'c\nd');
    assert.equal(tailText('a\nb\nc\n', 2), 'b\nc');
    assert.equal(tailText('a\nb\nc\n\n', 1), 'c');
    assert.equal(tailText('only', 3), 'only');
    assert.equal(tailText('a\nb', 0), 'a\nb');
    assert.equal(tailText('a\nb', -1), 'a\nb');
    assert.equal(tailText('a\nb', 'abc'), 'a\nb');
});

test('formatTerminalRead：tail 按行取，带「最后 N 行」提示', () => {
    const out = formatTerminalRead('term-1', {text: 'l1\r\nl2\r\nl3\r\nl4\r\n', exited: false}, 20000, 2);
    assert.match(out, /终端 term-1（运行中）/);
    assert.match(out, /按行取最后 2 行/);
    assert.match(out, /l3\nl4$/);
    assert.doesNotMatch(out, /l2/);
    // tail 优先时不再显示字符截断提示
    assert.doesNotMatch(out, /个字符/);
});

test('formatTerminalRead：增量头（忙闲 + 区间）/ 无新增 / 丢失 / 还有未读', () => {
    const delta = formatTerminalRead('term-1',
        {text: 'new line\r\n', exited: false, busy: false, start: 10, end: 20, bytes: 20, missed: 0}, 4000, 0, true);
    assert.match(delta, /终端 term-1（运行中 · 空闲） 读取 10→20 \/ 总 20/);
    assert.match(delta, /new line/);
    assert.doesNotMatch(delta, /暂无输出|无新增/);

    const empty = formatTerminalRead('term-1',
        {text: '', exited: false, busy: true, start: 20, end: 20, bytes: 20}, 4000, 0, true);
    assert.match(empty, /前台程序执行中/);
    assert.match(empty, /无新增输出/);
    assert.doesNotMatch(empty, /暂无输出/);

    const missed = formatTerminalRead('term-1',
        {text: 'tail', exited: false, busy: true, start: 100, end: 104, bytes: 204, missed: 96}, 4000, 0, true);
    assert.match(missed, /更早的 96 字节已滚出缓冲/);
    assert.match(missed, /后面还有 100 字节未读/);
    assert.match(missed, /tail/);
});

test('formatTerminalList：无终端时给 open 提示', () => {
    assert.match(formatTerminalList([], []), /没有打开的终端/);
    assert.match(formatTerminalList(null, undefined), /没有打开的终端/);
});

test('formatTerminalList：合并本地页签与后端状态，标注当前页签与最后一行', () => {
    const out = formatTerminalList(
        [{id: 'term-1', shell: 'pwsh', label: '本地', active: true}],
        [{id: 'term-1', shell: 'pwsh', exited: false, last: 'PS C:\\ws>'},
            {id: 'term-2', shell: 'cmd', exited: true, exitCode: 1, last: 'error'}],
    );
    assert.match(out, /内置终端（2 个）/);
    assert.match(out, /term-1（本地 · pwsh · 运行中 · 当前页签）.*最后一行：PS C:\\ws>/);
    assert.match(out, /term-2（cmd · 已退出（退出码 1））/);
    assert.match(out, /terminal read/);
});

test('terminalSendLabel：回车换成可见符号并截断', () => {
    assert.equal(terminalSendLabel('npm run dev\r'), 'npm run dev⏎');
    assert.equal(terminalSendLabel('a\nb\r\nc'), 'a⏎b⏎c');
    assert.equal(terminalSendLabel('x'.repeat(500), 10), 'xxxxxxxxxx…');
});

test('formatWaitDuration：秒档取整 / 分钟 / 小时三档，非法与 0 返回空', () => {
    // 秒档取整：倒计时提示里的小数秒没有信息量（还会逼着表针每 100ms 重写文案）
    assert.equal(formatWaitDuration(9400), '9 秒');
    assert.equal(formatWaitDuration(42000), '42 秒');
    assert.equal(formatWaitDuration(60000), '1.0 分钟');
    assert.equal(formatWaitDuration(510000), '8.5 分钟');
    assert.equal(formatWaitDuration(3000000), '50 分钟');
    assert.equal(formatWaitDuration(35517800), '9.9 小时');
    assert.equal(formatWaitDuration(0), '');
    assert.equal(formatWaitDuration(null), '');
    assert.equal(formatWaitDuration(undefined), '');
    assert.equal(formatWaitDuration(-1), '');
    assert.equal(formatWaitDuration('abc'), '');
});

test('friendlyRetryReason：HTTP 429 / 5xx 翻译成人话，其余原样透传', () => {
    assert.equal(friendlyRetryReason('HTTP 429'), '服务商限流');
    assert.equal(friendlyRetryReason('HTTP 500'), '服务商暂时不可用（HTTP 500）');
    assert.equal(friendlyRetryReason('HTTP 503'), '服务商暂时不可用（HTTP 503）');
    // 可重试的只有 429 与 5xx（aiRetryableStatus），4xx 理论上不会出现，兜底原样
    assert.equal(friendlyRetryReason('HTTP 400'), 'HTTP 400');
    // 传输层的连接失败原因已是中文短标签（Go 侧 aiRequestErrorReason 产出），原样透传
    assert.equal(friendlyRetryReason('连接超时'), '连接超时');
    assert.equal(friendlyRetryReason('域名无法解析'), '域名无法解析');
    assert.equal(friendlyRetryReason('代理连接失败'), '代理连接失败');
    assert.equal(friendlyRetryReason('TLS 证书校验失败'), 'TLS 证书校验失败');
    assert.equal(friendlyRetryReason('网络错误'), '网络错误');
    assert.equal(friendlyRetryReason(''), '请求失败');
    assert.equal(friendlyRetryReason(null), '请求失败');
});

test('formatCommandDuration：秒 / 分钟进位 / 非法输入返回空', () => {
    assert.equal(formatCommandDuration(0), '0.00 s');
    assert.equal(formatCommandDuration(1250), '1.25 s');
    assert.equal(formatCommandDuration(12345), '12.3 s');
    assert.equal(formatCommandDuration(60000), '1 m 00 s');
    assert.equal(formatCommandDuration(125000), '2 m 05 s');
    // 59.9 s 舍入进位不出现「2 m 60 s」
    assert.equal(formatCommandDuration(119900), '2 m 00 s');
    assert.equal(formatCommandDuration(undefined), '');
    assert.equal(formatCommandDuration(null), '');
    assert.equal(formatCommandDuration(-1), '');
    assert.equal(formatCommandDuration('abc'), '');
});
