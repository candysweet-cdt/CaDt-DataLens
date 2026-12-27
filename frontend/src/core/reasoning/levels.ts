// reasoning/levels.ts：推理强度档位、推理模式与映射的单一来源。
//
// 界面与配置里存的是「语义档位 id」或模式自己的档位 id；真正发给服务商的是按所选模式
// 解析出的请求字段：
//   · default  —— 内置模型族映射（GPT 新系多一档极高，其余低/中/高），走 reasoning_effort；
//   · openai   —— OpenAI 原生档位（minimal/low/medium/high/xhigh），走 reasoning_effort；
//   · custom   —— 用户自定义 JSON（levels[].body 合并进请求体），支持任意异型写法。
// 档位表、模式预设与自定义 JSON 解析都在这里，调用方（ai 配置 / 设置页 / 插件 provider）
// 共用同一套规则。新增模式只需往 REASONING_MODES 与解析处加分支。
//
// 放 core/reasoning/ 而不是 core/ 根：core 根文件数有上限（folder-shape 基线），
// 而这份纯数据要给 ai（配置/选择器/设置页）与 plugin（provider 归一）共用。

import {parseJson} from '../json/json-safe.ts';

// 档位枚举：id → 中文标签 / 徽标配色档（css 的 --ai-lv-<tone>）/ 下发值。
// 覆盖 OpenAI 兼容端点的 effort 词汇：none（关闭思考）/ minimal / low / medium / high / xhigh / max。
export const REASONING_LEVEL_TABLE = {
    none:    {label: '关',   tone: 'auto', wire: 'none'},
    minimal: {label: '极低', tone: 'low',  wire: 'minimal'},
    low:     {label: '低',   tone: 'low',  wire: 'low'},
    medium:  {label: '中',   tone: 'mid',  wire: 'medium'},
    high:    {label: '高',   tone: 'high', wire: 'high'},
    xhigh:   {label: '极高', tone: 'max',  wire: 'xhigh'},
    max:     {label: '最大', tone: 'max',  wire: 'max'},
} as const;

export type ReasoningLevelId = keyof typeof REASONING_LEVEL_TABLE;

// 档位从低到高的顺序（用于把不受支持的档位降级到「不高于它的最近一档」）。
// 不含 none：关闭思考不是「力度」，降级时不能把某档降成「关」（resolveReasoningLevel 里单独处理）。
export const REASONING_LEVEL_ORDER: readonly ReasoningLevelId[] = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export interface ReasoningFamilyRule {
    /** 匹配去掉 vendor/ 前缀的小写模型 ID。 */
    pattern: RegExp;
    /** 该族展示/接受的档位（顺序即界面顺序）。 */
    levels: readonly ReasoningLevelId[];
    /** 可选：把某个档位改写成别的下发值（缺省用 REASONING_LEVEL_TABLE 的 wire）。 */
    wire?: Partial<Record<ReasoningLevelId, string>>;
}

// 模型族映射表（仅 default 模式使用）：按顺序首个命中生效；都不命中走 DEFAULT_REASONING_LEVELS。
export const REASONING_FAMILY_MAP: readonly ReasoningFamilyRule[] = [
    // OpenAI GPT 新系（gpt-5.1-codex-max / gpt-5.2+ / gpt-6+）：多一档「极高」（xhigh）。
    {pattern: /^gpt-(?:5\.(?:1-codex-max|[2-9])|[6-9])/, levels: ['low', 'medium', 'high', 'xhigh']},
];

export const DEFAULT_REASONING_LEVELS: readonly ReasoningLevelId[] = ['low', 'medium', 'high'];

// ===== 推理模式 =====
export type ReasoningMode = 'default' | 'openai' | 'custom';

export const REASONING_MODE_IDS: readonly ReasoningMode[] = ['default', 'openai', 'custom'];

// 模式下拉选项（顺序即界面顺序）；后续加「其它异型」预设时在此追加，并在解析处补对应分支。
export const REASONING_MODES: readonly {id: ReasoningMode; label: string}[] = [
    {id: 'default', label: '默认（内置规则）'},
    {id: 'openai', label: 'OpenAI 原生'},
    {id: 'custom', label: '自定义 JSON'},
];

export function normalizeReasoningMode(value: unknown): ReasoningMode {
    return typeof value === 'string' && (REASONING_MODE_IDS as readonly string[]).includes(value)
        ? (value as ReasoningMode)
        : 'default';
}

// OpenAI 原生档位：id 即下发值（不套内置映射）。
export const OPENAI_REASONING_LEVELS: readonly string[] = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export const OPENAI_REASONING_LABELS: Record<string, string> = {
    none: '关',
    minimal: '极低',
    low: '低',
    medium: '中',
    high: '高',
    xhigh: '极高',
    max: '最大',
};

export function isOpenAIReasoningLevel(value: unknown): value is string {
    return typeof value === 'string' && OPENAI_REASONING_LEVELS.includes(value);
}

export function openaiReasoningLabel(value: unknown): string {
    return isOpenAIReasoningLevel(value) ? (OPENAI_REASONING_LABELS[value] || value) : '';
}

export function openaiReasoningTone(value: unknown): string {
    switch (value) {
        case 'none': return 'auto';
        case 'minimal':
        case 'low': return 'low';
        case 'medium': return 'mid';
        case 'high': return 'high';
        case 'xhigh':
        case 'max': return 'max';
        default: return 'auto';
    }
}

// ===== 自定义 JSON =====
export const REASONING_CUSTOM_LIMIT_BYTES = 8 * 1024;
export const REASONING_CUSTOM_MAX_LEVELS = 12;

// body 会合并进请求体，这些骨架字段不允许被覆盖（与 Go 侧 aiReservedReasoningBodyKeys 对齐）。
export const REASONING_CUSTOM_RESERVED_KEYS: readonly string[] = [
    'model', 'messages', 'input', 'instructions', 'system', 'stream', 'stream_options',
    'tools', 'tool_choice', 'max_tokens', 'max_completion_tokens', 'max_output_tokens',
    'temperature', 'top_p', 'n', 'stop',
];

export interface ReasoningCustomLevel {
    id: string;
    label: string;
    body: Record<string, unknown> | null;
}

export interface ReasoningCustomParse {
    levels: ReasoningCustomLevel[];
    error: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function byteLength(text: string): number {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(text).length;
    return text.length * 3;
}

// 解析自定义 JSON：只认 {levels: [{id, label?, body?}]} 一种形态；
// 任何错误都返回中文原因（调用方标红且不保存/不发请求）。
export function parseReasoningCustom(text: unknown): ReasoningCustomParse {
    const raw = String(text == null ? '' : text);
    if (!raw.trim()) return {levels: [], error: '请填写自定义 JSON 映射'};
    if (byteLength(raw) > REASONING_CUSTOM_LIMIT_BYTES) {
        return {levels: [], error: '自定义 JSON 不能超过 8 KB'};
    }
    const parsed = parseJson(raw, null);
    if (!isPlainObject(parsed)) return {levels: [], error: 'JSON 需为对象，例如 {"levels":[…] }'};
    if (!Array.isArray(parsed.levels)) return {levels: [], error: 'JSON 缺少 levels 数组'};
    if (!parsed.levels.length) return {levels: [], error: 'levels 至少需要 1 个档位'};
    if (parsed.levels.length > REASONING_CUSTOM_MAX_LEVELS) {
        return {levels: [], error: 'levels 最多 ' + REASONING_CUSTOM_MAX_LEVELS + ' 个档位'};
    }
    const reserved = new Set(REASONING_CUSTOM_RESERVED_KEYS);
    const seen = new Set<string>();
    const levels: ReasoningCustomLevel[] = [];
    for (let i = 0; i < parsed.levels.length; i++) {
        const item = parsed.levels[i];
        const at = 'levels[' + i + ']';
        if (!isPlainObject(item)) return {levels: [], error: at + ' 需为对象'};
        const id = String(item.id == null ? '' : item.id).trim();
        if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,31}$/.test(id)) {
            return {levels: [], error: at + '.id 需为字母数字 . _ - 且不超过 32 位'};
        }
        if (id.toLowerCase() === 'auto') return {levels: [], error: at + '.id 不能使用保留值 auto'};
        if (seen.has(id)) return {levels: [], error: at + '.id 重复：' + id};
        seen.add(id);
        const labelRaw = String(item.label == null ? '' : item.label).trim();
        const label = (labelRaw || id).slice(0, 24);
        let body: Record<string, unknown> | null = null;
        if (item.body != null) {
            if (!isPlainObject(item.body)) return {levels: [], error: at + '.body 需为对象'};
            body = {};
            for (const [key, value] of Object.entries(item.body)) {
                const lower = key.toLowerCase();
                if (!key.trim()) return {levels: [], error: at + '.body 含空字段名'};
                if (lower === '__proto__' || lower === 'constructor' || lower === 'prototype') {
                    return {levels: [], error: at + '.body 含非法字段：' + key};
                }
                if (reserved.has(lower)) return {levels: [], error: at + '.body 不能覆盖请求字段：' + key};
                body[key] = value;
            }
        }
        levels.push({id, label, body});
    }
    return {levels, error: ''};
}

// 显式「自动 / 不设」的存储哨兵：空串 / 缺省同样按自动处理（不发送推理参数），
// 保留 'auto' 是为了兼容已存盘的值与下拉里的显式选择。
export const AUTO_REASONING_EFFORT = 'auto';

export function isExplicitAutoReasoning(value: unknown): boolean {
    return value === AUTO_REASONING_EFFORT;
}

// 按模式校验/归一档位值：auto 哨兵保留；合法档位保留；其余归空串（= 自动）。
export function normalizeReasoningEffortForMode(modeRaw: unknown, value: unknown, customText?: unknown): string {
    if (isExplicitAutoReasoning(value)) return AUTO_REASONING_EFFORT;
    const mode = normalizeReasoningMode(modeRaw);
    if (mode === 'default') return isReasoningLevel(value) ? value : '';
    if (mode === 'openai') return isOpenAIReasoningLevel(value) ? value : '';
    const parsed = parseReasoningCustom(customText);
    if (parsed.error) return '';
    return parsed.levels.some((level) => level.id === value) ? String(value) : '';
}

// 模型 ID 归一：小写、去 vendor/ 前缀、去 :free / :beta 这类路由后缀（与配置表匹配口径一致）。
export function bareModelId(model: unknown): string {
    let id = String(model == null ? '' : model).trim().toLowerCase();
    if (!id) return '';
    const slash = id.lastIndexOf('/');
    if (slash >= 0) id = id.slice(slash + 1);
    id = id.replace(/:[a-z0-9.+-]+$/, '');
    return id;
}

export function reasoningFamilyOf(model: unknown): ReasoningFamilyRule | null {
    const id = bareModelId(model);
    if (!id) return null;
    for (const rule of REASONING_FAMILY_MAP) {
        if (rule.pattern.test(id)) return rule;
    }
    return null;
}

export function isReasoningLevel(value: unknown): value is ReasoningLevelId {
    return typeof value === 'string' && Object.prototype.hasOwnProperty.call(REASONING_LEVEL_TABLE, value);
}

// 档位排序键：none 在最前，其余按 REASONING_LEVEL_ORDER；未知值排最后。
function reasoningLevelRank(id: ReasoningLevelId): number {
    if (id === 'none') return -1;
    const index = REASONING_LEVEL_ORDER.indexOf(id);
    return index < 0 ? REASONING_LEVEL_ORDER.length : index;
}

// 归一一份档位表（模型配置表 / 覆盖用）：只留已知档位 id、去重、按由低到高排序。
export function normalizeReasoningLevels(raw: unknown): ReasoningLevelId[] {
    if (!Array.isArray(raw)) return [];
    const picked: ReasoningLevelId[] = [];
    for (const item of raw) {
        const id = typeof item === 'string' ? item.trim().toLowerCase() : '';
        if (!isReasoningLevel(id) || picked.includes(id)) continue;
        picked.push(id);
    }
    return picked.sort((a, b) => reasoningLevelRank(a) - reasoningLevelRank(b));
}

// 该模型的档位表：配置表（catalogLevels）命中就听表的，否则按模型族映射，再否则走默认低/中/高。
export function reasoningLevelsForModel(model: unknown, catalogLevels?: readonly string[] | null): readonly ReasoningLevelId[] {
    const fromCatalog = normalizeReasoningLevels(catalogLevels);
    if (fromCatalog.length) return fromCatalog;
    const family = reasoningFamilyOf(model);
    return family ? family.levels : DEFAULT_REASONING_LEVELS;
}

// 把任意输入归一成「该模型实际可用」的档位：非法值回空串（= 不设 / 自动）；
// 模型不支持的档位向下取最近一档（如非 GPT 模型上的 xhigh → high），绝不发未知值。
// none 只按「是否在可用表里」判定，不参与降级。
export function resolveReasoningLevel(value: unknown, model?: unknown, catalogLevels?: readonly string[] | null): ReasoningLevelId | '' {
    if (!isReasoningLevel(value)) return '';
    const levels = reasoningLevelsForModel(model, catalogLevels);
    if (levels.includes(value)) return value;
    const want = REASONING_LEVEL_ORDER.indexOf(value);
    for (let i = want - 1; i >= 0; i--) {
        const candidate = REASONING_LEVEL_ORDER[i];
        if (levels.includes(candidate)) return candidate;
    }
    return '';
}

// 单个档位的下发值（族覆盖优先，否则用档位表的 wire）：v2 决策与 v1 降级映射共用。
export function reasoningWireForLevel(level: ReasoningLevelId, model?: unknown): string {
    const family = reasoningFamilyOf(model);
    const override = family && family.wire ? family.wire[level] : undefined;
    return override || REASONING_LEVEL_TABLE[level].wire;
}

// 真正写进请求体（reasoning_effort / reasoning.effort）的值；空串 = 不发该字段。
export function reasoningEffortWireFor(value: unknown, model?: unknown, catalogLevels?: readonly string[] | null): string {
    const level = resolveReasoningLevel(value, model, catalogLevels);
    if (!level) return '';
    return reasoningWireForLevel(level, model);
}

export function reasoningLevelLabel(value: unknown): string {
    return isReasoningLevel(value) ? REASONING_LEVEL_TABLE[value].label : '';
}

// 徽标配色档；非档位值（auto / off / 未知）回 'auto'（不着色）。
export function reasoningLevelTone(value: unknown): string {
    return isReasoningLevel(value) ? REASONING_LEVEL_TABLE[value].tone : 'auto';
}
