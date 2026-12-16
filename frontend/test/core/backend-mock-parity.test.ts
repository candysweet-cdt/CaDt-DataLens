// backend-mock-parity.test.ts：dev mock 必须覆盖 Wails 绑定面。
//
// 为什么要有这条：dev 浏览器模式下 main.ts 的 `backend` 是裸对象（mock.mockBackend），
// 没有 Proxy 兜底——绑定面新增一个方法而 mock 没补同名实现，就是 `undefined is not a
// function`，而生产模式完全无感（`createBackendProxy` 对任意名字都返回函数）。
// 2026-12 全量审查在这里一次查出 54 个缺口（其中 42 个前端确实在调）。
//
// 口径：testdata/app_bindings_baseline.txt（*App 方法集，464 条，Go 侧守卫保证它真实）
// 的每一条，都必须在 frontend/src/dev/mock-backend.ts 的 mockBackend 对象里有同名方法。
// 只认「对象字面量里的方法定义」，不认注释/字符串里的散落出现。
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {mockSessionHistory} from '../../src/dev/session/history.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '../../..');

function read(rel) {
    return fs.readFileSync(path.join(repoRoot, rel), 'utf8');
}

/** 绑定基线里的方法名（去掉注释行）。 */
function baselineMethods() {
    return read('testdata/app_bindings_baseline.txt')
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));
}

/** mock 里 mockBackend 对象字面量的方法名（4 空格缩进 + 大写开头 + `(`）。 */
function mockMethods() {
    const src = read('frontend/src/dev/mock-backend.ts');
    const start = src.indexOf('const mockBackend');
    assert.ok(start >= 0, 'mock-backend.ts 里找不到 mockBackend 定义');
    // 只取 mockBackend 对象字面量本体（到它的收尾 `};` 为止）：后面 mockRt 是 Wails 运行时
    // 门面（EventsOn / WindowClose …），不在绑定面里，不能混进来判「多余方法」。
    const end = src.indexOf('\n};', start);
    const body = src.slice(start, end > start ? end : src.length);
    const names = new Set();
    const re = /^ {4}(?:async\s+)?([A-Z][A-Za-z0-9_]*)\s*\(/gm;
    let m;
    while ((m = re.exec(body))) names.add(m[1]);
    return names;
}

test('绑定基线本身可读且规模合理', () => {
    const base = baselineMethods();
    assert.ok(base.length > 400, '绑定基线条目过少（读取或格式有问题）：' + base.length);
});

test('dev mock 覆盖绑定面的每一个方法', () => {
    const base = baselineMethods();
    const mock = mockMethods();
    const missing = base.filter((name) => !mock.has(name));
    assert.deepEqual(
        missing,
        [],
        'dev mock 缺 ' + missing.length + ' 个绑定方法（dev 模式调用即 undefined is not a function）：\n  '
        + missing.join(', ')
        + '\n补 frontend/src/dev/mock-backend.ts 的同名 stub（形状照 internal/<域> 的返回结构）。',
    );
});

test('mock 没有与绑定基线无关的大写方法（防拼写漂移）', () => {
    const base = new Set(baselineMethods());
    const mock = mockMethods();
    // mockMethods() 收的是 unknown 集合 → 断言处收窄成 string
    const extra = [...mock].filter((name) => !base.has(name as string) && name !== 'Deps');
    assert.deepEqual(
        extra,
        [],
        'mock 里有不在绑定基线中的大写方法（拼写漂移或绑定被删）：\n  ' + extra.join(', '),
    );
});

// Beyond name parity, pin the browser mock's paging and revision contract.
test('AISessionHistory：归档、分页、同长度改写和旧快照失效', () => {
    const event = (mid: string, role: string, content: string, a = 0) =>
        JSON.stringify({v: 1, t: 'msg', mid, a, m: {role, content}}) + '\n';
    const source = {
        archive: event('old', 'user', '之前', 1),
        log: event('q', 'user', '<system-reminder>隐藏内容</system-reminder>\n问题') + event('a', 'assistant', '答复'),
    };
    const tail = mockSessionHistory(source, '', -1, 1);
    assert.deepEqual([tail.total, tail.start, tail.messages[0].mid], [3, 2, 'a']);
    assert.deepEqual(tail.ticks?.map(t => [t.index, t.text, t.summary]), [[0, '之前', ''], [1, '问题', '答复']]);
    const head = mockSessionHistory(source, tail.generation, 0, 2);
    assert.equal(head.ticks, undefined);
    assert.deepEqual(head.messages.map(m => m.text), ['之前', '问题']);
    source.log = source.log.replace('答复', '改写');
    assert.throws(() => mockSessionHistory(source, tail.generation, 0, 2), /历史有更新/);
    source.log += '{"v":1,"t":"reset"}\n' + event('new', 'user', '重置后');
    assert.equal(mockSessionHistory(source, '', 0, 2).total, 1);
    assert.throws(() => mockSessionHistory(undefined, '', 0, 1), /session-gone/);
});

test('AISessionHistory：限制分页大小、保留首末刻度，不透传注入内容或媒体数据', () => {
    const log = Array.from({length: 405}, (_, i) =>
        JSON.stringify({v: 1, t: 'msg', mid: String(i), m: {role: 'user', content: '问题' + i}}) + '\n').join('')
        + JSON.stringify({v: 1, t: 'msg', mid: 'note', m: {role: 'user', silent: true,
            content: '隐藏内容', images: ['图片负载']}}) + '\n';
    const page = mockSessionHistory({log}, '', -1, 80);
    assert.equal(page.messages.length, 32);
    assert.equal(page.messages.at(-1)?.images, 1);
    assert.equal(page.ticks?.length, 400);
    assert.deepEqual([page.ticks?.[0].mid, page.ticks?.at(-1)?.mid], ['0', '404']);
    assert.doesNotMatch(JSON.stringify(page), /隐藏内容|图片负载/);
});
