// @ts-check
// http-request.js：接口调试页的请求配置纯函数层（docs/unfinished-plans/http-debug-client.md §3.4）。
//
// 职责：把页面 DOM 收集出的原始配置归一化成 Go 侧 `SendHttpRequest` 的 request JSON 形状。
// URL ↔ Query 双向同步、Auth → Headers/Query 翻译、敏感头判定都在这里（表驱动测试锁口径）。
// 纯函数、无 DOM；非法输入返回 {ok:false, error}，不 throw。

import {newId} from '../../core/id.ts';
import {base64EncodeUtf8} from '../../core/codec.ts';

/**
 * @typedef {{name: string, value: string}} NameValue
 * @typedef {{kind?: string, text?: string, parts?: Array<{name?: string, value?: string, filePath?: string}>, filePath?: string}} BodySpec
 * @typedef {{kind?: string, token?: string, username?: string, password?: string, key?: string, value?: string, position?: string}} AuthSpec
 */

export const HTTP_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'];

// timeoutMs 边界（对齐方案 §3.4：1–300 秒，默认 30 秒；Go 侧还有一道钳制）
export const TIMEOUT_DEFAULT_MS = 30000;
export const TIMEOUT_MIN_MS = 1000;
export const TIMEOUT_MAX_MS = 300000;

// isSensitiveHeader 的硬编码清单（http-history 落盘脱敏与测试共用）
export const SENSITIVE_HEADER_NAMES = ['authorization', 'proxy-authorization', 'cookie', 'x-api-key', 'x-auth-token'];
const SENSITIVE_HINTS = ['token', 'secret', 'password', 'api-key', 'apikey'];

/**
 * 方法归一化：大写、去空白；空值回 GET。任意 RFC 7230 token 都放行（自定义方法合法）。
 * @param {string|undefined} method
 * @returns {string}
 */
export function normalizeMethod(method) {
    const upper = String(method ?? '').trim().toUpperCase();
    return upper || 'GET';
}

/**
 * 安全解码：非法序列保留原文（URL 双向同步不因半截输入炸掉）。
 * @param {string} text
 * @returns {string}
 */
function safeDecode(text) {
    try {
        return decodeURIComponent(text);
    } catch {
        return text;
    }
}

/**
 * URL 拆出查询串：{base, params:[{name,value}]}（值已解码）。
 * 只认第一个 '?' 之后、'#' 之前的部分；没有查询串返回空数组。
 * @param {string} url
 * @returns {{base: string, params: Array<NameValue>}}
 */
export function splitUrlQuery(url) {
    const raw = String(url ?? '');
    const qIdx = raw.indexOf('?');
    if (qIdx < 0) return {base: raw, params: []};
    const base = raw.slice(0, qIdx);
    const search = raw.slice(qIdx + 1).split('#')[0];
    const params = [];
    for (const piece of search.split('&')) {
        if (piece === '') continue;
        const eq = piece.indexOf('=');
        const name = eq < 0 ? safeDecode(piece) : safeDecode(piece.slice(0, eq));
        const value = eq < 0 ? '' : safeDecode(piece.slice(eq + 1));
        params.push({name, value});
    }
    return {base, params};
}

/**
 * 拼 URL：空名参数跳过；值经 encodeURIComponent。
 * @param {string} base @param {Array<NameValue>} params
 * @returns {string}
 */
export function joinUrlQuery(base, params) {
    const parts = [];
    for (const p of params || []) {
        if (!p.name) continue;
        parts.push(`${encodeURIComponent(p.name)}=${encodeURIComponent(p.value ?? '')}`);
    }
    if (!parts.length) return base;
    return `${base}?${parts.join('&')}`;
}

/**
 * Auth 配置 → Headers / Query 追加项。
 * @param {AuthSpec|null|undefined} auth
 * @returns {{headers: Array<NameValue>, query: Array<NameValue>}}
 */
export function deriveAuth(auth) {
    /** @type {{headers: Array<NameValue>, query: Array<NameValue>}} */
    const out = {headers: [], query: []};
    if (!auth || !auth.kind || auth.kind === 'none') return out;
    if (auth.kind === 'bearer' && auth.token) {
        out.headers.push({name: 'Authorization', value: `Bearer ${auth.token}`});
        return out;
    }
    if (auth.kind === 'basic' && (auth.username || auth.password)) {
        const encoded = base64EncodeUtf8(`${auth.username ?? ''}:${auth.password ?? ''}`);
        if (encoded != null) out.headers.push({name: 'Authorization', value: `Basic ${encoded}`});
        return out;
    }
    if (auth.kind === 'apikey' && auth.key) {
        const item = {name: auth.key, value: auth.value ?? ''};
        if (auth.position === 'query') out.query.push(item);
        else out.headers.push(item);
    }
    return out;
}

/**
 * 敏感头判定：落盘脱敏与「需重填」徽标共用这一份口径（清单被测试逐条锁定）。
 * @param {string} name
 * @returns {boolean}
 */
export function isSensitiveHeader(name) {
    const lower = String(name ?? '').trim().toLowerCase();
    if (!lower) return false;
    if (SENSITIVE_HEADER_NAMES.includes(lower)) return true;
    return SENSITIVE_HINTS.some((hint) => lower.includes(hint));
}

/**
 * @param {number|undefined} raw
 * @returns {number}
 */
function clampTimeout(raw) {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return TIMEOUT_DEFAULT_MS;
    return Math.min(TIMEOUT_MAX_MS, Math.max(TIMEOUT_MIN_MS, Math.round(n)));
}

/**
 * @param {Array<{name?: string, value?: string, filePath?: string}>|undefined} rows
 * @returns {Array<{name: string, value?: string, filePath?: string}>}
 */
function normalizeBodyParts(rows) {
    return (rows || [])
        .map((row) => ({
            name: String(row?.name ?? '').trim(),
            value: row?.filePath ? undefined : String(row?.value ?? ''),
            filePath: row?.filePath ? String(row.filePath) : undefined,
        }))
        .filter((p) => p.name);
}

/**
 * @param {BodySpec|null|undefined} body
 * @returns {{kind: string, text?: string, parts?: Array<{name: string, value?: string, filePath?: string}>, filePath?: string}}
 */
function normalizeBody(body) {
    const kind = ['none', 'raw', 'urlencoded', 'formdata', 'binary'].includes(body?.kind ?? '') ? /** @type {string} */ (body?.kind) : 'none';
    if (kind === 'raw') return {kind, text: String(body?.text ?? '')};
    if (kind === 'urlencoded' || kind === 'formdata') return {kind, parts: normalizeBodyParts(body?.parts)};
    if (kind === 'binary') return {kind, filePath: String(body?.filePath ?? '')};
    return {kind: 'none'};
}

/**
 * 原始页面配置 → Go 侧 request 形状。Query / Auth 在这里折进 URL 与 Headers（单一真源）。
 * opts.allowTemplateUrl：收藏保存路径用——URL 里的 {{var}} 占位符在发送时才替换，
 * 保存时不能被协议前缀校验拦死（发送路径不带此参数，口径不变）。
 * @param {{id?: string, method?: string, url?: string, headers?: Array<{name?: string, value?: string}>,
 *          auth?: AuthSpec|null, body?: BodySpec|null, timeoutMs?: number,
 *          followRedirects?: boolean, verifyTls?: boolean}} raw
 * @param {{allowTemplateUrl?: boolean}} [opts]
 * @returns {{ok: true, config: {id: string, method: string, url: string, headers: Array<NameValue>,
 *          body: object, timeoutMs: number, followRedirects: boolean, verifyTls: boolean}}
 *          |{ok: false, error: string}}
 */
export function normalizeRequestConfig(raw, opts = {}) {
    const source = raw || {};
    const url = String(source.url ?? '').trim();
    if (!url) return {ok: false, error: 'URL 不能为空'};
    if (!opts.allowTemplateUrl && !/^https?:\/\//i.test(url)) {
        return {ok: false, error: 'URL 必须以 http:// 或 https:// 开头'};
    }

    const {base, params} = splitUrlQuery(url);
    const auth = deriveAuth(source.auth);
    const headers = (source.headers || [])
        .map((h) => ({name: String(h?.name ?? '').trim(), value: String(h?.value ?? '')}))
        .filter((h) => h.name);

    return {
        ok: true,
        config: {
            id: source.id || newId('http-'),
            method: normalizeMethod(source.method),
            url: joinUrlQuery(base, [...params, ...auth.query]),
            headers: [...headers, ...auth.headers],
            body: normalizeBody(source.body),
            timeoutMs: clampTimeout(source.timeoutMs),
            followRedirects: source.followRedirects !== false,
            verifyTls: source.verifyTls !== false,
        },
    };
}

/**
 * 响应信封解析 + 展示辅助：从 headers 里找 Content-Type 的 mediaType。
 * @param {{headers?: Array<NameValue>}|null|undefined} resp
 * @returns {string} 找不到返回空串
 */
export function responseMediaType(resp) {
    const header = (resp?.headers || []).find((h) => h.name.toLowerCase() === 'content-type');
    return header ? header.value.split(';')[0].trim().toLowerCase() : '';
}

// ── 环境变量占位（v2 ②）──────────────────────────────────────────────────

const ENV_VAR_RE = /\{\{\s*([^{}\s]+?)\s*\}\}/g;

/**
 * 字符串里的 {{key}} 占位替换。缺失的变量**保留原样**（字面量直发，调用方拿 missing 提示）。
 * @param {string} text
 * @param {Array<{key: string, value: string}>} vars
 * @returns {{text: string, missing: string[]}} missing 为去重后的缺失变量名
 */
export function applyEnvironmentVars(text, vars) {
    const raw = String(text ?? '');
    if (!raw.includes('{{')) return {text: raw, missing: []};
    const map = new Map((vars || []).map((v) => [v.key, v.value ?? '']));
    /** @type {string[]} */
    const missing = [];
    const out = raw.replace(ENV_VAR_RE, (whole, /** @type {string} */ key) => {
        if (map.has(key)) return /** @type {string} */ (map.get(key));
        missing.push(key);
        return whole;
    });
    return {text: out, missing: [...new Set(missing)]};
}

/**
 * 整份原始配置做环境替换（URL / 头值 / Auth 字段 / Body 文本与字段值）。
 * 不改原对象；归一化（normalizeRequestConfig）**之前**调用——单一替换点。
 * @param {{url?: string, headers?: Array<NameValue>, auth?: AuthSpec|null, body?: BodySpec|null}} raw
 * @param {Array<{key: string, value: string}>} vars
 * @returns {{config: object, missing: string[]}}
 */
export function applyEnvironmentToConfig(raw, vars) {
    /** @type {string[]} */
    const missing = [];
    /**
     * @param {string} text
     * @returns {string}
     */
    const sub = (text) => {
        const r = applyEnvironmentVars(text, vars);
        missing.push(...r.missing);
        return r.text;
    };
    const source = raw || {};
    const body = source.body || {kind: 'none'};
    const out = {
        ...source,
        url: sub(source.url ?? ''),
        headers: (source.headers || []).map((h) => ({name: h.name, value: sub(h.value ?? '')})),
        body: {
            ...body,
            text: body.text != null ? sub(body.text) : body.text,
            parts: (body.parts || []).map((p) => ({...p, value: p.value != null ? sub(p.value) : p.value})),
        },
    };
    const auth = source.auth;
    if (auth && auth.kind && auth.kind !== 'none') {
        out.auth = {
            ...auth,
            token: auth.token ? sub(auth.token) : auth.token,
            username: auth.username ? sub(auth.username) : auth.username,
            password: auth.password ? sub(auth.password) : auth.password,
            key: auth.key ? sub(auth.key) : auth.key,
            value: auth.value ? sub(auth.value) : auth.value,
        };
    }
    return {config: out, missing: [...new Set(missing)]};
}
