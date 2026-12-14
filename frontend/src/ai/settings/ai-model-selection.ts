// 普通聊天的模型选择：切换只写当前会话及普通窗口默认。独立管家的模型不经此入口。
import type {AISettingsProfile} from './ai-settings-shapes.ts';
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
};

export function createAIModelSelection(deps: AIModelSelectionDeps) {
    const {el, session, appendNote, getConfig, saveConfig, clampThinkingBudget, maybeAutoCompact, ui} = deps;
    const modelNotes = createAIModelSwitchNotes({current: session.current, appendNote});
    const modelActions = createAIModelActions({
        el, config: getConfig, session,
        applyWindowModel: (profileId, modelId) => {
            const config = getConfig();
            config.activeProfileId = profileId;
            config.activeModelId = modelId;
        },
        applyWindowGroup: groupId => { getConfig().activeGroupId = groupId; },
        setGroupMember: (groupId, memberId) => {
            const group = (getConfig().profileGroups || []).find((x): x is {id: string; currentMemberId?: string} =>
                !!x && typeof x === 'object' && 'id' in x && x.id === groupId);
            if (group) group.currentMemberId = memberId;
        },
        rememberModel: (accountId, entryId) => {
            const config = getConfig();
            const account = ((config.profiles || []) as AISettingsProfile[]).find(item => item.id === accountId);
            if (account) rememberEffectiveModelId(config, account, entryId);
        },
        saveConfig, notes: modelNotes, clampThinkingBudget, maybeAutoCompact, ui,
    });
    function flushModelSwitchNote(session: any, profile?: any, entry?: any, autonomous?: boolean) {
        return modelNotes.flush(session, profile ? {profile, entry, autonomous: !!autonomous} : undefined);
    }
    return {modelActions, modelNotes, flushModelSwitchNote};
}
