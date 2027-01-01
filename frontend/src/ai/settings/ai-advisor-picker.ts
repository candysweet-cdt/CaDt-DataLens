// ai-advisor-picker.ts：顾问页只管理会话选型与独立思考档位。
// 分组、模型行与底部滑杆由 ai-model-picker 统一渲染，组内切换不修改主会话。
import {advisorReasoningScope, normalizeAdvisorModelRef, resolveAdvisorModel, supportsAdvisorSession, type AdvisorMainModel} from '../core/ai-advisor-model.ts';
import {reasoningLevelInfo} from '../core/ai-config-model.ts';
import type {AIAppConfig, AIAppModelEntry, AIAppProfile} from '../core/ai-contract-types.ts';
import {catalogLookupFor} from './ai-catalog-context.ts';
import type {AISettingsModelCatalogPort} from './ai-settings-shapes.ts';

type Session = NonNullable<Parameters<typeof supportsAdvisorSession>[0]> & {
    advisorModelRef?: string; advisorReasoningLevel?: string;
    _stub?: unknown; _loadError?: unknown; _sending?: unknown;
};
export type AIAdvisorPickerDeps<S extends Session> = {
    currentSession: () => S | null;
    config: () => AIAppConfig;
    modelCatalog: AISettingsModelCatalogPort;
    mainModel: (session: S) => AdvisorMainModel | null;
    isBusy: (id: string) => boolean;
    persist: () => void;
    active: () => boolean;
    close: () => void;
    refresh: () => void;
};

export function createAIAdvisorPicker<S extends Session>(deps: AIAdvisorPickerDeps<S>) {
    const owner = deps.currentSession();
    if (!owner || !supportsAdvisorSession(owner)) return null;
    const session: S = owner;
    const valid = () => session === deps.currentSession() && supportsAdvisorSession(session);
    const blocked = () => !!(session._stub || session._loadError || session._sending || deps.isBusy(session.id!));
    const selected = () => normalizeAdvisorModelRef(session.advisorModelRef);
    const target = () => resolveAdvisorModel(selected(), deps.config(), deps.mainModel(session));

    function tab() {
        const ref = selected();
        const config = deps.config();
        const target = ref && resolveAdvisorModel(ref, config, deps.mainModel(session));
        const tip = !ref ? '选择本会话的顾问模型' : target ? `${target.account.name || target.account.id} · ${target.entry.model}` :
            resolveAdvisorModel(ref, config) ? '顾问与主模型相同，请重选' : '顾问不可用，请重选或关闭';
        return {value: 'advisor', label: '顾问', icon: !ref ? undefined : target ? 'check' : 'warn', iconSize: 12,
            ariaLabel: `顾问：${tip}`, dataset: {tip}};
    }

    function choose(ref: string) {
        if (!deps.active()) return;
        if (!valid()) return deps.close();
        if (blocked() || (ref && !resolveAdvisorModel(ref, deps.config(), deps.mainModel(session)))) return deps.refresh();
        if (ref !== session.advisorModelRef) {
            session.advisorModelRef = ref;
            session.advisorReasoningLevel = '';
            deps.persist();
            if (ref) return deps.refresh();
        }
        deps.close();
    }

    function setReasoningLevelFor(profile: AIAppProfile, entry: AIAppModelEntry, level: string) {
        if (!deps.active()) return false;
        if (!valid()) {
            deps.close();
            return false;
        }
        const current = target();
        if (blocked() || !current || current.account.id !== profile.id || current.entry.id !== entry.id) {
            deps.refresh();
            return false;
        }
        const hit = catalogLookupFor(deps.modelCatalog, current.account, current.entry);
        if (level && !reasoningLevelInfo(current.account, current.entry, hit).options.some(([key]) => key === level)) {
            deps.refresh();
            return false;
        }
        const canonical = level === 'off' ? 'none' : level;
        if (canonical !== session.advisorReasoningLevel) {
            session.advisorReasoningLevel = canonical;
            deps.persist();
        }
        return true;
    }

    return {
        valid, tab, selected, blocked, choose, target, setReasoningLevelFor,
        get reasoningOverride() { return advisorReasoningScope(session).reasoningOverride; },
    };
}
