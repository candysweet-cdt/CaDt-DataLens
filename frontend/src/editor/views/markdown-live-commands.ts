// Markdown 即时编辑命令：加粗、标题级别、引用、列表与插入项的纯源码改写。
// 键盘与右键菜单共用同一套动作；每条命令返回一次可撤销的源码替换
// （start/end 为被替换的原文范围，insert 为新文本，caret 为替换后的源码偏移）。
// 撤销语义由调用方的 Ace 事务保证：一条命令只产生一次 writeSource。

export type SourceSpan = {start: number; end: number};
export type LiveCommandPatch = {start: number; end: number; insert: string; caret: number} | undefined;

// 标题标记：# 后必须跟空白或行尾（与 CommonMark 一致），避免把 `#标签` 这类正文剥坏。
const HEADING_RE = /^ {0,3}#{1,6}(?:[ \t]+|[ \t]*$)/;
// 列表标记：无序 [-+*] 或有序数字 + . / )，后跟空白或行尾。
const LIST_RE = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?:[ \t]+|[ \t]*$)/;
// 任务列表复选框：紧跟列表标记之后的 [ ] / [x]。
const TASK_RE = /^[ \t]*\[[ xX]\][ \t]+/;

/** 把 span 展开到完整行（含首尾行），返回该范围的偏移。 */
export function liveCommandLineRange(source: string, span: SourceSpan): {lineStart: number; lineEnd: number} {
    const start = Math.max(0, Math.min(source.length, span.start));
    const end = Math.max(start, Math.min(source.length, span.end));
    // 向前找行首：start 紧跟换行符时，行首就是 start 本身
    const lineStart = start > 0 ? source.lastIndexOf('\n', start - 1) + 1 : 0;
    // 选区恰好以换行结尾时不吞掉下一行
    const tail = end > start && source[end - 1] === '\n' ? end - 1 : end;
    let lineEnd = source.indexOf('\n', tail);
    if (lineEnd < 0) lineEnd = source.length;
    if (lineEnd < lineStart) lineEnd = lineStart;
    return {lineStart, lineEnd};
}

function commonPrefixLength(a: string, b: string): number {
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return i;
}

type LineRewriter = (line: string, index: number) => string;

/** 整组行改写：fn 一次拿到全部行（引用 / 列表要按整组状态判定补标记还是去标记）。 */
function rewriteAllLines(source: string, span: SourceSpan, fn: (lines: string[]) => string[]): LiveCommandPatch {
    const {lineStart, lineEnd} = liveCommandLineRange(source, span);
    const text = source.slice(lineStart, lineEnd);
    const next = fn(text.split('\n')).join('\n');
    if (next === text) return;
    const anchor = Math.min(Math.max(span.end, lineStart), lineEnd) - lineStart;
    const lcp = commonPrefixLength(text, next);
    const newPos = anchor <= lcp ? anchor : next.length - (text.length - anchor);
    const caret = lineStart + Math.max(0, Math.min(next.length, newPos));
    return {start: lineStart, end: lineEnd, insert: next, caret};
}

/**
 * 对 span 覆盖的整行范围逐行改写。光标锚点（span.end 钳制到行范围）按
 * 「公共前缀内不变、前缀改动后保持到行尾的距离」映射到新文本，保证一次撤销。
 */
function rewriteLines(source: string, span: SourceSpan, fn: LineRewriter): LiveCommandPatch {
    const {lineStart, lineEnd} = liveCommandLineRange(source, span);
    const text = source.slice(lineStart, lineEnd);
    const lines = text.split('\n');
    const nextLines = lines.map(fn);
    if (nextLines.every((line, i) => line === lines[i])) return;
    const anchor = Math.min(Math.max(span.end, lineStart), lineEnd) - lineStart;
    let caret = lineStart;
    let offset = 0;
    for (const [index, line] of lines.entries()) {
        const nextLine = nextLines[index];
        if (anchor <= offset + line.length) {
            const pos = anchor - offset;
            const lcp = commonPrefixLength(line, nextLine);
            const newPos = pos <= lcp ? pos : nextLine.length - (line.length - pos);
            caret = lineStart + offset + Math.max(0, Math.min(nextLine.length, newPos));
            break;
        }
        offset += line.length + 1;
    }
    return {start: lineStart, end: lineEnd, insert: nextLines.join('\n'), caret};
}

/** 行内标记（加粗 / 斜体 / 行内代码 / 下划线 / 删除线）：有选区包裹、已在标记对内摘除、无选区插入标记对。 */
function inlineMarkPatch(source: string, span: SourceSpan, open: string, close: string = open): LiveCommandPatch {
    const start = Math.max(0, Math.min(source.length, span.start));
    const end = Math.max(start, Math.min(source.length, span.end));
    const selected = source.slice(start, end);
    if (selected.length >= open.length + close.length && selected.startsWith(open) && selected.endsWith(close)) {
        const inner = selected.slice(open.length, selected.length - close.length);
        return {start, end, insert: inner, caret: start + inner.length};
    }
    if (source.slice(start - open.length, start) === open && source.slice(end, end + close.length) === close) {
        // 光标/选区恰好在标记对内：整体去掉标记，光标退到摘除点
        return {start: start - open.length, end: end + close.length, insert: selected, caret: start - open.length + selected.length};
    }
    if (start !== end) {
        return {start, end, insert: open + selected + close, caret: end + open.length + close.length};
    }
    return {start, end, insert: open + close, caret: start + open.length};
}

/** 清除选区内行内格式：成对剥掉 ** * ` ~~ [链接](目标) ![图像](目标) <u></u>（逐轮剥到稳定）。 */
function stripInlineFormat(text: string): string {
    let out = text;
    for (;;) {
        const next = out
            .replace(/\*\*([^*]+)\*\*/g, '$1')
            .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, '$1$2')
            .replace(/~~([^~]+)~~/g, '$1')
            .replace(/`([^`]+)`/g, '$1')
            .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
            .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
            .replace(/<u>([\s\S]*?)<\/u>/g, '$1');
        if (next === out) return next;
        out = next;
    }
}

function headingLevelOf(line: string): number {
    const m = /^ {0,3}(#{1,6})(?:[ \t]+|[ \t]*$)/.exec(line);
    return m ? m[1].length : 0;
}

function headingStepLine(line: string, delta: number): string {
    const current = headingLevelOf(line);
    const next = Math.min(6, Math.max(0, current + delta));
    return next === current ? line : headingLine(line, next);
}

function headingLine(line: string, level: number): string {
    const stripped = line.replace(HEADING_RE, '');
    if (level <= 0) return stripped;
    return '#'.repeat(Math.min(6, level)) + ' ' + stripped;
}

function listKindOf(line: string): 'blank' | 'other' | 'bullet' | 'ordered' | 'task' {
    if (!line.trim()) return 'blank';
    const marker = LIST_RE.exec(line)?.[0];
    if (!marker) return 'other';
    const rest = line.slice(marker.length);
    if (TASK_RE.test(rest)) return 'task';
    return /^\d/.test(marker.trimStart().replace(/^ {0,3}/, '')) ? 'ordered' : 'bullet';
}

function stripListMarker(line: string): string {
    return line.replace(LIST_RE, '').replace(TASK_RE, '');
}

function listLines(lines: string[], kind: 'bullet' | 'ordered' | 'task'): string[] {
    const stripped = lines.map(stripListMarker);
    // 全部非空行都已是目标类型 → 去掉标记；否则补上标记
    const allTarget = lines.every(line => {
        const kindOf = listKindOf(line);
        return kindOf === kind || kindOf === 'blank';
    });
    return stripped.map((line, index) => {
        if (allTarget) return line;
        const marker = kind === 'bullet' ? '- ' : kind === 'task' ? '- [ ] ' : (index + 1) + '. ';
        return marker + line;
    });
}

function blockquoteLines(lines: string[]): string[] {
    const quoted = lines.every(line => !line.trim() || /^ {0,3}>/.test(line));
    return lines.map(line => quoted ? line.replace(/^ {0,3}>[ \t]?/, '') : (line.trim() ? '> ' + line : '>'));
}

/** 在 span 处插入整块内容，前后自动补齐空行；caretOffset 为块内光标落点。 */
function insertBlockPatch(source: string, span: SourceSpan, block: string, caretOffset: number): LiveCommandPatch {
    const start = Math.max(0, Math.min(source.length, span.start));
    const end = Math.max(start, Math.min(source.length, span.end));
    const before = source.slice(0, start);
    const after = source.slice(end);
    const padBefore = before && !before.endsWith('\n\n') ? (before.endsWith('\n') ? '\n' : '\n\n') : '';
    const padAfter = after && !after.startsWith('\n\n') ? (after.startsWith('\n') ? '\n' : '\n\n') : '';
    return {
        start, end,
        insert: padBefore + block + padAfter,
        caret: start + padBefore.length + caretOffset,
    };
}

const CARET = '\u0000';

/** 模板里的 \u0000 是光标落点标记，返回剥掉标记的模板与落点偏移。 */
function withCaret(template: string): {text: string; caret: number} {
    const at = template.indexOf(CARET);
    return {text: template.replace(CARET, ''), caret: at < 0 ? template.length : at};
}

/**
 * 在块边界上方 / 下方加一个空段落行（「上方段落 / 下方段落」）。
 * 插入点是块的首尾，光标落在新空行上；由视图用块边界调用并走整篇重绘。
 */
export function insertParagraphAround(source: string, bounds: SourceSpan, where: 'above' | 'below'):
    {start: number; end: number; insert: string; caret: number} {
    const start = Math.max(0, Math.min(source.length, bounds.start));
    const end = Math.max(start, Math.min(source.length, bounds.end));
    const pos = where === 'above' ? start : end;
    return {start: pos, end: pos, insert: '\n', caret: where === 'above' ? pos : pos + 1};
}

const TABLE_TEMPLATE = [
    '| 列 1 | 列 2 | 列 3 |',
    '| --- | --- | --- |',
    '| ' + CARET + '内容 | 内容 | 内容 |',
].join('\n');

const CODE_TEMPLATE = ['```text', CARET + '代码', '```'].join('\n');

const MATH_TEMPLATE = ['$$', CARET + '公式', '$$'].join('\n');

/**
 * 即时编辑命令分派。command 与右键菜单 / 快捷键共用命名；
 * 返回 undefined 表示命令在该上下文不可用（调用方保持原状并继续全局处理）。
 */
export function applyLiveCommand(command: string, source: string, span: SourceSpan, args?: any): LiveCommandPatch {
    switch (command) {
        case 'bold': return inlineMarkPatch(source, span, '**');
        case 'italic': return inlineMarkPatch(source, span, '*');
        case 'inline-code': return inlineMarkPatch(source, span, '`');
        // 下划线用 <u>（CommonMark 无原生语法；编辑器预览放行 HTML，DOMPurify 保留 u 标签）
        case 'underline': return inlineMarkPatch(source, span, '<u>', '</u>');
        case 'strike': return inlineMarkPatch(source, span, '~~');
        case 'clear-format': {
            // 清除格式需要非空选区（无选区时没有作用范围，拒判放行全局键位）
            if (span.start === span.end) return;
            return rewriteLines(source, span, stripInlineFormat);
        }
        case 'heading': return rewriteLines(source, span, line => headingLine(line, Number(args?.level ?? 0)));
        // 标题升降级（Typora Ctrl+= / Ctrl+-）：逐行在当前级别上 ±1，0 与 6 处钳制
        case 'heading-up': return rewriteLines(source, span, line => headingStepLine(line, 1));
        case 'heading-down': return rewriteLines(source, span, line => headingStepLine(line, -1));
        case 'blockquote': return rewriteAllLines(source, span, blockquoteLines);
        case 'bullet-list': return rewriteAllLines(source, span, lines => listLines(lines, 'bullet'));
        case 'ordered-list': return rewriteAllLines(source, span, lines => listLines(lines, 'ordered'));
        case 'task-list': return rewriteAllLines(source, span, lines => listLines(lines, 'task'));
        case 'indent': return rewriteLines(source, span, line => (line.trim() ? '  ' + line : line));
        case 'outdent': return rewriteLines(source, span, line => line.replace(/^(?: {1,2}|\t)/, ''));
        case 'horizontal-rule': return insertBlockPatch(source, span, '---', 3);
        case 'link': {
            const start = span.start;
            const selected = source.slice(span.start, span.end);
            if (selected) return {start: span.start, end: span.end, insert: '[' + selected + '](目标地址)', caret: start + selected.length + 3};
            return {start, end: span.end, insert: '[标题](目标地址)', caret: start + 4};
        }
        case 'link-ref': {
            // 引用式链接：正文处放 [文字][标签]，定义行追加到文末；
            // 正文与定义一次替换完成（单次撤销），光标落在定义的目标地址上。
            // 文档已有同名定义时自动换名（引用2 / 引用3 …），避免定义撞车（审查 🟡6）
            const selected = source.slice(span.start, span.end);
            let label = '引用';
            for (let n = 2; source.includes('[' + label + ']:'); n++) label = '引用' + n;
            const inline = '[' + (selected || '标题') + '][' + label + ']';
            const def = '\n\n[' + label + ']: 目标地址';
            const rest = source.slice(span.end);
            return {
                start: span.start, end: source.length,
                insert: inline + rest + def,
                caret: span.start + inline.length + rest.length + def.indexOf('目标地址'),
            };
        }
        case 'image': {
            const start = span.start;
            const selected = source.slice(span.start, span.end);
            if (selected) return {start: span.start, end: span.end, insert: '![' + selected + '](目标地址)', caret: start + selected.length + 4};
            return {start, end: span.end, insert: '![图片](目标地址)', caret: start + 5};
        }
        case 'table': {
            const made = withCaret(TABLE_TEMPLATE);
            return insertBlockPatch(source, span, made.text, made.caret);
        }
        case 'code-block': {
            const made = withCaret(CODE_TEMPLATE);
            return insertBlockPatch(source, span, made.text, made.caret);
        }
        case 'math-block': {
            const made = withCaret(MATH_TEMPLATE);
            return insertBlockPatch(source, span, made.text, made.caret);
        }
        case 'insert': {
            const insert = String(args ?? '');
            return {start: span.start, end: span.end, insert, caret: span.start + insert.length};
        }
        default: return;
    }
}
