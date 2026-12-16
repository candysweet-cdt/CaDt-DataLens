// ai-paste.ts：AI 输入框长文本粘贴的纯函数单一来源（零 I/O、便于单测）。
// 两档模式（off / attachment）：off 优先原样键入、attachment 转文本附件。折叠胶囊已移除。
// 另有粘贴分派（decidePasteAction）：粘贴文本超过单条消息上限时无论哪一档都转附件——
// 超过 10 万字符必被内核以 too_long 拒发，只能落盘转附件。
// 配套测试：test/ai/chat/ai-paste.test.ts。

import {AI_CHAT_INPUT_LIMIT} from '../core/ai-constants.ts';

// 超过该字符数才进入特殊分派（严格大于）。与调研 codex 口径一致。
export const LARGE_PASTE_CHAR_THRESHOLD = 1000;

// 两档设置值（settings.aiLongPaste）。保留旧版 off，超大段仍保护输入框。
export const AI_PASTE_MODES = ['off', 'attachment'];
export const DEFAULT_AI_PASTE_MODE = 'attachment';
export const PASTE_EDITOR_SAFE_CHARS = 8192;

// 归一化设置值：非法值（含存量 collapse）回落默认。
export function normalizePasteMode(value: unknown): string {
    return AI_PASTE_MODES.includes(value as string) ? value as string : DEFAULT_AI_PASTE_MODE;
}

// 是否达到特殊分派阈值。
export function shouldFoldPaste(text: unknown): boolean {
    return String(text == null ? '' : text).length > LARGE_PASTE_CHAR_THRESHOLD;
}

// 单条消息正文上限：超过它 startSessionTurn 会以 too_long 直接拒发（AI_CHAT_INPUT_LIMIT 同值）。
export const PASTE_INLINE_MAX_CHARS = AI_CHAT_INPUT_LIMIT;

// 文本附件单件上限（与 ai-composer 的 addAttachment 同一口径：超出会被截断丢内容）。
// 粘贴文本超过它就改为落盘 + 路径引用，让模型用 read_file 自己读，不静默截断。
export const PASTE_ATTACH_MAX_CHARS = 64 << 10;

// 粘贴分派的可选参数。
interface PasteOpts {
    mode?: unknown;
    inlineMax?: unknown;
    attachMax?: unknown;
    /** 当前正文移除选区后的长度，避免短粘贴也顶穿单条上限。 */
    retainedChars?: number;
}

// 粘贴分派（纯函数）：'inline' 原样插入 / 'attach' 文本附件 / 'file' 落盘附件。
// 关键规则：粘贴文本一旦超过正文上限，内联必被内核 too_long 拒发，
// 所以不管用户设了哪一档都转附件——这正是「粘贴过大导致消息发不出去」的根因。
export function decidePasteAction(text: unknown, opts: PasteOpts | null | undefined): 'inline' | 'attach' | 'file' {
    const value = String(text == null ? '' : text);
    if (!value) return 'inline';
    const mode = normalizePasteMode(opts && opts.mode);
    const inlineMax = Number(opts && opts.inlineMax) > 0 ? Number(opts!.inlineMax) : PASTE_INLINE_MAX_CHARS;
    const attachMax = Number(opts && opts.attachMax) > 0 ? Number(opts!.attachMax) : PASTE_ATTACH_MAX_CHARS;
    const overflow = value.length + Math.max(0, opts?.retainedChars || 0) > inlineMax;
    if (!overflow && value.length <= PASTE_EDITOR_SAFE_CHARS &&
        (mode === 'off' || !shouldFoldPaste(value))) return 'inline';
    return value.length > attachMax ? 'file' : 'attach';
}

// 落盘附件的说明文本（附件 content 只放这一段，正文在文件里，模型按提示 read_file 读）。
export function pasteFileAttachmentText(path: unknown, chars: unknown, lines: unknown): string {
    return '（粘贴的文本已存盘，未直接注入正文：' + (Number(chars) || 0) + ' 字符 / ' + (Number(lines) || 0) + ' 行。\n' +
        '路径：' + String(path || '') + '\n' +
        '处理建议：用 read_file 读取该文件，内容很大时分段读（startLine/endLine）。）';
}

// 发送兜底时的正文占位：正文整段转附件后，留在输入区/消息里的那一句。
export function pasteOverflowPlaceholder(chars: unknown): string {
    return '（正文 ' + (Number(chars) || 0) + ' 字符超过单条消息上限，已整段转为附件发送）';
}

// 兼容 \r\n / \r / \n 的行数统计；末尾换行不额外计一行；空串算 1 行。
export function countPasteLines(text: unknown): number {
    const value = String(text == null ? '' : text);
    // 只数分隔符，不对大段日志创建两份标准化副本和每行一个字符串。
    let lines = 1;
    for (let i = 0; i < value.length; i++) {
        const c = value.charCodeAt(i);
        if (c !== 10 && c !== 13) continue;
        if (c === 13 && value.charCodeAt(i + 1) === 10) i++;
        if (i + 1 < value.length) lines++;
    }
    return lines;
}
