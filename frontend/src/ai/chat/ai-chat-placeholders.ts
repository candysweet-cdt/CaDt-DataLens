// 对话区的两种「占位块」：空态与拒载卡片（B47）。
//
// 两者都是纯 DOM 构造：给定状态返回一棵子树，不读写宿主状态、不发起请求。原先它们
// 直接写在 ai-panel.js 闭包里，只能靠源码切片断言「有没有那个按钮」；搬出来后可以
// 用假 DOM 跑「哪种状态下给哪个出口」：
//   · 没配模型 → 「打开 AI 设置」；
//   · 正常空态 → 看板娘 + 助手名；
//   · 自动整理失败 → 「重试整理」；
//   · 整理完成但 live 段仍超限 → 「临时加载」。
//
// 文案与优先级是产品语义，原样保留；节点创建走 dom 端口，宿主不在这里被引用。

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
            title.textContent = '开始新的对话';
            const text = deps.dom.create('span');
            // 空态副标题带助手名：克制、不随回复风格加梗（默认名时即「甜澄在这儿 · 输入问题开始对话」）
            text.textContent = deps.ui.assistantName() + '在这儿 · 输入问题开始对话';
            box.append(mascot, title, text);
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
