// ai-catalog-context.ts：settings 域的模型目录上下文解析（账号 + 条目一起查）。
//
// 模型目录 v2（读取开关由 ai/core/model-catalog.ts 控制）开启时按
// {modelId, platform: 账号 catalogPlatform, protocol: 账号 provider} 解析；
// 未开启时退回 v1 match / support。设置页提示、账号平台下拉、模型选择器、
// chip 与切换留痕都经这里读同一份解析结果（docs/unfinished-plans/model-catalog-v2.md §2.2/§3）。
import {catalogHitForRequest, catalogProtocolOfProvider, formatTokenAmount, isCatalogV2Source, MODALITY_KEYS, thinkingToggleMode} from '../core/ai-config-model.ts';
import type {CatalogLookup, CatalogLookupSource, ReasoningCatalogHit} from '../core/ai-config-model.ts';
import {BUILTIN_CATALOG_V2, createModelCatalogResolver} from '../core/model-catalog.ts';
import type {ModelCatalogResolution, ModelCatalogV2} from '../core/model-catalog.ts';
import {normalizeReasoningMode} from '../../core/reasoning/levels.ts';
import type {AISettingsModelCatalogPort, AISettingsModelEntry, AISettingsProfile} from './ai-settings-shapes.ts';

export type CatalogSupportField = 'reasoningEffort' | 'thinking' | 'thinkingBudget';

/** v1 兼容命中（配置表原始条目字段；v2 源或未命中时为 null）——给只认 v1 的旧判定函数用。 */
type V1CatalogHit = ReasoningCatalogHit & {
    id?: string;
    label?: string;
    preview?: boolean;
    contextWindow?: number;
    outputWindow?: number;
    modalities?: Record<string, boolean>;
};

export type CatalogHint = {
    label: string;
    preview: boolean;
    contextWindow: number;
    outputWindow: number;
};

export type CatalogPlatformOption = {value: string; label: string};

export type CatalogPlatformChoices = {
    options: CatalogPlatformOption[];
    /** 当前值不在当前表提供的键内（保留旧值并提示）。 */
    missing: boolean;
    /** 下拉应选中的值：命中表内键用表键（小写规范），旧值保留原样，空串 = 通用。 */
    value: string;
};

export type CatalogFillPlan = {
    /** 目录里是否有这个模型（未命中 = 无数据可填）。 */
    hit: boolean;
    contextWindow?: number;
    outputWindow?: number;
    modalities?: Record<string, boolean>;
};

export type CatalogFillDiff = {key: string; label: string; from: string; to: string};

const MODALITY_LABELS: Record<string, string> = {text: '文本', image: '图像', video: '视频', audio: '音频'};

function modelOf(entry: Partial<AISettingsModelEntry> | {model?: string} | null | undefined): string {
    return entry && typeof entry.model === 'string' ? entry.model.trim() : '';
}

/** v2 读取是否生效（store 暴露了 v2Enabled + resolve 且开关打开）。 */
export function catalogV2Active(port: AISettingsModelCatalogPort | null | undefined): boolean {
    return !!(port && typeof port.v2Enabled === 'function' && port.v2Enabled() === true
        && typeof port.resolve === 'function');
}

/** 目录查询面（v2 开启走 resolver，否则退回 v1 match）。 */
export function settingsCatalogSource(port: AISettingsModelCatalogPort | null | undefined): CatalogLookupSource {
    return {
        v2Enabled: () => catalogV2Active(port),
        resolveV2: (query) => (port && typeof port.resolve === 'function' ? port.resolve(query) : null),
        matchV1: (modelId) => (port && typeof port.match === 'function' ? port.match(modelId) : null),
    };
}

/** 账号 + 条目 → 目录查询结果（v2 开启时含协议与 catalogPlatform；未命中也有版本与空能力）。 */
export function catalogLookupFor(
    port: AISettingsModelCatalogPort | null | undefined,
    profile: {provider?: string; catalogPlatform?: string} | null | undefined,
    entry: {model?: string} | null | undefined,
): CatalogLookup {
    if (!port) return null;
    return catalogHitForRequest(profile, entry, settingsCatalogSource(port));
}

/** 只认 v1 条目的旧判定函数（thinkingToggleMode 等）取兼容命中：v2 源返回 null。 */
export function v1CatalogHit(hit: CatalogLookup): ReasoningCatalogHit {
    return hit && !isCatalogV2Source(hit) ? hit : null;
}

/** 当前协议是否声明了可编码的显式关闭方式（与 ai-config-model 的 isEncodableOff 同口径）。 */
function v2OffEncodable(protocol: 'openai' | 'responses' | 'anthropic', off: string): boolean {
    if (!off || off === 'forbidden') return false;
    if (protocol === 'openai') return off === 'effort.none' || off === 'thinking.disabled' || off === 'enable_thinking.false';
    if (protocol === 'responses') return off === 'effort.none';
    return off === 'thinking.disabled';
}

/**
 * 设置页「思考 / 推理强度」控件的显隐与形态（§2.2 控制语义）：
 *   - v2 非 Anthropic 默认模式：effort=false 不显示调档，缺省未知保留手动入口；
 *     「关」是档位菜单里的一档，不再单出思考开关；off=forbidden 强制思考（提示写死）。
 *     纯开关模型（effort=false 但声明了可编码 off，如 qwen3.7 的 enable_thinking.false）仍显示
 *     档位控件——reasoningLevelInfo 会给出「自动 / 关」两项，否则用户无处可选关。
 *     effort=false 且无可用 off（如 qwen-max）才隐藏。
 *   - v2 Anthropic：开启入口按 thinking 支持显示；budget=false 走自适应（禁用预算）。
 *   - v2 openai 原生 / 自定义映射：保留原有显式手动入口。
 *   - v1 兼容：配置表只做「收窄」（明确不支持才藏），方言开关模型走 thinkingToggleMode。
 */
export type ThinkingControlView = {
    v2: boolean;
    reasoningVisible: boolean;
    thinkingVisible: boolean;
    /** v1 方言开关语义；v2 仅用来表达 off=forbidden 的强制提示。 */
    toggleMode: 'hidden' | 'toggle' | 'forced';
    /** Anthropic 固定预算不可用（自适应思考）。 */
    adaptive: boolean;
    /** Anthropic 明确不支持扩展思考（thinking=false）。 */
    thinkingUnsupported: boolean;
    /** v2：协议声明了关闭编码（非 forbidden / 非空）。 */
    offDeclared: string;
};

export function thinkingControlView(
    port: AISettingsModelCatalogPort | null | undefined,
    profile: {provider?: string; catalogPlatform?: string} | null | undefined,
    entry: {model?: string; reasoningMode?: string} | null | undefined,
): ThinkingControlView {
    const anthropic = !!profile && profile.provider === 'anthropic';
    const mode = normalizeReasoningMode(entry && entry.reasoningMode);
    if (catalogV2Active(port)) {
        const resolution = profile ? catalogResolutionFor(port, profile, entry) : null;
        const control = resolution && resolution.hit !== 'none'
            ? resolution.control as {effort?: unknown; off?: unknown; thinking?: unknown; budget?: unknown} | null
            : null;
        const offRaw = control && typeof control.off === 'string' ? control.off : '';
        if (!profile) {
            return {v2: true, reasoningVisible: false, thinkingVisible: false, toggleMode: 'hidden', adaptive: false, thinkingUnsupported: false, offDeclared: ''};
        }
        if (anthropic) {
            const thinkingUnsupported = !!control && control.thinking === false;
            return {
                v2: true, reasoningVisible: false, thinkingVisible: !thinkingUnsupported,
                toggleMode: thinkingUnsupported ? 'hidden' : 'toggle',
                adaptive: !!control && control.budget === false,
                thinkingUnsupported, offDeclared: offRaw === 'forbidden' ? '' : offRaw,
            };
        }
        if (mode === 'default') {
            const forced = offRaw === 'forbidden';
            // 纯开关（effort=false + 该协议可编码的 off）：菜单给出「自动 / 关」，控件必须可见。
            const switchOnly = !!control && control.effort === false
                && v2OffEncodable(catalogProtocolOfProvider(profile.provider), offRaw);
            return {
                v2: true,
                reasoningVisible: !control || control.effort !== false || switchOnly,
                thinkingVisible: false,
                toggleMode: forced ? 'forced' : 'hidden',
                adaptive: false, thinkingUnsupported: false,
                offDeclared: forced ? '' : offRaw,
            };
        }
        return {v2: true, reasoningVisible: true, thinkingVisible: false, toggleMode: 'hidden', adaptive: false, thinkingUnsupported: false, offDeclared: ''};
    }
    const reasoningSupport = catalogSupportFor(port, profile, entry, 'reasoningEffort');
    const thinkingSupport = catalogSupportFor(port, profile, entry, 'thinking');
    const hit = modelOf(entry) ? catalogLookupFor(port, profile, entry) : null;
    const toggleMode = thinkingToggleMode(profile && profile.provider, v1CatalogHit(hit));
    return {
        v2: false,
        reasoningVisible: !!profile && !anthropic && reasoningSupport !== false && toggleMode === 'hidden',
        thinkingVisible: anthropic ? thinkingSupport !== false : toggleMode !== 'hidden',
        toggleMode,
        adaptive: catalogSupportFor(port, profile, entry, 'thinkingBudget') === false,
        thinkingUnsupported: false,
        offDeclared: '',
    };
}

/** v2 解析结果（v2 未开启或无条目时返回 null）。 */
export function catalogResolutionFor(
    port: AISettingsModelCatalogPort | null | undefined,
    profile: {provider?: string; catalogPlatform?: string} | null | undefined,
    entry: {model?: string} | null | undefined,
): ModelCatalogResolution | null {
    if (!catalogV2Active(port)) return null;
    const model = modelOf(entry);
    if (!model) return null;
    const protocol = catalogProtocolOfProvider(profile && profile.provider);
    const platform = profile && typeof profile.catalogPlatform === 'string' ? profile.catalogPlatform : '';
    const resolution = port!.resolve!({modelId: model, platform, protocol});
    return resolution && typeof resolution === 'object' ? resolution : null;
}

/**
 * 能力支持判定（设置页控件的显隐 / 可写性）：
 *   - v2：openai/responses 的 reasoningEffort 看 control.effort（false 明确不支持，true/数组支持，缺省未知）；
 *         anthropic 的 thinking / thinkingBudget 看 control.thinking / control.budget；
 *   - v1：原样转义 store.support(modelId, field)（明确写了才返回布尔，缺省 undefined = 沿用旧规则）。
 */
export function catalogSupportFor(
    port: AISettingsModelCatalogPort | null | undefined,
    profile: {provider?: string; catalogPlatform?: string} | null | undefined,
    entry: {model?: string} | null | undefined,
    field: CatalogSupportField,
): boolean | undefined {
    const model = modelOf(entry);
    if (!model || !port) return undefined;
    if (catalogV2Active(port)) {
        const resolution = catalogResolutionFor(port, profile, entry);
        if (!resolution || resolution.hit === 'none') return undefined;
        const control = resolution.control as {effort?: unknown; thinking?: unknown; budget?: unknown} | null;
        if (!control) return undefined;
        if (field === 'reasoningEffort') {
            if (resolution.protocol === 'anthropic') return undefined;
            const effort = control.effort;
            if (effort === false) return false;
            if (effort === true || Array.isArray(effort)) return true;
            return undefined;
        }
        if (resolution.protocol !== 'anthropic') return undefined;
        if (field === 'thinking') return typeof control.thinking === 'boolean' ? control.thinking : undefined;
        if (field === 'thinkingBudget') return typeof control.budget === 'boolean' ? control.budget : undefined;
        return undefined;
    }
    return typeof port.support === 'function' ? port.support(model, field) : undefined;
}

/** 目录命中摘要（设置页提示行 / 「按配置表填充」：展示名、预发布标记、窗口）。未命中返回 null。 */
export function catalogHintFor(
    port: AISettingsModelCatalogPort | null | undefined,
    profile: {provider?: string; catalogPlatform?: string} | null | undefined,
    entry: {model?: string} | null | undefined,
): CatalogHint | null {
    const model = modelOf(entry);
    if (!model || !port) return null;
    if (catalogV2Active(port)) {
        const resolution = catalogResolutionFor(port, profile, entry);
        if (!resolution || resolution.hit === 'none') return null;
        return {
            label: resolution.label || resolution.canonicalId || resolution.requestedId || model,
            preview: resolution.preview === true,
            contextWindow: Number(resolution.limits && resolution.limits.context) || 0,
            outputWindow: Number(resolution.limits && resolution.limits.output) || 0,
        };
    }
    const hit = (typeof port.match === 'function' ? port.match(model) : null) as V1CatalogHit;
    if (!hit) return null;
    return {
        label: hit.label || hit.id || model,
        preview: hit.preview === true,
        contextWindow: Number(hit.contextWindow) || 0,
        outputWindow: Number(hit.outputWindow) || 0,
    };
}

// ---------- 平台下拉 ----------

function catalogSnapshotOf(port: AISettingsModelCatalogPort | null | undefined): ModelCatalogV2 | null {
    if (port && typeof port.v2 === 'function') {
        try {
            const snap = port.v2();
            if (snap && typeof snap === 'object') return snap as ModelCatalogV2;
        } catch {
            // 忽略原因：v2 快照读取失败时退回内置目录取平台键
        }
    }
    return BUILTIN_CATALOG_V2;
}

/** 当前表提供的平台键（按快照实例缓存索引；未提供 v2 快照时用内置目录）。 */
export function catalogPlatformsOf(port: AISettingsModelCatalogPort | null | undefined): string[] {
    const snap = catalogSnapshotOf(port);
    if (!snap) return [];
    try {
        return createModelCatalogResolver(snap).listPlatforms();
    } catch {
        // 忽略原因：快照结构异常时平台下拉退回只列「通用」
        return [];
    }
}

/**
 * 平台下拉选项：只列当前表提供的键及「通用」（value ''）；
 * 账号旧值不在表内时保留该选项并标记 missing=true（调用方负责提示，不静默清空）。
 */
export function catalogPlatformChoices(port: AISettingsModelCatalogPort | null | undefined, current: unknown): CatalogPlatformChoices {
    const raw = typeof current === 'string' ? current.trim() : '';
    const key = raw.toLowerCase();
    const platforms = catalogPlatformsOf(port);
    const options: CatalogPlatformOption[] = [{value: '', label: '通用（按模型 ID 匹配）'}];
    for (const platform of platforms) options.push({value: platform, label: platform});
    const included = !key || platforms.includes(key);
    let value = '';
    if (key) value = included ? platforms[platforms.indexOf(key)] : raw;
    if (!included) options.push({value: raw, label: raw + '（当前表未收录）'});
    return {options, missing: !included, value};
}

// ---------- 按配置表填充（手动先看差异 / 自动仅 autoFilled === true） ----------

/** 计算回填目标：只含目录里明确给出的字段（未知字段不覆盖）。未命中返回 {hit: false}。 */
export function planCatalogFill(
    port: AISettingsModelCatalogPort | null | undefined,
    profile: {provider?: string; catalogPlatform?: string} | null | undefined,
    entry: {model?: string} | null | undefined,
    modelId?: unknown,
): CatalogFillPlan {
    const model = modelId != null && String(modelId).trim() ? String(modelId).trim() : modelOf(entry);
    if (!model || !port) return {hit: false};
    const plan: CatalogFillPlan = {hit: false};
    if (catalogV2Active(port)) {
        const protocol = catalogProtocolOfProvider(profile && profile.provider);
        const platform = profile && typeof profile.catalogPlatform === 'string' ? profile.catalogPlatform : '';
        const resolution = port.resolve!({modelId: model, platform, protocol});
        if (!resolution || resolution.hit === 'none') return {hit: false};
        plan.hit = true;
        const limits = resolution.limits;
        if (limits && typeof limits.context === 'number' && limits.context > 0) plan.contextWindow = limits.context;
        if (limits && typeof limits.output === 'number' && limits.output > 0) plan.outputWindow = limits.output;
        const input = resolution.input;
        if (input && typeof input === 'object') {
            const modalities: Record<string, boolean> = {};
            for (const key of MODALITY_KEYS) {
                const value = (input as Record<string, unknown>)[key];
                if (value === true || value === false) modalities[key] = value;
            }
            if (Object.keys(modalities).length) plan.modalities = modalities;
        }
        return plan;
    }
    const hit = typeof port.match === 'function' ? port.match(model) : null;
    if (!hit) return {hit: false};
    plan.hit = true;
    if (Number(hit.contextWindow) > 0) plan.contextWindow = Number(hit.contextWindow);
    if (Number(hit.outputWindow) > 0) plan.outputWindow = Number(hit.outputWindow);
    if (hit.modalities && typeof hit.modalities === 'object') {
        const modalities: Record<string, boolean> = {};
        for (const key of MODALITY_KEYS) {
            const value = (hit.modalities as Record<string, unknown>)[key];
            if (value === true || value === false) modalities[key] = value;
        }
        if (Object.keys(modalities).length) plan.modalities = modalities;
    }
    return plan;
}

function modalityText(value: unknown): string {
    return value === true ? '支持' : (value === false ? '不支持' : '未设置');
}

function windowText(value: unknown): string {
    return Number(value) > 0 ? (formatTokenAmount(Number(value)) || String(value)) : '未设置';
}

/** 回填差异（手动填充先展示；无差异 = 空数组）。 */
export function catalogFillDiffs(entry: any, plan: CatalogFillPlan | null): CatalogFillDiff[] {
    if (!entry || !plan || !plan.hit) return [];
    const diffs: CatalogFillDiff[] = [];
    if (typeof plan.contextWindow === 'number' && entry.contextWindow !== plan.contextWindow) {
        diffs.push({key: 'contextWindow', label: '上下文窗口', from: windowText(entry.contextWindow), to: windowText(plan.contextWindow)});
    }
    if (typeof plan.outputWindow === 'number' && entry.outputWindow !== plan.outputWindow) {
        diffs.push({key: 'outputWindow', label: '最大输出', from: windowText(entry.outputWindow), to: windowText(plan.outputWindow)});
    }
    if (plan.modalities) {
        const current = entry.modalities && typeof entry.modalities === 'object' ? entry.modalities : {};
        for (const key of MODALITY_KEYS) {
            const next = plan.modalities[key];
            if (typeof next !== 'boolean') continue;
            if (current[key] === next) continue;
            diffs.push({
                key: 'modalities.' + key,
                label: MODALITY_LABELS[key] || key,
                from: modalityText(current[key]),
                to: modalityText(next),
            });
        }
    }
    return diffs;
}

/** 把计划写进条目（只写计划里明确给出的字段），返回是否真的改动。 */
export function applyCatalogFill(entry: any, plan: CatalogFillPlan | null): boolean {
    if (!entry || !plan || !plan.hit) return false;
    let changed = false;
    if (typeof plan.contextWindow === 'number' && entry.contextWindow !== plan.contextWindow) {
        entry.contextWindow = plan.contextWindow;
        changed = true;
    }
    if (typeof plan.outputWindow === 'number' && entry.outputWindow !== plan.outputWindow) {
        entry.outputWindow = plan.outputWindow;
        changed = true;
    }
    if (plan.modalities) {
        if (!entry.modalities || typeof entry.modalities !== 'object') entry.modalities = {};
        for (const key of MODALITY_KEYS) {
            const next = plan.modalities[key];
            if (typeof next !== 'boolean') continue;
            if (entry.modalities[key] === next) continue;
            entry.modalities[key] = next;
            changed = true;
        }
    }
    return changed;
}

/** 回填差异的可读摘要（手动填充确认框正文：每行「字段：旧 → 新」）。 */
export function catalogFillSummary(diffs: readonly CatalogFillDiff[]): string {
    return diffs.map((item) => item.label + '：' + item.from + ' → ' + item.to).join('\n');
}

/**
 * 改模型 ID 时的自动回填：只对新建条目（autoFilled === true）生效——存量无标记一律按手填；
 * 只覆盖目录里明确给出的字段（未知不覆盖）。返回是否改动。
 */
export function autoFillEntryForAccount(
    port: AISettingsModelCatalogPort | null | undefined,
    profile: {provider?: string; catalogPlatform?: string} | null | undefined,
    entry: any,
): boolean {
    if (!entry || entry.autoFilled !== true) return false;
    const plan = planCatalogFill(port, profile, entry);
    if (!plan.hit) return false;
    return applyCatalogFill(entry, plan);
}

/**
 * 自动 / 新增条目的回填：命中才填、只填已知字段、改动时打 autoFilled 标记。
 * 旧端口只有 fill 没有 match 时沿用原路径（兼容旧桩与旧宿主）。
 */
export function fillEntryForAccount(
    port: AISettingsModelCatalogPort | null | undefined,
    profile: {provider?: string; catalogPlatform?: string} | null | undefined,
    entry: any,
    modelId?: unknown,
): {hit: boolean; changed: boolean} {
    if (!entry || !port) return {hit: false, changed: false};
    if (!catalogV2Active(port) && typeof port.match !== 'function' && typeof port.fill === 'function') {
        const result: any = port.fill(entry, modelId);
        const changed = !!(result && result.changed);
        return {hit: true, changed};
    }
    const plan = planCatalogFill(port, profile, entry, modelId);
    if (!plan.hit) return {hit: false, changed: false};
    const changed = applyCatalogFill(entry, plan);
    if (changed) entry.autoFilled = true;
    return {hit: true, changed};
}
