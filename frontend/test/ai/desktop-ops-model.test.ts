// desktop-ops-model 纯函数护栏：enter/exit 分段、无 enter 的兜底段、未正常退出的标记、
// 工具名与参数翻译（含认不出的工具回落）、复制文本的 Markdown 形状。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    desktopCallDetail,
    desktopOpsSegments,
    describeDesktopCall,
    opsClock,
    opsDuration,
    segmentCopyText,
    segmentStatusLabel,
    segmentSummaryText,
} from '../../src/ai/desktop/desktop-ops-model.ts';

function control(action: string, ts: number, extra: Record<string, any> = {}) {
    return {
        role: 'tool',
        name: 'windows_control_mode',
        arguments: JSON.stringify({action, ...(extra.arguments || {})}),
        content: extra.content || 'ok',
        status: extra.status || 'done',
        ts,
    };
}

function desktopCall(name: string, args: Record<string, any>, ts: number, extra: Record<string, any> = {}) {
    return {
        role: 'tool',
        name: 'mcp__windows__' + name,
        arguments: JSON.stringify(args),
        content: extra.content || 'ok',
        status: extra.status || 'done',
        ts,
    };
}

test('desktopOpsSegments：enter/exit 切段，段号按时间顺序，输出倒序', () => {
    const messages = [
        control('enter', 1000, {arguments: {reason: '第一段'}}),
        desktopCall('Observe', {window: '记事本'}, 1100),
        control('exit', 1200),
        control('enter', 5000, {arguments: {reason: '第二段'}}),
        desktopCall('Act', {window: 'CaDt', action: 'invoke', query: '保存'}, 5100),
    ];
    const model = desktopOpsSegments(messages, {live: true});
    assert.equal(model.totalSegments, 2);
    assert.equal(model.totalCalls, 2);
    // 倒序：最近一段在前
    assert.equal(model.segments[0].seq, 2);
    assert.equal(model.segments[1].seq, 1);
    assert.equal(model.segments[0].reason, '第二段');
    assert.equal(model.segments[0].live, true, '最后一段未 exit 且 live → 控制中');
    assert.equal(model.segments[0].endedAt, 0);
    assert.equal(model.segments[1].endedAt, 1200);
    assert.equal(model.segments[1].live, false);
    assert.equal(model.segments[1].interrupted, false);
});

test('desktopOpsSegments：未 exit 且不在控制模式 → 标「已中断」', () => {
    const model = desktopOpsSegments([
        control('enter', 1000),
        desktopCall('Screenshot', {}, 1100),
    ], {live: false});
    assert.equal(model.segments.length, 1);
    assert.equal(model.segments[0].interrupted, true);
    assert.equal(model.segments[0].live, false);
    assert.equal(segmentStatusLabel(model.segments[0]), '已中断');
});

test('desktopOpsSegments：上一段未 exit 又 enter → 上一段记为中断，新段接管', () => {
    const model = desktopOpsSegments([
        control('enter', 1000),
        desktopCall('Observe', {}, 1100),
        control('enter', 2000),
        desktopCall('Verify', {}, 2100),
    ], {live: true});
    assert.equal(model.segments.length, 2);
    assert.equal(model.segments[0].seq, 2);
    assert.equal(model.segments[0].live, true);
    assert.equal(model.segments[1].interrupted, true, '没 exit 就被下一次 enter 接管');
});

test('desktopOpsSegments：没有 enter 记录的工具调用归入兜底段，不丢数据', () => {
    const model = desktopOpsSegments([
        desktopCall('Observe', {window: '旧会话'}, 900),
        desktopCall('Act', {action: 'click', query: '确定'}, 950),
    ], {live: false});
    assert.equal(model.segments.length, 1);
    assert.equal(model.segments[0].implicit, true);
    assert.equal(model.segments[0].calls.length, 2);
    assert.match(segmentSummaryText(model.segments[0]), /未声明进入/);
});

test('desktopOpsSegments：失败的 enter 不开段；非工具消息与其它工具一律忽略', () => {
    const model = desktopOpsSegments([
        {role: 'user', content: '你好', ts: 100},
        {role: 'assistant', content: '好的', ts: 200},
        control('enter', 300, {status: 'error'}),
        {role: 'tool', name: 'read_file', arguments: '{}', content: 'x', status: 'done', ts: 400},
    ]);
    assert.equal(model.segments.length, 0);
    assert.equal(model.totalCalls, 0);
});

test('desktopOpsSegments：统计失败数与总操作数', () => {
    const model = desktopOpsSegments([
        control('enter', 1000),
        desktopCall('Observe', {}, 1100),
        desktopCall('Act', {action: 'invoke', query: '不存在'}, 1200, {status: 'error', content: 'result_unknown'}),
        desktopCall('Batch', {actions: [{action: 'verify'}, {action: 'verify'}]}, 1300),
    ], {live: true});
    assert.equal(model.totalCalls, 3);
    assert.equal(model.totalFailed, 1);
    assert.match(segmentSummaryText(model.segments[0]), /3 次操作 · 失败 1/);
});

test('describeDesktopCall：工具名翻中文、参数拼人话', () => {
    const call = describeDesktopCall(desktopCall('Act', {window: 'CaDt-DataLens', action: 'invoke', query: '启用桌面控制'}, 1));
    assert.equal(call.tool, 'Act');
    assert.equal(call.action, '操作控件');
    assert.equal(call.detail, 'CaDt-DataLens · 调用 · 「启用桌面控制」');
    assert.equal(call.status, 'done');
    assert.match(call.rawArgs, /"action": "invoke"/);
});

test('describeDesktopCall：截图 / 批量 / 按键 / 坐标 / 文本各自成型', () => {
    assert.equal(describeDesktopCall(desktopCall('Screenshot', {}, 1)).action, '截取屏幕画面');
    assert.equal(describeDesktopCall(desktopCall('Observe', {window: '记事本', intent: 'form'}, 1)).detail,
        '记事本 · 意图 form');
    assert.equal(describeDesktopCall(desktopCall('Batch', {window: 'W', actions: [{action: 'verify'}, {action: 'click'}]}, 1)).detail,
        'W · 2 步：校验、点击');
    assert.equal(describeDesktopCall(desktopCall('Type', {text: 'hello', loc: [420.4, 180.6]}, 1)).detail,
        '「hello」 · 坐标 (420, 181)');
    assert.equal(describeDesktopCall(desktopCall('Shortcut', {key: 'Win+Shift+S'}, 1)).detail, '按键 Win+Shift+S');
});

test('describeDesktopCall：认不出的工具回落短名，参数按 key=value 兜底', () => {
    const call = describeDesktopCall(desktopCall('FutureTool', {foo: 'bar', nested: {a: 1}}, 1));
    assert.equal(call.action, 'FutureTool');
    assert.equal(call.detail, 'foo=bar');
});

test('describeDesktopCall：参数不是合法 JSON 时不抛，详情留空', () => {
    const call = describeDesktopCall({role: 'tool', name: 'mcp__windows__Observe', arguments: '{bad', content: '', status: 'running', ts: 5});
    assert.equal(call.detail, '');
    assert.equal(call.rawArgs, '{bad');
    assert.equal(call.status, 'running');
});

test('desktopCallDetail：空参数返回空串', () => {
    assert.equal(desktopCallDetail({}), '');
    assert.equal(desktopCallDetail(null), '');
});

test('opsClock / opsDuration：时钟与时长文案', () => {
    const ts = new Date(2026, 11, 13, 12, 52, 3).getTime();
    assert.equal(opsClock(ts), '12:52:03');
    assert.equal(opsClock(0), '—');
    assert.equal(opsDuration(1000, 1000 + 12000), '12 秒');
    assert.equal(opsDuration(1000, 1000 + 1000 * (6 * 60 + 38)), '6 分 38 秒');
    assert.equal(opsDuration(1000, 1000 + 1000 * 3700), '1 小时 1 分');
    assert.equal(opsDuration(0, 1), '—');
});

test('segmentCopyText：段头 / 原因 / 统计 / 失败行带首行原因', () => {
    const model = desktopOpsSegments([
        control('enter', new Date(2026, 11, 13, 12, 52, 3).getTime(), {arguments: {reason: '补测'}}),
        desktopCall('Observe', {window: 'CaDt'}, new Date(2026, 11, 13, 12, 52, 5).getTime()),
        desktopCall('Act', {action: 'invoke', query: '启用'}, new Date(2026, 11, 13, 12, 52, 19).getTime(),
            {status: 'error', content: 'result_unknown：控件无 Invoke Pattern\n第二行不复制'}),
    ], {live: true});
    const text = segmentCopyText(model.segments[0]);
    assert.match(text, /^### 桌面控制 · 第 1 段/);
    assert.match(text, /12:52:03 进入 → 进行中/);
    assert.match(text, /原因：补测/);
    assert.match(text, /2 次操作 · 失败 1/);
    assert.match(text, /12:52:05 观察窗口界面 · CaDt/);
    assert.match(text, /12:52:19 操作控件 · 调用 · 「启用」 失败：result_unknown：控件无 Invoke Pattern/);
    assert.doesNotMatch(text, /第二行不复制/, '失败原因只取首行');
});
