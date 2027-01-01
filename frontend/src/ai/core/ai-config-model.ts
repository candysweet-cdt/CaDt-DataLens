// ai-config-model.js：AI 配置「账号 + 多模型」数据层（纯函数，无 DOM 依赖，可单测）。
// 账号（profile）保存连接信息（provider / baseURL / apiKey / 代理 / 请求头）；
// models[] 下每个模型条目有独立的上下文窗口 / 输出窗口 / 输入能力 / 推理等级配置。
// 旧版单模型字段（model / maxTokens / contextWindow / …）保留为激活条目的镜像，
// 旧版本 exe 回滚后仍能读到一份可用配置；新逻辑一律以 models[] 为准。
import {USAGE_OAUTH_PROVIDER_IDS, USAGE_PLAN_IDS, USAGE_TEMPLATE_KEYS} from '../usage/ai-usage-templates.ts';
import {newId} from '../../core/id.ts';
import {accountWebSocketEnabled, parseTokenAmount as parseEditorTokenAmount, formatTokenAmount as formatEditorTokenAmount} from '../../core/ai-settings/account-editor-model.ts';
import {attachPrivacyOwner} from '../../core/ai-settings/privacy-policy.ts';
import {
    OPENAI_REASONING_LEVELS, isExplicitAutoReasoning, isOpenAIReasoningLevel,
    isReasoningLevel, normalizeReasoningEffortForMode, normalizeReasoningLevels, normalizeReasoningMode, openaiReasoningLabel,
    openaiReasoningTone, parseReasoningCustom, reasoningEffortWireFor, reasoningLevelLabel,
    reasoningLevelsForModel, reasoningLevelTone, reasoningWireForLevel, resolveReasoningLevel,
    type ReasoningLevelId, type ReasoningMode,
} from '../../core/reasoning/levels.ts';

import type {AIAppProfile, AIAppModelEntry} from './ai-contract-types.ts';

export const CONTEXT_WINDOW_MIN = 2048;
export const CONTEXT_WINDOW_MAX = 8388608; // 8M tokens
export const OUTPUT_WINDOW_MIN = 1;
export const OUTPUT_WINDOW_MAX = 2097152; // 2M tokens
export const THINKING_BUDGET_MIN = 1024;
export const THINKING_BUDGET_MAX = 393215;
// 响应空闲超时的可配置范围（秒）与默认值：连续这么久无数据即中断请求。
export const IDLE_TIMEOUT_MIN_SEC = 30;
export const IDLE_TIMEOUT_MAX_SEC = 3600;
export const IDLE_TIMEOUT_DEFAULT_SEC = 300;

// 「本次会话上下文上限」候选档位（模型选择器下拉可选的会话级窗口上限）。
// 只列出 < 模型 contextWindow 的档位；模型窗口不大于最小档时整个设置不出现。
export const CTX_LIMIT_TIERS = [262144, 524288, 1048576]; // 256K / 512K / 1M

export const MODALITY_KEYS = ['text', 'image', 'video', 'audio'];
export const MODALITY_LABELS = {text: '文本', image: '图像', video: '视频', audio: '音频'};

// ===== 数值与 token 格式化 =====
export function clampNumber(value: unknown, min: number, max: number, fallback: number): number {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

// 窗口类输入支持 K / M 单位：'256K' → 262144、'1M' → 1048576、'131K' → 134144、
// '1.5M' → 1572864、'4096' → 4096；非法输入（负数 / 非数字 / 空串）返回 null。
export function parseTokenAmount(raw: unknown) {
    return parseEditorTokenAmount(raw);
}

// 数字回显：统一显示成 K / M，不再回显裸大整数（唯一实现在 core/ai-settings/account-editor-model.ts）。
export function formatTokenAmount(value: number | string | null | undefined) {
    return formatEditorTokenAmount(value);
}

// 窗口字段归一：先按 K/M 解析，再 clamp；解析失败退回数字 clamp（含回退值）。
export function windowValue(value: unknown, min: number, max: number, fallback: number): number {
    const parsed = parseTokenAmount(value);
    if (parsed != null) return clampNumber(parsed, min, max, fallback);
    return clampNumber(value, min, max, fallback);
}

// ===== 上下文窗口限制 =====
// 服务端参数校验给出 max_tokens 上界时，把模型条目的输出窗口收敛到该上界。
// 只降不升（服务端上限比用户已设值还宽松时不动），返回是否改动。
// 供 AI 面板在 Go 侧自动降档重试成功后回写配置，避免下一轮继续踩同一个 400。
export function applyOutputWindowLimit(entry: {outputWindow?: number; thinkingBudget?: number} | null | undefined, limit: number | string) {
    const raw = Math.round(Number(limit));
    if (!entry || typeof entry !== 'object' || !Number.isFinite(raw) || raw <= 0) return false;
    const cap = clampNumber(raw, OUTPUT_WINDOW_MIN, OUTPUT_WINDOW_MAX, 0);
    const current = Math.round(Number(entry.outputWindow));
    if (!Number.isFinite(current) || current <= cap) return false;
    entry.outputWindow = cap;
    // Anthropic 扩展思考要求 maxTokens > thinkingBudget：收敛后预算可能反过来越界。
    const budget = Math.round(Number(entry.thinkingBudget));
    if (Number.isFinite(budget) && budget >= cap) entry.thinkingBudget = Math.max(1, cap - 1);
    return true;
}

// 会话上下文上限归一：支持数字与 K/M 字符串（读回旧 meta 时的容错）；
// 非法 / ≤0 一律归 0（不设限），合法值 clamp 进窗口量级。
export function normalizeCtxLimit(raw: unknown) {
    const parsed = parseTokenAmount(raw);
    return parsed != null ? Math.min(CONTEXT_WINDOW_MAX, parsed) : 0;
}

// 生效上下文窗口：会话上限只在低于模型窗口时收窄，永不放大；
// 基线异常（≤0 / 非数字）时只信任上限（可能为 0，调用方自行兜底）。
export function effectiveContextWindow(baseWindow: number | string | undefined, ctxLimit: number | string | null | undefined) {
    const limit = normalizeCtxLimit(ctxLimit);
    const base = Math.round(Number(baseWindow));
    if (!Number.isFinite(base) || base <= 0) return limit;
    return limit > 0 ? Math.min(limit, base) : base;
}

// 会话显式选档优先，其次取模型默认档。两者都未设置时使用完整能力窗口。
export function modelSessionWindow(entry: {contextWindow?: number; defaultCtxLimit?: number} | null | undefined, override?: number) {
    return effectiveContextWindow(entry?.contextWindow || 128000, override || entry?.defaultCtxLimit);
}

// 除固定档外保留本会话正在使用的自定义上限，便于在小窗口模型上也能切回默认。
export function ctxLimitTiersFor(baseWindow: number | string | undefined, currentLimit = 0) {
    const base = Math.max(0, Math.round(Number(baseWindow)) || 0);
    const tiers = CTX_LIMIT_TIERS.filter((tier) => tier < base);
    if (currentLimit > 0 && currentLimit < base && !tiers.includes(currentLimit)) {
        tiers.push(currentLimit);
        tiers.sort((a, b) => a - b);
    }
    return tiers;
}

// ===== 模态与模型条目 =====
export function defaultModalities(): Record<string, boolean> {
    // 默认只勾文本 + 图像：大多数模型不支持视频输入，视频是按条目手动勾的能力位
    // （勾了才允许附加视频 / 调 read_video；「获取列表」添加时由配置表对已知视频模型自动勾上）。
    return {text: true, image: true, video: false, audio: false};
}

export function normalizeModalities(raw: unknown) {
    const out = defaultModalities();
    if (isConfigObject(raw)) {
        for (const key of MODALITY_KEYS) {
            if (raw[key] === true || raw[key] === false) out[key] = raw[key];
        }
    }
    return out;
}

// 该账号 + 条目组合能否接收视频内容段——read_video 下发/执行/起轮门禁的单一判定。
// 两道门槛都要过：协议只认 OpenAI 兼容 chat completions（Anthropic / Responses 的
// 传输层没有公认视频内容段，会拒收）；模态位仅把显式 false 当「明确不支持」，缺省
// 放行交由服务商判定（与 read_image / read_video 执行守卫的历史口径一致）。
// 注意 defaultModalities() 默认 video:false，配置加载后条目通常带该字段，因此绝大多数
// 模型返回 false——这正是「不支持视频的模型连 read_video 都不该看到」的意图。
export function modelVideoInputEnabled(profile: {provider?: string} | null | undefined, entry: {modalities?: {video?: boolean}} | null | undefined) {
    if (profile && profile.provider && profile.provider !== 'openai') return false;
    if (entry && entry.modalities && entry.modalities.video === false) return false;
    return true;
}

export function isConfigObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object';
}

export function normalizeModelEntry(raw: unknown, idGen?: (() => string) | null) {
    const source = isConfigObject(raw) ? raw : {};
    // 推理模式（default / openai / custom）决定档位解释与请求映射；旧条目无此字段 = default。
    const reasoningMode = normalizeReasoningMode(source.reasoningMode);
    const reasoningCustom = typeof source.reasoningCustom === 'string' ? source.reasoningCustom.slice(0, 65536) : '';
    return {
        id: String(source.id || '').trim() || (idGen ? idGen() : 'model-' + Date.now().toString(36)),
        model: String(source.model || '').trim(),
        // 仅显式提供总窗的模型需要从输入预算中扣除输出。
        ...(Number.isSafeInteger(source.sharedContextWindow) && Number(source.sharedContextWindow) > 0
            ? {sharedContextWindow: Number(source.sharedContextWindow)} : {}),
        contextWindow: windowValue(source.contextWindow, CONTEXT_WINDOW_MIN, CONTEXT_WINDOW_MAX, 262144),
        outputWindow: windowValue(
            source.outputWindow != null ? source.outputWindow : source.maxTokens,
            OUTPUT_WINDOW_MIN, OUTPUT_WINDOW_MAX, 65536),
        modalities: normalizeModalities(source.modalities),
        reasoningMode,
        reasoningEffort: normalizeReasoningEffortForMode(reasoningMode, source.reasoningEffort, reasoningCustom),
        reasoningCustom,
        // 关思考「新选择」的显式意图（v2 默认模式）：auto / off / on；缺省 '' = 按旧字段推断。
        // 只保留配置里显式写入的意图，不在归一化时从 reasoningEffort 派生（派生值落盘后
        // 会让后续只改 reasoningEffort 的选择被旧意图盖住；旧 'none' 由决策层按旧字段解释）。
        thinkingIntent: normalizeThinkingIntent(source.thinkingIntent),
        thinking: source.thinking === true,
        thinkingBudget: clampNumber(source.thinkingBudget, THINKING_BUDGET_MIN, THINKING_BUDGET_MAX, 8000),
        // 每分钟请求数上限（0 = 不限）：超出在 Go 侧排队，避免并发把接口打到 429。
        // 这是**偏好**不是能力，所以不进 model-catalog（那张表只管事实）。
        ...(normalizeCtxLimit(source.defaultCtxLimit) >= CONTEXT_WINDOW_MIN
            ? {defaultCtxLimit: normalizeCtxLimit(source.defaultCtxLimit)} : {}),
        ...(Number.isSafeInteger(source.roundLimit) && Number(source.roundLimit) > 0
            ? {roundLimit: Number(source.roundLimit)} : {}),
        rpm: clampNumber(source.rpm, 0, 6000, 0),
        // 用户给这条模型写的备注（模型选择器行内小字 / 设置编辑器末行）：纯偏好，
        // 不进 model-catalog，也不参与请求。缺字段 = 空串，零迁移。
        note: String(source.note == null ? '' : source.note).trim(),
        // 窗口/能力是否还归模型配置表管（model-catalog.js）：用户手改过任一被回填字段就置 false，
        // 之后再换模型 ID 也不覆盖。存量条目视为手填，不会被配置表改动。
        autoFilled: source.autoFilled === true,
    };
}

// ===== 模型查找与迁移 =====
// 账号的实际模型清单：组内成员看分组的 models[]（模型归分组，成员侧不存清单），
// 散账号看自己的。groups 缺省 / 组不存在时退回账号自己的清单——调用方拿不到分组表时
// 行为与旧版一致。这是叶子层唯一实现，ai/config/ai-account-groups 的 effectiveModelsOf
// 只是「从 config 取 groups」的薄包装。
export type AIModelEntry = ReturnType<typeof normalizeModelEntry>;

type ModelChoice = {id: string; model?: string; contextWindow?: number; outputWindow?: number; thinking?: boolean; reasoningEffort?: string};
type ModelList<T extends ModelChoice> = {models?: T[]} | null | undefined;
export type ModelGroup<T extends ModelChoice> = {id: string; models?: T[]};

export function accountModelsOf<T extends ModelChoice>(account: (ModelList<T> & {groupId?: string}) | null | undefined, groups?: readonly ModelGroup<T>[] | null): T[] {
    const gid = String((account && account.groupId) || '');
    if (gid && Array.isArray(groups)) {
        const group: ModelGroup<T> | undefined = groups.find((item: ModelGroup<T>) => item && String(item.id || '') === gid);
        if (group && Array.isArray(group.models)) return group.models;
    }
    return account && Array.isArray(account.models) ? account.models : [];
}

// 取账号的激活模型条目：按 activeModelId 精确匹配，缺省退回首条目；无条目返回 null。
// 注意这是「取一个可用条目」的语义——找不到会静默回落首条，**不要**用它做 id 有效性校验，
// 否则 `if (!modelEntryOf(...))` 恒为假，兜底分支永远不执行。校验请用 findModelEntry。
export function modelEntryOf<T extends ModelChoice>(account: ModelList<T>, activeModelId?: string | null): T | null {
    const models = account && Array.isArray(account.models) ? account.models : [];
    if (!models.length) return null;
    const id = String(activeModelId || '');
    return models.find((entry) => entry && entry.id === id) || models[0];
}

// 严格按 id 精确匹配条目；找不到返回 null，绝不回落。用于校验一个 id 是否真的存在。
export function findModelEntry<T extends ModelChoice>(account: ModelList<T>, id?: string | null): T | null {
    const models = account && Array.isArray(account.models) ? account.models : [];
    const key = String(id || '');
    return key ? (models.find((entry) => entry && entry.id === key) || null) : null;
}

// 解析出「保证落在该账号下」的模型 id：preferred 精确命中优先，其次 fallback，最后首条目；
// 无条目返回 ''。配置归一化 / 导入 / 编辑器关停等兜底统一走它，避免把失效 id 写回配置。
export function resolveModelId<T extends ModelChoice>(account: ModelList<T>, preferred?: string | null, fallback?: string | null): string {
    const models = account && Array.isArray(account.models) ? account.models : [];
    if (!models.length) return '';
    return (findModelEntry(account, preferred) || findModelEntry(account, fallback) || models[0]).id;
}

// 确保 account.models 为归一化的非空数组；旧版单模型 profile 迁移为首条目，
// 并把旧字段同步为激活条目（缺省首条目）的镜像。
type LegacyModelAccount = Partial<Pick<AIModelEntry, 'model' | 'contextWindow' | 'thinking' | 'thinkingBudget' | 'reasoningEffort' | 'reasoningCustom'>> & {
    id?: string; maxTokens?: number; reasoningMode?: string; models?: unknown[];
};
export function migrateAccountModels(account: LegacyModelAccount | null | undefined, activeModelId?: string | null, idGen?: (() => string) | null): AIModelEntry[] {
    if (!account || typeof account !== 'object') return [];
    const seen = new Set<string>();
    let models = Array.isArray(account.models)
        ? account.models
            .filter((raw) => raw && typeof raw === 'object')
            .map((raw) => normalizeModelEntry(raw, idGen))
            .filter((entry) => {
                if (seen.has(entry.id)) return false;
                seen.add(entry.id);
                return true;
            })
        : [];
    if (!models.length) {
        models = [normalizeModelEntry({
            id: account.id ? account.id + '-m1' : '',
            model: account.model,
            contextWindow: account.contextWindow,
            outputWindow: account.maxTokens,
            reasoningMode: account.reasoningMode,
            reasoningEffort: account.reasoningEffort,
            reasoningCustom: account.reasoningCustom,
            thinking: account.thinking,
            thinkingBudget: account.thinkingBudget,
        }, idGen)];
    }
    account.models = models;
    const mirror = modelEntryOf({models}, activeModelId) || models[0];
    account.model = mirror.model;
    account.maxTokens = mirror.outputWindow;
    account.contextWindow = mirror.contextWindow;
    account.reasoningMode = mirror.reasoningMode;
    account.reasoningEffort = mirror.reasoningEffort;
    account.reasoningCustom = mirror.reasoningCustom;
    account.thinking = mirror.thinking;
    account.thinkingBudget = mirror.thinkingBudget;
    return models;
}

// ===== 推理等级与配置 =====
// 模型条目的思考等级单一来源（模型选择器行内徽标 / 档位条 / chip 文案共用）：
// 非 Anthropic 按 reasoningEffort + 模型族的档位表推导（空串 = 自动；模型不支持的
// 档位向下归一到最近一档），Anthropic 按 thinking/thinkingBudget 反推档位
// （沿用旧边界：≤2048 低、≤10000 中、其余高）。档位表与映射在 core/reasoning-levels.ts；
// tone 驱动 ai.css 的 --ai-lv-* 分色徽标（auto=灰）。
// 模型配置表命中（可选）：命中且带 reasoningLevels 时按表里的档位；缺省走模型族默认。
export type ReasoningCatalogHit = {
    reasoningLevels?: readonly string[];
    reasoningEffort?: boolean;
    thinkingToggle?: boolean;
    /** 关闭思考的请求字段（数据驱动）：'thinking' → {thinking:{type:'disabled'}}；'enable_thinking' → {enable_thinking:false}。 */
    thinkingOffParam?: string;
    vendor?: string;
} | null | undefined;

/** 非 Anthropic 模型思考开关的界面/请求判定：
 *  - toggle：模型用厂商方言开关（thinking.type / enable_thinking）且可关 → 显示「思考」开关；
 *  - forced：模型强制开启思考、关不掉 → 显示只读（开）开关并说明；
 *  - hidden：走 reasoning_effort 档位（reasoningEffort: true）或配置表未标注 → 不显示开关。 */
export function thinkingToggleMode(provider: unknown, hit?: ReasoningCatalogHit): 'hidden' | 'toggle' | 'forced' {
    if (provider !== 'openai' || !hit) return 'hidden';
    if (hit.reasoningEffort === true) return 'hidden';
    if (hit.thinkingToggle === true) return 'toggle';
    if (hit.thinkingToggle === false) return 'forced';
    return 'hidden';
}

/** 按配置表声明的方言字段给出「关闭思考」的请求体片段；未声明返回 null。 */
export function thinkingOffBodyFor(hit?: ReasoningCatalogHit): Record<string, unknown> | null {
    if (!hit) return null;
    switch (String(hit.thinkingOffParam || '').trim().toLowerCase()) {
        case 'thinking':
            return {thinking: {type: 'disabled'}};
        case 'enable_thinking':
            return {enable_thinking: false};
    }
    // 老条目兼容：配置表尚未补 thinkingOffParam 时按 vendor 方言推断（新条目请写 thinkingOffParam）。
    switch (String(hit.vendor || '').trim().toLowerCase()) {
        case 'glm':
        case 'doubao':
        case 'kimi':
        case 'xiaomi':
            return {thinking: {type: 'disabled'}};
        case 'qwen':
            return {enable_thinking: false};
        default:
            return null;
    }
}

/** 「强度档位 + 独立思考开关」的混合模型：配置表同时声明 reasoningEffort / thinkingToggle
 *  与关闭字段 thinkingOffParam，且档位表不含 none 时（如 DeepSeek OpenAI 格式：
 *  开关走 thinking.type=enabled/disabled，强度走 reasoning_effort=low/high/max）。
 *  判定只看配置表字段，不按模型名/厂商写分支。 */
export function separateThinkingSwitch(hit?: ReasoningCatalogHit): boolean {
    return !!(hit && hit.reasoningEffort === true && hit.thinkingToggle === true
        && String(hit.thinkingOffParam || '').trim() !== '');
}

// ===== 模型目录 v2：能力投影与纯决策 =====
// docs/unfinished-plans/model-catalog-v2.md §2.2 / §3.1 / §4.1：
// 前端把「账号协议 + 该模型在该协议的 control 声明」投影成最小能力投影（catalogControl）随请求下发；
// 菜单档位（reasoningLevelInfo）与 configForModel 共用同一份纯决策；v1 命中仍走原有分支。
// 投影只带选中协议的数据；未命中 / 无 profile 也给出 effort=unknown 的对象，不让 Go 回退 v1 猜测。

export type CatalogV2ControlBlock = {
    effort?: boolean | readonly string[];
    off?: string;
    thinking?: boolean;
    budget?: boolean;
};

export type CatalogV2Source = {
    version: 2;
    revision: number;
    protocol: string;
    control: CatalogV2ControlBlock | null;
};

export type CatalogLookup = ReasoningCatalogHit | CatalogV2Source;
export type CatalogEffortState = 'supported' | 'unsupported' | 'unknown';

export type CatalogControlProjection = {
    version: 2;
    revision: number;
    protocol: 'openai' | 'responses' | 'anthropic';
    model: string;
    effort: CatalogEffortState;
    levels?: string[];
    off?: string;
    thinking?: boolean;
    budget?: boolean;
};

export type CatalogLookupSource = {
    v2Enabled?: () => boolean;
    resolveV2?: (query: {modelId: string; platform: string; protocol: string}) => {revision?: unknown; control?: unknown} | null | undefined;
    matchV1?: (modelId: string) => ReasoningCatalogHit;
};

export type ThinkingControlIntent = '' | 'auto' | 'off' | 'on';

export function normalizeThinkingIntent(raw: unknown): ThinkingControlIntent {
    return raw === 'auto' || raw === 'off' || raw === 'on' ? raw : '';
}

export function isCatalogV2Source(hit: CatalogLookup | null | undefined): hit is CatalogV2Source {
    return !!hit && typeof hit === 'object' && (hit as {version?: unknown}).version === 2;
}

export function catalogProtocolOfProvider(provider: unknown): 'openai' | 'responses' | 'anthropic' {
    if (provider === 'anthropic') return 'anthropic';
    if (provider === 'responses') return 'responses';
    return 'openai';
}

export function catalogV2SourceFromResolution(
    resolution: {revision?: unknown; control?: unknown} | null | undefined,
    protocol?: unknown,
): CatalogV2Source | null {
    if (!resolution || typeof resolution !== 'object') return null;
    const rawRevision = Math.trunc(Number(resolution.revision));
    const revision = Number.isFinite(rawRevision) && rawRevision >= 1 ? rawRevision : 1;
    const control = resolution.control && typeof resolution.control === 'object' && !Array.isArray(resolution.control)
        ? resolution.control as CatalogV2ControlBlock : null;
    return {version: 2, revision, protocol: String(protocol || '').trim().toLowerCase(), control};
}

export function catalogHitForRequest(
    profile: {provider?: string; catalogPlatform?: string} | null | undefined,
    entry: Partial<Pick<AIAppModelEntry, 'model'>> | null | undefined,
    catalog: CatalogLookupSource | null | undefined,
): CatalogLookup {
    const model = entry && typeof entry.model === 'string' ? entry.model.trim() : '';
    if (!model || !catalog) return null;
    if (typeof catalog.v2Enabled === 'function' && catalog.v2Enabled() && typeof catalog.resolveV2 === 'function') {
        const protocol = catalogProtocolOfProvider(profile && profile.provider);
        const platform = profile && typeof profile.catalogPlatform === 'string' ? profile.catalogPlatform : '';
        const resolution = catalog.resolveV2({modelId: model, platform, protocol});
        return catalogV2SourceFromResolution(resolution, protocol);
    }
    return typeof catalog.matchV1 === 'function' ? catalog.matchV1(model) : null;
}

export type ProfileRequestConfigInput = {
    profile?: Partial<AIAppProfile> | null;
    entry?: Partial<AIAppModelEntry> | null;
    fallbackEntry?: Partial<AIAppModelEntry> | null;
    idleTimeoutSec?: number | string;
    catalog?: CatalogLookupSource | null;
};

// configForProfile 的纯函数本体（查表 + 构造请求）：组合根只搬运账号/条目与注入依赖。
export function configForProfileRequest(input: ProfileRequestConfigInput) {
    const profile = input && input.profile ? input.profile : null;
    const idle = input ? input.idleTimeoutSec : undefined;
    if (!profile) return configForModel(null, null, idle);
    const entry = input && input.entry ? input.entry : (input && input.fallbackEntry ? input.fallbackEntry : null);
    const hit = catalogHitForRequest(profile, entry, input && input.catalog);
    return configForModel(profile, entry, idle, hit);
}

type V2ControlResolution = {
    control: CatalogV2ControlBlock | null;
    effort: CatalogEffortState;
    levels: string[] | null;
    off: string;
    offSupported: boolean;
    projection: CatalogControlProjection;
};

function isEncodableOff(protocol: 'openai' | 'responses' | 'anthropic', off: string): boolean {
    if (protocol === 'openai') return off === 'effort.none' || off === 'thinking.disabled' || off === 'enable_thinking.false';
    if (protocol === 'responses') return off === 'effort.none';
    return off === 'thinking.disabled';
}

function resolveCatalogV2Control(source: CatalogV2Source, protocol: 'openai' | 'responses' | 'anthropic', model: string): V2ControlResolution {
    const control = source.control && typeof source.control === 'object' ? source.control : null;
    let effort: CatalogEffortState = 'unknown';
    let levels: string[] | null = null;
    if (protocol !== 'anthropic' && control) {
        const effortRaw = control.effort;
        if (Array.isArray(effortRaw)) {
            const picked = normalizeReasoningLevels(effortRaw).filter((id) => id !== 'none');
            if (picked.length) {
                effort = 'supported';
                levels = picked;
            }
        } else if (effortRaw === true) {
            effort = 'supported';
        } else if (effortRaw === false) {
            effort = 'unsupported';
        }
    }
    const off = control && typeof control.off === 'string' ? control.off.trim() : '';
    const rawRevision = Math.trunc(Number(source.revision));
    const revision = Number.isFinite(rawRevision) && rawRevision >= 1 ? rawRevision : 1;
    const projection: CatalogControlProjection = {version: 2, revision, protocol, model, effort};
    if (levels) projection.levels = levels.slice();
    if (off) projection.off = off;
    if (protocol === 'anthropic' && control) {
        if (typeof control.thinking === 'boolean') projection.thinking = control.thinking;
        if (typeof control.budget === 'boolean') projection.budget = control.budget;
    }
    return {control, effort, levels, off, offSupported: !!off && isEncodableOff(protocol, off), projection};
}

function levelOfRawEffort(raw: unknown): ReasoningLevelId | null {
    if (typeof raw !== 'string') return null;
    const id = raw.trim().toLowerCase();
    return isReasoningLevel(id) && id !== 'none' ? id : null;
}

function levelAllowedByV2(res: V2ControlResolution, level: string, familyLevels: readonly string[]): boolean {
    if (res.effort === 'unsupported') return false;
    if (res.levels) return res.levels.includes(level);
    if (res.effort === 'supported') return familyLevels.includes(level);
    return true; // 未知：保留原有手动配置入口，不自动指定档位
}

function openAiNativeMenu(rawEffort: unknown): ThinkingControlMenu {
    const options: [string, string][] = [['auto', '不设'], ...OPENAI_REASONING_LEVELS.map((id): [string, string] => [id, openaiReasoningLabel(id)])];
    const explicitAuto = isExplicitAutoReasoning(rawEffort);
    const value = explicitAuto ? 'auto' : (isOpenAIReasoningLevel(rawEffort) ? String(rawEffort).trim().toLowerCase() : 'auto');
    const label = value === 'auto' ? '不设' : openaiReasoningLabel(value);
    return {options, value, label, tone: value === 'auto' ? 'auto' : openaiReasoningTone(value)};
}

function customReasoningMenu(entry: Partial<AIAppModelEntry> | null | undefined, rawEffort: unknown): ThinkingControlMenu {
    const parsed = parseReasoningCustom(entry && entry.reasoningCustom);
    const levels = parsed.error ? [] : parsed.levels;
    const options: [string, string][] = [['auto', '自动'], ...levels.map((level): [string, string] => [level.id, level.label])];
    const explicitAuto = isExplicitAutoReasoning(rawEffort);
    const hit = explicitAuto ? null : (levels.find((level) => level.id === rawEffort) || null);
    const value = hit ? hit.id : 'auto';
    const label = hit ? hit.label : '自动';
    let tone = 'auto';
    if (hit) {
        const builtinTone = reasoningLevelTone(hit.id);
        if (builtinTone !== 'auto') {
            tone = builtinTone;
        } else if (levels.length === 1) {
            tone = 'mid';
        } else {
            const index = levels.indexOf(hit);
            const tones = ['low', 'mid', 'high', 'max'];
            tone = tones[Math.min(tones.length - 1, Math.round(index * (tones.length - 1) / (levels.length - 1)))];
        }
    }
    return {options, value, label, tone};
}

export type ThinkingControlMenu = {
    options: string[][];
    value: string;
    label: string;
    tone: string;
    unavailable?: boolean;
};

export type ThinkingControlDecision = {
    projection: CatalogControlProjection;
    request: {
        thinking: boolean;
        reasoningEffort: string;
        reasoningBody: Record<string, unknown>;
        catalogOffRequested: boolean;
    };
    menu: ThinkingControlMenu;
};

export type ThinkingDecisionInput = {
    provider: 'openai' | 'responses' | 'anthropic';
    mode: ReasoningMode;
    rawEffort?: unknown;
    model?: string;
    entry?: Partial<AIAppModelEntry> | null;
    source: CatalogV2Source;
};

// 菜单档位与 configForModel 的同一个纯决策函数（v2）：能力投影 + 当前选择 → 请求字段与菜单呈现。
export function decideCatalogV2Thinking(input: ThinkingDecisionInput): ThinkingControlDecision {
    const {provider, mode, source, entry} = input;
    const model = String(input.model || (entry && entry.model) || '');
    const resolution = resolveCatalogV2Control(source, provider, model);
    const rawEffort = input.rawEffort;
    const intent = normalizeThinkingIntent(entry && entry.thinkingIntent);

    if (provider === 'anthropic') {
        const entryThinking = !!(entry && entry.thinking === true);
        const unsupported = !!(resolution.control && resolution.control.thinking === false);
        let on = entryThinking;
        if (intent === 'on') on = true;
        else if (intent === 'off' || intent === 'auto') on = false;
        if (unsupported) on = false;
        const wantedOn = intent === 'on' || (intent === '' && entryThinking);
        const unavailable = unsupported && wantedOn;
        const options: [string, string][] = unsupported
            ? [['off', '关']]
            : [['off', '关'], ['low', '低'], ['medium', '中'], ['high', '高']];
        let value: 'off' | 'low' | 'medium' | 'high' = 'off';
        if (on) {
            const budget = Number(entry && entry.thinkingBudget) || 8000;
            value = budget <= 2048 ? 'low' : (budget <= 10000 ? 'medium' : 'high');
        }
        const label = unavailable ? '当前不可用，本次自动' : (value === 'off' ? '关' : reasoningLevelLabel(value));
        return {
            projection: resolution.projection,
            request: {
                thinking: on,
                reasoningEffort: '',
                reasoningBody: {},
                catalogOffRequested: !on && resolution.offSupported,
            },
            menu: {options, value, label, tone: reasoningLevelTone(value), ...(unavailable ? {unavailable: true} : {})},
        };
    }

    if (mode === 'openai') {
        const explicitAuto = isExplicitAutoReasoning(rawEffort);
        const effort = explicitAuto ? '' : (isOpenAIReasoningLevel(rawEffort) ? String(rawEffort).trim().toLowerCase() : '');
        const thinking = !!(entry && entry.thinking === true) || (!!effort && effort !== 'none');
        return {
            projection: resolution.projection,
            request: {thinking, reasoningEffort: effort, reasoningBody: {}, catalogOffRequested: false},
            menu: openAiNativeMenu(rawEffort),
        };
    }

    if (mode === 'custom') {
        const parsed = parseReasoningCustom(entry && entry.reasoningCustom);
        let body: Record<string, unknown> = {};
        const explicitAuto = isExplicitAutoReasoning(rawEffort);
        if (!parsed.error && !explicitAuto) {
            const target = String(rawEffort == null ? '' : rawEffort).trim();
            const hit = target ? (parsed.levels.find((level) => level.id === target) || null) : null;
            if (hit && hit.body) body = {...hit.body};
        }
        const thinking = !!(entry && entry.thinking === true) || Object.keys(body).length > 0;
        return {
            projection: resolution.projection,
            request: {thinking, reasoningEffort: '', reasoningBody: body, catalogOffRequested: false},
            menu: customReasoningMenu(entry, rawEffort),
        };
    }

    // 默认模式：档位与「关」都由能力投影决定，自动不注入参数。
    const familyLevels = reasoningLevelsForModel(model, null).filter((id) => id !== 'none');
    const level = levelOfRawEffort(rawEffort);
    const rawNone = typeof rawEffort === 'string' && rawEffort.trim().toLowerCase() === 'none';
    // §3.1：读旧独立开关时按旧 UI 的实际开关语义映射（旧开关关 = thinking:false），
    // 只有开关的模型（无档位声明）沿用旧字段；显式新选择（thinkingIntent / 档位 / auto 哨兵）
    // 优先；字段缺失（非布尔）与原来无开关的模型都视为自动。
    // 注意：生产路径的条目都经 normalizeModelEntry 归一化，thinking 恒为布尔（缺省 false），
    // 「字段缺失」只出现在未归一化的手造条目里；纯开关模型归一化后默认即判为「关」，
    // 有档位声明的模型（effort 数组 / effort=true）不读该字段，仍为自动。
    const legacySwitchOff = intent === '' && !rawNone && !level && !isExplicitAutoReasoning(rawEffort)
        && !!entry && entry.thinking === false
        && !(resolution.control && (resolution.control.effort === true || Array.isArray(resolution.control.effort)))
        && resolution.offSupported;

    let value = 'auto';
    let unavailable = false;
    if (intent === 'off') {
        if (resolution.offSupported) value = 'none';
        else unavailable = true;
    } else if (intent === 'auto') {
        value = 'auto';
    } else if (intent === 'on') {
        if (level && levelAllowedByV2(resolution, level, familyLevels)) value = level;
        else if (level) unavailable = true;
    } else if (rawNone) {
        if (resolution.offSupported) value = 'none';
        else unavailable = true;
    } else if (legacySwitchOff) {
        value = 'none';
    } else if (level) {
        if (levelAllowedByV2(resolution, level, familyLevels)) value = level;
        else unavailable = true;
    }

    const listedLevels: readonly string[] = resolution.effort === 'unsupported'
        ? [] : (resolution.levels || familyLevels);
    const options: [string, string][] = [['auto', '自动']];
    if (resolution.offSupported) options.push(['none', '关']);
    for (const id of listedLevels) {
        if (id === 'none' || options.some(([option]) => option === id)) continue;
        options.push([id, reasoningLevelLabel(id)]);
    }
    // 未知能力模型保留「原有/已选档位」的手动入口：不只是条目自带档位（intent 空），
    // 会话级覆盖写进来的具体档位（intent=on）同样要出现在菜单里，否则选择器滑块的 stops
    // 会漏掉当前档、显示回落到默认位（覆盖写入后与显示不一致）。
    if ((intent === '' || intent === 'on') && resolution.effort === 'unknown' && !resolution.levels && level
        && !options.some(([option]) => option === level)) {
        options.push([level, reasoningLevelLabel(level)]);
    }
    const label = unavailable ? '当前不可用，本次自动'
        : value === 'auto' ? '自动'
            : value === 'none' ? '关' : reasoningLevelLabel(value);
    const menu: ThinkingControlMenu = {
        options,
        value,
        label,
        tone: reasoningLevelTone(value),
        ...(unavailable ? {unavailable: true} : {}),
    };

    let reasoningEffort = '';
    let thinking = false;
    let catalogOffRequested = false;
    if (intent === 'off') {
        catalogOffRequested = resolution.offSupported;
    } else if (intent === 'auto') {
        // 自动：不注入任何思考参数
    } else if (intent === 'on') {
        if (level && levelAllowedByV2(resolution, level, familyLevels)) {
            reasoningEffort = reasoningWireForLevel(level, model);
            thinking = true;
        }
    } else if (rawNone || legacySwitchOff) {
        catalogOffRequested = resolution.offSupported;
    } else if (level && levelAllowedByV2(resolution, level, familyLevels)) {
        reasoningEffort = reasoningWireForLevel(level, model);
        thinking = true;
    }

    return {
        projection: resolution.projection,
        request: {thinking, reasoningEffort, reasoningBody: {}, catalogOffRequested},
        menu,
    };
}

// 目标配置的投影与请求本身一致（协议 / 模型 / 版本）：预测两路发送前共用校验。
export function catalogProjectionConsistentWithConfig(cfg: {provider?: unknown; model?: unknown; catalogControl?: unknown} | null | undefined): boolean {
    if (!cfg || typeof cfg !== 'object') return false;
    const cc = cfg.catalogControl;
    if (cc == null) return true; // v1 请求没有投影
    if (typeof cc !== 'object' || Array.isArray(cc)) return false;
    const control = cc as Record<string, unknown>;
    if (Number(control.version) !== 2) return false;
    const protocol = typeof control.protocol === 'string' ? control.protocol.trim().toLowerCase() : '';
    if (protocol !== 'openai' && protocol !== 'responses' && protocol !== 'anthropic') return false;
    if (protocol !== catalogProtocolOfProvider(cfg.provider)) return false;
    const model = typeof cfg.model === 'string' ? cfg.model : '';
    if (!model) return false;
    return typeof control.model === 'string' && control.model === model;
}

/**
 * 消费方要清空思考参数（如自动标题覆盖 thinking=false / reasoningEffort='none'）时，
 * 同步清掉显式关闭意图位：否则 Go v2 主请求仍按 CatalogOffRequested 再写一次关闭编码，
 * 与调用方自己指定的字段冲突。返回新对象，不改原配置。
 */
export function withoutCatalogOffRequested<T extends object>(cfg: T): T {
    if (!cfg || (cfg as {catalogOffRequested?: boolean}).catalogOffRequested !== true) return cfg;
    return {...cfg, catalogOffRequested: false};
}

export type AuxiliaryThinkingOverrides = {
    thinking: boolean;
    reasoningEffort: string;
    /** 仅 v2 结果带：显式关闭意图位（主轮 Go 按 CatalogControl.off 编码关闭）。 */
    catalogOffRequested?: boolean;
};

/**
 * 辅助任务（自动标题 / 云分类器）强制压低思考的字段覆盖（纯函数，不改入参）：
 *   - v1（无 catalogControl）：保持旧行为，只返回调用方约定的 `thinking:false` + v1Effort
 *     （标题传 'none'、分类器传 ''）。
 *   - v2：显式关闭只认 `catalogOffRequested + CatalogControl.off` 编码，不再由 Thinking=false 推断：
 *       · 投影声明可关（off 非 forbidden/空且当前协议有编码）→ 只关（thinking:false / effort:'' /
 *         catalogOffRequested:true），不带非法 reasoning_effort；
 *       · 不可关但 levels 已知非空 → 取最低档（thinking:true / reasoningEffort=levels[0]）；
 *       · unknown / 无 levels → 不发思考字段（thinking:false / reasoningEffort:''）。
 */
export function auxiliaryForcedOffRequest(
    cfg: {provider?: unknown; model?: unknown; catalogControl?: CatalogControlProjection | null} | null | undefined,
    v1Effort = '',
): AuxiliaryThinkingOverrides {
    const control = cfg && cfg.catalogControl;
    if (!control) return {thinking: false, reasoningEffort: v1Effort};
    const rawProtocol = typeof control.protocol === 'string' ? control.protocol.trim().toLowerCase() : '';
    const protocol = rawProtocol === 'anthropic' || rawProtocol === 'responses' || rawProtocol === 'openai'
        ? rawProtocol : catalogProtocolOfProvider(cfg && cfg.provider);
    const off = typeof control.off === 'string' ? control.off.trim() : '';
    const closable = !!off && off !== 'forbidden' && isEncodableOff(protocol, off);
    if (closable) return {thinking: false, reasoningEffort: '', catalogOffRequested: true};
    const levels = normalizeReasoningLevels(control.levels).filter((id) => id !== 'none');
    if (levels.length) return {thinking: true, reasoningEffort: levels[0], catalogOffRequested: false};
    return {thinking: false, reasoningEffort: '', catalogOffRequested: false};
}

export function reasoningLevelInfo(account: {provider?: string; catalogPlatform?: string} | null | undefined, entry: {model?: string; reasoningMode?: string; reasoningEffort?: string; reasoningCustom?: string; thinking?: boolean; thinkingBudget?: number; thinkingIntent?: ThinkingControlIntent} | null | undefined, catalogHit?: CatalogLookup): ThinkingControlMenu {
    const anthropic = !!(account && account.provider === 'anthropic');
    const model = entry && entry.model;
    if (isCatalogV2Source(catalogHit)) {
        const decision = decideCatalogV2Thinking({
            provider: catalogProtocolOfProvider(account && account.provider),
            mode: normalizeReasoningMode(entry && entry.reasoningMode),
            rawEffort: entry && entry.reasoningEffort,
            model: model ? String(model) : '',
            entry,
            source: catalogHit,
        });
        return decision.menu;
    }
    if (anthropic) {
        const options = [['off', '关'], ['low', '低'], ['medium', '中'], ['high', '高']];
        let value: 'off' | 'low' | 'medium' | 'high';
        if (!entry || entry.thinking !== true) {
            value = 'off';
        } else {
            const budget = Number(entry.thinkingBudget) || 8000;
            value = budget <= 2048 ? 'low' : (budget <= 10000 ? 'medium' : 'high');
        }
        const label = value === 'off' ? '关' : reasoningLevelLabel(value);
        return {value, label, options, tone: reasoningLevelTone(value)};
    }
    const mode = normalizeReasoningMode(entry && entry.reasoningMode);
    const toggleMode = thinkingToggleMode(account && account.provider === 'responses' ? 'responses' : 'openai', catalogHit);
    if (toggleMode !== 'hidden' && mode === 'default') {
        // 方言开关模型（不走 reasoning_effort）：思考强度一行改展示「关 / 开」，值来自条目 thinking。
        const forced = toggleMode === 'forced';
        const on = forced || !!(entry && entry.thinking === true);
        const options = forced ? [['on', '开']] : [['off', '关'], ['on', '开']];
        return {value: on ? 'on' : 'off', label: on ? '开' : '关', options, tone: on ? reasoningLevelTone('high') : reasoningLevelTone('none')};
    }
    const rawEffort = entry && entry.reasoningEffort;
    const explicitAuto = isExplicitAutoReasoning(rawEffort);
    if (mode === 'openai') {
        const options = [['auto', '不设'], ...OPENAI_REASONING_LEVELS.map((id) => [id, openaiReasoningLabel(id)])];
        // 未设置 / 空串 / 非法值都按「不设」：不发送推理参数，由服务商自己决定。
        const value = explicitAuto ? 'auto' : (isOpenAIReasoningLevel(rawEffort) ? rawEffort : 'auto');
        const label = value === 'auto' ? '不设' : openaiReasoningLabel(value);
        return {value, label, options, tone: value === 'auto' ? 'auto' : openaiReasoningTone(value)};
    }
    if (mode === 'custom') {
        const parsed = parseReasoningCustom(entry && entry.reasoningCustom);
        const levels = parsed.error ? [] : parsed.levels;
        const options = [['auto', '自动'], ...levels.map((level) => [level.id, level.label])];
        const hit = explicitAuto ? null : (levels.find((level) => level.id === rawEffort) || null);
        const value = hit ? hit.id : 'auto';
        const label = hit ? hit.label : '自动';
        let tone = 'auto';
        if (hit) {
            const builtinTone = reasoningLevelTone(hit.id);
            if (builtinTone !== 'auto') {
                tone = builtinTone;
            } else if (levels.length === 1) {
                tone = 'mid';
            } else {
                const index = levels.indexOf(hit);
                const tones = ['low', 'mid', 'high', 'max'];
                tone = tones[Math.min(tones.length - 1, Math.round(index * (tones.length - 1) / (levels.length - 1)))];
            }
        }
        return {value, label, options, tone};
    }
    const catalogLevels = catalogHit ? catalogHit.reasoningLevels : undefined;
    const levels = reasoningLevelsForModel(model, catalogLevels);
    // 混合模型（DeepSeek）：在档位前补「关」——它不走 effort=none，而是由 configForModel
    // 生成独立开关（OpenAI 格式 thinking.type=disabled / Responses 格式 reasoning.effort=none）。
    const hybrid = separateThinkingSwitch(catalogHit);
    const options: [string, string][] = [
        ['auto', '自动'],
        ...(hybrid && !levels.includes('none') ? [['none', '关'] as [string, string]] : []),
        ...levels.map((id) => [id, reasoningLevelLabel(id)] as [string, string]),
    ];
    // 未设置 / 空串 / 非法值都按「自动」：不发送推理参数，由服务商自己决定。
    let value: string;
    if (hybrid && !explicitAuto && rawEffort === 'none') {
        value = 'none';
    } else {
        const resolved = explicitAuto ? '' : resolveReasoningLevel(rawEffort, model, catalogLevels);
        value = resolved || 'auto';
    }
    const label = value === 'auto' ? '自动' : (hybrid && value === 'none' ? '关' : reasoningLevelLabel(value));
    return {value, label, options, tone: reasoningLevelTone(value)};
}

// 组装发请求用的 AIConfig：连接类字段取账号，模型类字段取条目。
// idleTimeoutSec 为全局「响应空闲超时」（秒），缺省 300；Go 侧会再钳到 [30, 3600]。
export type ModelRequestConfig = {
    provider: string;
    baseURL: string;
    apiKey: string;
    model: string;
    temperature: number;
    maxTokens: number | undefined;
    proxy: string;
    extraHeaders: Record<string, unknown>;
    fullUrl: boolean;
    extraBody: Record<string, unknown>;
    /** 系统提示词注入：非空时 Go 侧每轮拼在系统提示词最前面（缺省 '' = 不注入） */
    systemPromptInject: string;
    thinking: boolean;
    thinkingBudget: number | undefined;
    reasoningEffort: string;
    reasoningBody: Record<string, unknown>;
    thinkingOff?: Record<string, unknown>;
    reasoningLevels?: string[];
    catalogControl?: CatalogControlProjection;
    catalogOffRequested?: boolean;
    rpmLimit: number;
    accountId: string;
    idleTimeoutSec: number;
};

// 实际收件人不等同于限流桶 accountId（散账号为空）。与隐私底线一样用 Symbol 随浅拷贝传递，
// 不进入 JSON、预测快照或通用请求字段；不缓存开关，轮换后身份自然跟着新 cfg 走。
const REQUEST_PROFILE_ID = Symbol('requestProfileId');
function attachRequestOwner(cfg: ModelRequestConfig, account?: Partial<AIAppProfile> | null) {
    return attachPrivacyOwner({...cfg, [REQUEST_PROFILE_ID]: account?.pluginAI ? '' : account?.id || ''}, account);
}

// 仅在正式推理最后一道发送边界调用。禁用、桥接及缺失账号均不带任何 WS 字段；
// Go 反序列化字段名不区分大小写，不能信任插件或旧请求对象已有的传输选项。
export function inferenceRequestConfig(cfg: ModelRequestConfig, profiles: readonly AIAppProfile[] | undefined,
    sessionId: string, purpose: 'chat' | 'subagent' | null) {
    const next = {...cfg};
    for (const key of Object.keys(next)) {
        if (/^(preferWebSocket|wsSessionId|wsProfileId|wsPurpose)$/i.test(key)) Reflect.deleteProperty(next, key);
    }
    const id = (cfg as ModelRequestConfig & {[REQUEST_PROFILE_ID]?: string})?.[REQUEST_PROFILE_ID];
    if (!purpose || !sessionId?.trim() || !id?.trim()) return next;
    const profile = profiles?.find(p => p.id === id);
    if (!profile || profile.pluginAI || !accountWebSocketEnabled(profile) || profile.provider !== cfg.provider ||
        profile.baseURL !== cfg.baseURL || (profile.fullUrl === true) !== cfg.fullUrl) return next;
    return {...next, preferWebSocket: true, wsSessionId: sessionId, wsProfileId: id, wsPurpose: purpose};
}

export function configForModel(account: Partial<AIAppProfile> | null | undefined, entry: Partial<AIAppModelEntry> | null | undefined, idleTimeoutSec?: number | string, catalogHit?: CatalogLookup): ModelRequestConfig {
    const provider = account?.provider === 'anthropic' || account?.provider === 'responses' ? account.provider : 'openai';
    const mode = entry ? normalizeReasoningMode(entry.reasoningMode) : 'default';
    const rawEffort = entry ? entry.reasoningEffort : '';
    if (isCatalogV2Source(catalogHit)) {
        // v2 请求：能力投影随请求下发（未命中也要传 effort=unknown 的对象）；默认模式不再传
        // v1 的 ThinkingOff / ReasoningLevels（none 不混进档位表），显式关走独立 catalogOffRequested。
        const decision = decideCatalogV2Thinking({
            provider: catalogProtocolOfProvider(provider),
            mode,
            rawEffort,
            model: entry ? String(entry.model || '') : '',
            entry,
            source: catalogHit,
        });
        return attachRequestOwner({
            provider,
            baseURL: account ? String(account.baseURL || '') : '',
            apiKey: account ? String(account.apiKey || '') : '',
            model: entry ? String(entry.model || '') : '',
            temperature: account ? Number(account.temperature) || 0 : 0,
            maxTokens: entry ? entry.outputWindow : 4096,
            proxy: account ? String(account.proxy || '') : '',
            extraHeaders: (account && account.extraHeaders && typeof account.extraHeaders === 'object')
                ? account.extraHeaders : {},
            fullUrl: account ? account.fullUrl === true : false,
            extraBody: (account && account.extraBody && typeof account.extraBody === 'object' && !Array.isArray(account.extraBody))
                ? account.extraBody : {},
            systemPromptInject: account && typeof account.systemPromptInject === 'string' ? account.systemPromptInject : '',
            thinking: decision.request.thinking,
            thinkingBudget: entry ? entry.thinkingBudget : 8000,
            reasoningEffort: decision.request.reasoningEffort,
            reasoningBody: decision.request.reasoningBody,
            catalogControl: decision.projection,
            catalogOffRequested: decision.request.catalogOffRequested,
            rpmLimit: entry ? (Number(entry.rpm) || 0) : 0,
            accountId: account && account.groupId ? String(account.id || '') : '',
            idleTimeoutSec: Number.isFinite(Number(idleTimeoutSec)) && Number(idleTimeoutSec) > 0
                ? Number(idleTimeoutSec) : IDLE_TIMEOUT_DEFAULT_SEC,
        }, account);
    }
    const explicitAuto = isExplicitAutoReasoning(rawEffort);
    // 混合模型的「关」：OpenAI 格式不发 reasoning_effort（档位表不含 none），
    // 改由配置表声明的独立开关字段（thinkingOffParam）关闭；Responses 格式用 reasoning.effort=none。
    const separateSwitch = provider !== 'anthropic' && mode === 'default' && separateThinkingSwitch(catalogHit);
    const separateOff = separateSwitch && !explicitAuto && rawEffort === 'none';
    // 推理映射：default 走模型族内置映射；openai 预设直接用原生档位值；custom 取选中档位的 body。
    let reasoningEffort = '';
    let reasoningBody: Record<string, unknown> = {};
    if (provider !== 'anthropic' && entry) {
        if (separateOff) {
            reasoningEffort = provider === 'responses' ? 'none' : '';
        } else if (mode === 'openai') {
            // 未设置 / 空串 / 非法值 = 不设（不发送推理参数）。
            reasoningEffort = explicitAuto ? '' : (isOpenAIReasoningLevel(rawEffort) ? rawEffort : '');
        } else if (mode === 'custom') {
            const parsed = parseReasoningCustom(entry.reasoningCustom);
            if (!parsed.error && !explicitAuto) {
                const target = String(rawEffort || '').trim();
                const hit = target ? (parsed.levels.find((level) => level.id === target) || null) : null;
                if (hit && hit.body) reasoningBody = {...hit.body};
            }
        } else if (explicitAuto) {
            reasoningEffort = '';
        } else {
            // 未设置 / 空串 = 自动，不发 reasoning_effort。
            reasoningEffort = reasoningEffortWireFor(rawEffort, entry.model, catalogHit ? catalogHit.reasoningLevels : undefined);
        }
    }
    // 思考开关：Anthropic 沿用条目里的扩展思考；OpenAI 兼容由配置表 thinkingToggle 决定是否发厂商方言关闭参数。
    // Thinking=true 表示「本轮要思考/不要注入关闭参数」，Go 侧只在 Thinking=false 时合并 thinkingOff。
    const forcedThinking = provider === 'openai' && !!(catalogHit && catalogHit.thinkingToggle === false);
    // 模型配置表的可用推理档位（由低到高；含 none = 允许关思考）：随请求下发，预测请求据此
    // 决定关思考还是压到最低档（Go 侧 predictEffort）；未命中配置表 = 未知（不写字段）。
    let catalogLevels = catalogHit && catalogHit.reasoningLevels ? normalizeReasoningLevels(catalogHit.reasoningLevels) : [];
    // 配置表声明「可关思考」时给出关闭片段，**始终**随请求下发（不只本轮选「关」时）：
    // 预测请求（Go predict.go）靠它判断该模型能不能关、按这个片段关；Go 主轮只在
    // Thinking=false 时合并它（http.go aiBuildOpenAIBody / aiBuildAnthropicBody），
    // 所以选了思考档位的主轮请求不受影响。
    //  - OpenAI 兼容：thinkingToggle === true（明确可关）且档位表没有 effort=none 通道；
    //    有 none 的模型走 reasoning_effort=none，不再叠方言片段；
    //  - Responses：关闭只认 reasoning.effort=none，见下方给档位表补 none；
    //  - Anthropic：只认配置表显式 thinkingOffParam（官方 Claude 省略即关，不发片段）。
    const offBody = (() => {
        if (!catalogHit || provider === 'responses') return null;
        if (provider === 'anthropic') return catalogHit.thinkingOffParam ? thinkingOffBodyFor(catalogHit) : null;
        if (catalogHit.thinkingToggle !== true) return null;
        if (catalogLevels.includes('none')) return null;
        return thinkingOffBodyFor(catalogHit);
    })();
    // Responses 协议没有 thinking 方言字段，关思考的唯一表达是 reasoning.effort=none：
    // 配置表明确可关（thinkingToggle === true）而档位表不含 none 时补上 none，预测走关思考。
    if (provider === 'responses' && catalogHit && catalogHit.thinkingToggle === true
        && catalogLevels.length > 0 && !catalogLevels.includes('none')) {
        catalogLevels = ['none', ...catalogLevels];
    }
    let thinking = provider === 'anthropic' && !!entry && entry.thinking === true;
    const thinkingOff: Record<string, unknown> | null = offBody;
    if (provider !== 'anthropic') {
        if (separateSwitch) {
            thinking = !separateOff;
        } else {
            const effortOn = !!reasoningEffort && reasoningEffort !== 'none';
            const bodyOn = Object.keys(reasoningBody).length > 0;
            thinking = !!(entry && entry.thinking === true) || forcedThinking || (!!catalogHit && (effortOn || bodyOn));
        }
    }
    return attachRequestOwner({
        provider,
        baseURL: account ? String(account.baseURL || '') : '',
        apiKey: account ? String(account.apiKey || '') : '',
        model: entry ? String(entry.model || '') : '',
        temperature: account ? Number(account.temperature) || 0 : 0,
        maxTokens: entry ? entry.outputWindow : 4096,
        proxy: account ? String(account.proxy || '') : '',
        extraHeaders: (account && account.extraHeaders && typeof account.extraHeaders === 'object')
            ? account.extraHeaders : {},
        // 完整 URL：true 时 Go 侧原样使用 baseURL，不再拼接协议路径
        fullUrl: account ? account.fullUrl === true : false,
        // 请求体覆盖：用户手填的 JSON 对象，Go 侧 aiApplyBodyPatch 每轮合并进请求体
        extraBody: (account && account.extraBody && typeof account.extraBody === 'object' && !Array.isArray(account.extraBody))
            ? account.extraBody : {},
        // 系统提示词注入：非空时 Go 侧 aiApplySystemInject 每轮拼在系统提示词最前面
        systemPromptInject: account && typeof account.systemPromptInject === 'string' ? account.systemPromptInject : '',
        thinking,
        thinkingBudget: entry ? entry.thinkingBudget : 8000,
        reasoningEffort,
        // 自定义 JSON 选中档位的请求体补丁（Go 侧合并进请求体；空对象 = 不发）
        reasoningBody,
        // 模型配置表给出的关闭思考方言片段（主轮只在 Thinking=false 时由 Go 侧合并；
        // 预测请求无论本轮思考与否都按它关思考——是否可关写在模型配置里，空 = 配置表未声明可关）
        ...(thinkingOff ? {thinkingOff} : {}),
        // 档位表（Responses 可关时已补 none）：预测据此走 reasoning_effort=none / 最低档
        ...(catalogLevels.length ? {reasoningLevels: catalogLevels} : {}),
        // 限流阈值随请求下发到 Go 侧（Config.RPMLimit），0 = 不限
        rpmLimit: entry ? (Number(entry.rpm) || 0) : 0,
        // 分组轮换的限流分桶标识（Config.AccountID，值 = 成员 profile id，非密钥）：
        // 仅组成员带值，让同 baseURL 同模型的两个成员各自独立计数/冻结；
        // 无组单账号留空 → Go 侧退回 baseURL|model 现口径，行为不变。
        accountId: account && account.groupId ? String(account.id || '') : '',
        // 响应空闲超时随请求下发到 Go 侧（Config.IdleTimeoutSec），缺省 300 秒
        idleTimeoutSec: Number.isFinite(Number(idleTimeoutSec)) && Number(idleTimeoutSec) > 0
            ? Number(idleTimeoutSec) : IDLE_TIMEOUT_DEFAULT_SEC,
    }, account);
}

// 前端心跳周期：必须严格短于 Go 侧空闲看门狗的超时，否则看门狗先到、流被 cancel(timeoutErr)
// 砍掉。实测：写死 45s 的心跳在用户把「响应空闲超时」调到 30–45s 时会跑输看门狗，于是
// wait_agent / 长命令这类工具执行期间被误杀成「请求卡死」，而设置页那条「工具执行期间不会误杀」
// 的承诺正好在这一段破掉。取 idle/3 留两拍余量应对定时器抖动，上限仍是历史值 45s，不无谓加速。
// 缺省 / 非法回落 45s：上游 ai-config-normalize 已把配置钳到 [30, 3600]，缺失即默认 300。
export function toolHeartbeatIntervalMs(idleTimeoutSec: unknown): number {
    const idleMs = Math.floor(Number(idleTimeoutSec)) * 1000;
    if (!Number.isFinite(idleMs) || idleMs <= 0) return 45000;
    return Math.min(45000, Math.max(500, Math.floor(idleMs / 3)));
}

// ===== OpenCode 会话头 =====
// OpenCode（Zen / Go）建议每个会话带一个稳定的 x-opencode-session 头，用于路由优化与
// prompt 缓存（见 https://opencode.ai/docs/console/go/ ）。生成一次存进会话对象，整会话复用。
// 返回形如 datalens-<随机> 的短串；不外泄内部 session.id。
export function newOpencodeSessionId() {
    return newId('datalens-', {suffixLength: 8});
}

// 把 x-opencode-session 头合进 cfg.extraHeaders：用户在账号里手填过该头时保留用户的值，
// 否则用会话的稳定 ID。session 为空（个别一次性任务拿不到会话身份）时不注入，不影响其他服务商。
// 返回新的 cfg（浅拷贝），不改动入参。
export function withOpencodeSessionHeader<T extends {extraHeaders?: Record<string, unknown>}>(cfg: T, session: {id?: string; opencodeSessionId?: string} | null | undefined) {
    if (!cfg || !session) return cfg;
    const userHeaders = cfg.extraHeaders && typeof cfg.extraHeaders === 'object' ? cfg.extraHeaders : {};
    const hasUserValue = Object.keys(userHeaders).some((name) => String(name).toLowerCase() === 'x-opencode-session');
    if (hasUserValue) return cfg;
    const id = String(session.opencodeSessionId || '').trim();
    if (!id) return cfg;
    return Object.assign({}, cfg, {extraHeaders: Object.assign({}, userHeaders, {'x-opencode-session': id})});
}
// ===== 模型引用解析 =====
// 解析模型引用（自动审批分类器等场景）：'accountId|modelId'；兼容旧格式（纯账号 id
// 解析为该账号首条目）。无效 / 已删除返回 ''（跟随当前模型）。
// 模型归分组后组内成员的条目在分组清单里：groups 可选传入 profileGroups，
// 传入时按「分组清单」校验，缺省（旧调用）仍看账号自己的 models[]。
export type RefAccount = {id: string; name?: string; groupId?: string; models?: ModelChoice[]};
export type RefGroups = ModelGroup<ModelChoice>[] | null;
export function resolveModelRef(rawRef: string | null | undefined, profiles: RefAccount[] | null | undefined, groups?: RefGroups): string {
    const ref = String(rawRef == null ? '' : rawRef).trim();
    if (!ref || !Array.isArray(profiles)) return '';
    const sep = ref.indexOf('|');
    const accountId = sep >= 0 ? ref.slice(0, sep) : ref;
    const modelId = sep >= 0 ? ref.slice(sep + 1) : '';
    const account = profiles.find((p) => p && typeof p === 'object' && p.id === accountId);
    if (!account) return '';
    const gid = String(account.groupId || '');
    const group = gid && Array.isArray(groups)
        ? groups.find((g) => g && g.id === gid) : null;
    const models = group && Array.isArray(group.models) ? group.models
        : (Array.isArray(account.models) ? account.models : []);
    if (modelId) {
        return models.some((entry) => entry && entry.id === modelId) ? ref : '';
    }
    return models[0] ? accountId + '|' + models[0].id : '';
}

// 把 '账号id|模型id' 解析成 {account, entry} 对象对：分类器 / 子代理等「按引用取连接」的场景用。
// 校验口径与 resolveModelRef 完全一致（先跑它归一），失效 / 已删除返回 null，由调用方回落。
export function resolveModelRefTarget<A extends RefAccount, G extends ModelGroup<ModelChoice>>(
    rawRef: string | null | undefined, profiles: A[] | null | undefined, groups?: G[] | null,
) {
    const ref = resolveModelRef(rawRef, profiles, groups);
    if (!ref) return null;
    const sep = ref.indexOf('|');
    if (sep < 0) return null;
    const account = (Array.isArray(profiles) ? profiles : [])
        .find((p) => p && typeof p === 'object' && p.id === ref.slice(0, sep));
    const gid = account ? String(account.groupId || '') : '';
    const group = gid && Array.isArray(groups)
        ? groups.find((g) => g && g.id === gid) : null;
    const holder = group && Array.isArray(group.models) ? {models: group.models} : account;
    const entry = holder ? findModelEntry(holder, ref.slice(sep + 1)) : null;
    return account && entry ? {account, entry} : null;
}

// ===== 子代理模型选择 =====
// 子代理自选模型的候选清单（设置 → AI 助手 → 子代理 · 自选模型）：配置里的
// '账号id|模型id' 数组 → [{ref, model, label}]。失效引用（账号或条目被删）直接丢弃，
// 不留悬空候选——候选为空即「未启用自选」，请求里连 model 参数都不出现。
export type SubAgentModelChoice = {ref: string; model: string; label: string};
export function subAgentModelChoicesFrom(refs: string[] | null | undefined, profiles: RefAccount[] | null | undefined, groups?: RefGroups): SubAgentModelChoice[] {
    const out: SubAgentModelChoice[] = [];
    const seen = new Set<string>();
    for (const raw of Array.isArray(refs) ? refs : []) {
        const target = resolveModelRefTarget(raw, profiles, groups);
        if (!target) continue;
        const ref = target.account.id + '|' + target.entry.id;
        if (seen.has(ref)) continue;
        seen.add(ref);
        out.push({
            ref,
            model: String(target.entry.model || '').trim(),
            label: modelRefLabel(target.account, target.entry) || ref,
        });
    }
    return out;
}

// 主代理写进 spawn_agent 的 model 值 → 候选里的一条。三种写法都收：
//   1) '账号id|模型id' 精确匹配（留给程序与高级用户）
//   2) 模型名（entry.model，如 deepseek-chat），候选里唯一才算命中
//   3) 下拉里显示的『模型名 · 账号名』标签，唯一才算命中
// 歧义或未命中返回 null——由调用方报错并附完整清单，绝不猜一个近似的。
export function matchSubAgentModelChoice(raw: string | null | undefined, choices: SubAgentModelChoice[] | null | undefined): SubAgentModelChoice | null {
    const wanted = String(raw == null ? '' : raw).trim();
    const list = Array.isArray(choices) ? choices.filter(Boolean) : [];
    if (!wanted || !list.length) return null;
    const exact = list.find((choice) => choice.ref === wanted);
    if (exact) return exact;
    const lower = wanted.toLowerCase();
    for (const field of ['model', 'label'] as const) {
        const hits = list.filter((choice) => String(choice[field] || '').trim().toLowerCase() === lower);
        if (hits.length === 1) return hits[0];
    }
    return null;
}

// 下拉 / 菜单选项标签：模型名 · 账号名（与模型菜单一致）；缺模型名时退回账号名。
export function modelRefLabel(account: {name?: string} | null | undefined, entry: {model?: string} | null | undefined) {
    const model = entry && entry.model ? String(entry.model).trim() : '';
    const name = account && account.name ? String(account.name).trim() : '';
    const primary = model || name;
    if (!primary) return '';
    return name && name !== primary ? primary + ' · ' + name : primary;
}

// ── 账号额度查询配置（profile.usage）────────────────────────────
// 挂在账号条目上随 ai-config.json 持久化；旧配置缺字段 = 功能关闭，零迁移。
// 模板 / 套餐预设的数据表与脚本见 ai-usage-templates.js。

export const USAGE_TIMEOUT_MIN_SEC = 5;
export const USAGE_TIMEOUT_MAX_SEC = 60;
export const USAGE_TIMEOUT_DEFAULT_SEC = 10;
export const USAGE_INTERVAL_MAX_MIN = 1440;
export const USAGE_INTERVAL_DEFAULT_MIN = 5;
export const USAGE_CODE_MAX_LENGTH = 65536;
export const USAGE_EXTRA_FIELDS_MAX = 8;
export const USAGE_EXTRA_VALUE_MAX_LENGTH = 512;

// ===== 用量配置与脱敏 =====
// 归一化账号的用量查询配置：缺字段 / 非法值一律回落默认，绝不 throw（配置导入
// 与手改 JSON 都算不可信输入，坏值最坏等于功能关闭）。enabled 是显式 true 才开。
export function normalizeUsageConfig(raw: unknown) {
    const src = isConfigObject(raw) ? raw : {};
    const template = typeof src.template === 'string' && USAGE_TEMPLATE_KEYS.includes(src.template) ? src.template : 'official';
    const isOAuth = template === 'oauth';
    const allowedProviders = isOAuth ? USAGE_OAUTH_PROVIDER_IDS : USAGE_PLAN_IDS;
    const planProvider = typeof src.planProvider === 'string' && allowedProviders.includes(src.planProvider) ? src.planProvider : (isOAuth ? 'sensenova' : 'kimi');
    const extraFields: Record<string, string> = {};
    if (src.extraFields && typeof src.extraFields === 'object') {
        let count = 0;
        for (const [key, value] of Object.entries(src.extraFields)) {
            if (count >= USAGE_EXTRA_FIELDS_MAX) break;
            // 键必须是合法标识符形态：它们要变成脚本里的 {{key}} 变量名
            if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
            const text = String(value == null ? '' : value).slice(0, USAGE_EXTRA_VALUE_MAX_LENGTH);
            if (!text) continue;
            extraFields[key] = text;
            count++;
        }
    }
    return {
        enabled: src.enabled === true,
        template,
        planProvider,
        code: typeof src.code === 'string' ? src.code.slice(0, USAGE_CODE_MAX_LENGTH) : '',
        apiKey: typeof src.apiKey === 'string' ? src.apiKey : '',
        baseUrl: typeof src.baseUrl === 'string' ? src.baseUrl : '',
        extraFields,
        timeoutSec: clampNumber(src.timeoutSec, USAGE_TIMEOUT_MIN_SEC, USAGE_TIMEOUT_MAX_SEC, USAGE_TIMEOUT_DEFAULT_SEC),
        autoIntervalMin: clampNumber(src.autoIntervalMin, 0, USAGE_INTERVAL_MAX_MIN, USAGE_INTERVAL_DEFAULT_MIN),
    };
}

// redactAIConfigMirror 实现已下沉 core/ai-settings/mirror-redact.ts（主域与独立设置候选共用
// 同一份去密钥逻辑）；这里转出保持旧 import 面不变。
export {redactAIConfigMirror} from '../../core/ai-settings/mirror-redact.ts';
