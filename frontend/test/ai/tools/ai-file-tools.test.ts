// ai-file-tools.test.ts：read_file 窗口切片 / edit_file 定位 / list_dir 大小 / search_text 通配 / file:// 解析 的纯函数测试。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
    AI_READ_MAX_CHARS,
    AI_SUSPECT_LINE_LIMIT,
    attachmentPathHint,
    collectDeleteTargets,
    globMatchPath,
    humanSizeBytes,
    locateEditTarget,
    normalizeFileUrlTarget,
    normalizeReadWindow,
    readWindowOf,
    renderDirTreeText,
} from '../../../src/ai/tools/ai-file-tools.ts';

// —— normalizeReadWindow ——

test('normalizeReadWindow: 字符模式默认值与钳制', () => {
    assert.deepEqual(normalizeReadWindow({}), {mode: 'chars', offset: 0, limit: AI_READ_MAX_CHARS});
    assert.deepEqual(normalizeReadWindow({offset: -5}), {mode: 'chars', offset: 0, limit: AI_READ_MAX_CHARS});
    assert.deepEqual(normalizeReadWindow({offset: 10, limit: 50}), {mode: 'chars', offset: 10, limit: 50});
    // limit 超上限钳到 64KB
    assert.equal(normalizeReadWindow({limit: 999999}).limit, AI_READ_MAX_CHARS);
});

test('normalizeReadWindow: 行号模式与互斥校验', () => {
    assert.deepEqual(normalizeReadWindow({startLine: 5}), {mode: 'lines', startLine: 5, endLine: null});
    assert.deepEqual(normalizeReadWindow({startLine: 3, endLine: 9}), {mode: 'lines', startLine: 3, endLine: 9});
    assert.throws(() => normalizeReadWindow({offset: 1, startLine: 1}), /不能混用/);
    assert.throws(() => normalizeReadWindow({limit: 10, endLine: 2}), /不能混用/);
    assert.throws(() => normalizeReadWindow({startLine: 9, endLine: 2}), /不能小于/);
    assert.throws(() => normalizeReadWindow({limit: 0}), /limit 至少为 1/);
});

test('normalizeReadWindow: 完整 startLine+endLine 多带单个 limit/offset 不报错、忽略并带警告', () => {
    // 实测：模型给了完整行范围又多带一个 limit=30000 兜底，旧逻辑一刀切报错误伤。
    const p = normalizeReadWindow({startLine: 1, endLine: 240, limit: 30000});
    assert.equal(p.mode, 'lines');
    assert.equal(p.startLine, 1);
    assert.equal(p.endLine, 240);
    assert.match(p.warning, /忽略同时传入的 offset\/limit/);
    // 只多带单个 offset 同理
    const p2 = normalizeReadWindow({startLine: 1, endLine: 240, offset: 0});
    assert.equal(p2.mode, 'lines');
    assert.match(p2.warning, /忽略同时传入的 offset\/limit/);
});

test('normalizeReadWindow: 四参数全填按行号窗口读取，offset/limit 忽略并带警告', () => {
    // 实测（gpt 系列按 schema 默认值把四参数全填：startLine=1,endLine=130,offset=0,limit=65536）：
    // 工具描述写明行范围优先、多传的 offset/limit 被忽略 → 执行体必须按行读，不能报错。
    const p = normalizeReadWindow({startLine: 1, endLine: 240, offset: 0, limit: 30000});
    assert.equal(p.mode, 'lines');
    assert.equal(p.startLine, 1);
    assert.equal(p.endLine, 240);
    assert.match(p.warning, /忽略同时传入的 offset\/limit/);
    const p2 = normalizeReadWindow({startLine: 103, endLine: 110, offset: 8100, limit: 3000});
    assert.equal(p2.mode, 'lines');
    assert.equal(p2.startLine, 103);
    assert.equal(p2.endLine, 110);
});

test('normalizeReadWindow: 参数置 0 视为未指定（endLine→读到末尾，startLine→1）', () => {
    // 模型被报错后试图用 0 表达「不传」（实测 endLine=0/startLine=0/limit=0/offset=0）。
    const z = normalizeReadWindow({startLine: 0, endLine: 0, offset: 0, limit: 0});
    assert.equal(z.mode, 'lines');
    assert.equal(z.startLine, 1);
    assert.equal(z.endLine, null);
    assert.equal(normalizeReadWindow({startLine: 5, endLine: 0}).endLine, null);
    // startLine=0 + 有效 endLine=130：startLine 回落 1，仍按 1–130 行读
    const s = normalizeReadWindow({startLine: 0, endLine: 130, offset: 0, limit: 0});
    assert.equal(s.mode, 'lines');
    assert.equal(s.startLine, 1);
    assert.equal(s.endLine, 130);
    // 仍拒绝真正的倒置范围
    assert.throws(() => normalizeReadWindow({startLine: 9, endLine: 2}), /不能小于/);
});

test('normalizeReadWindow: 行号全 0 加有效字符分页 → 走字符模式（0 填充不吞掉 offset/limit）', () => {
    // 模型被迫补齐参数时用 0 占位行号，真正的意图是继续按字符分页：
    // 不能把 offset=8000/limit=2000 忽略后从第一行重读（否则分页永远读开头、形成新循环）。
    const c = normalizeReadWindow({startLine: 0, endLine: 0, offset: 8000, limit: 2000});
    assert.deepEqual(c, {mode: 'chars', offset: 8000, limit: 2000});
    const c2 = normalizeReadWindow({startLine: 0, endLine: 0, offset: 0, limit: 3000});
    assert.deepEqual(c2, {mode: 'chars', offset: 0, limit: 3000});
});

test('normalizeReadWindow: startLine+limit（无 endLine/offset）静默转 endLine，不回 warning', () => {
    // 实测全库 32 次 startLine+limit，31 次 limit<256 是行数意图。startLine 已锁定行模式，
    // 静默兜底转 endLine；不回 warning、不写进工具描述，防止模型故意混参数滥用。
    const p = normalizeReadWindow({startLine: 4565, limit: 40});
    assert.equal(p.mode, 'lines');
    assert.equal(p.startLine, 4565);
    assert.equal(p.endLine, 4604);
    assert.equal(p.warning, undefined, '兜底必须静默，不能给模型可见提示');
    // startLine=1 的常见形态
    assert.deepEqual(normalizeReadWindow({startLine: 1, limit: 200}),
        {mode: 'lines', startLine: 1, endLine: 200});
    // 带 offset 就不算这一档：仍按互斥报错（避免误读 offset 语义）
    assert.throws(() => normalizeReadWindow({startLine: 1, limit: 40, offset: 5}), /不能混用/);
    // 互斥错误附正确调用示例与「0 仍算传入」提示；示例用占位路径，不回显真实路径
    assert.throws(() => normalizeReadWindow({path: 'a.ts', startLine: 1, limit: 40, offset: 5}),
        /path\/to\/file.*startLine.*不能混用|不能混用.*path\/to\/file/s);
    try {
        normalizeReadWindow({path: 'D:/private/secret.ts', startLine: 1, limit: 40, offset: 5});
        assert.fail('应抛出混合窗口错误');
    } catch (error) {
        assert.doesNotMatch(String(error), /private|secret\.ts/, '错误示例不能泄露真实路径');
    }
    // limit=0 是 0 填充（不是行数）：startLine 有效 → 按行号从该行读到末尾，不再报错
    const zeroLimit = normalizeReadWindow({startLine: 1, limit: 0});
    assert.equal(zeroLimit.mode, 'lines');
    assert.equal(zeroLimit.startLine, 1);
    assert.equal(zeroLimit.endLine, null);
});

test('readWindowOf: startLine+limit 静默转换后按行读取、hint 无兜底痕迹', () => {
    const text = Array.from({length: 50}, (_, i) => 'line' + (i + 1)).join('\n');
    const p = normalizeReadWindow({startLine: 5, limit: 3});
    const view = readWindowOf(text, p);
    // 行号按总行数(50)右对齐，宽度 2 → 前面补空格
    assert.equal(view.text, ' 5\tline5\n 6\tline6\n 7\tline7\n');
    assert.equal(view.hint, '', '静默兜底不能给模型留提示痕迹');
});

test('readWindowOf: 忽略冗余字符参数时把警告并入 hint 回给模型', () => {
    const text = 'a\nb\nc\nd\ne';
    const p = normalizeReadWindow({startLine: 1, endLine: 3, limit: 30000});
    const view = readWindowOf(text, p);
    assert.equal(view.text, '1\ta\n2\tb\n3\tc\n');
    assert.match(view.hint, /忽略同时传入的 offset\/limit/);
    // 超界分支也要带上警告
    const out = readWindowOf(text, normalizeReadWindow({startLine: 99, endLine: 100, limit: 30000}));
    assert.match(out.hint, /忽略同时传入的 offset\/limit/);
    assert.match(out.hint, /行号超出范围/);
});

// —— readWindowOf ——

test('readWindowOf: 字符模式切片、截断与续读提示', () => {
    const text = 'a'.repeat(100) + '\n' + 'b'.repeat(100);
    const view = readWindowOf(text, {mode: 'chars', offset: 0, limit: 50});
    assert.equal(view.text, 'a'.repeat(50));
    assert.equal(view.truncated, true);
    assert.match(view.hint, /offset=50/);
    assert.equal(view.targetLine, 1);
    // 从第二行中间开始：targetLine 落在 2
    const view2 = readWindowOf(text, {mode: 'chars', offset: 120, limit: 10});
    assert.equal(view2.targetLine, 2);
    // offset 到末尾之外
    const view3 = readWindowOf(text, {mode: 'chars', offset: 9999, limit: 10});
    assert.equal(view3.text, '');
    assert.match(view3.hint, /文件末尾/);
});

test('readWindowOf: 极小 limit 截断时提示「按字符计、按行读用 startLine」', () => {
    // 模型常把 limit 当行数传（如 limit=20 想读前 20 行），结果只回 20 字符以为文件残缺。
    const text = 'x'.repeat(1000);
    const small = readWindowOf(text, {mode: 'chars', offset: 0, limit: 20});
    assert.equal(small.truncated, true);
    assert.match(small.hint, /offset=20/);
    assert.match(small.hint, /limit 按字符计/);
    assert.match(small.hint, /startLine\/endLine/);
    assert.match(small.hint, /8000/);
    // 边界：恰为阈值不算「极小」，不附加纠偏提示（避免正常小窗口被打扰）
    const boundary = readWindowOf(text, {mode: 'chars', offset: 0, limit: AI_SUSPECT_LINE_LIMIT});
    assert.match(boundary.hint, /^…（已截断，继续读请 offset=/);
    assert.doesNotMatch(boundary.hint, /按字符计/);
    // 大 limit 截断只给普通续读提示
    const big = readWindowOf(text, {mode: 'chars', offset: 0, limit: 8000});
    assert.doesNotMatch(big.hint, /按字符计/);
    // 未截断（读到文件末尾）时不附加纠偏提示
    const whole = readWindowOf('abc', {mode: 'chars', offset: 0, limit: 20});
    assert.equal(whole.truncated, false);
    assert.doesNotMatch(whole.hint, /按字符计/);
});

test('readWindowOf: 行号模式带行号前缀、与编辑器行号一致', () => {
    const text = 'alpha\nbeta\ngamma\n';
    const view = readWindowOf(text, {mode: 'lines', startLine: 2, endLine: 3});
    // 末尾换行不算一行：共 3 行；前缀右对齐 + tab
    assert.equal(view.totalLines, 3);
    assert.equal(view.text, '2\tbeta\n3\tgamma\n');
    assert.equal(view.truncated, false);
    assert.equal(view.targetLine, 2);
});

test('readWindowOf: 行号模式 64KB 截断给续读 startLine', () => {
    const text = Array.from({length: 100}, (_, i) => 'x'.repeat(1000)).join('\n');
    const view = readWindowOf(text, {mode: 'lines', startLine: 1, endLine: null});
    assert.equal(view.truncated, true);
    assert.ok(view.nextStartLine > 1);
    assert.equal(view.endLine, view.nextStartLine - 1);
    assert.equal(view.endLine, view.text.trimEnd().split('\n').length);
    assert.match(view.hint, /startLine=/);
    assert.equal(view.text.length + 'x'.repeat(0).length <= AI_READ_MAX_CHARS + view.text.split('\n').length, true);
});

test('readWindowOf: 单行超过预算时切到字符续读，CRLF 偏移准确且无重复', () => {
    const prefix = 'a\r\nb\r\n';
    const raw = prefix + 'x'.repeat(AI_READ_MAX_CHARS) + 'tail\nend';
    const first = readWindowOf(raw, {mode:'lines',startLine:3,endLine:3});
    assert.equal(first.text,'x'.repeat(AI_READ_MAX_CHARS));
    assert.equal(first.nextOffset, prefix.length + AI_READ_MAX_CHARS);
    assert.ok(first.hint.includes('offset='+first.nextOffset));
    assert.equal(first.startLine,null);
    assert.equal(first.truncated,true);
    const rest = readWindowOf(raw, {mode:'chars',offset:first.nextOffset,limit:100});
    assert.equal(rest.text,'tail\nend');
});

test('readWindowOf: 行号超界给出总行数提示；CRLF 行尾去 \\r', () => {
    const view = readWindowOf('a\nb', {mode: 'lines', startLine: 99, endLine: null});
    assert.equal(view.text, '');
    assert.match(view.hint, /共 2 行/);
    const crlf = readWindowOf('a\r\nbeta\r\ngamma\r\n', {mode: 'lines', startLine: 1, endLine: 2});
    assert.equal(crlf.text, '1\ta\n2\tbeta\n');
    assert.equal(crlf.totalLines, 3);
});

// —— locateEditTarget ——

test('locateEditTarget: 唯一命中替换；多处命中报错或 replaceAll 全替换', () => {
    const text = 'foo bar foo';
    const one = locateEditTarget(text, 'bar', 'BAZ', false);
    assert.equal(one.next, 'foo BAZ foo');
    assert.equal(one.count, 1);
    const multi = locateEditTarget(text, 'foo', 'qux', false);
    assert.match(multi.error, /多处命中（2 处）/);
    assert.match(multi.error, /replaceAll/);
    const all = locateEditTarget(text, 'foo', 'qux', true);
    assert.equal(all.next, 'qux bar qux');
    assert.equal(all.count, 2);
});

test('locateEditTarget: CRLF 文件 LF 模式兜底重试', () => {
    const text = 'a\r\n  hello world\r\nb';
    const r = locateEditTarget(text, '\n  hello world\n', '\n  hi\n', false);
    assert.equal(r.next, 'a\r\n  hi\r\nb');
    assert.match(r.error || '', /^$/);
});

test('locateEditTarget: 未命中报错', () => {
    const r = locateEditTarget('abc', 'xyz', 'q', false);
    assert.match(r.error, /未找到 oldString/);
});

test('locateEditTarget: 引号/破折号/不换行空格变体归一化后唯一命中（strategy=normalized）', () => {
    // 文件里是弯引号 + NBSP + em dash，模型按 ASCII 写出 oldString
    const text = 'const s = \u201Chello\u00A0world\u201D \u2014 ok;';
    const r = locateEditTarget(text, 'const s = "hello world" - ok;', 'const s = "hi" - done;', false);
    assert.equal(r.error, undefined);
    assert.equal(r.strategy, 'normalized');
    assert.equal(r.next, 'const s = "hi" - done;');
    assert.equal(r.count, 1);
});

test('locateEditTarget: 精确匹配优先，不因可归一化而改走降级', () => {
    const r = locateEditTarget('"x" \u201Cx\u201D', '"x"', 'y', false);
    assert.equal(r.strategy, 'exact');
    assert.equal(r.next, 'y \u201Cx\u201D');
});

test('locateEditTarget: 归一化后多处命中报错；replaceAll 才全量替换', () => {
    const amb = locateEditTarget('\u201Cfoo\u201D and \u201Cfoo\u201D', '"foo"', 'bar', false);
    assert.match(amb.error, /归一化后多处命中（2 处）/);
    const all = locateEditTarget('\u201Cfoo\u201D and \u201Cfoo\u201D', '"foo"', 'bar', true);
    assert.equal(all.error, undefined);
    assert.equal(all.strategy, 'normalized');
    assert.equal(all.next, 'bar and bar');
    assert.equal(all.count, 2);
});

test('locateEditTarget: CRLF 文件 + 引号变体也能归一化命中', () => {
    const r = locateEditTarget('a\r\n\u201Cq\u201D\r\nb', '\n"q"\n', '\n"Q"\n', false);
    assert.equal(r.error, undefined);
    assert.equal(r.strategy, 'normalized');
    assert.equal(r.next, 'a\r\n"Q"\r\nb');
});

test('locateEditTarget: 行尾空白归一化（strategy=line-trim）唯一命中', () => {
    const r = locateEditTarget('line1  \nline2\t\nline3\n', 'line1\nline2', 'L1\nL2', false);
    assert.equal(r.error, undefined);
    assert.equal(r.strategy, 'line-trim');
    assert.equal(r.next, 'L1\nL2\nline3\n');
    assert.equal(r.count, 1);
    // CRLF 文件里替换文本按文件换行写回
    const crlf = locateEditTarget('line1  \r\nline2\t\r\nline3\r\n', 'line1\nline2', 'L1\nL2', false);
    assert.equal(crlf.strategy, 'line-trim');
    assert.equal(crlf.next, 'L1\r\nL2\r\nline3\r\n');
});

test('locateEditTarget: 行尾空白归一化多处命中报错，且 replaceAll 不支持该降级', () => {
    const amb = locateEditTarget('a \nb\t\na \nb \n', 'a\nb', 'X', false);
    assert.match(amb.error, /行尾空白归一化后多处命中（2 处）/);
    const all = locateEditTarget('a \nb\t\n', 'a\nb', 'X', true);
    assert.match(all.error, /replaceAll 不支持空白归一化/);
});

// —— humanSizeBytes ——

test('humanSizeBytes: 分级与尾零去除', () => {
    assert.equal(humanSizeBytes(0), '0B');
    assert.equal(humanSizeBytes(512), '512B');
    assert.equal(humanSizeBytes(1024), '1KB');
    assert.equal(humanSizeBytes(12.3 * 1024), '12.3KB');
    assert.equal(humanSizeBytes(5 * 1024 * 1024), '5MB');
});

test('humanSizeBytes: 非有限值与负数返回空串（调用方据此不显示大小）', () => {
    assert.equal(humanSizeBytes(-1), '');
    assert.equal(humanSizeBytes(NaN), '');
    assert.equal(humanSizeBytes(Infinity), '');
    assert.equal(humanSizeBytes('bad'), '');
});

// —— globMatchPath ——

test('globMatchPath: 文件名模式与路径模式', () => {
    assert.equal(globMatchPath('*.go', 'src/server.go', 'server.go'), true);
    assert.equal(globMatchPath('*.go', 'src/server.js', 'server.js'), false);
    assert.equal(globMatchPath('src/**/*.ts', 'src/a/b/c.ts', 'c.ts'), true);
    // **/ 可为零个目录段（与 Go 侧 globMatchPath 一致）
    assert.equal(globMatchPath('src/**/*.ts', 'src/c.ts', 'c.ts'), true);
    assert.equal(globMatchPath('src/**/*.ts', 'lib/a/b/c.ts', 'c.ts'), false);
    assert.equal(globMatchPath('src/*.ts', 'src/a/b/c.ts', 'c.ts'), false);
    assert.equal(globMatchPath('server?.go', 'src/server1.go', 'server1.go'), true);
    assert.equal(globMatchPath('SERVER.GO', 'src/server.go', 'server.go'), true);
    assert.equal(globMatchPath('', 'a/b.txt', 'b.txt'), true);
});

// —— normalizeFileUrlTarget ——

test('normalizeFileUrlTarget: 解码为本地路径并保留可导航地址', () => {
    const cases = [
        ['file:///D:/work/项目/page.html', 'D:/work/项目/page.html'],
        ['file:///d:/WORK/项目/sub/a%20b.html', 'd:/WORK/项目/sub/a b.html'],
        ['file:///D:/work/项目/%E4%B8%AD%E6%96%87.html', 'D:/work/项目/中文.html'],
        ['file://localhost/D:/work/项目/x.html', 'D:/work/项目/x.html'],
    ];
    for (const [url, path] of cases) {
        const target = normalizeFileUrlTarget(url);
        assert.equal(target.ok, true, url + ' 应解析：' + target.reason);
        assert.equal(target.path, path);
        assert.ok(target.url.startsWith('file:'));
    }
    // 片段留在导航地址里，不进本地路径
    const frag = normalizeFileUrlTarget('file:///D:/work/项目/p.html#sec');
    assert.equal(frag.path, 'D:/work/项目/p.html');
    assert.match(frag.url, /#sec$/);
});

test('normalizeFileUrlTarget: .. 与编码分隔符在解码后归一', () => {
    // URL 解析器会把 .. 归一（盘符为地板）
    assert.equal(normalizeFileUrlTarget('file:///D:/work/proj/../page.html').path, 'D:/work/page.html');
    assert.equal(normalizeFileUrlTarget('file:///D:/work/proj/../../../secret.txt').path, 'D:/secret.txt');
    // 编码的点段/分隔符解码后再归一（限制权限需要真实路径）
    assert.equal(normalizeFileUrlTarget('file:///D:/work/项目/%2e%2e/secret.txt').path, 'D:/work/secret.txt');
    assert.equal(normalizeFileUrlTarget('file:///D:/work/项目/a%2F..%2Fb.html').path, 'D:/work/项目/b.html');
    // 连 .. 也越不过盘符根
    assert.equal(normalizeFileUrlTarget('file:///D:/%2e%2e%2f%2e%2e%2fx.txt').ok, false);
});

test('normalizeFileUrlTarget: UNC 分享与非法形式', () => {
    const unc = normalizeFileUrlTarget('file://server/share/dir/x.html');
    assert.equal(unc.ok, true, unc.reason);
    assert.equal(unc.path, '//server/share/dir/x.html');
    const bad = [
        ['file:foo.html', /绝对路径/],          // 驱动器相对（file:///foo.html）
        ['file:///', /绝对路径/],
        ['file://server/', /绝对路径/],          // 缺分享名
        ['file://%zz', /格式无效/],
        ['https://example.com', /不是 file:/],
    ];
    for (const [url, re] of bad) {
        const target = normalizeFileUrlTarget(url);
        assert.equal(target.ok, false, url + ' 应拒绝');
        // 失败分支的 reason 是字符串，但联合类型里含 RegExp 形式 → 断言处放宽
        // 表驱动用例的匹配器被推断成 string | RegExp → 断言第二参收窄成 RegExp
        assert.match(target.reason, re as RegExp);
    }
});

// —— renderDirTreeText（list_dir depth>1 的树状输出） ——

test('renderDirTreeText: ├──/└── 前缀、目录 / 后缀、文件带大小', () => {
    const nodes = [
        {name: 'ai', isDir: true, children: [
            {name: 'ai-panel.ts', isDir: false, size: 524288},
            {name: 'defs.js', isDir: false, size: 300},
        ]},
        {name: 'core', isDir: true, children: []},
        {name: 'README.md', isDir: false, size: 2048},
    ];
    assert.deepEqual(renderDirTreeText(nodes), [
        '├── ai/',
        '│   ├── ai-panel.ts（512KB）',
        '│   └── defs.js（300B）',
        '├── core/',
        '└── README.md（2KB）',
    ]);
});

test('renderDirTreeText: 最后一个子树的缩进与 Omitted 标记', () => {
    const nodes = [
        {name: 'a', isDir: true, children: [
            {name: 'x.js', isDir: false, size: 1},
        ]},
        {name: 'b', isDir: true, omitted: true, children: [
            {name: 'y.js', isDir: false, size: 2},
        ]},
    ];
    assert.deepEqual(renderDirTreeText(nodes), [
        '├── a/',
        '│   └── x.js（1B）',
        '└── b/',
        '    └── y.js（2B）',
        '    …（还有条目未列出）',
    ]);
});

test('renderDirTreeText: 空与非数组输入返回空行表（由调用方补「空目录」占位）', () => {
    assert.deepEqual(renderDirTreeText(null), []);
    assert.deepEqual(renderDirTreeText(undefined), []);
    assert.deepEqual(renderDirTreeText([]), []);
});

// —— attachmentPathHint（二进制/超大文件的路径引用）——

test('attachmentPathHint: 空路径返回空串（调用方据此跳过）', () => {
    assert.equal(attachmentPathHint('', 'binary'), '');
    assert.equal(attachmentPathHint(null, 'binary'), '');
    assert.equal(attachmentPathHint('   ', 'binary'), '');
});

test('attachmentPathHint: 始终带上路径与「未读入正文」说明', () => {
    const text = attachmentPathHint('D:\\docs\\report.pdf', 'binary');
    assert.match(text, /未读入正文/);
    assert.match(text, /report\.pdf/);
    assert.match(text, /D:\\docs\\report\.pdf/);
    assert.match(text, /处理建议/);
});

test('attachmentPathHint: 按扩展名给不同读法', () => {
    assert.match(attachmentPathHint('/a/b.pdf', 'binary'), /ocr/);
    // 新版 Office 走 read_file 的内置提取；旧版二进制给明确替代路径
    assert.match(attachmentPathHint('/a/b.docx', 'binary'), /read_file/);
    assert.match(attachmentPathHint('/a/b.xlsx', 'binary'), /read_file/);
    assert.match(attachmentPathHint('/a/b.pptx', 'binary'), /read_file/);
    assert.match(attachmentPathHint('/a/b.doc', 'binary'), /另存为新格式/);
    assert.match(attachmentPathHint('/a/b.zip', 'binary'), /解压/);
    assert.match(attachmentPathHint('/a/b.png', 'binary'), /read_image/);
    assert.match(attachmentPathHint('/a/b.mp4', 'binary'), /read_video/);
    // 未知扩展名回落到 read_file
    assert.match(attachmentPathHint('/a/b.bin', 'binary'), /read_file/);
    // 无扩展名同样回落
    assert.match(attachmentPathHint('/a/Makefile', 'binary'), /read_file/);
});

test('attachmentPathHint: reason 区分「二进制」与「超过文本读取上限」', () => {
    assert.match(attachmentPathHint('/a/b.dat', 'binary'), /二进制文件/);
    assert.match(attachmentPathHint('/a/b.dat', 'large'), /超过文本读取上限/);
    // 未知 reason 按二进制兜底
    assert.match(attachmentPathHint('/a/b.dat', undefined), /二进制文件/);
});

test('attachmentPathHint: 扩展名大小写不敏感（正斜杠/反斜杠都能取到文件名）', () => {
    assert.match(attachmentPathHint('/a/B.PDF', 'binary'), /ocr/);
    assert.match(attachmentPathHint('D:\\a\\B.Zip', 'binary'), /解压/);
});

// —— collectDeleteTargets（delete_path 多路径收集） ——

test('collectDeleteTargets: 单 path / paths 数组 / paths 优先 / 空数组回退', () => {
    assert.deepEqual(collectDeleteTargets({path: ' a.txt '}, 20), {ok: true, rawList: ['a.txt']});
    assert.deepEqual(
        collectDeleteTargets({paths: ['a.txt', ' b/c.md ']}, 20),
        {ok: true, rawList: ['a.txt', 'b/c.md']},
    );
    // paths 优先于 path；空数组视为未传
    assert.deepEqual(
        collectDeleteTargets({path: 'x.txt', paths: ['y.txt']}, 20),
        {ok: true, rawList: ['y.txt']},
    );
    assert.deepEqual(collectDeleteTargets({path: 'x.txt', paths: []}, 20), {ok: true, rawList: ['x.txt']});
});

// 入参形态兜底（真机实测）：schema 写了 path 是 string，模型仍会把数组
// 塞进 path、或把单条字符串塞进 paths——宽容收下，绝不 String 化成垃圾路径
test('collectDeleteTargets: 数组塞进 path / 字符串塞进 paths 都宽容收下', () => {
    assert.deepEqual(
        collectDeleteTargets({path: [' .cadt/tmp/a.log ', '.cadt/tmp/b.log']}, 20),
        {ok: true, rawList: ['.cadt/tmp/a.log', '.cadt/tmp/b.log']},
    );
    assert.deepEqual(collectDeleteTargets({paths: 'x.txt'}, 20), {ok: true, rawList: ['x.txt']});
    // 数组里混空串：逐条 trim 后空串仍按坏条目点名
    const mixed = collectDeleteTargets({path: ['a.txt', '   ']}, 20);
    assert.ok(mixed.error.includes('空'));
});

test('collectDeleteTargets: 缺参 / 通配符 / 空串 / 超上限，错误点名条目', () => {
    assert.ok(collectDeleteTargets({}, 20).error.includes('path'));
    assert.ok(collectDeleteTargets({path: ''}, 20).error.includes('path'));
    const globErr = collectDeleteTargets({paths: ['a.txt', '*.log', 'b?.md']}, 20);
    assert.ok(globErr.error.includes('*.log') && globErr.error.includes('b?.md'), '错误要点名问题条目');
    assert.ok(globErr.error.includes('glob'), '指引先 glob 后 paths');
    assert.ok(collectDeleteTargets({path: '  '}, 20).error.includes('空'));
    const many = Array.from({length: 21}, (_, i) => 'f' + i + '.txt');
    assert.ok(collectDeleteTargets({paths: many}, 20).error.includes('分批'));
    assert.deepEqual(collectDeleteTargets({paths: many.slice(0, 20)}, 20).rawList.length, 20);
});
