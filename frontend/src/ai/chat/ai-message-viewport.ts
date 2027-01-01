import {createSessionOutlineController} from '../session/session-outline.ts';
import {createSessionRail} from '../session/session-rail.ts';
import {conversationScrollState} from '../../core/conversation/conversation-scroll-state.ts';
import {createAIScrollLayout, type AIScrollLayoutDeps} from './ai-scroll-layout.ts';

import {createPagedHistory, type HistoryRead} from '../session/ai-paged-history.ts';

type Outline = Parameters<typeof createSessionOutlineController>[0];
export type AIMessageViewportDeps = {
    outline: Omit<Outline, 'el' | 'onActiveChange'>;
    layout: AIScrollLayoutDeps;
    railEnabled: () => boolean;
    readHistory?: HistoryRead;
};

// 消息滚动、会话导航与滑轨共享同一挂载周期；不捕获选中会话或其消息数组。
export function createAIMessageViewport(deps: AIMessageViewportDeps) {
    const {el, panel} = deps.layout.nodes();
    const {stickBottomOn,setStickBottom}=conversationScrollState(el.messages);
    const layout = createAIScrollLayout(deps.layout);
    let railMod: ReturnType<typeof createSessionRail> | null = null;
    const outline = createSessionOutlineController({
        ...deps.outline, el,
        onActiveChange: index => railMod?.syncActive(index),
    });
    const history = deps.readHistory ? createPagedHistory(deps.readHistory, refreshSessionRail, index => railMod?.syncActive(index)) : null;
    function historySnapshot() {return history?.snapshot(deps.outline.currentSession()?.id ?? '') ?? null;}
    function jumpToSessionMessage(index: unknown) {
        if (historySnapshot()) return history?.jump(Number(index)) === true;
        // 点击刻度本身就是离开贴底的意图；尤其在补渲染旧消息时，不能让自动跟随把视口拉回来。
        const wasPinned = stickBottomOn();
        setStickBottom(false);
        if (outline.jumpTo(index)) return true;
        setStickBottom(wasPinned);
        return false;
    }
    if (panel) railMod = createSessionRail({panel, onJump: jumpToSessionMessage});
    layout.syncMessagesUnderflow();

    function refreshSessionRail() {
        if (!railMod) return;
        railMod.render(historySnapshot() ?? outline.snapshot());
        railMod.syncVisibility(deps.railEnabled(), panel ? panel.clientWidth : 0);
    }

    function dispose() {
        history?.cancel();
        outline.dispose();
        layout.dispose();
        railMod?.dispose();
        railMod = null;
    }

    return {
        refreshSessionRail, scheduleOutlineSync: () => {
            if (historySnapshot()) history?.schedule();
            else outline.scheduleSync();
        },
        renderPagedHistory: history?.render,
        notifyStructure: outline.notify, jumpToSessionMessage,
        scrollToBottom: (smooth = false) => {
            // 历史窗口的物理底部并非会话尾部。先同步切到尾页，再由视图完成贴底。
            if (el.messages?.querySelector?.('.ai-load-newer')) {
                setStickBottom(true);
                deps.outline.renderMessages(false);
                return;
            }
            layout.scrollToBottom(smooth);
        },
        messagesBottomGap: layout.messagesBottomGap,
        positionOverlays: layout.positionOverlays, updateScrollButton: layout.updateScrollButton,
        dispose,
    };
}
