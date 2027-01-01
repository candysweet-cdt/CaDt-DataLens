// turn-suggestion.ts：面板侧「预测下一句」装配（组合工厂）。
// 把面板的原始辅助模型解析与配置（helperModel 是否配置）适配成 none / ready / unavailable 三态，
// 其余生命周期全在 ai/chat/ai-next-suggestion.ts。
import {createAINextSuggestion, type AINextSuggestionDeps, type HelperModelTargetState} from '../chat/ai-next-suggestion.ts';
import {createAISuggestionOverlay} from '../chat/ai-suggestion-overlay.ts';
import {estimateApiMessagesContext} from '../chat/ai-token-estimate.ts';
import {aiEstimateToolsTokens} from '../core/ai-constants.ts';
import type {AIAppConfig} from '../core/ai-contract-types.ts';
import {resolveSessionModelRef} from '../session/ai-session-model-ref.ts';
import {helperModelRefFor} from '../../core/ai-settings/helper-models.ts';

type Model = Pick<AINextSuggestionDeps, 'getConfig' | 'sendChat' | 'cancelChat' | 'configForProfile' | 'recordEffect' | 'notifyFailure'> & {
    /** 按设置解析辅助任务模型目标：null = 未配置或失效，由本模块结合配置区分。 */
    helperModelTarget: (kind?: string) => {account?: any; entry?: any} | null;
};
type Sessions = Pick<AINextSuggestionDeps, 'sessionById' | 'currentSession' | 'isOpen'> & {
    busyOrStarting: (id: string) => boolean;
    agentsActive: () => boolean;
};
import {composerControl} from '../../core/text/composer-editor.ts';
type Composer = {
    input: HTMLElement;
    suggestion: HTMLElement;
    attachmentCount: () => number;
    composing: () => boolean;
    /** 布局刷新（输入区被建议撑高 / 收回后重排底部堆叠区）。 */
    onLayout?: () => void;
};

export type PanelSuggestionDeps = {
    model: Model;
    sessions: Sessions;
    composer: Composer;
};

/** 输入建议（suggest）的辅助模型三态：按设置里的引用区分未配置与配置失效（不转发给别的账号）。 */
function helperTargetState(model: Model): HelperModelTargetState {
    const config: AIAppConfig = model.getConfig();
    const wanted = helperModelRefFor(config, 'suggest');
    if (!wanted) return {state: 'none'};
    const target = model.helperModelTarget('suggest');
    if (!target || !target.account || !target.entry) return {state: 'unavailable'};
    return {state: 'ready', account: target.account, entry: target.entry};
}

// 在后台会话也可以生成，但不能抢走起轮 / 压缩 / 子代理的请求额度。
// 输入法与附件仅影响当前可见的提示；不参与后台请求判定。
export function createPanelSuggestion(deps: PanelSuggestionDeps) {
    const {model, sessions, composer} = deps;
    const overlay = createAISuggestionOverlay({
        suggestion: composer.suggestion,
        input: composer.input,
        onLayout: composer.onLayout,
    });
    return createAINextSuggestion({
        ...model,
        helperModelTarget: () => helperTargetState(model),
        sessionById: sessions.sessionById,
        currentSession: sessions.currentSession,
        isOpen: sessions.isOpen,
        sourceModelRef: session => resolveSessionModelRef(session, model.getConfig()),
        inputState: () => ({
            empty: !composer.input || !String(composerControl(composer.input).value || '').trim(),
            attachments: composer.attachmentCount(),
            composing: composer.composing(),
        }),
        canSuggest: id => {
            const session = sessions.sessionById(id);
            return !!session && !session.archivedAt && !session._loadError && !session._stub &&
                !sessions.busyOrStarting(id) && !sessions.agentsActive();
        },
        contextWindowOf: target => Number(target?.entry?.contextWindow) || Number(target?.account?.contextWindow) || 0,
        estimateTokens: (messages, tools) => estimateApiMessagesContext(messages, null).tokens + aiEstimateToolsTokens(tools),
        ui: overlay,
        warn: text => console.warn(text),
    });
}
