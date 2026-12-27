// ai-session-reasoning.ts：派单只保存模型标识和菜单键，发送时按最新目录重验。
// 选择器和请求使用同一份字段转换；永不将会话覆盖写回共享模型。
import {catalogHitForRequest, isCatalogV2Source, reasoningLevelInfo, thinkingToggleMode} from './ai-config-model.ts';
import type {CatalogLookup, CatalogLookupSource} from './ai-config-model.ts';
import {normalizeReasoningEffortForMode, normalizeReasoningMode} from '../../core/reasoning/levels.ts';

type Override = {profileId: string; modelId: string; level: string};
export function reasoningSnapshot(raw: any): {reasoningOverride?: Override} {
    if (!raw || ![raw.profileId, raw.modelId, raw.level].every(v => typeof v === 'string' && v.trim())) return {};
    const {profileId, modelId, level} = raw;
    return {reasoningOverride: {profileId, modelId, level}};
}

export function reasoningFieldsFor(profile: any, entry: any, level: string, hit: CatalogLookup) {
    if (profile.provider === 'anthropic') {
        if (level === 'off') return {thinking: false, thinkingIntent: 'off'};
        const thinkingBudget = level === 'low' ? 1024 : level === 'high' ? 16000 : 8000;
        return {thinking: true, thinkingIntent: 'on', thinkingBudget,
            ...(entry.outputWindow <= thinkingBudget ? {outputWindow: thinkingBudget + 4096} : {})};
    }
    const mode = normalizeReasoningMode(entry.reasoningMode);
    if (!isCatalogV2Source(hit) && thinkingToggleMode(profile.provider, hit) !== 'hidden' && mode === 'default') {
        return {thinking: level === 'on', thinkingIntent: level === 'on' ? 'on' : 'off'};
    }
    const reasoningEffort = normalizeReasoningEffortForMode(mode, level, entry.reasoningCustom);
    const thinkingIntent = ['none', 'off'].includes(reasoningEffort) ? 'off' : !reasoningEffort || reasoningEffort === 'auto' ? 'auto' : 'on';
    return {reasoningEffort, thinkingIntent};
}

function options(profile: any, entry: any, hit: CatalogLookup) {
    if (!profile?.id || !entry?.id) return [];
    return reasoningLevelInfo(profile, entry, hit).options.map(([key]) => key);
}

export function reasoningMenuKeys(target: any, catalog?: CatalogLookupSource) {
    const {account, entry} = target || {};
    return options(account, entry, catalogHitForRequest(account, entry, catalog)).map(k => k === 'off' ? 'none' : k);
}

export function makeReasoningOverride(raw: unknown, profile: any, entry: any, catalog?: CatalogLookupSource): Override | undefined {
    if (raw === undefined) return undefined;
    const keys = reasoningMenuKeys({account: profile, entry}, catalog);
    if (typeof raw !== 'string' || !raw.trim() || !keys.includes(raw)) {
        throw new Error(`模型 ${entry?.model || '未选择'} 不支持该 reasoning，可选：${keys.join(' / ') || '无，请省略'}`);
    }
    return {profileId: profile.id, modelId: entry.id, level: raw};
}

export function scopedReasoning(session: any, profile: any, entry: any, hit: CatalogLookup, strict = false) {
    const override = session?.reasoningOverride;
    if (!override) return entry;
    if (override.modelId !== entry?.id || override.profileId !== profile?.id) {
        if (strict) throw new Error('指定思考档位的模型已变更，请重新选择模型');
        return entry;
    }
    const keys = options(profile, entry, hit);
    const key = override.level === 'none' && keys.includes('off') ? 'off' : override.level;
    if (!keys.includes(key)) {
        if (strict) throw new Error(`模型 ${entry.model} 不再支持 reasoning=${override.level}，可选：${keys.join(' / ') || '无'}`);
        return entry;
    }
    return {...entry, ...reasoningFieldsFor(profile, entry, key, hit)};
}
