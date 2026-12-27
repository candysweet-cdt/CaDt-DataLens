// ai-stop-options.js：停止按钮的「仅停止主会话」悬浮选项（popover + 实体按钮）。
// 有在飞回合时显示停止选项。无运行中后台子代理时允许停止后压缩。
// 点按钮只停主会话、保留后台子代理（stopGeneration 传 keepBackground:true）。
// 弹层注册进 overlay-stack（Esc / 外点统一收口），定位走 placePopover；状态经 deps getter 注入。
import {Button} from '../../core/ui/public.ts';
import {overlayStack} from '../../core/ui/overlay-stack.ts';
import {placePopover} from '../../core/ui/popover-position.ts';

const CLOSE_DELAY_MS = 150;

export function createStopOptions(deps: { stopBtn: HTMLElement; stopGeneration: (target: any, byUser: boolean, options?: { keepBackground?: boolean; compactAfterStop?: boolean; }) => void; runningBackgroundCountOf: (sessionId: string) => number; currentSessionId: () => string; hasLiveStream: () => boolean; }) {
    const stopBtn = deps.stopBtn;
    const stopGeneration = deps.stopGeneration;
    const runningBackgroundCountOf = deps.runningBackgroundCountOf;
    const currentSessionId = deps.currentSessionId;
    const hasLiveStream = deps.hasLiveStream;

    const popover = document.createElement('div');
    popover.className = 'ai-stop-options hidden';
    popover.setAttribute('role', 'dialog');
    const desc = document.createElement('div');
    desc.className = 'ai-stop-options-desc';
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'ai-stop-options-btn';
    btn.textContent = '仅停止主会话';
    let targetId = '';
    const compact = Button({label: '停止并压缩，不续跑', className: 'ai-stop-options-btn', onClick: () => {
        if (targetId === currentSessionId() && hasLiveStream())
            stopGeneration(undefined, true, {compactAfterStop: true});
        closeNow();
    }});
    popover.append(desc, btn, compact);
    document.body.appendChild(popover);

    let handle: { dispose: Function } | null = null;
    let closeTimer = 0;
    let savedTip: string | null = null;

    function cancelClose() {
        if (closeTimer) {
            clearTimeout(closeTimer);
            closeTimer = 0;
        }
    }

    function closeNow() {
        cancelClose();
        if (!popover.classList.contains('hidden')) {
            popover.classList.add('hidden');
            // popover 自带完整说明：打开期间摘掉原生 tooltip，关闭后恢复（避免双气泡）
            if (savedTip !== null) {
                stopBtn.setAttribute('data-tip', savedTip);
                savedTip = null;
            }
        }
        const h = handle;
        handle = null;
        if (h) h.dispose();
    }

    function scheduleClose() {
        cancelClose();
        closeTimer = setTimeout(closeNow, CLOSE_DELAY_MS);
    }

    function tryOpen() {
        if (handle) return;
        const count = runningBackgroundCountOf(currentSessionId());
        if (!hasLiveStream()) return;
        targetId = currentSessionId();
        btn.hidden = !count;
        compact.hidden = count > 0;
        cancelClose();
        if (savedTip === null && stopBtn.hasAttribute('data-tip')) {
            savedTip = stopBtn.getAttribute('data-tip');
            stopBtn.removeAttribute('data-tip');
        }
        desc.textContent = !count ? '停止后等待安全收尾，压缩会消耗模型额度。' : '主会话与 ' + count + ' 个后台子代理都在运行。默认停止会一并停掉它们。';
        popover.classList.remove('hidden');
        placePopover(popover, stopBtn);
        handle = overlayStack.open({
            id: 'ai-stop-options',
            kind: 'popover',
            el: popover,
            closeOnOutsideClick: true,
            anchors: [stopBtn],
            onClose: () => { closeNow(); return true; },
        });
    }

    // 鼠标从按钮移到 popover（或反向）不算离开：允许点中按钮
    function onStopLeave(e: any) {
        const to = e.relatedTarget;
        if (to && (to === popover || popover.contains(to))) return;
        scheduleClose();
    }
    function onPopLeave(e: any) {
        const to = e.relatedTarget;
        if (to && (to === stopBtn || stopBtn.contains(to))) return;
        scheduleClose();
    }

    stopBtn.addEventListener('mouseenter', tryOpen);
    stopBtn.addEventListener('mouseleave', onStopLeave);
    popover.addEventListener('mouseenter', cancelClose);
    popover.addEventListener('mouseleave', onPopLeave);
    function onMainOnly() {
        stopGeneration(undefined, true, {keepBackground: true});
        closeNow();
    }
    btn.addEventListener('click', onMainOnly);

    function dispose() {
        closeNow();
        stopBtn.removeEventListener('mouseenter', tryOpen);
        stopBtn.removeEventListener('mouseleave', onStopLeave);
        popover.removeEventListener('mouseenter', cancelClose);
        popover.removeEventListener('mouseleave', onPopLeave);
        btn.removeEventListener('click', onMainOnly);
        popover.remove();
    }
    return {close: closeNow, dispose};
}
