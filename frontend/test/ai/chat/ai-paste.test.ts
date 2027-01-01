// ai-paste 纯函数护栏：两档模式、阈值、正文/附件上限分派、落盘说明与超长占位、行数统计。
// 折叠胶囊已移除，相关断言一并删除。
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {
    LARGE_PASTE_CHAR_THRESHOLD, AI_PASTE_MODES, DEFAULT_AI_PASTE_MODE,
    normalizePasteMode, shouldFoldPaste, countPasteLines,
    PASTE_INLINE_MAX_CHARS, PASTE_ATTACH_MAX_CHARS, decidePasteAction,
    pasteFileAttachmentText, pasteOverflowPlaceholder,
} from '../../../src/ai/chat/ai-paste.ts';

// 粘贴附件带预览标记：输入区 chip / 已发送卡片据此点开只读预览（源码接线护栏）。
const composerSrc = readFileSync(new URL('../../../src/ai/chat/ai-composer.ts', import.meta.url), 'utf8');

test('两档模式白名单与归一化（默认转附件，保留显式 off）', () => {
    assert.deepEqual(AI_PASTE_MODES, ['off', 'attachment']);
    assert.equal(DEFAULT_AI_PASTE_MODE, 'attachment');
    assert.equal(normalizePasteMode('off'), 'off');
    assert.equal(normalizePasteMode('attachment'), 'attachment');
    assert.equal(normalizePasteMode('collapse'), 'attachment');
    assert.equal(normalizePasteMode('bogus'), 'attachment');
    assert.equal(normalizePasteMode(undefined), 'attachment');
});

test('阈值：严格大于 1000 才进入特殊分派', () => {
    assert.equal(LARGE_PASTE_CHAR_THRESHOLD, 1000);
    assert.equal(shouldFoldPaste('x'.repeat(999)), false);
    assert.equal(shouldFoldPaste('x'.repeat(1000)), false);
    assert.equal(shouldFoldPaste('x'.repeat(1001)), true);
    assert.equal(shouldFoldPaste(''), false);
    assert.equal(shouldFoldPaste(null), false);
});

test('countPasteLines：兼容 CRLF/CR/LF、末尾换行不多算、空串算 1 行', () => {
    assert.equal(countPasteLines(''), 1);
    assert.equal(countPasteLines('a'), 1);
    assert.equal(countPasteLines('a\nb'), 2);
    assert.equal(countPasteLines('a\r\nb\rc\nd'), 4);
    assert.equal(countPasteLines('a\nb\n'), 2, '末尾换行不多算一行');
});

test('粘贴分派阈值：正文上限与附件单件上限同源', () => {
    assert.equal(PASTE_INLINE_MAX_CHARS, 100000, '单条消息正文上限');
    assert.equal(PASTE_ATTACH_MAX_CHARS, 65536, '文本附件单件上限（64KB）');
});

test('decidePasteAction：短文本原样、两档各自的附件行为', () => {
    const short = 'x'.repeat(1000);
    assert.equal(decidePasteAction(short, {mode: 'off'}), 'inline');
    assert.equal(decidePasteAction(short, {mode: 'attachment'}), 'inline');
    assert.equal(decidePasteAction('', {mode: 'off'}), 'inline');
    assert.equal(decidePasteAction(null, {mode: 'off'}), 'inline');
    const mid = 'x'.repeat(2000);
    // 显式 off：中等长度原样键入
    assert.equal(decidePasteAction(mid, {mode: 'off'}), 'inline');
    assert.equal(decidePasteAction(mid, {mode: 'collapse'}), 'attach');
    // attachment：转附件
    assert.equal(decidePasteAction(mid, {mode: 'attachment'}), 'attach');
    assert.equal(decidePasteAction(mid, {mode: 'bogus'}), 'attach');
    assert.equal(decidePasteAction(mid, undefined), 'attach');
    assert.equal(decidePasteAction('x'.repeat(8192), {mode: 'off'}), 'inline');
    assert.equal(decidePasteAction('x'.repeat(8193), {mode: 'off'}), 'attach');
    assert.equal(decidePasteAction('x', {mode: 'off', retainedChars: 99999}), 'inline');
    assert.equal(decidePasteAction('xy', {mode: 'off', retainedChars: 99999}), 'attach');
});

test('decidePasteAction：超过正文上限一律 file（off 档也不例外）', () => {
    const overflow = 'x'.repeat(PASTE_INLINE_MAX_CHARS + 1);
    for (const mode of AI_PASTE_MODES) {
        assert.equal(decidePasteAction(overflow, {mode}), 'file', mode + ' 超上限必须走落盘附件');
    }
    // 正文上限内，超出编辑器保护阈值也要避免浏览器做大段排版。
    assert.equal(decidePasteAction('x'.repeat(PASTE_INLINE_MAX_CHARS), {mode: 'off'}), 'file');
});

test('decidePasteAction：attachment 档超过附件单件上限改走 file，不静默截断', () => {
    assert.equal(decidePasteAction('x'.repeat(PASTE_ATTACH_MAX_CHARS), {mode: 'attachment'}), 'attach');
    assert.equal(decidePasteAction('x'.repeat(PASTE_ATTACH_MAX_CHARS + 1), {mode: 'attachment'}), 'file');
});

test('decidePasteAction：阈值可注入（便于单测与将来调参）', () => {
    // 折叠阈值固定 1000，故用 3000 字符样本；inlineMax / attachMax 可注入。
    assert.equal(decidePasteAction('x'.repeat(3000), {mode: 'attachment', inlineMax: 3000, attachMax: 2500}), 'file');
    assert.equal(decidePasteAction('x'.repeat(2000), {mode: 'attachment', inlineMax: 3000, attachMax: 2500}), 'attach');
    // 非法阈值回落默认值
    assert.equal(decidePasteAction('x'.repeat(2000), {mode: 'attachment', inlineMax: 0, attachMax: -1}), 'attach');
});

test('粘贴转附件带 source=previewKind 标记，供 chip / 卡片点开只读预览', () => {
    // ≤64KB：content 直接是正文（随消息走）
    assert.match(composerSrc, /kind: 'file', label, content: value, source: 'paste', previewKind: 'text'/);
    // >64KB：落盘 + 路径引用，content 只是说明；预览须按 path 读全文
    assert.match(composerSrc, /lines:\s*countPasteLines\(value\)/);
    assert.match(composerSrc, /content: pasteFileAttachmentText\(path, value\.length, textStats\.lines\)/);
    assert.match(composerSrc, /source: 'paste',\s*previewKind: 'text',/);
    // 输入区 file chip 绑定点击预览
    assert.match(composerSrc, /onFileClick: \(item: any\) => openAttachmentDoc && openAttachmentDoc\(item\)/);
});

test('落盘附件说明与超长占位：都写明字符数与路径', () => {
    const hint = pasteFileAttachmentText('D:/w/.cadt/tmp/paste/paste-1.txt', 120000, 3200);
    assert.match(hint, /120000 字符 \/ 3200 行/);
    assert.match(hint, /D:\/w\/\.cadt\/tmp\/paste\/paste-1\.txt/);
    assert.match(hint, /read_file/);
    const placeholder = pasteOverflowPlaceholder(120000);
    assert.match(placeholder, /120000/);
    assert.match(placeholder, /附件/);
});
