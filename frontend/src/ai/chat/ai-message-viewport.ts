import {createSessionOutlineController} from '../session/session-outline.ts';
import {createSessionRail} from '../session/session-rail.ts';
import {createAIScrollLayout, type AIScrollLayoutDeps} from './ai-scroll-layout.ts';

type Outline = Parameters<typeof createSessionOutlineController>[0];
export type AIMessageViewportDeps = {
    outline: Omit<Outline, 'el' | 'onActiveChange'>;
    layout: AIScrollLayoutDeps;
    railEnabled: () => boolean;
};

// 消息滚动、会话导航与滑轨共享同一挂载周期；不捕获选中会话或其消息数组。
export function createAIMessageViewport(deps: AIMessageViewportDeps) {
    const {el, panel} = deps.layout.nodes();
    const layout = createAIScrollLayout(deps.layout);
    let railMod: ReturnType<typeof createSessionRail> | null = null;
    const outline = createSessionOutlineController({
        ...deps.outline, el,
        onActiveChange: index => railMod?.syncActive(index),
    });
    if (panel) railMod = createSessionRail({panel, onJump: index => outline.jumpTo(index)});
    layout.syncMessagesUnderflow();

    function refreshSessionRail() {
        if (!railMod) return;
        railMod.render(outline.snapshot());
        railMod.syncVisibility(deps.railEnabled(), panel ? panel.clientWidth : 0);
    }

    function dispose() {
        outline.dispose();
        layout.dispose();
        railMod?.dispose();
        railMod = null;
    }

    return {
        refreshSessionRail, scheduleOutlineSync: outline.scheduleSync,
        notifyStructure: outline.notify, jumpToSessionMessage: outline.jumpTo,
        scrollToBottom: layout.scrollToBottom, messagesBottomGap: layout.messagesBottomGap,
        positionOverlays: layout.positionOverlays, updateScrollButton: layout.updateScrollButton,
        lastTop: layout.lastTop, setLastTop: layout.setLastTop, dispose,
    };
}
