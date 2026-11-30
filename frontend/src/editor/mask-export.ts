// @ts-check
// mask-export.js：数据脱敏导出的纯函数层（docs/unfinished-plans/data-mask-export.md）。
//
// 职责：规则集定义、单元格脱敏、整表应用、抽样预览、规则记忆（localStorage 经 kv-store，
// 键按「扩展名 + 列名序列摘要」分档，方案 §6 防「规则记忆串文件」）。DOM 对话框在
// editor-csv-view.js（表头右键「脱敏导出…」）。红线：只导出副本，绝不回写原文件。
//
// hash 规则用 FNV-1a（模块内十几行，方案 §3.1 口径：仓库无既有哈希唯一实现，
// utility-duplication-guard 的既有清单不涉及，登记豁免理由见 guard 测试注释）。
// 同值同哈希 → 保持可连接性；纯 JS 不引依赖。

import {kvGetJson, kvSetJson} from '../core/kv-store.ts';
import {MASK_RULES_KEY} from '../core/storage-keys.ts';

/** 规则清单（顺序即对话框下拉顺序；id 与方案 §3.1 一致）。 */
export const MASK_RULES = [
    {id: 'none', label: '不处理'},
    {id: 'phone', label: '手机号（前 3 后 4）'},
    {id: 'idcard', label: '身份证（前 6 后 4）'},
    {id: 'email', label: '邮箱（保留域名）'},
    {id: 'name', label: '中文姓名（保留姓）'},
    {id: 'ip', label: 'IPv4（末段打码）'},
    {id: 'hash', label: '哈希（同值同 8 位码）'},
    {id: 'blank', label: '置空'},
    {id: 'regex', label: '自定义正则替换'},
];

// 词边界锚定（审查 P1：缺 \b 会把 12/13 位长数字串「部分打码」，既非原值也非完整脱敏）
const PHONE_RE = /\b1\d{10}\b/g;
const IDCARD_RE = /\b\d{17}[\dXx]\b|\b\d{15}\b/g;
const EMAIL_RE = /([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g;
const IPV4_RE = /\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b/g;
// name 规则只认**整格** 1–4 位汉字（审查 P2：内嵌中文块口径会把「今天天气很好」撕碎）
const NAME_CELL_RE = /^[\u4e00-\u9fa5]{1,4}$/;

/**
 * FNV-1a 32bit → 8 位十六进制（唯一用途：脱敏 hash 规则与记忆槽摘要；勿挪作他用）。
 * 注意 32bit 约在 ~7.7 万不同值时碰撞过半——hash 规则的「可连接性」承诺在超大基数下退化（P2 注记）。
 * @param {string} text
 */
export function fnv1aHex8(text: string) {
    const raw = String(text ?? '');
    let hash = 0x811c9dc5;
    for (let i = 0; i < raw.length; i++) {
        hash ^= raw.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16).padStart(8, '0');
}

/**
 * 中文姓名口径：保留姓，其余固定 `**`（方案 §3.1 原文）；单字姓名整体替换。
 * @param {string} value
 */
function maskChineseName(value: string) {
    if (!value) return value;
    if (value.length === 1) return '*';
    return value[0] + '**';
}

/**
 * 单元格按规则脱敏。非字符串值先转字符串（数值列脱敏后导出为 CSV 文本，语义无损）。
 * @param {string} ruleId 规则 id（MASK_RULES 之一）
 * @param {*} value 单元格值
 * @param {{pattern?: string, replacement?: string}} [custom] regex 规则的用户输入
 * @returns {string}
 */
export function applyMaskRule(ruleId: string, value: unknown, custom?: { pattern?: string; replacement?: string; }): string {
    const text = value == null ? '' : String(value);
    switch (ruleId) {
    case 'none':
        return text;
    case 'phone':
        // 非手机号形态原样（方案口径；\b 保证长数字串整体不命中）
        return text.replace(PHONE_RE, (m) => m.slice(0, 3) + '****' + m.slice(7));
    case 'idcard':
        return text.replace(IDCARD_RE, (m) => m.slice(0, 6) + '*'.repeat(Math.max(1, m.length - 10)) + m.slice(-4));
    case 'email':
        return text.replace(EMAIL_RE, (m, first, domain) => first + '***@' + domain);
    case 'name':
        // 整格 1–4 位汉字才按姓名口径（复姓不识别——「欧阳雪梅」→「欧**」是已 pin 的朴素语义）
        return NAME_CELL_RE.test(text) ? maskChineseName(text) : text;
    case 'ip':
        // 方案 §3.1：IPv4 末段打码（IPv6 原样）
        return text.replace(IPV4_RE, (m) => m.split('.').slice(0, 3).join('.') + '.***');
    case 'hash':
        return fnv1aHex8(text);
    case 'blank':
        return '';
    case 'regex': {
        const pattern = custom && custom.pattern;
        if (!pattern) return text;
        try {
            const re = new RegExp(pattern, 'g');
            return text.replace(re, (custom && custom.replacement) || '');
        } catch (e) {
            return text; // 非法正则在预览阶段标红拦截（对话框职责），这里原样兜底
        }
    }
    default:
        return text;
    }
}

/**
 * 整表按列规则脱敏。headers 缺列的规则按 none 处理。
 * @param {Array<string>} headers
 * @param {Array<Array<*>>} rows
 * @param {Array<{id: string, pattern?: string, replacement?: string}>} rules 按列索引对齐
 * @returns {{headers: Array<string>, rows: Array<Array<string>>}}
 */
export function maskTable(headers: Array<string>, rows: unknown, rules: Array<{ id: string; pattern?: string; replacement?: string; }>): { headers: Array<string>; rows: Array<Array<string>>; } {
    const safeHeaders = (headers || []).map((h) => (h == null ? '' : String(h)));
    const list = (rules || []).map((r, i) => ({
        id: (r && r.id) || 'none',
        pattern: r && r.pattern,
        replacement: r && r.replacement,
        col: i,
    })).filter((r) => r.id && r.id !== 'none');
    const masked = ((rows || []) as any[]).map((row: any[]) => row.map((value, col) => {
        const rule = list.find((r) => r.col === col);
        if (!rule) return value == null ? '' : String(value);
        return applyMaskRule(rule.id, value, rule);
    }));
    return {headers: safeHeaders, rows: masked};
}

/**
 * 抽样预览：前 n 行的前后对照（未脱敏 / 已脱敏 两列并排，方案 §3.2）。
 * @param {Array<string>} headers
 * @param {Array<Array<*>>} rows
 * @param {Array<{id: string, pattern?: string, replacement?: string}>} rules
 * @param {number} [n] 抽样行数，默认 5
 * @returns {{columns: Array<{name: string, ruleId: string, active: boolean}>, samples: Array<Array<{raw: string, masked: string}>>}}
 */
export function maskPreview(headers: Array<string>, rows: unknown, rules: Array<{ id: string; pattern?: string; replacement?: string; }>, n: number = 5): { columns: Array<{ name: string; ruleId: string; active: boolean; }>; samples: Array<Array<{ raw: string; masked: string; }>>; } {
    // 只脱敏抽样的前 n 行（审查 P1：全表 maskTable 每键 27ms+ 且放大 regex 执行面；
    // 方案 §3.3 本就承诺「预览只取 5 行」）
    const sampleRows = ((rows || []) as any[]).slice(0, Math.max(0, n));
    const masked = maskTable(headers, sampleRows, rules);
    const columns = (headers || []).map((h, i) => ({
        name: h == null ? '' : String(h),
        ruleId: (rules && rules[i] && rules[i].id) || 'none',
        active: ((rules && rules[i] && rules[i].id) || 'none') !== 'none',
    }));
    const samples = sampleRows.map((row: any[], rowIdx) =>
        row.map((value: unknown, col: number) => ({
            raw: value == null ? '' : String(value),
            masked: masked.rows[rowIdx][col],
        })));
    return {columns, samples};
}

/**
 * 规则记忆键：扩展名 + 列名序列摘要分档（方案 §6：不同文件结构不互相污染）。
 * 摘要复用 fnv1aHex8（审查 P2：与 hash 规则两份 FNV 实现收敛为一份）。
 * @param {string} fileName
 * @param {Array<string>} headers
 * @returns {string}
 */
export function ruleSlotFor(fileName: string, headers: Array<string>): string {
    const ext = (String(fileName || '').match(/\.([^.]+)$/) || [, ''])[1].toLowerCase() || 'bin';
    const names = (headers || []).map((h) => (h == null ? '' : String(h))).join('\u0001');
    return ext + '-' + fnv1aHex8(names);
}

/**
 * 读上次规则选择（无记录 / 结构变化返回 null）。
 * @param {string} slot ruleSlotFor 的键
 * @returns {Array<{id: string, pattern?: string, replacement?: string}>|null}
 */
export function loadSavedRules(slot: string): Array<{ id: string; pattern?: string; replacement?: string; }> | null {
    const all = kvGetJson(MASK_RULES_KEY, null);
    if (!all || typeof all !== 'object' || !all[slot]) return null;
    const saved = all[slot];
    if (!Array.isArray(saved)) return null;
    return saved.filter((r) => r && typeof r.id === 'string');
}

/**
 * 保存规则选择（同键多档共存；写失败静默——记忆是尽力而为路径）。
 * @param {string} slot
 * @param {Array<{id: string, pattern?: string, replacement?: string}>} rules
 */
export function saveRules(slot: string, rules: Array<{ id: string; pattern?: string; replacement?: string; }>) {
    const all = kvGetJson(MASK_RULES_KEY, {}) || {};
    if (typeof all !== 'object' || Array.isArray(all)) return;
    all[slot] = (rules || []).map((r) => ({
        id: r && r.id ? String(r.id) : 'none',
        ...(r && r.pattern ? {pattern: String(r.pattern)} : {}),
        ...(r && r.replacement ? {replacement: String(r.replacement)} : {}),
    }));
    kvSetJson(MASK_RULES_KEY, all);
}
