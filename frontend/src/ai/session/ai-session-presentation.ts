// ai-session-presentation.ts：当前会话的界面投影、启动与重读后的显示顺序。
// 只消费已提交的结果；不读取存储，不拥有新的会话列表或活动 id。
import type {AIUiPort} from '../core/ai-ui-port.ts';
import type {AISessionLoadOutcome, AISessionPersistenceDeps} from './ai-session-persistence.ts';

import type {createConversationLifecycle} from '../../core/conversation/conversation-lifecycle.ts';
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
        controller?: () => Pick<ReturnType<typeof createConversationLifecycle>, 'activeId' | 'switchSession' | 'refresh'>;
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
        /** 启动恢复的活动会话里若有待答的非阻塞提问，弹回接管区；没有提问卡的宿主不传。 */
        reopenPendingAsk?: () => void;
    };
};

export function createAISessionPresentation(deps: AISessionPresentationDeps) {
    const {sessions, ui, chrome, boot} = deps;

    // 新建、切换、删除兜底与重载都走这条链：不能留下上个会话的发送状态或胶囊。
    function syncActiveSessionUI(keepScroll?: boolean) {
        const controller = chrome.controller?.();
        const id=sessions.current()?.id || '';
        if(controller && controller.activeId()!==id){
            controller.switchSession(id,{refresh:()=>paint(keepScroll)});
            return;
        }
        if(controller) controller.refresh(()=>paint(keepScroll));
        else paint(keepScroll);
    }

    function paint(keepScroll?:boolean){
        const session = sessions.current();
        chrome.syncStreamView();
        ui.renderMessages(keepScroll === true);
        ui.updateComposerState({contextUpdated: true});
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
        // 启动时恢复上次会话不经过切换（switchTo），待答的非阻塞提问要在这里单独弹回一次：
        // 卡片记录只在内存里，重启后必然丢，而模型早已按假设在往下做。三种来源都调——
        // 旧缓存 / 读盘回退时，活动会话里同样可能有没答的问题。
        boot.reopenPendingAsk?.();
        if (outcome.source === 'disk') {
            boot.hydrate();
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
