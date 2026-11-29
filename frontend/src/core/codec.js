// @ts-check
// codec.js：编解码 / 时间戳转换的纯函数层（应用页面「工具箱」的引擎，docs/unfinished-plans/codec-toolbox.md）。
//
// 边界（避免与既有唯一实现重复，utility-duplication-guard 口径）：
//   · 时间格式化与解析的唯一实现在 core/humanize.js（formatFullTime / relativeTime /
//     formatIso8601 / formatRfc2822 / parseTimestamp / parseDateTimeString）——本文件不写任何
//     时间实现，只做行级批量编排与路由。
//   · HTML 转义归 core/escape.js；这里只有编码转换（base64 / URL / hex / \uXXXX），
//     语义不同层，不算重复实现。
//   · 剪贴板归 core/clipboard.js（页面层调用，不在这里）。
//
// 所有函数都是纯函数（无 DOM / 无状态）；非法输入返回 null 或 {error}，不 throw——
// 工具箱「失败行不中断整批」依赖这个约定。

import {formatFullTime, relativeTime, formatIso8601, formatRfc2822, parseTimestamp, parseDateTimeString} from './humanize.js';
import {parseJson} from './json-safe.js';

/**
 * 时间戳行批量转换：每行一个 epoch（10 位=秒 / 13 位=毫秒 / 16 位=微秒，自动判位）。
 * @param {string} text 多行输入（空行跳过并保留行对齐）
 * @param {'local'|'iso'|'rfc2822'|'relative'} format 输出格式
 * @returns {Array<{index: number, input: string, ok: boolean, value: string}>}
 */
export function timestampLinesToFormats(text, format) {
    return String(text ?? '').split(/\r?\n/).map((line, index) => {
        const trimmed = line.trim();
        if (trimmed === '') return {index, input: line, ok: true, value: ''};
        const ms = parseTimestamp(trimmed);
        if (ms == null) return {index, input: line, ok: false, value: '— 无法识别（需 10/13/16 位整数 epoch）'};
        return {index, input: line, ok: true, value: formatEpochMs(ms, format)};
    });
}

/**
 * @param {number} ms
 * @param {string} format
 * @returns {string}
 */
function formatEpochMs(ms, format) {
    switch (format) {
        case 'local':
            return formatFullTime(ms);
        case 'iso':
            return formatIso8601(ms);
        case 'rfc2822':
            return formatRfc2822(ms);
        case 'relative':
            return relativeTime(ms);
        default:
            return formatFullTime(ms);
    }
}

/**
 * 时间串行批量反向转换：每行一个 ISO 8601 或 'YYYY-MM-DD HH:mm:ss' 本地串 → epoch。
 * @param {string} text @param {'s'|'ms'} unit
 * @returns {Array<{index: number, input: string, ok: boolean, value: string}>}
 */
export function dateTimeLinesToEpoch(text, unit) {
    return String(text ?? '').split(/\r?\n/).map((line, index) => {
        const trimmed = line.trim();
        if (trimmed === '') return {index, input: line, ok: true, value: ''};
        const d = parseDateTimeString(trimmed);
        if (!d) return {index, input: line, ok: false, value: '— 无法识别（支持 ISO 8601 与 YYYY-MM-DD HH:mm:ss）'};
        const ms = d.getTime();
        const value = unit === 's' ? String(Math.floor(ms / 1000)) : String(ms);
        return {index, input: line, ok: true, value};
    });
}

// ── base64（UTF-8 安全）──────────────────────────────────────────────────

/**
 * UTF-8 文本 → base64（分块避免 String.fromCharCode 展开上限）。
 * @param {string} text
 * @returns {string|null} 输入含未配对代理对时返回 null
 */
export function base64EncodeUtf8(text) {
    try {
        const bytes = new TextEncoder().encode(String(text ?? ''));
        let binary = '';
        const CHUNK = 0x8000;
        for (let i = 0; i < bytes.length; i += CHUNK) {
            binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
        }
        return btoa(binary);
    } catch {
        return null; // 未配对代理对等无法编码的输入
    }
}

/**
 * base64 / base64url → UTF-8 文本。容错：URL 安全字符（-_）与缺省 padding。
 * @param {string} text
 * @returns {string|null} 非 base64 或非法 UTF-8 返回 null
 */
export function base64DecodeUtf8(text) {
    const cleaned = String(text ?? '').trim().replace(/-/g, '+').replace(/_/g, '/');
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) return null;
    try {
        const binary = atob(cleaned);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
    } catch {
        return null;
    }
}

// ── URL / Hex / Unicode escape ──────────────────────────────────────────

/** @param {string} text @returns {string|null} */
export function urlEncode(text) {
    try {
        return encodeURIComponent(String(text ?? ''));
    } catch {
        return null;
    }
}

/** @param {string} text @returns {string|null} 残留孤立 % 序列视为非法 */
export function urlDecode(text) {
    const raw = String(text ?? '');
    if (/(^|[^%])%(?![0-9A-Fa-f]{2})/.test(raw.replace(/%(25)+/g, ''))) return null;
    try {
        return decodeURIComponent(raw);
    } catch {
        return null;
    }
}

/**
 * UTF-8 文本 → 小写 hex（空格分隔可选）。
 * @param {string} text @param {boolean} [spaced]
 * @returns {string|null}
 */
export function textToHex(text, spaced = false) {
    try {
        const bytes = new TextEncoder().encode(String(text ?? ''));
        const parts = [];
        for (const b of bytes) parts.push(b.toString(16).padStart(2, '0'));
        return spaced ? parts.join(' ') : parts.join('');
    } catch {
        return null;
    }
}

/**
 * hex → UTF-8 文本。容错空白与大小写；奇数长度 / 非法 UTF-8 返回 null。
 * @param {string} text
 * @returns {string|null}
 */
export function hexToText(text) {
    const cleaned = String(text ?? '').trim().toLowerCase().replace(/\s+/g, '');
    if (!cleaned || cleaned.length % 2 !== 0 || !/^[0-9a-f]+$/.test(cleaned)) return null;
    const bytes = new Uint8Array(cleaned.length / 2);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
    try {
        return new TextDecoder('utf-8', {fatal: true}).decode(bytes);
    } catch {
        return null;
    }
}

/**
 * 文本 → \uXXXX 转义（BMP 内单码元，增补平面按代理对逐半输出——与 JSON.stringify 的
 * 大码点处理保持同构，便于互认）。
 * @param {string} text @param {boolean} [escapeAscii] 仅转义 ASCII 之外的字符
 * @returns {string|null}
 */
export function unicodeEscape(text, escapeAscii = false) {
    try {
        let out = '';
        for (const ch of String(text ?? '')) {
            const cp = /** @type {number} */ (ch.codePointAt(0));
            if (!escapeAscii && cp < 0x80) {
                out += ch;
                continue;
            }
            if (cp > 0xFFFF) {
                // 代理对两半（与 JSON 口径一致）
                out += `\\u${(((cp - 0x10000) >> 10) | 0xD800).toString(16).padStart(4, '0')}`;
                out += `\\u${(((cp - 0x10000) & 0x3FF) | 0xDC00).toString(16).padStart(4, '0')}`;
                continue;
            }
            out += `\\u${cp.toString(16).padStart(4, '0')}`;
        }
        return out;
    } catch {
        return null;
    }
}

/**
 * \uXXXX（含代理对）与 \u{...} 两种读法 → 文本。孤立反斜杠等非法序列返回 null。
 * @param {string} text
 * @returns {string|null}
 */
export function unicodeUnescape(text) {
    const raw = String(text ?? '');
    if (!raw.includes('\\u')) return null;
    let out = '';
    let i = 0;
    while (i < raw.length) {
        const ch = raw[i];
        if (ch !== '\\') {
            out += ch;
            i++;
            continue;
        }
        const next = raw[i + 1];
        if (next === 'u' && raw[i + 2] === '{') {
            const end = raw.indexOf('}', i + 3);
            if (end < 0) return null;
            const cpText = raw.slice(i + 3, end);
            const cp = Number.parseInt(cpText, 16);
            if (!/^[0-9A-Fa-f]{1,6}$/.test(cpText) || Number.isNaN(cp) || cp > 0x10FFFF) return null;
            out += String.fromCodePoint(cp);
            i = end + 1;
            continue;
        }
        if (next === 'u') {
            const hexText = raw.slice(i + 2, i + 6);
            if (!/^[0-9A-Fa-f]{4}$/.test(hexText)) return null;
            out += String.fromCharCode(Number.parseInt(hexText, 16));
            i += 6;
            continue;
        }
        return null; // 反斜杠后既不是 \u 也不是 \u{——本工具不做通用反斜杠转义
    }
    return out;
}

// ── JWT 解码（只拆不验签）───────────────────────────────────────────────

/**
 * JWT → header / payload 对象。签名段只检查存在性，**不验证**——调用方 UI 必须明示。
 * @param {string} token
 * @returns {{ok: true, header: object, payload: object, signaturePresent: boolean}
 *           |{ok: false, error: string}}
 */
export function decodeJwt(token) {
    const parts = String(token ?? '').trim().split('.');
    if (parts.length < 2 || parts.length > 3) {
        return {ok: false, error: `JWT 应为 2–3 段（收到 ${parts.length} 段）`};
    }
    const header = parseJson(base64DecodeUtf8(parts[0]) ?? '', null);
    const payload = parseJson(base64DecodeUtf8(parts[1]) ?? '', null);
    if (!header || typeof header !== 'object') return {ok: false, error: 'header 段不是合法 JSON'};
    if (!payload || typeof payload !== 'object') return {ok: false, error: 'payload 段不是合法 JSON'};
    return {ok: true, header, payload, signaturePresent: parts.length === 3 && parts[2].length > 0};
}
