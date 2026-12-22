import {createAINextSuggestion, type AINextSuggestionDeps} from '../chat/ai-next-suggestion.ts';
import {createAISuggestionOverlay} from '../chat/ai-suggestion-overlay.ts';
import {estimateApiMessagesContext} from '../chat/ai-token-estimate.ts';
import {aiEstimateToolsTokens} from '../core/ai-constants.ts';
import {resolveSessionModelRef} from '../session/ai-session-model-ref.ts';

type Model = Pick<AINextSuggestionDeps, 'getConfig' | 'sendChat' | 'cancelChat' | 'helperModelTarget' | 'configForProfile'>;
type Sessions = Pick<AINextSuggestionDeps, 'sessionById' | 'currentSession' | 'isOpen'> & {
    busyOrStarting: (id: string) => boolean;
    agentsActive: () => boolean;
};
type Composer = {
    input: HTMLTextAreaElement;
    suggestion: HTMLElement;
    attachmentCount: () => number;
    composing: () => boolean;
    /** 布局刷新（输入区被建议撑高 / 收回后重排底部堆叠区）。 */
    onLayout?: () => void;
};

// 在后台会话也可以生成，但不能抢走起轮 / 压缩 / 子代理的请求额度。
// 输入法与附件仅影响当前可见的提示；不参与后台请求判定。
export function createPanelSuggestion(model: Model, sessions: Sessions, composer: Composer) {
    const overlay = createAISuggestionOverlay({
        suggestion: composer.suggestion,
        input: composer.input,
        onLayout: composer.onLayout,
    });
    return createAINextSuggestion({
        ...model,
        sessionById: sessions.sessionById,
        currentSession: sessions.currentSession,
        isOpen: sessions.isOpen,
        sourceModelRef: session => resolveSessionModelRef(session, model.getConfig()),
        inputState: () => ({
            empty: !String(composer.input?.value || '').trim(),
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
