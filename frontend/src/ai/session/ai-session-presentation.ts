// ai-session-presentation.ts：当前会话的界面投影、启动与重读后的显示顺序。
// 只消费已提交的结果；不读取存储，不拥有新的会话列表或活动 id。
import type {AIUiPort} from '../core/ai-ui-port.ts';
import type {AISessionLoadOutcome, AISessionPersistenceDeps} from './ai-session-persistence.ts';

export type AISessionPresentationDeps = {
    sessions: {
        current: () => any;
        activeId: () => string;
        list: () => {id: string; unread?: string}[];
        syncWatch: (id: string) => void;
        evict: () => void;
    };
    ui: Pick<AIUiPort, 'renderMessages' | 'renderSessionList' | 'renderProfileSelect' | 'updateComposerState' | 'updateSendState'>;
    chrome: {
        isOpen: () => boolean;
        syncStreamView: () => void;
        setStreamingUI: () => void;
        syncRemindersUI: (session: any) => void;
        timers: () => void;
        schedules: () => void;
        worktree: (session: any) => void;
        refreshSystemPromptEstimate: (force: boolean) => void;
        scope: () => void;
    };
    boot: {
        dedupe: () => void;
        adopt: () => boolean;
        hydrate: () => void;
        replay: () => void;
    };
};

export function createAISessionPresentation(deps: AISessionPresentationDeps) {
    const {sessions, ui, chrome, boot} = deps;

    // 新建、切换、删除兜底与重载都走这条链：不能留下上个会话的发送状态或胶囊。
    function syncActiveSessionUI(keepScroll?: boolean) {
        const session = sessions.current();
        chrome.syncStreamView();
        ui.renderMessages(keepScroll === true);
        ui.updateComposerState();
        chrome.setStreamingUI();
        chrome.syncRemindersUI(session);
        chrome.timers();
        chrome.schedules();
        chrome.worktree(session);
        chrome.refreshSystemPromptEstimate(true);
    }

    function refreshSessionUI() {
        ui.renderSessionList();
        if (chrome.isOpen()) syncActiveSessionUI(true);
        chrome.scope();
        ui.updateSendState();
        const id = sessions.activeId();
        if (id) sessions.syncWatch(id);
    }

    function onBootLoaded(outcome: Parameters<AISessionPersistenceDeps['host']['onBootLoaded']>[0]) {
        if (outcome.source === 'disk') boot.dedupe();
        // 回退时必须退出加载态，但不猜工作区，也不预取会话。
        if (outcome.source !== 'fallback') boot.adopt();
        refreshSessionUI();
        if (outcome.source === 'disk') {
            boot.hydrate();
            boot.replay();
        }
    }

    function applyLoadedSessions(result: AISessionLoadOutcome) {
        if (!result || result.status !== 'replaced') return;
        if (chrome.isOpen()) {
            const id = sessions.activeId();
            const viewing = sessions.list().find(session => session.id === id);
            if (viewing && viewing.unread) viewing.unread = '';
        }
        ui.renderSessionList();
        ui.renderProfileSelect();
        syncActiveSessionUI(true);
        sessions.evict();
    }

    return {syncActiveSessionUI, refreshSessionUI, onBootLoaded, applyLoadedSessions};
}
