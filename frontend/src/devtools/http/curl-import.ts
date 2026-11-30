// @ts-check
// curl-import.js：粘贴 cURL 命令 → 请求配置（docs/unfinished-plans/http-debug-client.md v2 ③）。
// 纯函数、无 DOM；目标是「常见 cURL 八成场景一次解析成功」，覆盖面与取舍都写进注释与测试。
//
// 已映射：-X/--request、--url、-H/--header、-d/--data/--data-ascii/--data-raw/--data-binary
// （多段 curl 语义用 & 连接；@file → binary 体）、--data-urlencode、-F/--form（@file → 文件字段，
// 剥 ;type= 尾巴）、-u/--user（Basic）、-b/--cookie、-A/--user-agent、-e/--referer、
// -k/--insecure（→ TLS 校验关）、-L/--location、-I/--head（→ HEAD）、--json（→ JSON 头）、
// -G/--get（→ -d 数据挪进 URL 查询串）。
// 忽略：-s/-v/-S/--compressed/-i/-o/-w 等输出类开关。未知开关**不吞参数**——其后非开关词元
// 会落进 URL 候选，最坏情况是 URL 取错词元而不是解析崩溃（取舍已测试锁定）。
// 刻意不做：多 URL 循环（取第一个）、反斜杠转义完全体（只处理行尾续行）、$'...' 里的转义。

import {base64EncodeUtf8} from '../../core/codec.ts';

/**
 * 词法切分：处理行尾续行与单 / 双引号（双引号内 \" 转义）。返回 argv（不含引号壳）。
 * @param {string} text
 * @returns {Array<string>}
 */
function tokenize(text: string): Array<string> {
    const joined = String(text ?? '').replace(/\\\r?\n/g, ' ').replace(/\\\n/g, ' ');
    const out = [];
    let cur = '';
    let hasCur = false;
    let quote = '';
    for (let i = 0; i < joined.length; i++) {
        const ch = joined[i];
        if (quote) {
            if (quote === '"' && ch === '\\' && joined[i + 1] === '"') {
                cur += '"';
                i++;
                continue;
            }
            if (ch === quote) {
                quote = '';
                continue;
            }
            cur += ch;
            continue;
        }
        if (ch === '"' || ch === '\'') {
            quote = ch;
            hasCur = true;
            continue;
        }
        if (/\s/.test(ch)) {
            if (hasCur || cur) out.push(cur);
            cur = '';
            hasCur = false;
            continue;
        }
        cur += ch;
        hasCur = true;
    }
    if (hasCur || cur) out.push(cur);
    return out;
}

/**
 * 头值字符串按第一个冒号拆 name / value（curl 语义）。
 * @param {string} raw
 * @returns {{name: string, value: string}|null}
 */
function splitHeader(raw: string): { name: string; value: string; } | null {
    const idx = raw.indexOf(':');
    if (idx <= 0) return null;
    return {name: raw.slice(0, idx).trim(), value: raw.slice(idx + 1).trim()};
}

// 取值的短旗标（合并短旗标展开时，这些字符要吞下一个词元）
const SHORT_VALUE_FLAGS = new Set(['X', 'H', 'd', 'F', 'u', 'b', 'A', 'e', 'T']);

/**
 * 合并短旗标展开：'-skLv' → ['-s','-k','-L','-v']；取值旗标（如 '-dX' 里的 X）保留原位吞参。
 * @param {Array<string>} argv
 * @returns {Array<string>}
 */
function expandCombinedShortFlags(argv: Array<string>): Array<string> {
    const out = [];
    for (const token of argv) {
        if (/^-[a-zA-Z]{2,}$/.test(token)) {
            for (let i = 1; i < token.length; i++) {
                const flag = '-' + token[i];
                out.push(flag);
                if (SHORT_VALUE_FLAGS.has(token[i])) {
                    // 该旗标吞参：余下字符属于参数本体（如 '-dX@f'），不再展开
                    if (i + 1 < token.length) {
                        out.push(token.slice(i + 1));
                    }
                    break;
                }
            }
            continue;
        }
        out.push(token);
    }
    return out;
}

/**
 * 解析 cURL → 请求配置（与 collectConfig 的原始形状对齐，可直接进 normalizeRequestConfig）。
 * @param {string} text
 * @returns {{ok: true, config: object}|{ok: false, error: string}}
 */
export function parseCurl(text: string): { ok: true; config: object; } | { ok: false; error: string; } {
    const argv = expandCombinedShortFlags(tokenize(text));
    // 去掉命令名（curl 或带路径的 curl.exe）
    if (argv.length && /(^|[/\\])curl(\.exe)?$/i.test(argv[0])) argv.shift();
    if (!argv.length) return {ok: false, error: '没有可解析的内容'};

    
    const headers: Array<{ name: string; value: string; }> = [];
    
    const dataParts: string[] = [];
    let dataFile = '';
    
    const urlEncodedParts: Array<{ name: string; value: string; }> = [];
    
    const formParts: Array<{ name: string; value?: string; filePath?: string; }> = [];
    let method = '';
    let url = '';
    let basicUser = '';
    let basicPass = '';
    let verifyTls = true;
    let asGet = false;

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        const next = () => {
            i++;
            return i < argv.length ? argv[i] : '';
        };
        switch (arg) {
            case '-X': case '--request':
                method = next().toUpperCase();
                break;
            case '--url':
                url = next();
                break;
            case '-H': case '--header': {
                const h = splitHeader(next());
                if (h) headers.push(h);
                break;
            }
            case '-d': case '--data': case '--data-ascii': case '--data-raw': {
                const v = next();
                if (v.startsWith('@')) dataFile = v.slice(1);
                else dataParts.push(v);
                break;
            }
            case '--data-binary': {
                const v = next();
                if (v.startsWith('@')) dataFile = v.slice(1);
                else dataParts.push(v);
                break;
            }
            case '--data-urlencode': {
                const v = next();
                const eq = v.indexOf('=');
                urlEncodedParts.push(eq > 0 ? {name: v.slice(0, eq), value: v.slice(eq + 1)} : {name: '', value: v});
                break;
            }
            case '-F': case '--form': {
                const v = next();
                const eq = v.indexOf('=');
                if (eq <= 0) break; // 非法 form 字段丢弃（curl 会报错，这里宽松）
                const name = v.slice(0, eq);
                let value = v.slice(eq + 1).replace(/;type=[^;]+$/, '');
                if (value.startsWith('@')) formParts.push({name, filePath: value.slice(1)});
                else formParts.push({name, value});
                break;
            }
            case '-u': case '--user': {
                const v = next();
                const idx = v.indexOf(':');
                basicUser = idx >= 0 ? v.slice(0, idx) : v;
                basicPass = idx >= 0 ? v.slice(idx + 1) : '';
                break;
            }
            case '-b': case '--cookie':
                headers.push({name: 'Cookie', value: next()});
                break;
            case '-A': case '--user-agent':
                headers.push({name: 'User-Agent', value: next()});
                break;
            case '-e': case '--referer':
                headers.push({name: 'Referer', value: next()});
                break;
            case '--json':
                headers.push({name: 'Content-Type', value: 'application/json'}, {name: 'Accept', value: 'application/json'});
                dataParts.push(next());
                break;
            case '-k': case '--insecure':
                verifyTls = false;
                break;
            case '-L': case '--location':
                break; // 默认就是跟随
            case '-I': case '--head':
                method = 'HEAD';
                break;
            case '-G': case '--get':
                asGet = true;
                break;
            case '-T': case '--upload-file':
                dataFile = next();
                if (!method) method = 'PUT';
                break;
            default:
                if (arg.startsWith('-')) break; // 未映射开关：不吞参数，直接忽略
                if (!url) url = arg; // 首个裸词元 = URL
                break;
        }
    }

    if (!url) return {ok: false, error: '没有找到 URL（裸词元或 --url）'};
    if (!/^https?:\/\//i.test(url)) return {ok: false, error: `URL 必须以 http:// 或 https:// 开头：${url}`};

    // body 归一（curl 优先级：-F > --data-urlencode > -d 系）
    
    let body: { kind: string; text?: string; parts?: Array<{ name: string; value?: string; filePath?: string; }>; filePath?: string; } = {kind: 'none'};
    /** @param {string} name */
    const hasHeader = (name: string) => headers.some((h) => h.name.toLowerCase() === name.toLowerCase());
    if (formParts.length) {
        body = {kind: 'formdata', parts: formParts};
        if (!method) method = 'POST';
    } else if (urlEncodedParts.length) {
        body = {kind: 'urlencoded', parts: urlEncodedParts};
        if (!hasHeader('Content-Type')) headers.push({name: 'Content-Type', value: 'application/x-www-form-urlencoded'});
        if (!method) method = 'POST';
    } else if (dataFile) {
        body = {kind: 'binary', filePath: dataFile};
        if (!method) method = 'POST';
    } else if (dataParts.length) {
        const joined = dataParts.join('&');
        if (asGet) {
            // curl -G：把 -d 数据**原样**追加到 URL 查询串（curl 不做额外编码）
            url += (url.includes('?') ? '&' : '?') + joined;
        } else {
            body = {kind: 'raw', text: joined};
            if (!hasHeader('Content-Type')) headers.push({name: 'Content-Type', value: 'application/x-www-form-urlencoded'});
            if (!method) method = 'POST';
        }
    }
    if (!method) method = 'GET';

    const config = {method, url, headers, body, verifyTls, followRedirects: true, timeoutMs: 30000, auth: {kind: 'none'}};
    if (basicUser || basicPass) {
        const encoded = base64EncodeUtf8(`${basicUser}:${basicPass}`);
        if (encoded != null) {
            // curl -u 折成 Authorization 头（与页面 auth 段同一语义；auth 保持 none 不单发）
            headers.push({name: 'Authorization', value: `Basic ${encoded}`});
        }
    }
    return {ok: true, config};
}
