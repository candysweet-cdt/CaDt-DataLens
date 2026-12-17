// 麦克风入口的转写来源选择与发送确认共用模态外壳。
// 对外发送仅接受用户主动确认，取消、切换会话与卸载均不得触发录音。
import {VOICE_TRANSCRIPTION_OPTIONS, type VoiceSource} from '../../core/voice-source.ts';
import {el} from '../../core/dom.ts';
import {iconSvg} from '../../core/icons.ts';
import {createButton, openModal, type ModalInstance} from '../../core/ui/public.ts';

// 两个弹层互斥；Esc / 关闭 / 切换会话一律视作取消，不能触发转写或修改配置。
export function createVoiceDialogs() {
    let active: ModalInstance | null = null;
    let cancel: (() => void) | null = null;

    function show(id: string, title: string, body: HTMLElement, onDismiss: () => void, footer?: HTMLElement[]) {
        cancel = onDismiss;
        active = openModal({
            id, mask: 'auto', cardClass: ['ai-voice-dialog'], restoreFocus: true, onClose: onDismiss,
        }, {title, icon: 'microphone', body, footer});
        const card = active.el.card;
        card.id = id;
        const buttons = Array.from(card.querySelectorAll('button'));
        const first = buttons[0], last = buttons[buttons.length - 1];
        card.addEventListener('keydown', event => {
            if (event.key !== 'Tab' || event.isComposing) return;
            if (document.activeElement !== (event.shiftKey ? first : last)) return;
            event.preventDefault();
            (event.shiftKey ? last : first).focus();
        });
        (footer?.[0] ?? first).focus({preventScroll: true});
    }

    function close() {
        const modal = active;
        active = null;
        cancel = null;
        modal?.close();
    }

    function choose(configure: (source: VoiceSource) => void) {
        if (active) return;
        const list = el('div', 'ai-voice-choices');
        for (const {value, label, icon, hint} of VOICE_TRANSCRIPTION_OPTIONS) {
            const item = createButton({
                label, icon, iconSize: 18, className: 'ai-voice-choice',
                onClick: () => {
                    if (!active?.el.card.contains(item)) return;
                    close();
                    configure(value);
                },
            });
            item.value = value;
            const arrow = el('span', 'ai-voice-next');
            arrow.innerHTML = iconSvg('chevron-right', 14);
            arrow.setAttribute('aria-hidden', 'true');
            item.append(el('span', 'ai-voice-hint', hint), arrow);
            list.append(item);
        }
        show('ai-voice-setup', '选择语音转写方式', list, close);
    }

    function confirmTransfer(origin: string, signal: AbortSignal) {
        if (active || signal.aborted) return Promise.resolve(false);
        return new Promise<boolean>(resolve => {
            const dismiss = () => finish(false);
            function finish(accepted: boolean) {
                if (cancel !== dismiss) return;
                signal.removeEventListener('abort', dismiss);
                close();
                resolve(accepted && !signal.aborted);
            }
            const message = el('div', 'ai-voice-consent', '停录后，整段录音将发送到' + origin
                + '转写，远程服务可能产生费用。下次使用此来源时不再询问。');
            message.id = 'ai-voice-consent-message';
            show('ai-voice-consent', '允许发送录音转写？', message, dismiss, [
                createButton({label: '取消', onClick: dismiss}),
                createButton({label: '同意并录音', variant: 'primary', onClick: e => {
                    if (e.isTrusted) finish(true);
                }}),
            ]);
            message.closest('[role="dialog"]')?.setAttribute('aria-describedby', message.id);
            signal.addEventListener('abort', dismiss, {once: true});
        });
    }

    return {choose, confirmTransfer, get open() { return !!active; }, dispose: () => cancel?.()};
}
