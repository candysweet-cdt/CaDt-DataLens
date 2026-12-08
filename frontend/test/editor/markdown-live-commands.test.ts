import assert from 'node:assert/strict';
import test from 'node:test';
import {applyLiveCommand, insertParagraphAround, liveCommandLineRange} from '../../src/editor/views/markdown-live-commands.ts';
import {parseMarkdownFence, parseMathBlock} from '../../src/editor/views/markdown-live-fence.ts';

const run = (command: string, source: string, start: number, end: number, args?: any) =>
    applyLiveCommand(command, source, {start, end}, args);

const applied = (patch: ReturnType<typeof applyLiveCommand>) => {
    assert.ok(patch, '命令应可用');
    return patch!;
};

test('加粗：包裹选区、摘除已有标记、无选区插入标记对', () => {
    // 有选区 → 包裹，光标落在闭合标记后
    let patch = run('bold', '正文甲乙丙', 2, 4);
    assert.deepEqual(patch, {start: 2, end: 4, insert: '**甲乙**', caret: 8});
    // 选区自带标记 → 去掉一层
    patch = run('bold', '正文**甲乙**后', 2, 8);
    assert.deepEqual(patch, {start: 2, end: 8, insert: '甲乙', caret: 4});
    // 光标在空标记对内 → 整体摘除，光标退到摘除点
    patch = run('bold', '前****后', 3, 3);
    assert.deepEqual(patch, {start: 1, end: 5, insert: '', caret: 1});
    // 无选区 → 插入标记对，光标置入其中
    patch = run('bold', '前后', 1, 1);
    assert.deepEqual(patch, {start: 1, end: 1, insert: '****', caret: 3});
    // 斜体与行内代码同样支持
    assert.deepEqual(run('italic', '正文甲乙', 2, 4), {start: 2, end: 4, insert: '*甲乙*', caret: 6});
    assert.deepEqual(run('inline-code', '正文甲乙', 2, 4), {start: 2, end: 4, insert: '`甲乙`', caret: 6});
});

test('标题：换级保留行内容，Ctrl+0 恢复普通段落', () => {
    const source = '# 旧标题\n正文';
    const patch = run('heading', source, 2, 2, {level: 3});
    assert.deepEqual(patch, {start: 0, end: 5, insert: '### 旧标题', caret: 4});
    // 二级转四级：光标在行首保持行首
    assert.deepEqual(run('heading', '## 甲\n乙', 0, 0, {level: 4}), {start: 0, end: 4, insert: '#### 甲', caret: 0});
    // 恢复普通段落：剥掉标记
    assert.deepEqual(run('heading', '### 甲乙', 0, 0, {level: 0}), {start: 0, end: 6, insert: '甲乙', caret: 0});
    // 已是目标级别 → 命令不可用（不产生空撤销）
    assert.equal(run('heading', '## 甲', 0, 0, {level: 2}), undefined);
    // `#标签` 不是标题：换级不剥正文
    const paragraph = run('heading', '#标签 正文', 0, 0, {level: 1});
    assert.ok(paragraph);
    assert.equal('#标签 正文'.slice(paragraph.start, paragraph.end), '#标签 正文');
    assert.equal(paragraph.insert, '# #标签 正文');
});

test('引用：逐行补标记与去掉标记可来回切换', () => {
    // 整段选区 → 全部行补标记，光标保持到文末的距离
    const on = run('blockquote', '甲\n乙\n丙', 0, 5);
    assert.deepEqual(on, {start: 0, end: 5, insert: '> 甲\n> 乙\n> 丙', caret: 11});
    // 光标在某行内 → 只转换当前行
    assert.deepEqual(run('blockquote', '甲\n乙\n丙', 2, 2), {start: 2, end: 3, insert: '> 乙', caret: 2});
    const off = run('blockquote', '> 甲\n> 乙\n> 丙', 0, 11);
    assert.deepEqual(off, {start: 0, end: 11, insert: '甲\n乙\n丙', caret: 5});
    // 空行补 `>`（不带尾空格）
    assert.deepEqual(run('blockquote', '甲\n\n乙', 0, 4), {start: 0, end: 4, insert: '> 甲\n>\n> 乙', caret: 9});
});

test('列表：三种列表补标记、去标记与转列表类型', () => {
    // 无序列表
    assert.deepEqual(run('bullet-list', '甲\n乙', 0, 3), {start: 0, end: 3, insert: '- 甲\n- 乙', caret: 7});
    // 已是无序 → 去掉
    assert.deepEqual(run('bullet-list', '- 甲\n- 乙', 0, 7), {start: 0, end: 7, insert: '甲\n乙', caret: 3});
    // 有序列表编号连续
    assert.deepEqual(run('ordered-list', '甲\n乙', 0, 3), {start: 0, end: 3, insert: '1. 甲\n2. 乙', caret: 9});
    // 任务列表
    assert.deepEqual(run('task-list', '待办', 0, 2), {start: 0, end: 2, insert: '- [ ] 待办', caret: 8});
    // 任务列表去标记（含复选框）
    assert.deepEqual(run('task-list', '- [x] 已办', 0, 8), {start: 0, end: 8, insert: '已办', caret: 2});
    // 无序转有序：先剥旧标记再补新标记
    assert.deepEqual(run('ordered-list', '- 甲\n- 乙', 0, 7), {start: 0, end: 7, insert: '1. 甲\n2. 乙', caret: 9});
});

test('缩进：增加两格与减少两格，空行不动', () => {
    assert.deepEqual(run('indent', '甲\n\n乙', 0, 4), {start: 0, end: 4, insert: '  甲\n\n  乙', caret: 6});
    assert.deepEqual(run('outdent', '  甲\n    乙', 0, 9), {start: 0, end: 9, insert: '甲\n  乙', caret: 7});
    // Tab 缩进也能退
    assert.deepEqual(run('outdent', '\t甲', 0, 2), {start: 0, end: 2, insert: '甲', caret: 1});
});

test('下划线 / 删除线 / 清除格式 / 标题升降级', () => {
    // 下划线：<u> 非对称标记对，光标落在闭合标签前
    assert.deepEqual(run('underline', '正文', 0, 2), {start: 0, end: 2, insert: '<u>正文</u>', caret: 9});
    // 光标在空标记对内 → 整体摘除
    assert.deepEqual(run('underline', '<u></u>', 3, 3), {start: 0, end: 7, insert: '', caret: 0});
    // 删除线：~~ 成对标记
    assert.deepEqual(run('strike', '正文', 0, 2), {start: 0, end: 2, insert: '~~正文~~', caret: 6});
    // 清除格式：需要非空选区，逐轮剥掉行内标记（标题标记保留）
    assert.equal(run('clear-format', '正文', 1, 1), undefined);
    const source0 = '## **粗** 与 ~~删~~ 和 [链](目标)';
    const cleared = applied(run('clear-format', source0, 0, source0.length));
    assert.equal(cleared.insert, '## 粗 与 删 和 链');
    // 标题升降级：Ctrl+= / Ctrl+-，0 与 6 处钳制
    assert.deepEqual(run('heading-up', '正文', 0, 0), {start: 0, end: 2, insert: '# 正文', caret: 0});
    assert.deepEqual(run('heading-up', '# 甲', 0, 0), {start: 0, end: 3, insert: '## 甲', caret: 0});
    assert.equal(run('heading-up', '###### 甲', 0, 0), undefined);
    assert.deepEqual(run('heading-down', '###### 甲', 0, 0), {start: 0, end: 8, insert: '##### 甲', caret: 0});
    assert.equal(run('heading-down', '正文', 0, 0), undefined);
});

test('行内插入：链接与图像的占位符和光标落点', () => {
    assert.deepEqual(run('link', '正文', 0, 2), {start: 0, end: 2, insert: '[正文](目标地址)', caret: 5});
    assert.deepEqual(run('link', '正文', 2, 2), {start: 2, end: 2, insert: '[标题](目标地址)', caret: 6});
    assert.deepEqual(run('image', '正文', 0, 2), {start: 0, end: 2, insert: '![正文](目标地址)', caret: 6});
    assert.deepEqual(run('image', '正文', 2, 2), {start: 2, end: 2, insert: '![图片](目标地址)', caret: 7});
});

test('链接引用：正文与定义行一次替换完成，光标落在定义目标上', () => {
    const patch = applied(run('link-ref', '正文', 0, 2));
    assert.equal(patch.start, 0);
    assert.equal(patch.end, 2);
    assert.equal(patch.insert, '[正文][引用]\n\n[引用]: 目标地址');
    assert.equal(patch.caret, patch.insert.indexOf('目标地址'));
    // 无选区用占位标题，光标落在定义目标上（caret 为全文坐标 = 插入点 + 目标偏移）
    const collapsed = applied(run('link-ref', '正文', 2, 2));
    assert.equal(collapsed.insert, '[标题][引用]\n\n[引用]: 目标地址');
    assert.equal(collapsed.caret, collapsed.start + collapsed.insert.indexOf('目标地址'));
    // 文末已有内容时原样保留在定义之前
    const tail = applied(run('link-ref', '甲乙\n\n尾段', 2, 2));
    assert.equal(tail.insert, '[标题][引用]\n\n尾段\n\n[引用]: 目标地址');
    // 文档已有同名定义时自动换名，避免定义撞车；补丁范围之前的原定义保留
    const dup = applied(run('link-ref', '[引用]: 旧\n\n正文', 9, 9));
    assert.equal(dup.start, 9);
    assert.equal(dup.insert, '[标题][引用2]正文\n\n[引用2]: 目标地址');
    const rebuilt = '[引用]: 旧\n\n' + dup.insert;
    assert.ok(rebuilt.includes('[引用]: 旧') && rebuilt.includes('[引用2]: 目标地址'));
});

test('上方 / 下方段落：块边界插入空行，光标落在新空行上', () => {
    // 上方：在块首前插换行，光标 = 插入点（新空行行首）
    assert.deepEqual(insertParagraphAround('甲\n乙', {start: 2, end: 3}, 'above'), {start: 2, end: 2, insert: '\n', caret: 2});
    // 下方：在块尾后插换行，光标 = 插入点 + 1（新空行行首）
    assert.deepEqual(insertParagraphAround('甲\n乙', {start: 0, end: 1}, 'below'), {start: 1, end: 1, insert: '\n', caret: 2});
    // 文档开头的块上方也成立
    assert.deepEqual(insertParagraphAround('甲', {start: 0, end: 1}, 'above'), {start: 0, end: 0, insert: '\n', caret: 0});
});

test('块级插入：前后自动补空行，光标落在占位符内', () => {
    // 分割线夹在两段之间
    const hr = run('horizontal-rule', '甲\n\n乙', 3, 3);
    assert.ok(hr);
    assert.equal('甲\n\n乙'.slice(0, hr.start) + hr.insert + '甲\n\n乙'.slice(hr.end), '甲\n\n---\n\n乙');
    assert.equal(hr.caret, hr.start + 3);
    // 紧贴正文时补足空行
    const tight = run('horizontal-rule', '甲乙', 2, 2);
    assert.ok(tight);
    assert.equal(tight.insert, '\n\n---');
    // 表格 / 代码块 / 公式块模板
    const table = run('table', '', 0, 0);
    assert.ok(table);
    assert.equal(table.insert, '| 列 1 | 列 2 | 列 3 |\n| --- | --- | --- |\n| 内容 | 内容 | 内容 |');
    assert.equal(table.insert.slice(table.caret - table.start, table.caret - table.start + 2), '内容');
    const code = run('code-block', '前文', 2, 2);
    assert.ok(code);
    assert.equal(code.insert, '\n\n```text\n代码\n```');
    assert.equal(code.insert.slice(code.caret - code.start, code.caret - code.start + 2), '代码');
    const math = run('math-block', '', 0, 0);
    assert.ok(math);
    assert.equal(math.insert, '$$\n公式\n$$');
    // 纯文本插入（剪贴板粘贴走同一动作）
    assert.deepEqual(run('insert', '甲乙', 1, 1, '新'), {start: 1, end: 1, insert: '新', caret: 2});
    // 未知命令不可用
    assert.equal(run('nope', '甲', 0, 1), undefined);
});

test('行范围展开：选区以换行结尾不吞下一行', () => {
    assert.deepEqual(liveCommandLineRange('甲\n乙\n丙', {start: 0, end: 2}), {lineStart: 0, lineEnd: 1});
    assert.deepEqual(liveCommandLineRange('甲\n乙\n丙', {start: 3, end: 3}), {lineStart: 2, lineEnd: 3});
    assert.deepEqual(liveCommandLineRange('甲\n乙', {start: 1, end: 3}), {lineStart: 0, lineEnd: 3});
});

test('代码围栏解析：定位语言与正文，围栏字符逐字保留', () => {
    const fence = parseMarkdownFence('```js\nconst a = 1;\nconsole.log(a);\n```', 10);
    assert.deepEqual(fence, {
        indent: 0, marker: '```',
        infoStart: 13, infoEnd: 15,
        bodyStart: 16, bodyEnd: 44,
        lang: 'js', terminated: true,
    });
    // 波浪线围栏
    const tilde = parseMarkdownFence('~~~\n正文\n~~~', 0);
    assert.ok(tilde);
    assert.equal(tilde.marker, '~~~');
    assert.equal(tilde.lang, '');
    // 无闭合：正文到块尾
    const open = parseMarkdownFence('```text\n还没写完', 0);
    assert.ok(open);
    assert.equal(open.terminated, false);
    assert.equal(open.bodyStart, 8);
    assert.equal(open.bodyEnd, 12);
    // 空正文
    const empty = parseMarkdownFence('```\n```', 0);
    assert.ok(empty);
    assert.equal(empty.bodyStart, empty.bodyEnd);
    // mermaid 走预览路径；反引号 info 与缩进超限不提供编辑区
    assert.equal(parseMarkdownFence('```mermaid\ngraph TD\n```', 0), undefined);
    assert.equal(parseMarkdownFence('```js `x`\n正文\n```', 0), undefined);
    assert.equal(parseMarkdownFence('    ```js\n正文\n```', 0), undefined);
});

test('公式块解析：多行与单行 $$ 块定位 TeX 正文', () => {
    const multi = parseMathBlock('$$\nE = mc^2\n$$', 5);
    assert.deepEqual(multi, {bodyStart: 8, bodyEnd: 16, terminated: true});
    // 首行带尾随空格
    const padded = parseMathBlock('$$  \n公式\n$$', 0);
    assert.ok(padded);
    assert.equal(padded.bodyStart, 5);
    assert.equal(padded.bodyEnd, 7);
    // 单行
    const single = parseMathBlock('$$x^2$$', 2);
    assert.deepEqual(single, {bodyStart: 4, bodyEnd: 7, terminated: true});
    // 空正文与未闭合
    const blank = parseMathBlock('$$\n$$', 0);
    assert.ok(blank);
    assert.equal(blank.bodyStart, blank.bodyEnd);
    const unterminated = parseMathBlock('$$\n写一半', 0);
    assert.ok(unterminated);
    assert.equal(unterminated.terminated, false);
    assert.equal(unterminated.bodyEnd, 6);
    // 非 $$ 开头不提供编辑区
    assert.equal(parseMathBlock('正文 $$x$$', 0), undefined);
    assert.equal(parseMathBlock('$$', 0), undefined);
});
