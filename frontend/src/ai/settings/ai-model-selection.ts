// 普通聊天的模型选择：切换只写当前会话及普通窗口默认。独立管家的模型不经此入口。
import type {SessionLike} from '../core/ai-contract-types.ts';
import type {AISettingsProfile, AISettingsModelEntry} from './ai-settings-shapes.ts';
import {rememberEffectiveModelId} from '../config/ai-account-groups.ts';
import {createAIModelActions, createAIModelSwitchNotes,
    type AIModelActionsDeps as Model, type AIModelSwitchNotesDeps as Notes} from './ai-model-actions.ts';

export type AIModelSelectionDeps = {
    el: Model['el'];
    getConfig: Model['config'];
    session: Model['session'];
    appendNote: Notes['appendNote'];
    saveConfig: Model['saveConfig'];
    clampThinkingBudget: Model['clampThinkingBudget'];
    maybeAutoCompact: Model['maybeAutoCompact'];
    ui: Model['ui'];
    /** 模型配置表命中（读 reasoningLevels）：传给留痕与动作两处。 */
    catalogMatch: Model['catalogMatch'];
};

export function createAIModelSelection(deps: AIModelSelectionDeps) {
    const {el, session, appendNote, getConfig, saveConfig, clampThinkingBudget, maybeAutoCompact, ui, catalogMatch} = deps;
    const modelNotes = createAIModelSwitchNotes({current: session.current, appendNote, catalogMatch});
    const modelActions = createAIModelActions({
        el, config: getConfig, session, catalogMatch,
        applyWindowModel: (profileId, modelId) => {
            const config = getConfig();
            config.activeProfileId = profileId;
            config.activeModelId = modelId;
        },
        applyWindowGroup: groupId => { getConfig().activeGroupId = groupId; },
        setGroupMember: (groupId, memberId) => {
            const group = (getConfig().profileGroups || []).find((x) =>
                !!x && typeof x === 'object' && 'id' in x && x.id === groupId);
            if (group) group.currentMemberId = memberId;
        },
        rememberModel: (accountId, entryId) => {
            const config = getConfig();
            const account = (config.profiles || []).find(item => item.id === accountId);
            if (account) rememberEffectiveModelId(config, account, entryId);
        },
        saveConfig, notes: modelNotes, clampThinkingBudget, maybeAutoCompact, ui,
    });
    function flushModelSwitchNote(session: SessionLike | null, profile?: AISettingsProfile | null, entry?: AISettingsModelEntry | null, autonomous?: boolean) {
        return modelNotes.flush(session, profile ? {profile, entry, autonomous: !!autonomous} : undefined);
    }
    return {modelActions, modelNotes, flushModelSwitchNote};
}
