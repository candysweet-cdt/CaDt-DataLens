// page-fields.ts：独立设置候选 AI 配置页的白名单字段与归一化（纯函数，无 DOM / 无业务域依赖）。
//
// 只处理「页面可独立读写」的字段：偏好、个性化、提示词、AI 通用配置、权限策略、脱敏账号摘要。
// 绝不返回 profiles 完整对象 / apiKey / baseURL / extraHeaders；模型选项只暴露 ref 与显示名。
import {accountWebSocketEnabled} from './account-editor-model.ts';
import {normalizePersona} from './persona.ts';
import {normalizePromptCatalog, type AIPromptTemplate} from './prompts.ts';
import {
    normalizeDefaultScope, normalizeLocalClassifierStrictness, normalizeTurnReviewPolicy,
    resolveStoredDefaultScope, type ReviewPolicy,
} from './permissions.ts';
import {aiNowId, normalizePreferenceList, type AIPreferenceItem} from './shared.ts';
import {
    normalizeAccountPrivacy, normalizePrivacyLevel, normalizePrivacyKinds, normalizeCustomWords,
    normalizePrivacyStyle, normalizePrivacyMediaMode,
    type PrivacyKind, type PrivacyLevel, type PrivacyStyle, type PrivacyMediaMode,
} from './privacy-policy.ts';
import {normalizeHelperTaskModels, type HelperTaskModels} from './helper-models.ts';
import {
    normalizeReasoningEffortForMode, normalizeReasoningMode, parseReasoningCustom,
} from '../reasoning/levels.ts';

export const AI_PAGE_CONFIG_KEYS = [
    'preferences', 'persona', 'outputLanguage', 'memoryMode', 'autoCompact',
    'autoTitle', 'autoTitleRefresh', 'suggestNext', 'suggestStyle', 'suggestAdaptive', 'suggestBehavior', 'suggestBehaviorUse', 'logEnabled', 'worklogEnabled', 'appControlEnabled',
    'retryMax', 'toolFailureMax', 'subAgentMax', 'subAgentMaxDepth', 'subAgentRounds', 'skillIndexMaxUser',
    'askTimeout', 'askTimeoutAction', 'idleTimeoutSec',
    'notifyInApp', 'notifySystem', 'notifyFinish', 'notifyError', 'notifyAsk', 'notifyApprove', 'notifySound',
    'toolExecEnabled', 'toolParallelLiteRead', 'toolParallelScan', 'toolParallelWeb', 'toolParallelWrite', 'toolParallelSpawn',
    'autoClassifier', 'autoClassifierModel', 'defaultScope', 'defaultScopeExplicit', 'defaultDesktopControl',
    'localClassifierLinear', 'localClassifierSemantic', 'localClassifierStrictness', 'localClassifierPersonalize',
    'turnReview', 'approvedPaths', 'prompts', 'activePromptId', 'helperModel', 'helperPerTask', 'helperTaskModels', 'subAgentModel',
    'modelOptions', 'accountSummaries',
    'privacyKinds', 'privacyCustomWords', 'privacyStyle', 'privacyMediaMode',
] as const;

export type AIModelOption = {ref: string; label: string; accountId: string; modelId: string};
export type AIAccountSummary = {id: string; name: string; provider: string; hasApiKey: boolean; modelCount: number; groupName: string};
export type AIPagePersona = ReturnType<typeof normalizePersona>;
export type AIPageOutputLanguage = 'zh' | 'en' | 'auto';

const DEFAULT_TOOL_FAILURE_MAX = 5;
const PARALLEL_LIMITS = {'lite-read': 12, scan: 2, web: 6, write: 4, spawn: 4} as const;
type ParallelTier = keyof typeof PARALLEL_LIMITS;

export function aiClampInt(value: unknown, min: number, max: number, fallback: number): number {
    if (value === null || value === undefined || value === '') return fallback;
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, Math.round(n)));
}

export function aiClampNumber(value: unknown, min: number, max: number, fallback: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

/** 工具连续失败熔断阈值：0 关闭；非零有效值 3–20；缺省 / 非法回落默认 5（与主域同口径）。 */
export function resolvePageToolFailureMax(value: unknown): number {
    if (value === null || value === undefined || value === '') return DEFAULT_TOOL_FAILURE_MAX;
    const n = Number(value);
    if (!Number.isFinite(n)) return DEFAULT_TOOL_FAILURE_MAX;
    const r = Math.round(n);
    if (r === 0) return 0;
    if (r < 0) return DEFAULT_TOOL_FAILURE_MAX;
    return Math.min(20, Math.max(3, r));
}

export function clampPageParallelLimit(value: unknown, tier: ParallelTier): number {
    const def = PARALLEL_LIMITS[tier];
    const raw = value == null ? '' : String(value).trim();
    if (!raw) return def;
    const n = Math.round(Number(raw));
    if (!Number.isFinite(n)) return def;
    return Math.min(32, Math.max(1, n));
}

export function normalizeOutputLanguage(raw: unknown): AIPageOutputLanguage {
    return raw === 'en' || raw === 'auto' || raw === 'zh' ? raw : 'zh';
}

export function normalizeAskAction(raw: unknown): string {
    return raw === 'wait' || raw === 'abort' || raw === 'ai_decide' || raw === 'recommended' ? raw : 'recommended';
}

/** 从原始配置抽取脱敏账号摘要与模型选项（只读；绝不带出 apiKey / baseURL / headers）。 */
export function extractModelSurfaces(raw: any): {modelOptions: AIModelOption[]; accountSummaries: AIAccountSummary[]} {
    const modelOptions: AIModelOption[] = [];
    const accountSummaries: AIAccountSummary[] = [];
    const profiles = Array.isArray(raw?.profiles) ? raw.profiles : [];
    const groups = Array.isArray(raw?.profileGroups) ? raw.profileGroups : [];
    const seen = new Set<string>();
    for (const profile of profiles) {
        if (!profile || typeof profile !== 'object') continue;
        const id = String(profile.id || '').trim();
        if (!id) continue;
        const group = profile.groupId ? groups.find((g: any) => g && String(g.id || '') === String(profile.groupId)) : null;
        const entries = Array.isArray(group?.models) && group.models.length
            ? group.models
            : (Array.isArray(profile.models) ? profile.models : []);
        const name = String(profile.name || id);
        const provider = String(profile.provider || 'openai');
        let modelCount = 0;
        for (const entry of entries) {
            if (!entry || typeof entry !== 'object') continue;
            const modelId = String(entry.id || '').trim();
            if (!modelId) continue;
            modelCount += 1;
            const ref = id + '|' + modelId;
            if (seen.has(ref)) continue;
            seen.add(ref);
            const model = String(entry.model || entry.name || modelId).trim() || modelId;
            modelOptions.push({ref, label: name + ' · ' + model, accountId: id, modelId});
        }
        accountSummaries.push({
            id, name, provider,
            hasApiKey: typeof profile.apiKey === 'string' && profile.apiKey.trim() !== '',
            modelCount,
            groupName: group && group.name ? String(group.name) : '',
        });
    }
    return {modelOptions, accountSummaries};
}

export function pageFlag(raw: any, key: string, fallback: boolean, trueIsDefault = true): boolean {
    const value = raw ? raw[key] : undefined;
    if (value === undefined || value === null) return fallback;
    return trueIsDefault ? value !== false : value === true;
}

export function pageString(raw: any, key: string, fallback = ''): string {
    const value = raw ? raw[key] : undefined;
    return typeof value === 'string' ? value : (value == null ? fallback : String(value));
}

export type PageConfigView = {
    preferences: AIPreferenceItem[];
    persona: AIPagePersona;
    outputLanguage: AIPageOutputLanguage;
    memoryMode: 'workspace' | 'app';
    autoCompact: boolean;
    autoTitle: boolean;
    autoTitleRefresh: boolean;
    suggestNext: boolean;
    suggestStyle: boolean;
    suggestAdaptive: boolean;
    suggestBehavior: boolean;
    suggestBehaviorUse: boolean;
    logEnabled: boolean;
    worklogEnabled: boolean;
    appControlEnabled: boolean;
    retryMax: number;
    toolFailureMax: number;
    subAgentMax: number;
    subAgentMaxDepth: number;
    subAgentRounds: number;
    skillIndexMaxUser: number;
    askTimeout: number;
    askTimeoutAction: string;
    idleTimeoutSec: number;
    notifyInApp: boolean;
    notifySystem: boolean;
    notifyFinish: boolean;
    notifyError: boolean;
    notifyAsk: boolean;
    notifyApprove: boolean;
    notifySound: boolean;
    toolExecEnabled: boolean;
    toolParallelLiteRead: number;
    toolParallelScan: number;
    toolParallelWeb: number;
    toolParallelWrite: number;
    toolParallelSpawn: number;
    autoClassifier: boolean;
    autoClassifierModel: string;
    defaultScope: string;
    defaultScopeExplicit: boolean;
    defaultDesktopControl: boolean;
    localClassifierLinear: 'off' | 'builtin';
    localClassifierSemantic: string;
    localClassifierStrictness: 'loose' | 'standard' | 'strict';
    localClassifierPersonalize: boolean;
    turnReview: ReviewPolicy;
    approvedPaths: string[];
    prompts: AIPromptTemplate[];
    activePromptId: string;
    helperModel: string;
    helperPerTask: boolean;
    helperTaskModels: HelperTaskModels;
    subAgentModel: string;
    modelOptions: AIModelOption[];
    accountSummaries: AIAccountSummary[];
    privacyKinds: Partial<Record<PrivacyKind, boolean>>;
    privacyCustomWords: string[];
    privacyStyle: PrivacyStyle;
    privacyMediaMode: PrivacyMediaMode;
};

export type PageFieldAccess = {
    getRaw: () => Record<string, unknown>;
    setRaw: (key: string, value: unknown) => void;
    runtime?: {now?: () => number; id?: (prefix: string) => string};
};

export function readPageField(view: PageConfigView, key: keyof PageConfigView, raw: any, runtime?: {now?: () => number; id?: (prefix: string) => string}): any {
    switch (key) {
        case 'preferences': return normalizePreferenceList(raw?.preferences, runtime);
        case 'persona': return normalizePersona(raw?.persona);
        case 'outputLanguage': return normalizeOutputLanguage(raw?.outputLanguage);
        case 'memoryMode': return raw?.memoryMode === 'app' ? 'app' : 'workspace';
        case 'autoCompact': return pageFlag(raw, 'autoCompact', true);
        case 'autoTitle': return pageFlag(raw, 'autoTitle', true);
        case 'autoTitleRefresh': return pageFlag(raw, 'autoTitleRefresh', false, false);
        case 'suggestStyle': return pageFlag(raw, 'suggestStyle', false, false);
        case 'suggestAdaptive': return pageFlag(raw, 'suggestAdaptive', false, false);
        case 'suggestBehavior': return pageFlag(raw, 'suggestBehavior', false, false);
        case 'suggestBehaviorUse': return pageFlag(raw, 'suggestBehaviorUse', false, false);
        case 'suggestNext': return pageFlag(raw, 'suggestNext', true);
        case 'logEnabled': return pageFlag(raw, 'logEnabled', true);
        case 'worklogEnabled': return pageFlag(raw, 'worklogEnabled', true);
        case 'appControlEnabled': return pageFlag(raw, 'appControlEnabled', true);
        case 'retryMax': return aiClampInt(raw?.retryMax, 0, 10, 5);
        case 'toolFailureMax': return resolvePageToolFailureMax(raw?.toolFailureMax);
        case 'subAgentMax': return aiClampInt(raw?.subAgentMax, 1, 20, 20);
        case 'subAgentMaxDepth': return aiClampInt(raw?.subAgentMaxDepth, 0, 20, 3);
        case 'subAgentRounds': return aiClampInt(raw?.subAgentRounds, 3, 200, 200);
        case 'skillIndexMaxUser': return aiClampInt(raw?.skillIndexMaxUser, 1, 100, 100);
        case 'askTimeout': return aiClampInt(raw?.askTimeout, 0, 3600, 300);
        case 'askTimeoutAction': return normalizeAskAction(raw?.askTimeoutAction);
        case 'idleTimeoutSec': return aiClampInt(raw?.idleTimeoutSec, 30, 3600, 300);
        case 'notifyInApp': return pageFlag(raw, 'notifyInApp', false, false);
        case 'notifySystem': return pageFlag(raw, 'notifySystem', true);
        case 'notifyFinish': return pageFlag(raw, 'notifyFinish', true);
        case 'notifyError': return pageFlag(raw, 'notifyError', true);
        case 'notifyAsk': return pageFlag(raw, 'notifyAsk', true);
        case 'notifyApprove': return pageFlag(raw, 'notifyApprove', true);
        case 'notifySound': return pageFlag(raw, 'notifySound', true);
        case 'toolExecEnabled': return pageFlag(raw, 'toolExecEnabled', true);
        case 'toolParallelLiteRead': return clampPageParallelLimit(raw?.toolParallelLiteRead, 'lite-read');
        case 'toolParallelScan': return clampPageParallelLimit(raw?.toolParallelScan, 'scan');
        case 'toolParallelWeb': return clampPageParallelLimit(raw?.toolParallelWeb, 'web');
        case 'toolParallelWrite': return clampPageParallelLimit(raw?.toolParallelWrite, 'write');
        case 'toolParallelSpawn': return clampPageParallelLimit(raw?.toolParallelSpawn, 'spawn');
        case 'autoClassifier': return pageFlag(raw, 'autoClassifier', true);
        case 'autoClassifierModel': return pageString(raw, 'autoClassifierModel');
        case 'defaultScope': return resolveStoredDefaultScope(raw?.defaultScope, raw?.defaultScopeExplicit);
        case 'defaultScopeExplicit': return raw?.defaultScopeExplicit === true;
        case 'defaultDesktopControl': return raw?.defaultDesktopControl === true;
        case 'localClassifierLinear':
            if (raw?.localClassifierLinear !== undefined && raw?.localClassifierLinear !== null && raw?.localClassifierLinear !== '') {
                return raw.localClassifierLinear === 'off' ? 'off' : 'builtin';
            }
            return raw?.localClassifierEnabled === false ? 'off' : 'builtin';
        case 'localClassifierSemantic': return typeof raw?.localClassifierSemantic === 'string' ? raw.localClassifierSemantic : '';
        case 'localClassifierStrictness': return normalizeLocalClassifierStrictness(raw?.localClassifierStrictness);
        case 'localClassifierPersonalize': return pageFlag(raw, 'localClassifierPersonalize', true);
        case 'turnReview': return normalizeTurnReviewPolicy(raw?.turnReview);
        case 'approvedPaths': return Array.isArray(raw?.approvedPaths) ? raw.approvedPaths.map((p: unknown) => String(p)) : [];
        case 'prompts': return normalizePromptCatalog(raw?.prompts, raw?.activePromptId).prompts;
        case 'activePromptId': return normalizePromptCatalog(raw?.prompts, raw?.activePromptId).activePromptId;
        case 'helperModel': return pageString(raw, 'helperModel');
        case 'helperPerTask': return raw?.helperPerTask === true;
        case 'helperTaskModels': return sanitizeHelperTaskModels(raw, raw?.helperTaskModels);
        case 'subAgentModel': return pageString(raw, 'subAgentModel');
        case 'modelOptions': return extractModelSurfaces(raw).modelOptions;
        case 'accountSummaries': return extractModelSurfaces(raw).accountSummaries;
        case 'privacyKinds': return {...normalizePrivacyKinds(raw?.privacyKinds)};
        case 'privacyCustomWords': return normalizeCustomWords(raw?.privacyCustomWords).slice();
        case 'privacyStyle': return normalizePrivacyStyle(raw?.privacyStyle);
        case 'privacyMediaMode': return normalizePrivacyMediaMode(raw?.privacyMediaMode);
        default: return undefined;
    }
}

/** 把视图字段赋值归一后写入底层原始配置对象（只写白名单字段；未知字段保持原样）。 */
export function writePageField(raw: Record<string, unknown>, key: keyof PageConfigView, value: unknown, runtime?: {now?: () => number; id?: (prefix: string) => string}): void {
    const temp: Record<string, unknown> = {...raw};
    switch (key) {
        case 'preferences': temp.preferences = normalizePreferenceList(value, runtime); break;
        case 'persona': temp.persona = normalizePersona(value); break;
        case 'outputLanguage': temp.outputLanguage = normalizeOutputLanguage(value); break;
        case 'memoryMode': temp.memoryMode = value === 'app' ? 'app' : 'workspace'; break;
        case 'autoCompact': temp.autoCompact = !!value; break;
        case 'autoTitle': temp.autoTitle = !!value; break;
        case 'autoTitleRefresh': temp.autoTitleRefresh = !!value; break;
        case 'suggestNext': temp.suggestNext = !!value; break;
        case 'suggestStyle': temp.suggestStyle = !!value; break;
        case 'suggestAdaptive': temp.suggestAdaptive = !!value; break;
        case 'suggestBehavior': temp.suggestBehavior = !!value; break;
        case 'suggestBehaviorUse': temp.suggestBehaviorUse = !!value; break;
        case 'logEnabled': temp.logEnabled = !!value; break;
        case 'worklogEnabled': temp.worklogEnabled = !!value; break;
        case 'appControlEnabled': temp.appControlEnabled = !!value; break;
        case 'retryMax': temp.retryMax = aiClampInt(value, 0, 10, 5); break;
        case 'toolFailureMax': temp.toolFailureMax = resolvePageToolFailureMax(value); break;
        case 'subAgentMax': temp.subAgentMax = aiClampInt(value, 1, 20, 20); break;
        case 'subAgentMaxDepth': temp.subAgentMaxDepth = aiClampInt(value, 0, 20, 3); break;
        case 'subAgentRounds': temp.subAgentRounds = aiClampInt(value, 3, 200, 200); break;
        case 'skillIndexMaxUser': temp.skillIndexMaxUser = aiClampInt(value, 1, 100, 100); break;
        case 'askTimeout': temp.askTimeout = aiClampInt(value, 0, 3600, 300); break;
        case 'askTimeoutAction': temp.askTimeoutAction = normalizeAskAction(value); break;
        case 'idleTimeoutSec': temp.idleTimeoutSec = aiClampInt(value, 30, 3600, 300); break;
        case 'notifyInApp': temp.notifyInApp = !!value; break;
        case 'notifySystem': temp.notifySystem = !!value; break;
        case 'notifyFinish': temp.notifyFinish = !!value; break;
        case 'notifyError': temp.notifyError = !!value; break;
        case 'notifyAsk': temp.notifyAsk = !!value; break;
        case 'notifyApprove': temp.notifyApprove = !!value; break;
        case 'notifySound': temp.notifySound = !!value; break;
        case 'toolExecEnabled': temp.toolExecEnabled = !!value; break;
        case 'toolParallelLiteRead': temp.toolParallelLiteRead = clampPageParallelLimit(value, 'lite-read'); break;
        case 'toolParallelScan': temp.toolParallelScan = clampPageParallelLimit(value, 'scan'); break;
        case 'toolParallelWeb': temp.toolParallelWeb = clampPageParallelLimit(value, 'web'); break;
        case 'toolParallelWrite': temp.toolParallelWrite = clampPageParallelLimit(value, 'write'); break;
        case 'toolParallelSpawn': temp.toolParallelSpawn = clampPageParallelLimit(value, 'spawn'); break;
        case 'autoClassifier': temp.autoClassifier = !!value; break;
        case 'autoClassifierModel': temp.autoClassifierModel = sanitizeModelRef(raw, value); break;
        case 'defaultScope': temp.defaultScope = normalizeDefaultScope(value); temp.defaultScopeExplicit = true; break;
        case 'defaultScopeExplicit': temp.defaultScopeExplicit = !!value; break;
        case 'defaultDesktopControl': temp.defaultDesktopControl = !!value; break;
        case 'localClassifierLinear': temp.localClassifierLinear = value === 'off' ? 'off' : 'builtin'; break;
        case 'localClassifierSemantic': temp.localClassifierSemantic = typeof value === 'string' ? value.slice(0, 200) : ''; break;
        case 'localClassifierStrictness': temp.localClassifierStrictness = normalizeLocalClassifierStrictness(value); break;
        case 'localClassifierPersonalize': temp.localClassifierPersonalize = !!value; break;
        case 'turnReview': temp.turnReview = normalizeTurnReviewPolicy(value); break;
        case 'approvedPaths': return; // 只读展示字段，禁止经页面改写
        case 'prompts': {
            const normalized = normalizePromptCatalog(value, raw.activePromptId);
            temp.prompts = normalized.prompts;
            temp.activePromptId = normalized.activePromptId;
            break;
        }
        case 'activePromptId': {
            const normalized = normalizePromptCatalog(raw.prompts, value);
            temp.prompts = normalized.prompts;
            temp.activePromptId = normalized.activePromptId;
            break;
        }
        case 'helperModel': temp.helperModel = sanitizeModelRef(raw, value); break;
        case 'helperPerTask': temp.helperPerTask = !!value; break;
        case 'helperTaskModels': temp.helperTaskModels = sanitizeHelperTaskModels(raw, value); break;
        case 'subAgentModel': temp.subAgentModel = sanitizeModelRef(raw, value); break;
        case 'privacyKinds': {
            const norm = normalizePrivacyKinds(value);
            if (Object.keys(norm).length) temp.privacyKinds = norm;
            else delete temp.privacyKinds;
            break;
        }
        case 'privacyCustomWords': {
            const words = normalizeCustomWords(value);
            if (words.length) temp.privacyCustomWords = words;
            else delete temp.privacyCustomWords;
            break;
        }
        case 'privacyStyle': temp.privacyStyle = normalizePrivacyStyle(value); break;
        case 'privacyMediaMode': temp.privacyMediaMode = normalizePrivacyMediaMode(value); break;
        default: return; // 派生字段（modelOptions / accountSummaries）不可写
    }
    for (const keyName of Object.keys(temp)) raw[keyName] = temp[keyName];
    if (key === 'privacyKinds' || key === 'privacyCustomWords') {
        if (!(key in temp)) delete raw[key];
    }
}

/** 模型引用必须是当前配置中真实存在的 ref，空串 = 跟随默认；非法值一律清空回默认。 */
function sanitizeModelRef(raw: Record<string, unknown>, value: unknown): string {
    const wanted = typeof value === 'string' ? value.trim() : '';
    if (!wanted) return '';
    const {modelOptions} = extractModelSurfaces(raw);
    return modelOptions.some((option) => option.ref === wanted) ? wanted : '';
}

function sanitizeHelperTaskModels(raw: Record<string, unknown>, value: unknown): HelperTaskModels {
    const tasks = normalizeHelperTaskModels(value);
    return {
        title: sanitizeModelRef(raw, tasks.title),
        summary: sanitizeModelRef(raw, tasks.summary),
        suggest: sanitizeModelRef(raw, tasks.suggest),
    };
}

// ---------- 模型账号编辑（脱敏读取 + 白名单写入；绝不把已有密钥暴露给页面） ----------

export const AI_ACCOUNT_PROVIDERS = ['openai', 'anthropic', 'responses'] as const;
export type AIAccountProvider = typeof AI_ACCOUNT_PROVIDERS[number];
export type AIAccountEditModel = {
    id: string;
    model: string;
    contextWindow: number;
    outputWindow: number;
    defaultCtxLimit?: number;
    roundLimit?: number;
    rpm: number;
    modalities: Record<string, boolean>;
    reasoningMode: string;
    reasoningEffort: string;
    reasoningCustom: string;
    thinking: boolean;
    thinkingBudget: number;
    note: string;
};
/** 模型目录 v2 平台键（可空串 = 通用）：不按 vendor / 显示名 / URL 猜。 */
export const CATALOG_PLATFORM_MAX = 64;
export type AIAccountEditView = {
    id: string;
    name: string;
    provider: string;
    /** 模型目录 v2 平台键（空串 = 通用；旧配置无此字段按空串读出）。 */
    catalogPlatform: string;
    baseURL: string;
    hasApiKey: boolean;
    grouped: boolean;
    groupName: string;
    models: AIAccountEditModel[];
    modelEditable: boolean;
    temperature: number;
    fullUrl: boolean;
    preferWebSocket: boolean;
    proxy: string;
    note: string;
    extraBodyText: string;
    /** 系统提示词注入（非空时每轮拼在系统提示词最前面）。 */
    systemPromptInject: string;
    /** 已保存的自定义请求头条数（值不回显，避免把 Authorization 等密钥带进独立窗 DOM）。 */
    headerCount: number;
    usageEnabled: boolean;
    activeModelId: string;
    privacyEnabled: boolean;
    privacyLevel: PrivacyLevel;
};
export type AIAccountModelSaveInput = Partial<Omit<AIAccountEditModel, 'id'>> & {id?: string; model: string};
/** 编辑器打开 / 切号时回填的密钥与请求头（独立于脱敏视图，不进 pageView）。 */
export type AIAccountSecretFields = {apiKey: string; headersText: string};
export type AIAccountSaveInput = {
    id?: string;
    name: string;
    provider: string;
    /** 模型目录 v2 平台键（空串 = 通用）；缺省 = 保留原值（新建时为空串）。 */
    catalogPlatform?: string;
    baseURL: string;
    /** 新填的密钥：非空写入；空串 / 缺省在未设 clearKey 时保留已保存的密钥。 */
    apiKey?: string;
    /** 明确清除已保存密钥（编辑器清空密钥框保存时置 true）。 */
    clearKey?: boolean;
    /** 模型 ID 清单；组内成员（模型归分组）忽略。 */
    modelIds?: string[];
    /** 完整模型条目（窗口 / 能力 / 推理 / 思考 / 备注）；提供时优先于 modelIds。 */
    models?: AIAccountModelSaveInput[];
    activeModelId?: string;
    temperature?: number;
    fullUrl?: boolean;
    /** 缺省仅在未改请求目标时保留原账号的显式开启值。 */
    preferWebSocket?: boolean;
    proxy?: string;
    note?: string;
    /** 请求体覆盖 JSON 文本；空串 = 清空；缺省 = 保留原值。 */
    extraBodyText?: string;
    /** 系统提示词注入文本；空串 = 清空；缺省 = 保留原值。 */
    systemPromptInject?: string;
    /** 自定义请求头文本（每行一条 Name=value）；空 / 缺省 = 保留原值（值不回显）。 */
    headersText?: string;
    clearHeaders?: boolean;
    /** 新建账号时直接加入的分组（组内成员模型清单归分组，可在未填写模型 ID 时创建）。 */
    groupId?: string;
    /** 账号隐私底线：缺省 = 保留原值；显式 false = 关闭并删键。 */
    privacyEnabled?: boolean;
    privacyLevel?: string;
};

type AccountRuntime = {now?: () => number; id?: (prefix: string) => string};

function accountProfileList(raw: any): any[] {
    return raw && Array.isArray(raw.profiles) ? raw.profiles : [];
}

function accountGroupOf(raw: any, profile: any): any {
    const groupId = profile && typeof profile.groupId === 'string' ? profile.groupId : '';
    if (!groupId || !raw || !Array.isArray(raw.profileGroups)) return null;
    return raw.profileGroups.find((g: any) => g && String(g.id || '') === groupId) || null;
}

function accountModelEntries(raw: any, profile: any): any[] {
    const group = accountGroupOf(raw, profile);
    if (group && Array.isArray(group.models) && group.models.length) return group.models;
    return profile && Array.isArray(profile.models) ? profile.models : [];
}

function normalizeModalitiesField(raw: unknown): Record<string, boolean> {
    const out: Record<string, boolean> = {text: true, image: true, video: false, audio: false};
    if (raw && typeof raw === 'object') {
        for (const key of ['text', 'image', 'video', 'audio']) {
            const value = (raw as Record<string, unknown>)[key];
            if (value === true || value === false) out[key] = value;
        }
    }
    return out;
}

function editModelOf(entry: any): AIAccountEditModel {
    const source = entry && typeof entry === 'object' ? entry : {};
    const reasoningMode = normalizeReasoningMode(source.reasoningMode);
    const reasoningCustom = typeof source.reasoningCustom === 'string' ? source.reasoningCustom : '';
    return {
        id: typeof source.id === 'string' ? source.id.trim() : '',
        model: typeof source.model === 'string' ? source.model.trim() : '',
        contextWindow: aiClampInt(source.contextWindow, 2048, 8388608, 262144),
        outputWindow: aiClampInt(source.outputWindow != null ? source.outputWindow : source.maxTokens, 1, 2097152, 65536),
        defaultCtxLimit: aiClampInt(source.defaultCtxLimit, 0, 8388608, 0),
        roundLimit: aiClampInt(source.roundLimit, 0, Number.MAX_SAFE_INTEGER, 0),
        rpm: aiClampInt(source.rpm, 0, 6000, 0),
        modalities: normalizeModalitiesField(source.modalities),
        reasoningMode,
        reasoningEffort: normalizeReasoningEffortForMode(reasoningMode, source.reasoningEffort, reasoningCustom),
        reasoningCustom,
        thinking: source.thinking === true,
        thinkingBudget: aiClampInt(source.thinkingBudget, 1024, 393215, 8000),
        note: String(source.note == null ? '' : source.note).trim(),
    };
}

function editModelsOf(entries: any[]): AIAccountEditModel[] {
    const out: AIAccountEditModel[] = [];
    for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const id = typeof entry.id === 'string' ? entry.id.trim() : '';
        const model = typeof entry.model === 'string' ? entry.model.trim() : '';
        if (!id && !model) continue;
        out.push(editModelOf(entry));
    }
    return out;
}

export function accountEditView(raw: any, id: string): AIAccountEditView | null {
    const profile = accountProfileList(raw).find((p: any) => p && String(p.id || '') === String(id || ''));
    if (!profile) return null;
    const group = accountGroupOf(raw, profile);
    const models = editModelsOf(accountModelEntries(raw, profile));
    const lastId = typeof profile.lastModelId === 'string' ? profile.lastModelId : '';
    const active = models.find(m => m.id === lastId) || models[0];
    const extraBody = profile.extraBody && typeof profile.extraBody === 'object' && !Array.isArray(profile.extraBody)
        ? profile.extraBody : {};
    const headers = profile.extraHeaders && typeof profile.extraHeaders === 'object' && !Array.isArray(profile.extraHeaders)
        ? profile.extraHeaders : {};
    return {
        id: String(profile.id || ''),
        name: String(profile.name || profile.id || ''),
        provider: typeof profile.provider === 'string' ? profile.provider : 'openai',
        catalogPlatform: typeof profile.catalogPlatform === 'string' ? profile.catalogPlatform.trim() : '',
        baseURL: typeof profile.baseURL === 'string' ? profile.baseURL : '',
        hasApiKey: typeof profile.apiKey === 'string' && profile.apiKey.trim() !== '',
        grouped: !!group,
        groupName: group && typeof group.name === 'string' ? group.name : '',
        models,
        modelEditable: !group,
        temperature: aiClampNumber(profile.temperature, 0, 2, 0),
        fullUrl: profile.fullUrl === true,
        preferWebSocket: accountWebSocketEnabled(profile),
        proxy: typeof profile.proxy === 'string' ? profile.proxy : '',
        note: String(profile.note == null ? '' : profile.note),
        extraBodyText: Object.keys(extraBody).length ? JSON.stringify(extraBody, null, 2) : '',
        systemPromptInject: typeof profile.systemPromptInject === 'string' ? profile.systemPromptInject : '',
        headerCount: Object.keys(headers).length,
        usageEnabled: !!(profile.usage && typeof profile.usage === 'object' && profile.usage.enabled === true),
        activeModelId: active ? active.id : '',
        privacyEnabled: normalizeAccountPrivacy(profile.privacy).enabled,
        privacyLevel: normalizeAccountPrivacy(profile.privacy).level,
    };
}

export function editAccountViews(raw: any): AIAccountEditView[] {
    const out: AIAccountEditView[] = [];
    for (const profile of accountProfileList(raw)) {
        const id = profile && String(profile.id || '').trim();
        if (!id) continue;
        const view = accountEditView(raw, id);
        if (view) out.push(view);
    }
    return out;
}

/** 清洗模型 ID 清单：去空白行、去重、限长；返回 null 表示含非法字符。 */
export function normalizeAccountModelIds(value: unknown): string[] | null {
    const rawList = Array.isArray(value) ? value : (typeof value === 'string' ? value.split(/\r?\n/) : []);
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of rawList) {
        const modelId = String(item == null ? '' : item).trim();
        if (!modelId) continue;
        if (modelId.length > 200 || /[\u0000-\u001f\u007f]/.test(modelId)) return null;
        if (seen.has(modelId)) continue;
        seen.add(modelId);
        out.push(modelId);
        if (out.length > 50) return null;
    }
    return out;
}

const ACCOUNT_DEFAULTS = {
    temperature: 0, proxy: '', extraHeaders: {}, fullUrl: false, extraBody: {},
    thinking: false, thinkingBudget: 8000, reasoningMode: 'default',
    contextWindow: 128000, maxTokens: 4096, usage: {},
} as const;

function updateModelMirror(profile: any, entry: any) {
    const model = entry && typeof entry.model === 'string' ? entry.model : '';
    profile.model = model;
    profile.maxTokens = Number(entry?.outputWindow ?? entry?.maxTokens) || ACCOUNT_DEFAULTS.maxTokens;
    profile.contextWindow = Number(entry?.contextWindow) || ACCOUNT_DEFAULTS.contextWindow;
    profile.thinking = entry?.thinking === true;
    profile.thinkingBudget = Number(entry?.thinkingBudget) || ACCOUNT_DEFAULTS.thinkingBudget;
    profile.reasoningMode = typeof entry?.reasoningMode === 'string' ? entry.reasoningMode : ACCOUNT_DEFAULTS.reasoningMode;
    if (typeof entry?.reasoningEffort === 'string') profile.reasoningEffort = entry.reasoningEffort;
    if (typeof entry?.reasoningCustom === 'string') profile.reasoningCustom = entry.reasoningCustom;
}

function parseExtraBodyText(text: unknown): {ok: true; value: Record<string, unknown>} | {ok: false; error: string} {
    const raw = String(text == null ? '' : text).trim();
    if (!raw) return {ok: true, value: {}};
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (error) {
        return {ok: false, error: '请求体覆盖格式错误：需为合法 JSON 对象'};
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return {ok: false, error: '请求体覆盖格式错误：需为 JSON 对象（{...}）'};
    }
    const keys = Object.keys(parsed as Record<string, unknown>);
    if (keys.length > 32) return {ok: false, error: '请求体覆盖最多 32 个键'};
    if (JSON.stringify(parsed).length > 64 * 1024) return {ok: false, error: '请求体覆盖过大（上限 64KB）'};
    return {ok: true, value: parsed as Record<string, unknown>};
}

function parseHeaderLines(text: unknown): {ok: true; value: Record<string, string>} | {ok: false; error: string} {
    const lines = String(text == null ? '' : text).split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (lines.length > 8) return {ok: false, error: '自定义请求头最多 8 条'};
    const out: Record<string, string> = {};
    for (const line of lines) {
        const eq = line.indexOf('=');
        const colon = line.indexOf(':');
        const index = eq >= 0 ? eq : colon;
        if (index <= 0) return {ok: false, error: '自定义请求头格式错误：每行一条 Name=value'};
        const name = line.slice(0, index).trim();
        const value = line.slice(index + 1).trim();
        if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(name) || /[\u0000-\u001f\u007f]/.test(value) || value.length > 2048) {
            return {ok: false, error: '自定义请求头包含非法字符或过长'};
        }
        out[name] = value;
    }
    return {ok: true, value: out};
}

type ModelBuildResult = {ok: true; models: any[]} | {ok: false; error: string};

function buildAccountModels(input: AIAccountModelSaveInput[], previous: any[], makeId: (prefix: string) => string): ModelBuildResult {
    const out: any[] = [];
    const seen = new Set<string>();
    for (const item of input) {
        if (!item || typeof item !== 'object') continue;
        const model = String(item.model == null ? '' : item.model).trim();
        if (!model) continue;
        if (model.length > 200 || /[\u0000-\u001f\u007f]/.test(model)) {
            return {ok: false, error: '模型 ID 清单包含非法字符或超过 50 项'};
        }
        if (seen.has(model)) continue;
        seen.add(model);
        if (out.length >= 50) return {ok: false, error: '模型 ID 清单包含非法字符或超过 50 项'};
        const inputId = typeof item.id === 'string' ? item.id.trim() : '';
        const old = (inputId ? previous.find((entry: any) => entry && String(entry.id || '') === inputId) : null)
            || previous.find((entry: any) => entry && String(entry.model || '').trim() === model);
        const reasoningMode = normalizeReasoningMode(item.reasoningMode !== undefined ? item.reasoningMode : old?.reasoningMode);
        const reasoningCustom = String(
            item.reasoningCustom !== undefined ? item.reasoningCustom : (old?.reasoningCustom || ''),
        ).slice(0, 65536);
        if (reasoningMode === 'custom' && reasoningCustom.trim()) {
            const parsed = parseReasoningCustom(reasoningCustom);
            if (parsed.error) return {ok: false, error: '自定义推理映射：' + parsed.error};
        }
        const effortRaw = item.reasoningEffort !== undefined ? item.reasoningEffort : (old?.reasoningEffort || '');
        const base = old && typeof old === 'object' ? old : {};
        const entry = {
            ...base,
            id: inputId || (typeof base.id === 'string' && base.id.trim()) || makeId('model-'),
            model,
            contextWindow: aiClampInt(
                item.contextWindow !== undefined ? item.contextWindow : (base.contextWindow ?? base.maxTokens),
                2048, 8388608, 262144),
            outputWindow: aiClampInt(
                item.outputWindow !== undefined ? item.outputWindow : (base.outputWindow ?? base.maxTokens),
                1, 2097152, 65536),
            modalities: normalizeModalitiesField(item.modalities !== undefined ? item.modalities : base.modalities),
            reasoningMode,
            reasoningEffort: normalizeReasoningEffortForMode(reasoningMode, effortRaw, reasoningCustom),
            reasoningCustom,
            thinking: item.thinking !== undefined ? item.thinking === true : base.thinking === true,
            thinkingBudget: aiClampInt(
                item.thinkingBudget !== undefined ? item.thinkingBudget : base.thinkingBudget,
                1024, 393215, 8000),
            defaultCtxLimit: aiClampInt(item.defaultCtxLimit ?? base.defaultCtxLimit, 0, 8388608, 0),
            roundLimit: aiClampInt(item.roundLimit ?? base.roundLimit, 0, Number.MAX_SAFE_INTEGER, 0),
            rpm: aiClampInt(item.rpm !== undefined ? item.rpm : base.rpm, 0, 6000, 0),
            note: String(item.note !== undefined ? item.note : (base.note || '')).trim().slice(0, 200),
            autoFilled: item.contextWindow !== undefined || item.outputWindow !== undefined || item.modalities !== undefined
                ? false : base.autoFilled === true,
        };
        out.push(entry);
    }
    return {ok: true, models: out};
}

/** 把编辑结果写入底层配置对象；只动白名单字段与 profiles，未知字段/密钥（未改写时）原样保留。 */
export function applyAccountSave(
    raw: Record<string, unknown>,
    input: AIAccountSaveInput,
    runtime: AccountRuntime = {},
): {ok: true} | {ok: false; error: string} {
    const name = String(input.name == null ? '' : input.name).trim();
    if (!name) return {ok: false, error: '账号名称不能为空'};
    if (name.length > 80) return {ok: false, error: '账号名称过长（最多 80 字）'};
    const providerRaw = String(input.provider == null ? '' : input.provider).trim();
    const provider = (AI_ACCOUNT_PROVIDERS as readonly string[]).includes(providerRaw) ? providerRaw : 'openai';
    const baseURL = String(input.baseURL == null ? '' : input.baseURL).trim();
    if (baseURL.length > 2048 || /[\u0000-\u001f\u007f]/.test(baseURL)) {
        return {ok: false, error: '接口地址包含非法字符或过长'};
    }
    const profiles: any[] = Array.isArray(raw.profiles) ? raw.profiles as any[] : [];
    if (!Array.isArray(raw.profiles)) raw.profiles = profiles;
    const editingId = input.id ? String(input.id) : '';
    const existing = editingId ? profiles.find((p: any) => p && String(p.id || '') === editingId) : null;
    if (editingId && !existing) return {ok: false, error: '账号不存在或已被删除'};

    // 扩展字段先全部校验，校验失败不得部分改写账号字段。
    let extraBody: Record<string, unknown> | null = null;
    if (input.extraBodyText !== undefined) {
        const parsed = parseExtraBodyText(input.extraBodyText);
        if (!parsed.ok) return parsed;
        extraBody = parsed.value;
    }
    let systemPromptInject: string | null = null;
    if (input.systemPromptInject !== undefined) {
        const text = String(input.systemPromptInject == null ? '' : input.systemPromptInject).trim();
        if (text.length > 16384) return {ok: false, error: '系统提示词注入过长（上限 16KB）'};
        systemPromptInject = text;
    }
    let headers: Record<string, string> | null = null;
    if (input.headersText !== undefined && String(input.headersText).trim()) {
        const parsed = parseHeaderLines(input.headersText);
        if (!parsed.ok) return parsed;
        headers = parsed.value;
    }
    let proxy: string | null = null;
    if (input.proxy !== undefined) {
        proxy = String(input.proxy == null ? '' : input.proxy).trim();
        if (proxy.length > 2048 || /[\u0000-\u001f\u007f]/.test(proxy)) {
            return {ok: false, error: '代理地址包含非法字符或过长'};
        }
    }
    const temperature = input.temperature !== undefined ? aiClampNumber(input.temperature, 0, 2, 0) : null;
    const note = input.note !== undefined ? String(input.note == null ? '' : input.note).trim().slice(0, 200) : null;
    // 模型目录 v2 平台键（可空串 = 通用）：只允许短标识，不接受控制字符；缺省保留原值。
    let catalogPlatform: string | null = null;
    if (input.catalogPlatform !== undefined) {
        const platform = String(input.catalogPlatform == null ? '' : input.catalogPlatform).trim();
        if (platform.length > CATALOG_PLATFORM_MAX || /[\u0000-\u001f\u007f]/.test(platform)) {
            return {ok: false, error: '模型平台键包含非法字符或过长'};
        }
        catalogPlatform = platform;
    }

    const makeId = runtime.id || aiNowId;
    let modelIds: string[] | null = null;
    if (input.modelIds !== undefined) {
        modelIds = normalizeAccountModelIds(input.modelIds);
        if (!modelIds) return {ok: false, error: '模型 ID 清单包含非法字符或超过 50 项'};
    }
    const groupedExisting = existing ? !!accountGroupOf(raw, existing) : false;
    const newGroupId = !existing && input.groupId ? String(input.groupId).trim() : '';
    const newGroupMeta = newGroupId ? groupList(raw).find((g: any) => g && String(g.id || '') === newGroupId) : null;
    const inGroup = existing ? groupedExisting : !!newGroupId;
    const previousModels: any[] = existing && Array.isArray(existing.models) ? existing.models : [];
    let builtModels: any[] | null = null;
    if (!inGroup && input.models !== undefined) {
        const built = buildAccountModels(input.models, previousModels, makeId);
        if (!built.ok) return built;
        builtModels = built.models;
        if (!builtModels.length) return {ok: false, error: '至少填写一个模型 ID'};
    } else if (!inGroup && modelIds !== null) {
        if (!modelIds.length) return {ok: false, error: '至少填写一个模型 ID'};
        const built = buildAccountModels(modelIds.map(modelId => ({model: modelId})), previousModels, makeId);
        if (!built.ok) return built;
        builtModels = built.models;
    } else if (inGroup && !existing && input.models !== undefined) {
        // 组内新成员：若分组还没有模型清单，允许把编辑时填的清单提升为分组清单。
        const built = buildAccountModels(input.models, Array.isArray(newGroupMeta?.models) ? newGroupMeta!.models : [], makeId);
        if (!built.ok) return built;
        builtModels = built.models;
    }

    const fullUrl = input.fullUrl === undefined ? existing?.fullUrl === true : input.fullUrl === true;
    const unchanged = existing && existing.provider === provider && existing.baseURL === baseURL
        && (existing.fullUrl === true) === fullUrl;
    const preferWebSocket = accountWebSocketEnabled({provider, baseURL, fullUrl,
        preferWebSocket: input.preferWebSocket === undefined && unchanged ? existing.preferWebSocket : input.preferWebSocket,
    });
    if (existing) {
        existing.name = name;
        existing.provider = provider;
        existing.baseURL = baseURL;
        const nextKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
        if (nextKey) existing.apiKey = nextKey;
        else if (input.clearKey === true) existing.apiKey = '';
        if (temperature !== null) existing.temperature = temperature;
        if (input.fullUrl !== undefined) existing.fullUrl = fullUrl;
        existing.preferWebSocket = preferWebSocket;
        if (proxy !== null) existing.proxy = proxy;
        if (note !== null) existing.note = note;
        if (catalogPlatform !== null) existing.catalogPlatform = catalogPlatform;
        if (extraBody !== null) existing.extraBody = extraBody;
        if (systemPromptInject !== null) existing.systemPromptInject = systemPromptInject;
        if (input.privacyEnabled === true) {
            existing.privacy = {enabled: true, level: normalizePrivacyLevel(input.privacyLevel !== undefined ? input.privacyLevel : existing.privacy?.level)};
        } else if (input.privacyEnabled === false) {
            delete existing.privacy;
        }
        if (headers !== null) existing.extraHeaders = headers;
        else if (input.clearHeaders === true) existing.extraHeaders = {};
        if (builtModels !== null) {
            existing.models = builtModels;
            const preferredId = typeof input.activeModelId === 'string' ? input.activeModelId : '';
            const active = builtModels.find((entry: any) => entry.id === preferredId)
                || builtModels.find((entry: any) => entry.id === existing.lastModelId)
                || builtModels[0];
            existing.lastModelId = active.id;
            updateModelMirror(existing, active);
        }
        return {ok: true};
    }

    const newModels = builtModels || [];
    if (!inGroup && !newModels.length) return {ok: false, error: '至少填写一个模型 ID'};
    let id = makeId('profile-');
    while (profiles.some((p: any) => p && p.id === id)) id = makeId('profile-');
    const profile: any = {
        id, name, provider, baseURL,
        catalogPlatform: catalogPlatform || '',
        apiKey: typeof input.apiKey === 'string' ? input.apiKey.trim() : '',
        ...ACCOUNT_DEFAULTS,
        extraHeaders: headers || {},
        extraBody: extraBody || {},
        systemPromptInject: systemPromptInject || '',
        usage: {},
        models: newModels,
        lastModelId: newModels[0] ? newModels[0].id : '',
        model: newModels[0] ? newModels[0].model : '',
        groupId: newGroupId,
        note: note || '',
        temperature: temperature !== null ? temperature : ACCOUNT_DEFAULTS.temperature,
        fullUrl, preferWebSocket,
        proxy: proxy !== null ? proxy : ACCOUNT_DEFAULTS.proxy,
    };
    if (input.privacyEnabled === true) profile.privacy = {enabled: true, level: normalizePrivacyLevel(input.privacyLevel)};
    if (newModels[0]) updateModelMirror(profile, newModels[0]);
    if (newGroupMeta) {
        // 模型归分组：空组接收新成员的清单，已有清单的组保持原清单不变。
        if (!Array.isArray(newGroupMeta.models) || !newGroupMeta.models.length) {
            newGroupMeta.models = newModels.map((entry: any) => ({...entry}));
            newGroupMeta.lastModelId = newModels[0] ? newModels[0].id : '';
        }
        profile.models = [];
        profile.lastModelId = '';
        profile.model = '';
        if (!newGroupMeta.currentMemberId) newGroupMeta.currentMemberId = id;
    }
    profiles.push(profile);
    if (!newGroupId) {
        raw.activeProfileId = id;
        raw.activeModelId = newModels[0] ? newModels[0].id : '';
    } else {
        raw.activeGroupId = newGroupId;
    }
    return {ok: true};
}

export function removeAccountFromConfig(raw: Record<string, unknown>, id: string): boolean {
    const key = String(id || '');
    if (!key || !Array.isArray(raw.profiles)) return false;
    const profiles = raw.profiles as any[];
    const index = profiles.findIndex((p: any) => p && String(p.id || '') === key);
    if (index < 0) return false;
    profiles.splice(index, 1);
    if (raw.activeProfileId === key) {
        const first = profiles.find((p: any) => p && String(p.id || ''));
        raw.activeProfileId = first ? String(first.id) : '';
        raw.activeModelId = '';
    }
    if (Array.isArray(raw.profileGroups)) {
        for (const group of raw.profileGroups) {
            if (group && group.currentMemberId === key) group.currentMemberId = '';
        }
    }
    return true;
}

// ---------- 模型账号分组（脱敏读取 + 白名单写入，复用同一 CAS writer） ----------

export type AIAccountGroupMemberView = {id: string; name: string; hasApiKey: boolean};
export type AIAccountGroupEditView = {
    id: string;
    name: string;
    rotation: boolean;
    currentMemberId: string;
    models: string[];
    members: AIAccountGroupMemberView[];
    candidates: Array<{id: string; name: string}>;
};
export type AIAccountGroupSaveInput = {
    id?: string;
    name: string;
    rotation?: boolean;
    modelIds?: string[];
    memberIds?: string[];
    currentMemberId?: string;
};
export type AIAccountGroupSummary = {
    id: string;
    name: string;
    rotation: boolean;
    memberCount: number;
    modelCount: number;
    currentMemberName: string;
};

function groupList(raw: any): any[] {
    return raw && Array.isArray(raw.profileGroups) ? raw.profileGroups : [];
}

function groupMembersOf(raw: any, groupId: string): any[] {
    const gid = String(groupId || '');
    if (!gid || !raw || !Array.isArray(raw.profiles)) return [];
    return raw.profiles.filter((p: any) => p && String(p.groupId || '') === gid);
}

function groupModelsOf(meta: any): string[] {
    const out: string[] = [];
    const list = meta && Array.isArray(meta.models) ? meta.models : [];
    for (const entry of list) {
        const model = entry && typeof entry.model === 'string' ? entry.model.trim() : '';
        if (model) out.push(model);
    }
    return out;
}

export function accountGroupEditView(raw: any, id: string): AIAccountGroupEditView | null {
    const meta = groupList(raw).find((g: any) => g && String(g.id || '') === String(id || ''));
    if (!meta) return null;
    const gid = String(meta.id || '');
    const members = groupMembersOf(raw, gid);
    const candidates: Array<{id: string; name: string}> = [];
    for (const profile of accountProfileList(raw)) {
        const pid = profile && String(profile.id || '').trim();
        if (!pid) continue;
        const pg = String(profile.groupId || '');
        if (pg && pg !== gid) continue;
        candidates.push({id: pid, name: String(profile.name || pid)});
    }
    return {
        id: gid,
        name: String(meta.name || '账号分组'),
        rotation: meta.rotation !== false,
        currentMemberId: String(meta.currentMemberId || ''),
        models: groupModelsOf(meta),
        members: members.map((p: any) => ({
            id: String(p.id || ''),
            name: String(p.name || p.id || ''),
            hasApiKey: typeof p.apiKey === 'string' && p.apiKey.trim() !== '',
        })),
        candidates,
    };
}

export function accountGroupSummaries(raw: any): AIAccountGroupSummary[] {
    const out: AIAccountGroupSummary[] = [];
    for (const meta of groupList(raw)) {
        if (!meta) continue;
        const id = String(meta.id || '').trim();
        if (!id) continue;
        const members = groupMembersOf(raw, id);
        const currentId = String(meta.currentMemberId || '');
        const current = members.find((p: any) => String(p.id || '') === currentId) || members[0];
        out.push({
            id,
            name: String(meta.name || '账号分组'),
            rotation: meta.rotation !== false,
            memberCount: members.length,
            modelCount: groupModelsOf(meta).length,
            currentMemberName: current ? String(current.name || current.id || '') : '',
        });
    }
    return out;
}

function buildGroupModels(previous: any[], modelIds: string[], makeId: (prefix: string) => string): any[] {
    const previousList = Array.isArray(previous) ? previous : [];
    const out: any[] = [];
    for (const modelId of modelIds) {
        const old = previousList.find((entry: any) => entry && String(entry.model || '').trim() === modelId);
        out.push(old ? {...old, model: modelId} : {id: makeId('model-'), model: modelId});
    }
    return out;
}

export function applyAccountGroupSave(
    raw: Record<string, unknown>,
    input: AIAccountGroupSaveInput,
    runtime: AccountRuntime = {},
): {ok: true} | {ok: false; error: string} {
    const name = String(input.name == null ? '' : input.name).trim();
    if (!name) return {ok: false, error: '分组名称不能为空'};
    if (name.length > 80) return {ok: false, error: '分组名称过长（最多 80 字）'};
    const rotation = input.rotation !== false;
    let modelIds: string[] | null = null;
    if (input.modelIds !== undefined) {
        modelIds = normalizeAccountModelIds(input.modelIds);
        if (!modelIds) return {ok: false, error: '分组模型清单包含非法字符或超过 50 项'};
    }
    const profiles: any[] = Array.isArray(raw.profiles) ? raw.profiles as any[] : [];
    if (!Array.isArray(raw.profiles)) raw.profiles = profiles;
    const groups: any[] = Array.isArray(raw.profileGroups) ? raw.profileGroups as any[] : [];
    if (!Array.isArray(raw.profileGroups)) raw.profileGroups = groups;
    const editingId = input.id ? String(input.id) : '';
    const existing = editingId ? groups.find((g: any) => g && String(g.id || '') === editingId) : null;
    if (editingId && !existing) return {ok: false, error: '账号分组不存在或已被删除'};
    const makeId = runtime.id || aiNowId;
    let gid = editingId;
    if (!existing) {
        gid = makeId('agroup-');
        while (groups.some((g: any) => g && String(g.id || '') === gid)) gid = makeId('agroup-');
    }
    let memberIds: string[] | null = null;
    if (input.memberIds !== undefined) {
        if (!Array.isArray(input.memberIds)) return {ok: false, error: '成员清单无效'};
        const out: string[] = [];
        const seen = new Set<string>();
        for (const rawId of input.memberIds) {
            const id = String(rawId == null ? '' : rawId).trim();
            if (!id || seen.has(id)) continue;
            const profile = profiles.find((p: any) => p && String(p.id || '') === id);
            if (!profile) return {ok: false, error: '成员账号不存在或已被删除'};
            const pg = String(profile.groupId || '');
            if (pg && pg !== gid) return {ok: false, error: '账号已属于其他分组：' + String(profile.name || id)};
            seen.add(id);
            out.push(id);
        }
        memberIds = out;
    }
    let meta: any;
    if (existing) {
        meta = existing;
        meta.name = name;
        meta.rotation = rotation;
    } else {
        meta = {id: gid, name, rotation, currentMemberId: '', models: [], lastModelId: ''};
        groups.push(meta);
    }
    if (!Array.isArray(meta.models)) meta.models = [];
    if (modelIds !== null) {
        meta.models = buildGroupModels(meta.models, modelIds, makeId);
    }
    const beforeMemberIds = profiles.filter((p: any) => p && String(p.groupId || '') === gid).map((p: any) => String(p.id || ''));
    const wantedIds = memberIds !== null ? memberIds : beforeMemberIds;
    const wanted = new Set(wantedIds);
    for (const profile of profiles) {
        if (!profile) continue;
        const pid = String(profile.id || '');
        const pg = String(profile.groupId || '');
        if (wanted.has(pid)) {
            if (pg !== gid) {
                profile.groupId = gid;
                if (!meta.models.length && Array.isArray(profile.models) && profile.models.length) {
                    meta.models = JSON.parse(JSON.stringify(profile.models));
                    if (!meta.lastModelId) meta.lastModelId = String(profile.lastModelId || '');
                }
            }
            profile.models = [];
            profile.lastModelId = '';
        } else if (pg === gid) {
            profile.groupId = '';
            profile.models = JSON.parse(JSON.stringify(meta.models));
            profile.lastModelId = String(meta.lastModelId || '');
        }
    }
    const members = profiles.filter((p: any) => p && String(p.groupId || '') === gid);
    let currentId = input.currentMemberId !== undefined
        ? String(input.currentMemberId == null ? '' : input.currentMemberId).trim()
        : String(meta.currentMemberId || '');
    if (!currentId || !members.some((p: any) => String(p.id || '') === currentId)) {
        currentId = members[0] ? String(members[0].id || '') : '';
    }
    meta.currentMemberId = currentId;
    if (meta.models.length) {
        const validLast = meta.lastModelId && meta.models.some((entry: any) => entry && String(entry.id || '') === String(meta.lastModelId));
        if (!validLast) meta.lastModelId = String(meta.models[0].id || '');
    } else {
        meta.lastModelId = '';
    }
    if (String(raw.activeGroupId || '') === gid) {
        if (currentId) {
            raw.activeProfileId = currentId;
            const activeId = String(raw.activeModelId || '');
            if (!meta.models.some((entry: any) => entry && String(entry.id || '') === activeId)) {
                raw.activeModelId = String(meta.lastModelId || (meta.models[0] ? meta.models[0].id : '') || '');
            }
        } else {
            raw.activeGroupId = '';
        }
    }
    const activeProfile = profiles.find((p: any) => p && String(p.id || '') === String(raw.activeProfileId || ''));
    if (activeProfile && String(activeProfile.groupId || '') === gid && meta.models.length) {
        const activeModel = String(raw.activeModelId || '');
        if (!meta.models.some((entry: any) => entry && String(entry.id || '') === activeModel)) {
            raw.activeModelId = String(meta.lastModelId || meta.models[0].id || '');
        }
    }
    return {ok: true};
}

export function removeAccountGroupFromConfig(raw: Record<string, unknown>, id: string): boolean {
    const gid = String(id || '');
    if (!gid || !Array.isArray(raw.profileGroups)) return false;
    const groups = raw.profileGroups as any[];
    const index = groups.findIndex((g: any) => g && String(g.id || '') === gid);
    if (index < 0) return false;
    const meta = groups[index];
    const models = Array.isArray(meta.models) ? JSON.parse(JSON.stringify(meta.models)) : [];
    const lastModelId = String(meta.lastModelId || '');
    groups.splice(index, 1);
    if (Array.isArray(raw.profiles)) {
        for (const profile of raw.profiles as any[]) {
            if (!profile || String(profile.groupId || '') !== gid) continue;
            profile.groupId = '';
            profile.models = JSON.parse(JSON.stringify(models));
            profile.lastModelId = lastModelId;
        }
    }
    if (String(raw.activeGroupId || '') === gid) {
        raw.activeGroupId = '';
        const activeProfile = Array.isArray(raw.profiles)
            ? (raw.profiles as any[]).find((p: any) => p && String(p.id || '') === String(raw.activeProfileId || ''))
            : null;
        if (activeProfile) {
            const modelsOfActive = Array.isArray(activeProfile.models) ? activeProfile.models : [];
            if (!modelsOfActive.some((entry: any) => entry && String(entry.id || '') === String(raw.activeModelId || ''))) {
                raw.activeModelId = String(modelsOfActive[0]?.id || '');
            }
        }
    }
    return true;
}

