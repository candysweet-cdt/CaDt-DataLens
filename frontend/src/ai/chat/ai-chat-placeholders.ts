// 对话区的两种「占位块」：空态与拒载卡片（B47）。
//
// 两者都是纯 DOM 构造：给定状态返回一棵子树，不读写宿主状态、不发起请求。原先它们直接写在 ai-panel.js 闭包里，
// 只能靠源码切片断言「有没有那个按钮」；搬出来后可以用假 DOM 跑「哪种状态下给哪个出口」：
// 没配模型 → 「打开 AI 设置」；正常空态 → 看板娘 + 助手名；自动整理失败 → 「重试整理」；整理完成但 live 段仍超限 → 「临时加载」。
//
// 文案与优先级是产品语义，原样保留；节点创建走 dom 端口，宿主不在这里被引用。

import {LAYOUT_MOTION_OPTIONS} from './ai-layout-motion.ts';
import type {SessionLike} from '../core/ai-contract-types.ts';

export type AIChatPlaceholdersDeps = {
    dom: {
        /** 节点构造（真实现是 document.createElement；按标签取具体元素类型，img/button 才有 src/type）。 */
        create: <K extends keyof HTMLElementTagNameMap>(tag: K) => HTMLElementTagNameMap[K];
    };
    ui: {
        /** 「打开 AI 设置」的跳转（空态按钮）。 */
        openSettings: (pane: string) => void;
        /** 空态副标题里的助手名（克制、不随回复风格加梗）。 */
        assistantName: () => string;
    };
    recovery: {
        /** 超限会话的自动整理重试。 */
        retryTidy: (session: SessionLike) => void;
        /** 整份载入（明知超限，用户主动选择）。 */
        forceLoad: (session: SessionLike) => void;
    };
};

export type AIChatPlaceholders = {
    emptyState: (kind?: string) => any;
    loadFailureCard: (session: any) => any;
};

export function createAIChatPlaceholders(deps: AIChatPlaceholdersDeps): AIChatPlaceholders {
    // 同一窗口在同一时段内重绘时保持问候语稳定。
    const seeds = [Math.floor(Math.random() * 3), Math.floor(Math.random() * 3)];
    function greeting(chat: boolean) {
        const hour = new Date().getHours();
        const segment = hour < 5 ? 0 : hour < 12 ? 1 : hour < 18 ? 2 : 3;
        const period = ['今夜', '今天上午', '今天下午', '今晚'][segment];
        const choice = (seeds[chat ? 1 : 0] + segment) % 3;
        return chat
            ? ['今天想聊些什么？', '最近有什么新发现？', period + '想聊点什么？'][choice]
            : ['今天想构建什么？', '今天想先完成哪件事？', period + '想做点什么？'][choice];
    }

    function emptyState(kind?: string): any {
        const box = deps.dom.create('div');
        box.className = 'ai-empty';
        if (kind === 'no-profile') {
            const title = deps.dom.create('strong');
            title.textContent = '尚未配置 AI';
            const text = deps.dom.create('span');
            text.textContent = '未配置模型';
            const button = deps.dom.create('button');
            button.type = 'button';
            button.className = 'dlg-btn primary';
            button.textContent = '打开 AI 设置';
            button.addEventListener('click', () => deps.ui.openSettings('models'));
            box.append(title, text, button);
        } else {
            // 看板娘默认形象（costume-midautumn，512px WebP 仅 20KB）。data-default-src
            // 记录内置默认图，mascot-wardrobe 插件据此做点击换装与恢复。
            const mascot = deps.dom.create('img');
            mascot.className = 'ai-empty-mascot';
            mascot.src = '/brand/mascot-empty.webp';
            mascot.alt = '';
            mascot.draggable = false;
            mascot.dataset.defaultSrc = mascot.src;
            const title = deps.dom.create('strong');
            const side = kind === 'side';
            const chat = kind === 'chat';
            title.textContent = side ? '侧边聊天' : greeting(chat);
            box.append(mascot, title);
            if (chat) return box;
            const text = deps.dom.create('span');
            text.textContent = side ? '随时展开新的讨论，不打断主会话的工作'
                : deps.ui.assistantName() + '已准备就绪，与你一起完成下一项工作。';
            box.appendChild(text);
        }
        return box;
    }

    // 拒载卡片（方案 §5.4）：「重试整理」与「临时加载」两个自救出口。
    function loadFailureCard(session: any): any {
        const box = deps.dom.create('div');
        box.className = 'ai-empty';
        const title = deps.dom.create('strong');
        const detail = deps.dom.create('div');
        detail.className = 'ai-note';
        const buttons = deps.dom.create('div');
        buttons.style.marginTop = '10px';
        buttons.style.display = 'flex';
        buttons.style.gap = '8px';
        buttons.style.justifyContent = 'center';
        const addBtn = (label: string, handler: () => void, primary?: boolean) => {
            const btn = deps.dom.create('button');
            btn.type = 'button';
            btn.className = 'dlg-btn' + (primary ? ' primary' : '');
            btn.textContent = label;
            btn.addEventListener('click', handler);
            buttons.appendChild(btn);
        };
        if (session._tidyFailed) {
            title.textContent = '会话正文超限，自动整理未完成';
            detail.textContent = String(session._loadError || '');
            addBtn('重试整理', () => deps.recovery.retryTidy(session), true);
        } else if (session._liveDominant) {
            title.textContent = '会话当前消息（live 段）本身超过加载上限';
            detail.textContent = '自动整理已完成，但未压缩的当前消息仍然过大（通常意味着上下文压缩长期被关闭）。' +
                '可以临时整份载入（体积越大越慢），载入后执行 /compact 即可回归常态。';
            addBtn('临时加载', () => deps.recovery.forceLoad(session), true);
        }
        box.append(title, detail, buttons);
        return box;
    }

    return {emptyState, loadFailureCard};
}

function chatGreetingSlot(host: HTMLElement) {
    return host.parentElement?.querySelector<HTMLElement>(':scope > .ai-bottom-stack > .ai-chat-greeting, :scope > .ai-chat-greeting');
}

// 问候语跟随输入框一起居中，消息区只留一个随首条消息移除的标记。
export function mountChatGreeting(host: HTMLElement, welcome: HTMLElement) {
    const slot = chatGreetingSlot(host);
    if (!slot) {
        host.appendChild(welcome);
        return;
    }
    slot.replaceChildren(welcome);
    const marker = document.createElement('div');
    marker.className = 'ai-empty ai-chat-empty';
    host.appendChild(marker);
}

// 首次发送时先记录居中位置。等本轮同步渲染完成再量底部位置，动画只改变视觉位移。
export function leaveChatGreeting(host: HTMLElement) {
    const root = host.parentElement;
    const slot = chatGreetingSlot(host);
    const composer = slot?.parentElement?.querySelector<HTMLElement>(':scope > .ai-composer');
    const welcome = slot?.firstElementChild as HTMLElement | null;
    if (!root || !slot?.offsetHeight || !welcome || !composer?.animate ||
        window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const start = composer.getBoundingClientRect().top;
    const rect = welcome.getBoundingClientRect();
    const bounds = root.getBoundingClientRect();
    const {duration, easing} = LAYOUT_MOTION_OPTIONS;
    Object.assign(welcome.style, {
        position: 'absolute', top: rect.top - bounds.top + 'px', left: rect.left - bounds.left + 'px',
        width: rect.width + 'px', boxSizing: 'border-box', paddingBlock: '0', margin: '0', pointerEvents: 'none',
    });
    root.appendChild(welcome);
    const fade = welcome.animate([{opacity: 1}, {opacity: 0}], {duration, easing});
    fade.onfinish = fade.oncancel = () => welcome.remove();
    queueMicrotask(() => {
        if (!composer.isConnected || slot.offsetHeight) return;
        // 相对会话容器计量，外层滚动不应计入输入框的位移。
        const delta = (start - bounds.top) - (composer.getBoundingClientRect().top - root.getBoundingClientRect().top);
        if (delta >= -1) return;
        const frames = [{translate: '0 ' + delta + 'px'}, {translate: '0 0'}];
        const options = {duration: duration * 1.6, easing};
        composer.animate(frames, options);
        slot.parentElement?.querySelector(':scope > .ai-stats-wrap')?.animate(frames, options);
    });
}
