// AI 输入框的录音键位。按住组合短暂延时，给既有 Ctrl+Alt+字母 快捷键让路。
const holdDelayMs = 250;

export function isVoiceShortcut(event: KeyboardEvent) {
    return !event.isComposing && event.keyCode !== 229 && event.code === 'Space'
        && event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey;
}

export function voiceHoldAction(event: KeyboardEvent) {
    const modifier = event.key === 'Control' || event.key === 'Alt';
    if (event.type === 'keyup') {
        return modifier && (!event.ctrlKey || !event.altKey) ? 'release' : '';
    }
    if (!modifier || event.isComposing || event.keyCode === 229
        || event.shiftKey || event.metaKey || event.getModifierState?.('AltGraph')) return 'cancel';
    return !event.repeat && event.ctrlKey && event.altKey ? 'start' : '';
}

export function bindVoiceHold({canStart, start, stop}: {
    canStart: () => boolean; start: () => void; stop: (cancelled: boolean) => void;
}, signal: AbortSignal) {
    let timer = 0;
    const on = {signal, capture: true};
    function clearHold() {
        clearTimeout(timer);
        timer = 0;
    }
    const cancel = () => { clearHold(); stop(true); };
    const release = () => { clearHold(); stop(false); };
    function onKey(event: KeyboardEvent) {
        if (!event.isTrusted) return;
        if (event.type === 'keydown' && event.key === 'Escape') { clearHold(); return; }
        switch (voiceHoldAction(event)) {
            case 'start':
                if (!timer && canStart()) {
                    // 给现有 Ctrl+Alt+字母 快捷键留出触发时间。
                    timer = setTimeout(() => {
                        timer = 0;
                        if (canStart()) start();
                    }, holdDelayMs);
                }
                break;
            case 'release': release(); break;
            case 'cancel': cancel(); break;
        }
    }
    window.addEventListener('keydown', onKey, on);
    window.addEventListener('keyup', onKey, on);
    window.addEventListener('blur', cancel, {signal});
    document.addEventListener('visibilitychange', () => { if (document.hidden) cancel(); }, {signal});
    signal.addEventListener('abort', clearHold, {once: true});
}

export function bindVoiceToggle(input: HTMLTextAreaElement, button: HTMLButtonElement,
    {allowed, toggle, cancel}: {allowed: () => boolean; toggle: () => void; cancel: () => boolean}, signal: AbortSignal) {
    const on = {signal, capture: true};
    button.addEventListener('mousedown', event => {
        if (document.activeElement === input) event.preventDefault();
    }, {signal});
    input.addEventListener('keydown', event => {
        if (!event.isTrusted || !isVoiceShortcut(event) || !allowed()) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        if (!event.repeat) toggle();
    }, on);
    const cancelOnEscape = (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.isComposing || !cancel()) return;
        event.preventDefault();
        event.stopImmediatePropagation();
    };
    input.addEventListener('keydown', cancelOnEscape, on);
    button.addEventListener('keydown', cancelOnEscape, on);
}

