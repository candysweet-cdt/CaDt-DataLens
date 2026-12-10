// 首次引导使用的 AI 配置子集。读写真源由面板注入，隔离模型账号等复杂配置。
// 布尔项是开关；defaultScope 是权限档字符串（AI_SCOPES 之一），写入前校验、非法丢弃。
import type {AIAppConfig} from '../core/ai-contract-types.ts';
import {AI_SCOPES} from '../core/ai-constants.ts';

const BOOLEAN_KEYS = [
    'suggestNext', 'autoTitle', 'notifySystem', 'notifyInApp',
    'notifyFinish', 'notifyError', 'notifyAsk', 'notifyApprove', 'autoClassifier',
] as const;
const SCOPE_KEYS = ['defaultScope'] as const;
type HarnessKey = (typeof BOOLEAN_KEYS)[number] | (typeof SCOPE_KEYS)[number];
type HarnessPreferences = Pick<AIAppConfig, HarnessKey | 'defaultScopeExplicit'>;
type PreferenceValue = boolean | string;

export type HarnessPreferencesDeps = {
    ready: () => Promise<unknown>;
    getConfig: () => HarnessPreferences;
    save: (changes: Partial<HarnessPreferences>) => Promise<void>;
};

export function createAIHarnessPreferences(deps: HarnessPreferencesDeps) {
    return {
        async read(): Promise<Record<string, PreferenceValue>> {
            await deps.ready();
            const config = deps.getConfig();
            const out: Record<string, PreferenceValue> = {};
            for (const key of BOOLEAN_KEYS) out[key] = config[key] as boolean;
            for (const key of SCOPE_KEYS) out[key] = config[key] as string;
            return out;
        },
        async write(draft: Record<string, PreferenceValue>): Promise<void> {
            await deps.ready();
            const config = deps.getConfig();
            const changes: Partial<HarnessPreferences> = {};
            for (const key of BOOLEAN_KEYS) {
                if (typeof draft[key] === 'boolean' && draft[key] !== config[key]) {
                    (changes as Record<string, PreferenceValue>)[key] = draft[key] as boolean;
                }
            }
            for (const key of SCOPE_KEYS) {
                const value = draft[key];
                // 向导里选过权限档就算显式选择（含选回默认档）：升级时不再按旧默认迁移。
                if (typeof value === 'string' && AI_SCOPES.includes(value) && value !== config[key]) {
                    (changes as Record<string, PreferenceValue>)[key] = value;
                    changes.defaultScopeExplicit = true;
                }
            }
            if (Object.keys(changes).length) await deps.save(changes);
        },
    };
}
