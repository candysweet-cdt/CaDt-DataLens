// ai-stop-options.ts：停止按钮的「仅停止主会话」悬浮选项（popover + 实体按钮）。
// 主会话有在飞回合且存在后台子代理时才显示（没有可选项就不弹层）。
// 点按钮只停主会话、保留后台子代理（stopGeneration 传 keepBackground:true）。
// 弹层注册进 overlay-stack（Esc / 外点统一收口），定位走 placePopover；状态经 deps getter 注入。
import {overlayStack} from '../../core/ui/overlay-stack.ts';
import {placePopover} from '../../core/ui/popover-position.ts';
import {createButton} from '../../core/ui/public.ts';
import {iconSvg} from '../../core/icons.ts';

const CLOSE_DELAY_MS = 150;
// 悬停延时：发送/停止按钮在同一位置互换显隐，点发送后鼠标原地停在新出现的停止按钮上，
// 浏览器会立刻补一个 mouseenter；不延时的话弹层会在用户还没想悬停时自己冒出来。
const OPEN_DELAY_MS = 180;

export function createStopOptions(deps: { stopBtn: HTMLElement; stopGeneration: (target: any, byUser: boolean, options?: { keepBackground?: boolean; }) => void; runningBackgroundCountOf: (sessionId: string) => number; currentSessionId: () => string; hasLiveStream: () => boolean; }) {
    const stopBtn = deps.stopBtn;
    const stopGeneration = deps.stopGeneration;
    const runningBackgroundCountOf = deps.runningBackgroundCountOf;
    const currentSessionId = deps.currentSessionId;
    const hasLiveStream = deps.hasLiveStream;

    const popover = document.createElement('div');
    popover.className = 'ai-stop-options hidden';
    popover.setAttribute('role', 'dialog');
    const head = document.createElement('div');
    head.className = 'ai-stop-options-head';
    const icon = document.createElement('span');
    icon.className = 'ai-stop-options-icon';
    icon.innerHTML = iconSvg('agents', 14);
    const textWrap = document.createElement('div');
    textWrap.className = 'ai-stop-options-text';
    const title = document.createElement('div');
    title.className = 'ai-stop-options-title';
    const desc = document.createElement('div');
    desc.className = 'ai-stop-options-desc';
    desc.textContent = '默认停止会一并结束它们';
    textWrap.append(title, desc);
    head.append(icon, textWrap);
    // 经公共按钮工厂创建（appearance: 'plain' 不挂 dlg-btn 样式），保留 .ai-stop-options-btn 菜单行外观。
    const btn = createButton({label: '仅停止主会话', appearance: 'plain', className: 'ai-stop-options-btn'});
    btn.replaceChildren();
    const btnIcon = document.createElement('span');
    btnIcon.className = 'ai-stop-options-btn-icon';
    btnIcon.innerHTML = iconSvg('stop', 12);
    const btnLabel = document.createElement('span');
    btnLabel.className = 'ai-stop-options-btn-label';
    btnLabel.textContent = '仅停止主会话';
    const btnHint = document.createElement('span');
    btnHint.className = 'ai-stop-options-btn-hint';
    btnHint.textContent = '保留后台';
    btn.append(btnIcon, btnLabel, btnHint);
    popover.append(head, btn);
    document.body.appendChild(popover);

    let handle: { dispose: Function } | null = null;
    let closeTimer = 0;
    let openTimer = 0;
    let savedTip: string | null = null;

    function cancelOpen() {
        if (openTimer) {
            clearTimeout(openTimer);
            openTimer = 0;
        }
    }

    function cancelClose() {
        if (closeTimer) {
            clearTimeout(closeTimer);
            closeTimer = 0;
        }
    }

    function closeNow() {
        cancelOpen();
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

    function scheduleOpen() {
        cancelOpen();
        openTimer = setTimeout(() => {
            openTimer = 0;
            tryOpen();
        }, OPEN_DELAY_MS);
    }

    function tryOpen() {
        if (handle) return;
        const count = runningBackgroundCountOf(currentSessionId());
        if (!hasLiveStream() || count <= 0) return;
        cancelClose();
        if (savedTip === null && stopBtn.hasAttribute('data-tip')) {
            savedTip = stopBtn.getAttribute('data-tip');
            stopBtn.removeAttribute('data-tip');
        }
        title.textContent = count + ' 个后台子代理运行中';
        popover.classList.remove('hidden');
        placePopover(popover, stopBtn, {gap: 8, align: 'center'});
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
        cancelOpen();
        if (to && (to === popover || popover.contains(to))) return;
        scheduleClose();
    }
    function onPopLeave(e: any) {
        const to = e.relatedTarget;
        if (to && (to === stopBtn || stopBtn.contains(to))) return;
        scheduleClose();
    }

    stopBtn.addEventListener('mouseenter', scheduleOpen);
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
        stopBtn.removeEventListener('mouseenter', scheduleOpen);
        stopBtn.removeEventListener('mouseleave', onStopLeave);
        popover.removeEventListener('mouseenter', cancelClose);
        popover.removeEventListener('mouseleave', onPopLeave);
        btn.removeEventListener('click', onMainOnly);
        popover.remove();
    }
    return {close: closeNow, dispose};
}
