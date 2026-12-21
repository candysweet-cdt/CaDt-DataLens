// page-fields.ts：独立设置候选 AI 配置页的白名单字段与归一化（纯函数，无 DOM / 无业务域依赖）。
//
// 只处理「页面可独立读写」的字段：偏好、个性化、提示词、AI 通用配置、权限策略、脱敏账号摘要。
// 绝不返回 profiles 完整对象 / apiKey / baseURL / extraHeaders；模型选项只暴露 ref 与显示名。
import {normalizePersona} from './persona.ts';
import {normalizePromptCatalog, type AIPromptTemplate} from './prompts.ts';
import {
    normalizeDefaultScope, normalizeLocalClassifierStrictness, normalizeTurnReviewPolicy,
    resolveStoredDefaultScope, type ReviewPolicy,
} from './permissions.ts';
import {normalizePreferenceList, type AIPreferenceItem} from './shared.ts';

export const AI_PAGE_CONFIG_KEYS = [
    'preferences', 'persona', 'outputLanguage', 'memoryMode', 'autoCompact', 'autoCompactThreshold',
    'autoTitle', 'autoTitleRefresh', 'suggestNext', 'logEnabled', 'worklogEnabled', 'appControlEnabled',
    'retryMax', 'toolFailureMax', 'subAgentMax', 'subAgentMaxDepth', 'subAgentRounds', 'skillIndexMaxUser',
    'askTimeout', 'askTimeoutAction', 'idleTimeoutSec',
    'notifyInApp', 'notifySystem', 'notifyFinish', 'notifyError', 'notifyAsk', 'notifyApprove', 'notifySound',
    'toolParallelLiteRead', 'toolParallelScan', 'toolParallelWeb', 'toolParallelWrite', 'toolParallelSpawn',
    'autoClassifier', 'autoClassifierModel', 'defaultScope', 'defaultScopeExplicit', 'defaultDesktopControl',
    'localClassifierLinear', 'localClassifierSemantic', 'localClassifierStrictness', 'localClassifierPersonalize',
    'turnReview', 'approvedPaths', 'prompts', 'activePromptId', 'helperModel', 'subAgentModel',
    'modelOptions', 'accountSummaries',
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
    autoCompactThreshold: number;
    autoTitle: boolean;
    autoTitleRefresh: boolean;
    suggestNext: boolean;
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
    subAgentModel: string;
    modelOptions: AIModelOption[];
    accountSummaries: AIAccountSummary[];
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
        case 'autoCompactThreshold': return aiClampNumber(Number(raw?.autoCompactThreshold) || 0.8, 0.5, 0.95, 0.8);
        case 'autoTitle': return pageFlag(raw, 'autoTitle', true);
        case 'autoTitleRefresh': return pageFlag(raw, 'autoTitleRefresh', false, false);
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
        case 'subAgentModel': return pageString(raw, 'subAgentModel');
        case 'modelOptions': return extractModelSurfaces(raw).modelOptions;
        case 'accountSummaries': return extractModelSurfaces(raw).accountSummaries;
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
        case 'autoCompactThreshold': temp.autoCompactThreshold = aiClampNumber(value, 0.5, 0.95, 0.8); break;
        case 'autoTitle': temp.autoTitle = !!value; break;
        case 'autoTitleRefresh': temp.autoTitleRefresh = !!value; break;
        case 'suggestNext': temp.suggestNext = !!value; break;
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
        case 'subAgentModel': temp.subAgentModel = sanitizeModelRef(raw, value); break;
        default: return; // 派生字段（modelOptions / accountSummaries）不可写
    }
    for (const keyName of Object.keys(temp)) raw[keyName] = temp[keyName];
}

/** 模型引用必须是当前配置中真实存在的 ref，空串 = 跟随默认；非法值一律清空回默认。 */
function sanitizeModelRef(raw: Record<string, unknown>, value: unknown): string {
    const wanted = typeof value === 'string' ? value.trim() : '';
    if (!wanted) return '';
    const {modelOptions} = extractModelSurfaces(raw);
    return modelOptions.some((option) => option.ref === wanted) ? wanted : '';
}
