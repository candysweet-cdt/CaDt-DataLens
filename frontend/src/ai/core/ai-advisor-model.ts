// ai-advisor-model.ts：顾问引用与首版会话范围的统一判定。
// 只解析显式指定的账号和条目，不回落到账号首模型或轮换账号。
import {resolveModelRefTarget} from './ai-config-model.ts';
import type {AIAppConfig} from './ai-contract-types.ts';

export function normalizeAdvisorModelRef(value: unknown): string {
    if (typeof value !== 'string') return '';
    const ref = value.trim();
    return ref.length <= 512 && /^[^|\s\x00-\x1f\x7f]+\|[^|\s\x00-\x1f\x7f]+$/.test(ref) ? ref : '';
}

export function supportsAdvisorSession(session: {
    id?: string; sideOf?: unknown; archivedAt?: unknown; agentParentId?: unknown; parentSessionId?: unknown;
    orchestration?: unknown; _orchestrationDerived?: unknown;
} | null | undefined): boolean {
    return !!session?.id && !session.sideOf && !session.archivedAt && !session.agentParentId && !session.parentSessionId &&
        !session.orchestration && !session._orchestrationDerived;
}

type AdvisorModelConfig = Pick<AIAppConfig, 'profiles' | 'profileGroups'>;
export type AdvisorMainModel = {profile?: {id?: string} | null; entry?: {id?: string} | null};

export function resolveAdvisorModel(ref: unknown, config: AdvisorModelConfig, main?: AdvisorMainModel | null) {
    const normalized = normalizeAdvisorModelRef(ref);
    const target = resolveModelRefTarget(normalized, config.profiles, config.profileGroups);
    if (!target || !target.entry.model?.trim() || !target.account.baseURL?.trim()) return null;
    if (main?.profile?.id === target.account.id && main?.entry?.id === target.entry.id) return null;
    return target;
}
