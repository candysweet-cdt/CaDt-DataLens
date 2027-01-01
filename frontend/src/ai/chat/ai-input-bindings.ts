// 输入栏的事件只在 bindPanelInteractions 后生效。调用两次 mount 不会产生第二组发送/停止事件。
import {iconSvg} from '../../core/icons.ts';
import {createButton} from '../../core/ui/public.ts';
import type {AIComposerDeps, createAIComposer} from './ai-composer.ts';
import {closePredictionMenu} from './ai-prediction-menu.ts';
import {createStopOptions} from './ai-stop-options.ts';

type StopActions = Omit<Parameters<typeof createStopOptions>[0], 'stopBtn'>;
export type AIInputBindingsDeps = {
    el: AIComposerDeps['el'];
    composer: Pick<ReturnType<typeof createAIComposer>,
        'resizeInput' | 'handleComposerKey' | 'handleComposerKeyUp' | 'handleInputPaste' | 'submitFromComposer'
        | 'resetHistoryNavigation'> & Partial<Pick<ReturnType<typeof createAIComposer>, 'adoptSuggestion' | 'reviewSuggestion'>>;
    stop: StopActions;
    layout: {
        positionOverlays: () => void;
        scrollToBottom: (smooth: boolean) => void;
        following?:()=>boolean;
        updateSendState: () => void;
        updateSlash: () => void;
        hideSlash: () => void;
        toggleMailbox: () => void;
    };
    invalidateSuggestion: (reason: 'input' | 'composing') => void;
};

// 同一组按钮绑定支持主输入和编辑区。调用方提供已绑定目标的停止动作。
export function bindTurnButtons(el: {send?:HTMLElement|null;stop?:HTMLElement|null}, send:(e:MouseEvent)=>void, stop:()=>void) {
    el.send?.addEventListener('click', send);
    el.stop?.addEventListener('click', stop);
    return () => {
        el.send?.removeEventListener('click', send);
        el.stop?.removeEventListener('click', stop);
    };
}

export function createAIInputBindings(deps: AIInputBindingsDeps) {
    const {el, composer, layout, stop} = deps;
    let inputComposing = false;
    let releaseButtons: (()=>void) | undefined;
    let stopOptions: ReturnType<typeof createStopOptions> | undefined;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    function later(fn: () => void, ms: number) {
        const timer = setTimeout(() => { timers.delete(timer); fn(); }, ms);
        timers.add(timer);
    }
    function onInput(event: Event) {
        // 用户手动打字 / 粘贴（非程序回填）退出历史浏览态，保留当前已输入文本。
        composer.resetHistoryNavigation();
        // 先登记重排，保持与原先分开的两个 input 监听器相同的时序。
        later(() => {
            layout.positionOverlays();
            if (layout.following?.() !== false) layout.scrollToBottom(false);
        }, 0);
        composer.resizeInput();
        layout.updateSendState();
        if ((event as CustomEvent)?.detail !== 'expand') layout.updateSlash();
        deps.invalidateSuggestion('input');
    }
    function onCompositionStart() {
        inputComposing = true;
        deps.invalidateSuggestion('composing');
    }
    function onCompositionEnd() { inputComposing = false; }
    function onBlur() {
        later(() => { if (document.activeElement !== el.input) layout.hideSlash(); }, 150);
    }
    const suggestionKey=el.suggestion?.ownerDocument ? createButton({appearance:'plain',className:'ai-suggestion-key',label:'Tab'}) : null;
    suggestionKey?.setAttribute('aria-label','采纳下一句建议，右键评价');
    suggestionKey?.setAttribute('aria-haspopup','menu');
    function review(e:MouseEvent) {
        e.preventDefault(); e.stopPropagation();
        closePredictionMenu();
        if (suggestionKey && !inputComposing && !el.suggestion?.classList.contains('hidden')) {
            composer.reviewSuggestion?.(suggestionKey);
        }
    }
    function keepCaret(e:Event) {e.preventDefault();}
    function adopt(e:Event) {
        e.preventDefault();e.stopPropagation();
        if(!inputComposing && !el.suggestion?.classList.contains('hidden')) composer.adoptSuggestion?.();
    }
    function send(e: MouseEvent) { composer.submitFromComposer(e); }
    function stopAll() { stop.stopGeneration(undefined, true); }
    const {handleComposerKey, handleComposerKeyUp, handleInputPaste} = composer;

    function mount() {
        if (releaseButtons) return;
        if (el.input) {
            el.input.addEventListener('input', onInput);
            el.input.addEventListener('compositionstart', onCompositionStart);
            el.input.addEventListener('compositionend', onCompositionEnd);
            el.input.addEventListener('keydown', handleComposerKey);
            el.input.addEventListener('keyup', handleComposerKeyUp);
            el.input.addEventListener('paste', handleInputPaste);
            el.input.addEventListener('blur', onBlur);
        }
        if(suggestionKey) {
            el.suggestion.querySelector('.ai-suggestion-key')?.remove();
            el.suggestion.append(suggestionKey);
        }
        suggestionKey?.addEventListener('mousedown',keepCaret);
        suggestionKey?.addEventListener('click',adopt);
        suggestionKey?.addEventListener('contextmenu',review);
        releaseButtons = bindTurnButtons(el,send,stopAll);
        if (el.stop) {
            stopOptions = createStopOptions({stopBtn: el.stop, ...stop});
        }
        if (el.chipQueue) {
            const iconEl = el.chipQueue.querySelector('.ai-chip-icon');
            if (iconEl) iconEl.innerHTML = iconSvg('list', 14);
            el.chipQueue.addEventListener('click', layout.toggleMailbox);
        }
    }
    function dispose() {
        if (!releaseButtons) return;
        inputComposing = false;
        for (const timer of timers) clearTimeout(timer);
        timers.clear();
        stopOptions?.dispose();
        stopOptions = undefined;
        if (el.input) {
            el.input.removeEventListener('input', onInput);
            el.input.removeEventListener('compositionstart', onCompositionStart);
            el.input.removeEventListener('compositionend', onCompositionEnd);
            el.input.removeEventListener('keydown', handleComposerKey);
            el.input.removeEventListener('keyup', handleComposerKeyUp);
            el.input.removeEventListener('paste', handleInputPaste);
            el.input.removeEventListener('blur', onBlur);
        }
        closePredictionMenu();
        suggestionKey?.removeEventListener('mousedown',keepCaret);
        suggestionKey?.removeEventListener('click',adopt);
        suggestionKey?.removeEventListener('contextmenu',review);
        suggestionKey?.remove();
        releaseButtons?.();
        releaseButtons = undefined;
        el.chipQueue?.removeEventListener('click', layout.toggleMailbox);
    }
    return {mount, dispose, composing: () => inputComposing};
}
