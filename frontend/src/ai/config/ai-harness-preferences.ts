// 首次引导使用的 AI 配置子集。读写真源由面板注入，隔离模型账号和权限设置。
import type {AIAppConfig} from '../core/ai-contract-types.ts';

const KEYS = ['suggestNext', 'autoTitle', 'notifySystem', 'notifyInApp', 'notifyFinish', 'notifyError', 'notifyAsk', 'notifyApprove'] as const;
type HarnessPreferences = Pick<AIAppConfig, typeof KEYS[number]>;

export type HarnessPreferencesDeps = {
    ready: () => Promise<unknown>;
    getConfig: () => HarnessPreferences;
    save: (changes: Partial<HarnessPreferences>) => Promise<void>;
};

export function createAIHarnessPreferences(deps: HarnessPreferencesDeps) {
    return {
        async read(): Promise<Record<string, boolean>> {
            await deps.ready();
            const config = deps.getConfig();
            return Object.fromEntries(KEYS.map((key) => [key, config[key]]));
        },
        async write(draft: Record<string, boolean>): Promise<void> {
            await deps.ready();
            const config = deps.getConfig();
            const changes: Partial<HarnessPreferences> = {};
            for (const key of KEYS) {
                if (typeof draft[key] === 'boolean' && draft[key] !== config[key]) changes[key] = draft[key];
            }
            if (Object.keys(changes).length) await deps.save(changes);
        },
    };
}
