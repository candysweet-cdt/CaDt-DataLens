// ai-file-tools.js：AI 文件类工具的纯函数（read_file 窗口切片 / edit_file 定位 /
// search_text 通配过滤 / list_dir 人类可读大小 / browser_navigate 的 file:// 解析）。
// ai-panel.js 超线只减不增，这些逻辑从 executeTool 各 case 抽到这里，
// 配套测试见 ai-file-tools.test.ts。
import {formatBytes} from '../../core/humanize.ts';
import {isWorkspaceQualifiedPath} from '../../core/workspace/workspace-profile-path.ts';
import type {WorkspaceProfile} from '../../core/workspace/workspace-profile-path.ts';
// 群聊的限定路径解析与 AI 侧共用同一内核（正向解析 + 拒绝口径单一来源）。
import {resolveWorkspacePathBindingInProfile} from '../core/ai-workspace-paths.ts';

export const AI_READ_MAX_CHARS = 64 << 10;
// 低于此值的字符模式 limit 几乎都是把 limit 误当行数（实测全库 read_file 调用里
// 59% 的小 limit 落在 5~90，正是「读前 N 行」的量级）。截断时据此给模型一条纠偏提示。
export const AI_SUSPECT_LINE_LIMIT = 256;

// —— read_file ——

// ===== 读窗口与目录树（normalizeReadWindow / readWindowOf / renderDirTreeText） =====
// 归一化读取窗口参数：字符模式（offset/limit）与行号模式（startLine/endLine）互斥。
// 不变量不满足时 throw，错误消息会作为工具结果回给模型。
// 口径（① 已是工具描述的公开口径；②③ 不写进描述以防模型滥用）：
// ① 完整 startLine+endLine 又带了 offset 和/或 limit（多为 schema 默认值兜底，四参数全填
//    实测很常见）——行范围已给全，offset/limit 一律忽略，仅带一条 warning 提示下次别带。
//    工具描述明说「both startLine and endLine are given → offset/limit are ignored」，
//    执行体与描述、与 canonicalizeToolArgs 必须同一口径（旧逻辑四参数全填报错，模型按描述
//    理解「会被忽略」照样全填，连错 5 次被熔断）。
// ② startLine+limit 无 endLine/offset——startLine 已表明行模式，limit 是行数意图，
//    静默转 endLine=startLine+limit-1（不回 warning，避免模型学会依赖此兜底）。
// ③ 0 / 非正数是模型表达「不传」的惯用写法（实测四参数全填后再把值改成 0）：
//    只有有效值（行号 ≥1、offset >0、limit ≥1）才算意图。行号全 0 + 有效字符分页 → 走字符
//    模式（不能被 0 填充的行号参数吞掉 offset/limit，否则分页永远从头读、形成新循环）；
//    全部为 0 → 按行号默认读到文件末尾。
export type NormalizedReadWindow = {
    mode: 'lines' | 'chars';
    startLine?: number | null;
    endLine?: number | null;
    offset?: number;
    limit?: number;
    warning?: string;
};

export type ReadWindowIssueCode = 'READ_RANGE_REVERSED' | 'READ_WINDOW_CONFLICT' | 'READ_LIMIT_INVALID';

export interface ReadWindowIssue {
    code: ReadWindowIssueCode;
    rule: string;
    fields: string[];
    message: string;
    suggestedArguments?: Record<string, unknown>;
    removeFields?: string[];
    keepFields?: string[];
    examples?: Array<Record<string, unknown>>;
}

export type ReadWindowInspection =
    | {ok: true; window: NormalizedReadWindow}
    | {ok: false; issue: ReadWindowIssue};

class ReadWindowValidationError extends Error {
    issue: ReadWindowIssue;

    constructor(issue: ReadWindowIssue) {
        super(issue.message);
        this.issue = issue;
    }
}

function readIssue(
    code: ReadWindowIssueCode,
    rule: string,
    fields: string[],
    message: string,
    extra?: {
        suggestedArguments?: Record<string, unknown>;
        removeFields?: string[];
        keepFields?: string[];
        examples?: Array<Record<string, unknown>>;
    },
): ReadWindowValidationError {
    return new ReadWindowValidationError({code, rule, fields, message, ...extra});
}

function readNumOf(value: any): number | null {
    if (value == null) return null;
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n) : null;
}

function readWindowExample(kind: 'lines' | 'chars'): Record<string, unknown> {
    // 错误文本会进入模型上下文与日志，示例只放占位路径，不回显真实路径。
    return kind === 'lines'
        ? {path: 'path/to/file', startLine: 1, endLine: 130}
        : {path: 'path/to/file', offset: 0, limit: 8000};
}

function normalizeLineWindow(raw: any): NormalizedReadWindow {
    const startLine = Math.max(1, readNumOf(raw.startLine) || 1);
    let endLine: any = readNumOf(raw.endLine);
    if (endLine == null || endLine < 1) endLine = null;
    if (endLine != null && endLine < startLine) {
        throw readIssue('READ_RANGE_REVERSED', 'read_range_reversed', ['startLine', 'endLine'],
            'endLine（' + endLine + '）不能小于 startLine（' + startLine + '）', {
                keepFields: ['startLine'], removeFields: ['endLine'], suggestedArguments: {startLine},
            });
    }
    return {mode: 'lines', startLine, endLine};
}

function normalizeCharWindow(raw: any): NormalizedReadWindow {
    let offset = Math.round(Number(raw.offset) || 0);
    if (!Number.isFinite(offset) || offset < 0) offset = 0;
    const limit = raw.limit == null ? AI_READ_MAX_CHARS : Math.round(Number(raw.limit));
    if (!Number.isFinite(limit) || limit < 1) {
        throw readIssue('READ_LIMIT_INVALID', 'read_limit_invalid', ['limit'],
            'limit 至少为 1（当前不传即默认上限 ' + AI_READ_MAX_CHARS + '）', {
                removeFields: ['limit'],
                suggestedArguments: {offset, limit: AI_READ_MAX_CHARS},
                examples: [readWindowExample('chars')],
            });
    }
    return {mode: 'chars', offset, limit: Math.min(limit, AI_READ_MAX_CHARS)};
}

function normalizeReadWindowInner(input?: any): NormalizedReadWindow {
    const raw = input || {};
    const hasChars = raw.offset != null || raw.limit != null;
    const hasLines = raw.startLine != null || raw.endLine != null;
    if (hasChars && hasLines) {
        const startNum = readNumOf(raw.startLine);
        const endNum = readNumOf(raw.endLine);
        const offNum = readNumOf(raw.offset);
        const limNum = readNumOf(raw.limit);
        const lineEffective = (startNum != null && startNum >= 1) || (endNum != null && endNum >= 1);
        const charEffective = (offNum != null && offNum > 0) || (limNum != null && limNum >= 1);
        if (lineEffective) {
            const warning = '已按 startLine/endLine 读取，忽略同时传入的 offset/limit（两者互斥；下次只传行号即可）';
            // 完整行范围（两个字段都给了且 endLine 有效）：行号优先——offset/limit 无论给了几个
            // 都视为冗余参数忽略，附纠偏警告（warning 由 readWindowOf 并入 hint 回给模型）。
            if (raw.startLine != null && endNum != null && endNum >= 1) {
                const startLine = Math.max(1, startNum || 1);
                if (endNum < startLine) {
                    throw readIssue('READ_RANGE_REVERSED', 'read_range_reversed', ['startLine', 'endLine'],
                        'endLine（' + endNum + '）不能小于 startLine（' + startLine + '）', {
                            keepFields: ['startLine'], removeFields: ['endLine'], suggestedArguments: {startLine},
                        });
                }
                return {mode: 'lines', startLine, endLine: endNum, warning};
            }
            // startLine + limit（无有效 endLine/offset）：startLine 已锁定行模式，此时 limit
            // 必是行数意图（实测 32 次里 31 次 limit<256）。静默转 endLine，不回 warning——
            // 这是兜底而非公开能力，写进提示会让模型故意混参数来「省事」。
            if (startNum != null && startNum >= 1 && limNum != null && limNum >= 1
                && (endNum == null || endNum < 1) && (offNum == null || offNum <= 0)) {
                return {mode: 'lines', startLine: startNum, endLine: startNum + limNum - 1};
            }
            // 行号意图有效、字符参数只是 0 填充：按行号读取。
            if (!charEffective) {
                const startLine = Math.max(1, startNum || 1);
                const endLine: any = endNum != null && endNum >= 1 ? endNum : null;
                if (endLine != null && endLine < startLine) {
                    throw readIssue('READ_RANGE_REVERSED', 'read_range_reversed', ['startLine', 'endLine'],
                        'endLine（' + endLine + '）不能小于 startLine（' + startLine + '）', {
                            keepFields: ['startLine'], removeFields: ['endLine'], suggestedArguments: {startLine},
                        });
                }
                return {mode: 'lines', startLine, endLine, warning};
            }
            const fields = ['startLine', 'endLine', 'offset', 'limit'].filter((key) => raw[key] != null);
            const examples = [readWindowExample('lines'), readWindowExample('chars')];
            const suggestedArguments: Record<string, unknown> = {startLine: Math.max(1, startNum || 1)};
            if (endNum != null && endNum >= 1) suggestedArguments.endLine = endNum;
            throw readIssue('READ_WINDOW_CONFLICT', 'read_window_mixed', fields,
                'offset/limit 与 startLine/endLine 不能混用：字符分页用 offset+limit，按行读取用 startLine+endLine（正确示例：'
                + JSON.stringify(examples[0]) + ' 或 ' + JSON.stringify(examples[1])
                + '）。参数设为 0 仍算传入，必须删除整个字段', {
                    examples,
                    keepFields: ['startLine', 'endLine'],
                    removeFields: ['offset', 'limit'],
                    suggestedArguments,
                });
        }
        if (charEffective) return normalizeCharWindow(raw);
        // 行号与字符参数全为 0/无效：视为都没传，按行号默认读到末尾。
        return normalizeLineWindow(raw);
    }
    if (hasLines) return normalizeLineWindow(raw);
    return normalizeCharWindow(raw);
}

/** 结构化检查读取窗口，不抛错；执行体、契约和指纹共用同一归一实现。 */
export function inspectReadWindow(input?: any): ReadWindowInspection {
    try {
        return {ok: true, window: normalizeReadWindowInner(input)};
    } catch (error) {
        if (error instanceof ReadWindowValidationError) return {ok: false, issue: error.issue};
        throw error;
    }
}

export function normalizeReadWindow(input?: any): NormalizedReadWindow {
    const checked = inspectReadWindow(input);
    if (!checked.ok) {
        const error = new Error(checked.issue.message) as Error & {issue?: ReadWindowIssue};
        error.issue = checked.issue;
        throw error;
    }
    return checked.window;
}

// 首行容不下行号前缀时改用原文。续读 offset 按原字符串计，保留 CRLF 的两个字符。
function longLineWindow(lines: string[], lineNo: number, line: string, warning: string) {
    let offset = 0;
    for (let i = 0; i < lineNo - 1; i++) offset += lines[i].length + 1;
    const text = line.slice(0, AI_READ_MAX_CHARS);
    const truncated = text.length < line.length;
    const nextOffset = offset + text.length;
    const more = lineNo < lines.length;
    const hint = warning + '第 ' + lineNo + ' 行过长，已省略行号前缀。' +
        (truncated ? '已截断，继续读请用字符模式 offset=' + nextOffset : more ? '后续行请用 startLine=' + (lineNo + 1) : '');
    return {text, hint, targetLine: lineNo, startLine: null, endLine: null,
        nextStartLine: null, nextOffset, truncated, totalLines: lines.length};
}

// 按归一化参数切窗口。行号模式输出带右对齐行号 + tab 前缀（对齐编辑器行号；
// 仅供模型引用，edit_file 的 oldString 用不含前缀的原文），截断时给出续读提示。
export function readWindowOf(text?: any, params?: any) {
    const raw = String(text == null ? '' : text);
    const p = params;
    if (p.mode === 'lines') {
        // 与编辑器行号一致：按 \n 切，文件以换行结尾时最后一段不算一行
        const lines = raw.split('\n');
        if (lines.length && lines[lines.length - 1] === '') lines.pop();
        const totalLines = lines.length;
        const startLine = Math.min(p.startLine, Math.max(1, totalLines));
        const endLine = Math.min(p.endLine == null ? totalLines : p.endLine, totalLines);
        const warn = p.warning ? p.warning + '\n' : '';
        if (p.startLine > totalLines) {
            return {text: '', hint: warn + '行号超出范围：文件共 ' + totalLines + ' 行', targetLine: totalLines,
                startLine: null, endLine: null, truncated: false, nextStartLine: null, totalLines};
        }
        const width = String(totalLines).length;
        let out = '';
        let truncated = false;
        let nextStartLine: any = null;
        for (let i = startLine; i <= endLine; i++) {
            const line = lines[i - 1].replace(/\r$/, '');
            const piece = String(i).padStart(width) + '\t' + line + '\n';
            if (out.length + piece.length > AI_READ_MAX_CHARS) {
                // 一行本身超预算时，重复请求同一 startLine 永远无法前进。
                if (!out) return longLineWindow(lines, i, line, warn);
                truncated = true;
                nextStartLine = i;
                break;
            }
            out += piece;
        }
        if (!out) out = '（空行区间）\n';
        const hint = warn + (truncated ? '…（已截断，继续读请 startLine=' + nextStartLine + '）' : '');
        return {text: out, hint, targetLine: startLine, startLine, endLine: truncated ? nextStartLine - 1 : endLine,
            truncated, nextStartLine, totalLines};
    }
    // 字符模式：无前缀，保持历史输出格式
    const offset = Math.min(p.offset, raw.length);
    const slice = raw.slice(offset, offset + p.limit);
    const truncated = offset + slice.length < raw.length;
    const targetLine = offset > 0 ? (raw.slice(0, offset).match(/\n/g) || []).length + 1 : 1;
    let hint = '';
    if (truncated) {
        hint = '…（已截断，继续读请 offset=' + (offset + slice.length) + '）';
        // 纠偏：limit 是字符数不是行数。极小的 limit 几乎都是模型想读「前 N 行」——
        // 只回了 N 个字符会让它以为文件残缺，转而反复换参数（实测多会话踩坑）。
        if (p.limit < AI_SUSPECT_LINE_LIMIT) {
            hint += '\n提示：limit 按字符计（本次 ' + p.limit + ' 字符，不是 ' + p.limit +
                ' 行）。要按行读请改用 startLine/endLine；要读一大段就用 limit=8000 以上。';
        }
    } else if (offset > 0 && !raw.length) hint = '（空文件）';
    else if (offset >= raw.length && raw.length) hint = '（offset 已到文件末尾，共 ' + raw.length + ' 字符）';
    return {text: slice, hint, targetLine, startLine: null, endLine: null,
        truncated, nextOffset: offset + slice.length, totalLines: null};
}

// —— edit_file ——

// 编辑匹配的降级策略：精确优先，失败才逐级降级（见 locateEditTarget 注释）。
export type EditMatchStrategy = 'exact' | 'crlf' | 'normalized' | 'line-trim';

// 字符变体折叠表：弯引号 / 破折号 / 不换行空格等 Unicode 变体 → ASCII 对应字符。
// 必须是「单字符 → 单字符」的等长映射，折叠后的命中偏移才能直接映射回原文。
const EDIT_FOLD_CHARS: Record<string, string> = {
    '\u2018': "'", '\u2019': "'", '\u201A': "'", '\u201B': "'", '\u2032': "'",
    '\u201C': '"', '\u201D': '"', '\u201E': '"', '\u201F': '"', '\u2033': '"',
    '\u2010': '-', '\u2011': '-', '\u2012': '-', '\u2013': '-', '\u2014': '-', '\u2015': '-', '\u2212': '-',
    '\u00A0': ' ', '\u2000': ' ', '\u2001': ' ', '\u2002': ' ', '\u2003': ' ', '\u2004': ' ', '\u2005': ' ',
    '\u2006': ' ', '\u2007': ' ', '\u2008': ' ', '\u2009': ' ', '\u200A': ' ', '\u202F': ' ', '\u205F': ' ', '\u3000': ' ',
};
const EDIT_FOLD_RE = /[\u2018\u2019\u201A\u201B\u2032\u201C\u201D\u201E\u201F\u2033\u2010-\u2015\u2212\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const EDIT_FOLD_TEST_RE = /[\u2018\u2019\u201A\u201B\u2032\u201C\u201D\u201E\u201F\u2033\u2010-\u2015\u2212\u00A0\u2000-\u200A\u202F\u205F\u3000]/;

/** 把引号/破折号/空格的 Unicode 变体折叠成 ASCII。等长替换，不改变长度与换行。 */
export function foldEditChars(value?: any): string {
    const text = String(value == null ? '' : value);
    if (!EDIT_FOLD_TEST_RE.test(text)) return text;
    return text.replace(EDIT_FOLD_RE, (ch) => EDIT_FOLD_CHARS[ch] || ch);
}

function findEditOccurrences(hay: string, needle: string): number[] {
    const out: number[] = [];
    if (!needle) return out;
    let at = hay.indexOf(needle);
    while (at >= 0) {
        out.push(at);
        at = hay.indexOf(needle, at + needle.length);
    }
    return out;
}

// 按升序偏移逐个替换（倒序拼接，偏移不会互相影响）。
function spliceEditMatches(source: string, offsets: number[], needleLength: number, replacement: string): string {
    let out = source;
    for (let i = offsets.length - 1; i >= 0; i--) {
        const at = offsets[i];
        out = out.slice(0, at) + replacement + out.slice(at + needleLength);
    }
    return out;
}

type EditTextLine = {start: number; end: number; contentEnd: number; text: string};

// 按物理行切分（保留每行起止偏移；text 不含行尾的 \r\n / \n）。
function splitEditLines(text: string): EditTextLine[] {
    const lines: EditTextLine[] = [];
    let start = 0;
    while (start < text.length) {
        const nl = text.indexOf('\n', start);
        const hasNl = nl >= 0;
        const end = hasNl ? nl + 1 : text.length;
        let contentEnd = hasNl ? nl : text.length;
        if (contentEnd > start && text[contentEnd - 1] === '\r') contentEnd--;
        lines.push({start, end, contentEnd, text: text.slice(start, contentEnd)});
        if (!hasNl) break;
        start = end;
    }
    return lines;
}

// 行尾空白归一化候选：要求整行块逐行相等（字符变体折叠 + trimEnd），
// 返回原文偏移区间列表（重叠候选去重）。
function findLineTrimCandidates(text: string, oldString: string): Array<{start: number; end: number}> {
    const trailingNewline = oldString.endsWith('\n');
    const expected = oldString.split(/\r?\n/);
    if (trailingNewline) expected.pop();
    if (!expected.length || (expected.length === 1 && expected[0] === '')) return [];
    const want = expected.map((line) => foldEditChars(line).replace(/\s+$/, ''));
    const lines = splitEditLines(text);
    const raw: Array<{start: number; end: number}> = [];
    for (let i = 0; i + want.length <= lines.length; i++) {
        let ok = true;
        for (let j = 0; j < want.length; j++) {
            const actual = foldEditChars(lines[i + j].text).replace(/\s+$/, '');
            if (actual !== want[j]) {
                ok = false;
                break;
            }
        }
        if (!ok) continue;
        const first = lines[i];
        const last = lines[i + want.length - 1];
        raw.push({start: first.start, end: trailingNewline ? last.end : last.contentEnd});
    }
    const out: Array<{start: number; end: number}> = [];
    for (const candidate of raw) {
        const prev = out[out.length - 1];
        if (prev && candidate.start < prev.end) continue;
        out.push(candidate);
    }
    return out;
}

// 定位 oldString 并返回替换后的全文。精确匹配优先；精确失败才按「保守降级」逐级尝试：
//   ① CRLF：文件是 CRLF、oldString 只写了 LF 时按文件换行重试（既有行为）；
//   ② 字符变体归一化：弯引号 / 破折号 / 不换行空格等 Unicode 变体折叠成 ASCII 后寻址
//      （等长折叠，命中偏移映射回原文，只替换命中的原文区间）；
//   ③ 行尾空白归一化：整行块逐行 trimEnd 后比较，忽略行尾多/少的空格与制表符。
// 降级匹配同样要求唯一命中（replaceAll=true 才允许多处，但行尾空白归一化不参与 replaceAll
// 批量替换，避免匹配面被悄悄放大）；命中后通过 strategy 告知调用方在回执里注明匹配方式。
// 默认要求恰好命中一处。返回 {next, count, needle, replacement, strategy} 或 {error}。
export function locateEditTarget(text?: any, oldString?: any, newString?: any, replaceAll?: any) {
    const source = String(text == null ? '' : text);
    const oldText = String(oldString == null ? '' : oldString);
    const newText = String(newString == null ? '' : newString);
    const tryExact = (needle: string, replacement: string, strategy: EditMatchStrategy) => {
        const offsets = findEditOccurrences(source, needle);
        if (!offsets.length) return null;
        if (offsets.length > 1 && !replaceAll) {
            return {error: 'oldString 多处命中（' + offsets.length + ' 处），请提供更长的唯一上下文，或传 replaceAll=true 全部替换'};
        }
        return {
            next: spliceEditMatches(source, offsets, needle.length, replacement),
            count: offsets.length,
            needle: source.slice(offsets[0], offsets[0] + needle.length),
            replacement,
            strategy,
        };
    };
    const exact = tryExact(oldText, newText, 'exact');
    if (exact) return exact;
    const textHasCrlf = source.includes('\r\n');
    const crlfNeedle = textHasCrlf && !oldText.includes('\r') ? oldText.replace(/\r?\n/g, '\r\n') : oldText;
    const crlfReplacement = textHasCrlf && !oldText.includes('\r') ? newText.replace(/\r?\n/g, '\r\n') : newText;
    if (crlfNeedle !== oldText) {
        const crlf = tryExact(crlfNeedle, crlfReplacement, 'crlf');
        if (crlf) return crlf;
    }
    const foldedSource = foldEditChars(source);
    const tryFolded = (needle: string, replacement: string) => {
        const foldedNeedle = foldEditChars(needle);
        if (!foldedNeedle) return null;
        // 两边都没有可折叠字符时这一步与精确匹配完全等价，跳过省一次全量扫描
        if (foldedNeedle === needle && foldedSource === source) return null;
        const offsets = findEditOccurrences(foldedSource, foldedNeedle);
        if (!offsets.length) return null;
        if (offsets.length > 1 && !replaceAll) {
            return {error: 'oldString 经引号/空白变体归一化后多处命中（' + offsets.length + ' 处），请提供更长的唯一上下文，或传 replaceAll=true 全部替换'};
        }
        return {
            next: spliceEditMatches(source, offsets, foldedNeedle.length, replacement),
            count: offsets.length,
            needle: source.slice(offsets[0], offsets[0] + foldedNeedle.length),
            replacement,
            strategy: 'normalized' as EditMatchStrategy,
        };
    };
    const normalized = tryFolded(oldText, newText);
    if (normalized) return normalized;
    if (crlfNeedle !== oldText) {
        const normalizedCrlf = tryFolded(crlfNeedle, crlfReplacement);
        if (normalizedCrlf) return normalizedCrlf;
    }
    if (oldText) {
        const candidates = findLineTrimCandidates(source, oldText);
        if (candidates.length) {
            if (replaceAll) {
                return {error: 'oldString 仅在忽略行尾空白后命中（' + candidates.length + ' 处），replaceAll 不支持空白归一化批量替换，请按原文逐字复制后重试'};
            }
            if (candidates.length > 1) {
                return {error: 'oldString 经行尾空白归一化后多处命中（' + candidates.length + ' 处），请提供更长的唯一上下文'};
            }
            const hit = candidates[0];
            return {
                next: source.slice(0, hit.start) + crlfReplacement + source.slice(hit.end),
                count: 1,
                needle: source.slice(hit.start, hit.end),
                replacement: crlfReplacement,
                strategy: 'line-trim' as EditMatchStrategy,
            };
        }
    }
    return {error: '未找到 oldString，请先 read_file 并逐字复制（注意缩进与换行）（已尝试精确匹配、引号/空白变体与行尾空白归一化）'};
}

// —— list_dir ——

// 字节数的人类可读形式（1024 基，紧凑无空格、去尾零）—— 格式化实现统一到 core/humanize.js。
// 保留旧守卫：非有限值/负数返回空串，调用方据此不显示大小（喂给模型的工具输出里显示「0B」会误导）。
export function humanSizeBytes(n?: any) {
    const v = Number(n);
    if (!Number.isFinite(v) || v < 0) return '';
    return formatBytes(v, {compact: true});
}

// list_dir 递归树（Go ReadDirTree 的结果）→ ├──/└── 文本。目录名带 / 后缀，
// 文件带人类可读大小；Omitted 目录补一行「…（还有条目未列出）」。
// 节点结构见 app_fs.go DirTreeNode；nodes 传 null 时返回占位（空目录）。
export function renderDirTreeText(nodes?: any) {
    const lines: any[] = [];
    const walk = (children?: any, prefix?: any) => {
        const list = Array.isArray(children) ? children : [];
        for (let i = 0; i < list.length; i++) {
            const node = list[i] || {};
            const last = i === list.length - 1;
            const branch = last ? '└── ' : '├── ';
            if (node.isDir) {
                lines.push(prefix + branch + (node.name || '') + '/');
            } else {
                const sizeText = humanSizeBytes(node.size);
                lines.push(prefix + branch + (node.name || '') + (sizeText ? '（' + sizeText + '）' : ''));
            }
            if (node.isDir && Array.isArray(node.children) && node.children.length) {
                walk(node.children, prefix + (last ? '    ' : '│   '));
            }
            if (node.isDir && node.omitted) {
                lines.push(prefix + (last ? '    ' : '│   ') + '…（还有条目未列出）');
            }
        }
    };
    walk(nodes, '');
    return lines;
}

// —— search_text ——

// ===== 路径匹配与规范化（globMatchPath / attachmentPathHint / normalizeLocalFilePath / normalizeFileUrlTarget） =====
// 文件名/相对路径通配：* 任意串、** 跨目录、? 单字符（都不跨 /，** 除外）；
// **/ 可匹配「零个目录段」（src/**/*.js 命中 src/a.js）；模式含 / 时匹配相对路径，
// 否则匹配文件名；大小写不敏感（Windows 语义）。Go 侧 globMatchPath 与本函数同规则。
export function globMatchPath(pattern?: any, relPath?: any, name?: any) {
    const pat = String(pattern || '').trim();
    if (!pat) return true;
    const subject = String(relPath || '').replace(/\\/g, '/');
    const target = pat.includes('/') ? subject : String(name || subject.split('/').pop() || '');
    const wildcard = pat.replace(/\*\*\//g, '\u0001').replace(/\*\*/g, '\u0000');
    let re = '';
    for (const ch of wildcard) {
        if (ch === '\u0001') re += '(?:.*/)?';
        else if (ch === '\u0000') re += '.*';
        else if (ch === '*') re += '[^/]*';
        else if (ch === '?') re += '[^/]';
        else re += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    try {
        return new RegExp('^' + re + '$', 'i').test(target);
    } catch (e: any) {
        // 非法模式按「不过滤」处理，避免一次坏参数把搜索整个打挂
        return true;
    }
}

// —— 附件路径引用（非文本文件不读内容，只投递路径 + 读法）——

// 按扩展名给出的处理建议。对齐 ZCode 的 resolvedPathReferenceAttachment：
// 二进制/超大文件既不原样传（会炸上下文）也不静默丢弃（用户以为发过去了），
// 而是让模型拿路径 + 明确的读法自己去取。
const ATTACHMENT_HINTS = [
    {ext: ['pdf'], how: '用 ocr 工具识别其中的文字（扫描件用 rich_layout_recognition），或加载 pdf 技能处理'},
    {ext: ['docx', 'xlsx', 'pptx'], how: '用 read_file 读取：应用会提取文字（docx 出标题/段落/表格，xlsx 出值表格，pptx 按页）'},
    {ext: ['doc', 'xls', 'ppt'], how: '旧版 Office 二进制格式：用 read_file 无法提取，请先在应用里另存为新格式，或加载 docx 技能处理'},
    {ext: ['zip', 'tar', 'gz', 'tgz', 'bz2'], how: '用 read_file 列条目（不落盘）；需要内容先解压到 .cadt/tmp/ 再读'},
    {ext: ['xz', '7z', 'rar'], how: '先用命令解压到 .cadt/tmp/ 再看里面的文件'},
    {ext: ['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'svg'], how: '用 read_image 工具把画面附加到对话'},
    {ext: ['mp4'], how: '用 read_video 工具把视频附加到对话（需 OpenAI 兼容协议）'},
    {ext: ['mp3', 'wav', 'm4a', 'ogg', 'flac'], how: '用 text_to_speech 之外的路径无法直接听，可先用命令转文字再 read_file'},
];

// attachmentPathHint(path, reason) → 注入 <attachments> 的说明文本。
// reason: 'binary'（二进制不可当文本读）| 'large'（超过文本读取上限）。
// 返回空串表示路径为空（调用方据此跳过）。
export function attachmentPathHint(path?: any, reason?: any) {
    const clean = String(path || '').trim();
    if (!clean) return '';
    const name = clean.replace(/\\/g, '/').split('/').pop() || clean;
    const dot = name.lastIndexOf('.');
    const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
    const matched = ATTACHMENT_HINTS.find((entry?: any) => entry.ext.includes(ext));
    const how = matched
        ? matched.how
        : '用 read_file 工具读取（若是二进制，改用对应技能或命令处理）';
    const why = reason === 'large' ? '超过文本读取上限（10 MB）' : '是二进制文件';
    return '（未读入正文：' + name + ' ' + why + '，无法作为文本注入对话。\n' +
        '路径：' + clean + '\n' +
        '处理建议：' + how + '）';
}

// —— browser_navigate 的 file:// 解析 ——

// 解码后的本地路径做段归一：\→/、折叠空段与 .、解析 ..（盘符/UNC 分享为地板）。
// 只接受「盘符:/...」与「//server/share/...」两种绝对形式；file:foo.html 会被 URL
// 解析成 file:///foo.html（驱动器相对），语义不明确，一并拒绝。失败返回 ''。
function normalizeLocalFilePath(raw?: any) {
    const text = String(raw || '').replace(/\\/g, '/');
    const drive = /^[A-Za-z]:\//.exec(text);
    const unc = text.startsWith('//');
    let prefix = '';
    let rest = '';
    if (drive) {
        prefix = text.slice(0, 2);
        rest = text.slice(3);
    } else if (unc) {
        rest = text.slice(2);
    } else {
        return '';
    }
    const out: any[] = [];
    for (const part of rest.split('/')) {
        if (!part || part === '.') continue;
        if (part === '..') {
            // URL 解析器已把 .. 挡在盘符/分享根内，但解码后出现的 ..（%2e%2e）要在这里兜住
            if (out.length <= (unc ? 2 : 0)) return '';
            out.pop();
            continue;
        }
        out.push(part);
    }
    if (unc) return out.length >= 2 ? '//' + out.join('/') : '';
    return prefix + '/' + out.join('/');
}

// file:// 导航目标解析：把 URL 解析成解码后的本地绝对路径。只做解析与归一，不判权限——
// 授权链在 ai-panel 的 resolveReadPathWithApproval（与 read_file 同口径：工作区内直开；
// 工作区外点名/已批准读根直开，read/edit 弹审批、auto/full 直开，应用数据目录硬拒）。
// 通过返回 {ok:true, url（规范化后的可导航地址）, path（解码 + 段归一的本地路径）}；
// 失败返回 {ok:false, reason}。
export function normalizeFileUrlTarget(raw?: any) {
    const text = String(raw || '').trim();
    let u;
    try {
        u = new URL(text);
    } catch (e: any) {
        return {ok: false, reason: 'file:// 地址格式无效：' + text + '（示例：file:///D:/dir/page.html）'};
    }
    if (u.protocol !== 'file:') {
        return {ok: false, reason: '不是 file:// 地址：' + text};
    }
    let decoded;
    try {
        decoded = decodeURIComponent(u.pathname);
    } catch (e: any) {
        return {ok: false, reason: 'file:// 地址编码无效：' + text};
    }
    const host = String(u.hostname || '').toLowerCase();
    // pathname 恒以 / 开头：本机形式 /D:/dir/x → D:/dir/x；UNC 形式由 host 拼回 //server/share
    const joined = host && host !== 'localhost' ? '//' + u.hostname + decoded : decoded.replace(/^\//, '');
    const path = normalizeLocalFilePath(joined);
    if (!path) {
        return {ok: false, reason: 'file:// 需要绝对路径（示例：file:///D:/dir/page.html）：' + text};
    }
    return {ok: true, url: u.href, path};
}

// —— 群成员只读工具的路径边界（ai-group-tools 执行链用） ——

// ===== 根内解析与删除目标（resolveWithinRoot / collectDeleteTargets） =====
/**
 * 群聊的**明确工作区绑定**：多源配置快照 + 允许的能力快照（可访问的成员短名白名单）。
 * 没有它就不支持限定路径——群成员没有审批通道，越界读无处可问，
 * 绝不从前台窗口继承权限，也绝不回落主目录。
 */
export type GroupWorkspaceBinding = {
    /** 明确绑定的工作区配置快照（群自己的多源配置，不是前台窗口的）。 */
    profile: WorkspaceProfile;
    /** 允许的能力快照：可访问的成员短名白名单（大小写不敏感）。 */
    allowedAliases: readonly string[];
};

// 把模型给的 rel（相对工作区根，或恰好落在根内的绝对路径）解析为根内的绝对路径。
// 越界（.. 逃逸 / 根外绝对路径 / 空根）一律拒绝；返回 {ok:true, path} 或 {ok:false, error}。
// 斜杠风格归一为 /（Windows 的 Go 绑定两种都接受）；盘符 / UNC / mock:// 这类带 // 的
// 假协议根都支持——base 与 resolved 用**同一套**段规范化，避免 // 被吞导致前缀误判。
export function resolveWithinRoot(root?: any, rel?: any, binding?: GroupWorkspaceBinding | null) {
    const base = String(root || '').replace(/\\/g, '/').replace(/[\\/]+$/, '');
    if (!base) return {ok: false, error: '群聊未绑定工作区，文件工具不可用'};
    const raw = String(rel == null ? '' : rel).trim().replace(/^["']|["']$/g, '');
    if (!raw || raw === '.') return {ok: true, path: base};
    if (isWorkspaceQualifiedPath(raw)) return resolveQualifiedWithinRoot(raw, binding);
    const unified = raw.replace(/\\/g, '/');
    const baseNorm = base.replace(/\\/g, '/').toLowerCase();
    let joined;
    if (/^[A-Za-z]:\//.test(unified) || unified.startsWith('//')) {
        // 绝对路径：必须落在根内（含等于根本身）
        const lower = unified.toLowerCase();
        if (lower !== baseNorm && !lower.startsWith(baseNorm + '/')) {
            return {ok: false, error: '路径超出群聊工作区（' + root + '）：' + raw};
        }
        joined = unified;
    } else if (unified.startsWith('/')) {
        // 根锚定的「伪相对」（/etc/x）：落点不可预测，一律拒绝
        return {ok: false, error: '路径超出群聊工作区（' + root + '）：' + raw};
    } else {
        joined = base + '/' + unified.replace(/^\/+/, '');
    }
    // 段规范化（解析 . / ..），保留盘符与 UNC/mock:// 的前缀结构；
    // 没有点段时原样返回（mock:// 这类双斜杠协议不被重拼吞掉）
    const hasDotSeg = joined.split('/').some((seg?: any) => seg === '.' || seg === '..');
    if (!hasDotSeg) {
        return {ok: true, path: joined.replace(/\/+$/, '') || base};
    }
    const drive = /^[A-Za-z]:$/.test(joined.slice(0, 2)) ? joined.slice(0, 2) : '';
    const unc = !drive && joined.startsWith('//');
    let rest = joined;
    if (drive) rest = joined.slice(3);
    else if (unc) rest = joined.slice(2);
    const out: any[] = [];
    for (const part of rest.split('/')) {
        if (!part || part === '.') continue;
        if (part === '..') {
            if (!out.length) return {ok: false, error: '路径超出群聊工作区（' + root + '）：' + raw};
            out.pop();
            continue;
        }
        out.push(part);
    }
    let resolved = out.join('/');
    if (drive) resolved = drive + '/' + resolved;
    if (unc) resolved = '//' + resolved;
    if (!resolved) return {ok: true, path: base};
    // 前缀校验对 base 做同样规范化（mock://samples → mock:/samples），双斜杠不误判
    const canon = (p?: any) => {
        let s = p.replace(/\\/g, '/');
        const d = /^[A-Za-z]:$/.test(s.slice(0, 2)) ? s.slice(0, 2) : '';
        const u = !d && s.startsWith('//');
        if (d) s = s.slice(3);
        else if (u) s = s.slice(2);
        const segs = s.split('/').filter((seg?: any) => seg && seg !== '.');
        let r = segs.join('/');
        if (d) r = d + '/' + r;
        if (u) r = '//' + r;
        return r.toLowerCase();
    };
    const resolvedNorm = canon(resolved);
    const baseCanon = canon(base);
    if (resolvedNorm !== baseCanon && !resolvedNorm.startsWith(baseCanon + '/')) {
        return {ok: false, error: '路径超出群聊工作区（' + root + '）：' + raw};
    }
    return {ok: true, path: resolved};
}

// 群聊的限定路径分支：只有「明确的工作区绑定」+「允许的能力快照」齐备才放行。
// 两道闸任缺其一都明确拒绝并说明原因——绝不剥前缀回落主目录，也绝不静默改指主目录。
function resolveQualifiedWithinRoot(raw: string, binding?: GroupWorkspaceBinding | null) {
    if (!binding || !binding.profile) {
        return {ok: false, error: '群聊未绑定多源工作区，不支持工作区限定路径；不会改用主目录。'};
    }
    const alias = raw.slice(0, raw.indexOf('::'));
    const allowed = (binding.allowedAliases || []).map(item => String(item).trim().toLowerCase());
    if (!allowed.includes(alias.trim().toLowerCase())) {
        return {ok: false, error: '该源文件夹不在群聊允许的能力快照内（' + alias + '）；不会改用主目录。'};
    }
    // 解析用的是**绑定自带的成员快照**，不是按根去索引的全局快照——
    // 否则群成员就等于从前台窗口继承了工作区权限。
    // 文件语义先试：成员根本身不是文件目标（ROOT_PROTECTED）时再按目录语义解析一次。
    const asFile = resolveWorkspacePathBindingInProfile(binding.profile, raw, 'file');
    if (asFile.code === 'OK') return {ok: true, path: asFile.binding.absolutePath};
    if (asFile.code === 'REJECTED' && /根本身/.test(asFile.message)) {
        const asDir = resolveWorkspacePathBindingInProfile(binding.profile, raw, 'directory');
        if (asDir.code === 'OK') return {ok: true, path: asDir.binding.absolutePath};
        if (asDir.code === 'REJECTED') return {ok: false, error: asDir.message};
    }
    if (asFile.code === 'REJECTED') return {ok: false, error: asFile.message};
    return {ok: false, error: '限定路径无法解析；不会改用主目录。'};
}

// —— delete_path 的目标收集（纯函数，ai-panel 执行链用） ——

// 从工具入参收集删除目标清单：paths 数组优先（多路径批量），否则回退单条 path；
// 空数组视为未传。逐条 trim、拒空串与通配符（批量删除的影响面必须在卡上逐条可见，
// glob 让模型先查出具体路径再显式传入）、钳上限（超过让模型分批发起）。
// 入参形态兜底（真机实测）：schema 写了 path 是 string，模型仍会把数组
// 塞进 path、或把单条字符串塞进 paths——谁是数组用谁，别把它 String 化成垃圾路径
// （那样 GetPathInfo 只会报「不存在」，模型查 glob 又明明都在，来回打转）。
// 返回 {ok:true, rawList} 或 {ok:false, error}（错误点名问题条目，模型可自行修正）。
export function collectDeleteTargets(input?: any, limit?: any) {
    const max = Number(limit) || 20;
    const raw = input || {};
    const arrayIn = Array.isArray(raw.paths) && raw.paths.length ? raw.paths
        : (typeof raw.paths === 'string' && raw.paths.trim() ? [raw.paths]
            : (Array.isArray(raw.path) && raw.path.length ? raw.path : null));
    // 纯空格串不算「缺参」：进清单由逐条 trim 判成空路径，错误信息更可行动
    const single = typeof raw.path === 'string' && raw.path !== '' ? raw.path : '';
    const list = arrayIn || (single ? [single] : []);
    if (!list.length) {
        return {ok: false, error: 'delete_path 需要提供 path（单条）或 paths（数组，一次最多 ' + max + ' 条）'};
    }
    if (list.length > max) {
        return {ok: false, error: '一次最多删除 ' + max + ' 个条目（收到 ' + list.length + ' 条）：请分批发起，每批一张审批卡。'};
    }
    const bad: any[] = [];
    const rawList: any[] = [];
    for (const item of list) {
        const itemRaw = String(item == null ? '' : item).trim();
        if (!itemRaw) {
            bad.push('（空路径）');
            continue;
        }
        if (/[*?]/.test(itemRaw)) {
            bad.push(itemRaw);
            continue;
        }
        rawList.push(itemRaw);
    }
    if (bad.length) {
        return {ok: false, error: 'delete_path 不支持通配符或空路径（一次只能删明确列出的条目' +
            (arrayIn ? '，清单共 ' + list.length + ' 条' : '') + '）：' + bad.join('、') +
            '。要删一类文件请先用 glob 查出具体路径，再显式传入 paths。'};
    }
    return {ok: true, rawList};
}
