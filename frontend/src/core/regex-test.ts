// @ts-check
// regex-test.js：正则测试器的纯函数层（docs/unfinished-plans/new-features-roadmap.md §4.2）。
//
// 职责：flags 校验、正则编译、命中收集（含捕获组）、替换预览——全部是原生 RegExp 一层皮，
// 不自写匹配引擎。UI 在 devtools/toolbox-pane.ts；用户正则的实际执行放 Worker
// （devtools/regex-worker.js，200ms 超时 terminate），主线程禁止同步跑用户正则。
//
// 口径：
//   · flags 只收 g/i/m/s/u/y（路线图 §4.2 范围），未知 flag 报错不静默丢弃；
//   · 命中收集有 limit 上限（默认 500）+ truncated 标注，防巨量命中撑爆 DOM；
//   · 零宽命中手动推进 lastIndex，防 /a*/g 这类死循环；
//   · 替换预览直接走 String.prototype.replace——$& / $1 / $<name> 语义与原生完全一致，
//     不做自己的替换解析（测试用原生行为做对照）。

/** flags 开关清单（顺序即 UI 展示顺序）。 */
export const REGEX_FLAGS = [
    {flag: 'g', label: '全局'},
    {flag: 'i', label: '忽略大小写'},
    {flag: 'm', label: '多行 ^$'},
    {flag: 's', label: '点号跨行'},
    {flag: 'u', label: 'Unicode'},
    {flag: 'y', label: '粘性'},
];

const FLAG_CHARS = 'gimsuy';

/** 单次收集的命中上限（超过则 truncated=true，防止巨量命中撑爆输出区）。 */
export const DEFAULT_MATCH_LIMIT = 500;

/**
 * 校验并归一化 flags 串：去重、保序；未知标志报错。
 * @param {string|undefined} flags 用户勾选/输入的 flags
 * @returns {{ok: true, flags: string}|{ok: false, error: string}}
 */
export function normalizeRegexFlags(flags: string | undefined): { ok: true; flags: string; } | { ok: false; error: string; } {
    const raw = String(flags ?? '');
    
    const seen: string[] = [];
    for (const ch of raw) {
        if (!FLAG_CHARS.includes(ch)) {
            return {ok: false, error: '不支持的标志 “' + ch + '”（可用 ' + FLAG_CHARS.split('').join(' ') + '）'};
        }
        if (!seen.includes(ch)) seen.push(ch);
    }
    return {ok: true, flags: seen.join('')};
}

/**
 * 编译正则。空 pattern 与非法 pattern 都返回 {ok:false, error}（不 throw）。
 * @param {string|undefined} pattern
 * @param {string|undefined} flags
 * @returns {{ok: true, regex: RegExp}|{ok: false, error: string}}
 */
export function compileRegex(pattern: string | undefined, flags: string | undefined): { ok: true; regex: RegExp; } | { ok: false; error: string; } {
    const p = String(pattern ?? '');
    if (!p) return {ok: false, error: '正则为空'};
    const norm = normalizeRegexFlags(flags);
    if (!norm.ok) return norm;
    try {
        return {ok: true, regex: new RegExp(p, norm.flags)};
    } catch (e) {
        return {ok: false, error: e instanceof Error ? e.message : String(e)};
    }
}

/**
 * 收集命中（含捕获组）。限全局正则持续收集；非全局只取第一个命中。
 * @param {RegExp} regex 已编译的正则（会推进 lastIndex，调用方每次新建）
 * @param {string|undefined} text 样例文本
 * @param {number} [limit] 命中收集上限
 * @returns {{matches: Array<{index: number, text: string,
 *            groups: Array<{value: string, present: boolean}>,
 *            named: Record<string, string>|null}>, truncated: boolean}}
 *          groups 里缺失的捕获组 value 为空串、present=false（不伪造值）
 */
export function collectMatches(regex: RegExp, text: string | undefined, limit: number = DEFAULT_MATCH_LIMIT): { matches: Array<{ index: number; text: string; groups: Array<{ value: string; present: boolean; }>; named: Record<string, string> | null; }>; truncated: boolean; } {
    const source = String(text ?? '');
    
    const matches: Array<{ index: number; text: string; groups: Array<{ value: string; present: boolean; }>; named: Record<string, string> | null; }> = [];
    let truncated = false;
    for (;;) {
        const m = regex.exec(source);
        if (!m) break;
        if (matches.length >= limit) {
            truncated = true;
            break;
        }
        matches.push({
            index: m.index,
            text: m[0],
            groups: m.slice(1).map((v) => ({value: v === undefined ? '' : String(v), present: v !== undefined})),
            named: m.groups
                ? Object.fromEntries(Object.entries(m.groups).map(([k, v]) => [k, v === undefined ? '' : String(v)]))
                : null,
        });
        if (!regex.global) break;
        if (m[0].length === 0) regex.lastIndex += 1; // 零宽命中：手动推进防死循环
    }
    return {matches, truncated};
}

/**
 * 一次完整作业：编译 → 收集命中 → 替换预览。Worker 的消息处理体（也供测试直接调用）。
 * @param {{id?: number, pattern?: string, flags?: string, text?: string,
 *          replacement?: string|null, limit?: number}|null|undefined} msg
 * @returns {{id: number, ok: true, matches: Array<object>, truncated: boolean, count: number,
 *            replacementText: string|null, replacementError: string|null}
 *          |{id: number, ok: false, error: string}}
 */
export function runRegexJob(msg: { id?: number; pattern?: string; flags?: string; text?: string; replacement?: string | null; limit?: number; } | null | undefined): { id: number; ok: true; matches: Array<object>; truncated: boolean; count: number; replacementText: string | null; replacementError: string | null; } | { id: number; ok: false; error: string; } {
    const id = msg && typeof msg.id === 'number' ? msg.id : 0;
    const pattern = String((msg && msg.pattern) ?? '');
    const text = String((msg && msg.text) ?? '');
    const replacement = msg && msg.replacement != null ? String(msg.replacement) : null;
    const rawLimit = Number(msg && msg.limit);
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(5000, Math.round(rawLimit))) : DEFAULT_MATCH_LIMIT;
    const compiled = compileRegex(pattern, (msg && msg.flags) || '');
    if (!compiled.ok) return {id, ok: false, error: compiled.error};
    const {matches, truncated} = collectMatches(compiled.regex, text, limit);
    
    const out: { id: number; ok: true; matches: Array<object>; truncated: boolean; count: number; replacementText: string | null; replacementError: string | null; } = {id, ok: true, matches, truncated, count: matches.length, replacementText: null, replacementError: null};
    if (replacement != null) {
        try {
            // 用全新正则做替换：collectMatches 已推进 compiled.regex 的 lastIndex，
            // 仅 sticky（y 无 g）时 String.replace 不重置它，复用会把替换起点错位（审查 P1）
            const replaceRegex = new RegExp(compiled.regex.source, compiled.regex.flags);
            out.replacementText = text.replace(replaceRegex, replacement);
        } catch (e) {
            out.replacementError = e instanceof Error ? e.message : String(e);
        }
    }
    return out;
}
