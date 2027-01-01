// ai-pending-asks-view.ts：头部「待处理」胶囊与弹层——当前会话里等回答的非阻塞提问。
//
// 列表真源是当前会话的现行消息（toolMessage.ask.async === true && state === 'pending'），
// 不依赖窗口服务里的内存记录：重启 / 懒加载 / 从别的会话切回来后同样数得准。
// 胶囊只在有待答提问时出现；弹层每行可以「回到问题」（重新打开底部提问卡并跳到那条消息）
// 或「关掉问题」（不再待处理，落为已关闭）。
import {createButton, createIconButton, createMarkerButton} from '../../core/ui/public.ts';
import {iconSvg} from '../../core/icons.ts';
import {askQuoteFirstQuestion} from './ai-ask-quote.ts';

/** 弹层里的一行待处理提问。 */
export type PendingAskItem = {
    /** 现行会话里的 tool 消息对象。 */
    message: any;
    /** 消息在 session.messages 里的下标（跳到对话区用）。 */
    index: number;
    /** 稳定键：toolCallId 优先，次选 ask.key。 */
    key: string;
    /** 首题题干（弹层主文）。 */
    question: string;
    /** 题数（多题时在副标题标出）。 */
    count: number;
};

export type AIPendingAsksViewDeps = {
    /** 头部胶囊容器（#ai-head-chips）；待处理胶囊由本模块经 core/ui 工厂创建并插入。 */
    chipHost: HTMLElement | null;
    /** 当前会话（无会话时为 null）。 */
    currentSession: () => any;
    /** 当前展开的 chips 弹层类别。 */
    popKind: () => string;
    /** 重绘 chips 弹层（经 host 的 renderChipsPop）。 */
    renderPop: (kind: string) => void;
    /** 开关 chips 弹层（经 host 的 toggleChipsPop）。 */
    togglePop: (chip: HTMLElement) => void;
    /** 收起 chips 弹层。 */
    hidePop: () => void;
    /** 回到问题：让这条待答提问回到底部接管区。 */
    openAsk: (message: any, session: any) => void;
    /** 跳到对话区那条提问消息（滚动 + 高亮）。 */
    jumpToAsk: (index: number) => void;
    /** 关掉问题：不再待处理。 */
    dismissAsk: (message: any, session: any) => void;
    /** 待答列表或角标刷新后通知外部视图（如摘要面板），原胶囊显隐不受影响。 */
    onChanged?: () => void;
};

export function createAIPendingAsksView(deps: AIPendingAsksViewDeps) {
    let chip: HTMLButtonElement | null = null;
    let countEl: HTMLElement | null = null;
    const host = deps.chipHost;
    if (host) {
        const button = createMarkerButton({
            className: 'ai-chip ai-chip-pending hidden',
            accessibleName: '待处理的提问（等用户回答的非阻塞提问）',
        });
        button.setAttribute('aria-haspopup', 'true');
        const icon = document.createElement('span');
        icon.className = 'ai-chip-icon';
        icon.innerHTML = iconSvg('info', 12);
        const label = document.createElement('span');
        label.className = 'ai-chip-label';
        label.textContent = '待处理';
        const count = document.createElement('span');
        count.className = 'ai-chip-count hidden';
        button.append(icon, label, count);
        const anchor = host.querySelector('#ai-chip-agents');
        if (anchor) host.insertBefore(button, anchor);
        else host.appendChild(button);
        button.addEventListener('click', () => deps.togglePop(button));
        chip = button;
        countEl = count;
    }

    /** 当前会话里待答的非阻塞提问（按消息出现顺序）。 */
    function list(session = deps.currentSession()): PendingAskItem[] {
        const messages = session && Array.isArray(session.messages) ? session.messages : [];
        const out: PendingAskItem[] = [];
        for (let index = 0; index < messages.length; index++) {
            const message = messages[index];
            const ask = message && message.ask;
            if (!ask || ask.async !== true || ask.state !== 'pending') continue;
            const questions = Array.isArray(ask.questions) ? ask.questions : [];
            out.push({
                message,
                index,
                key: String(message.toolCallId || ask.key || index),
                question: askQuoteFirstQuestion(ask) || 'AI 提问',
                count: questions.length,
            });
        }
        return out;
    }

    /** 胶囊显隐 / 角标 + 弹层开着时原位刷新；列表变空时顺手收起弹层。 */
    function updateChip(): void {
        const items = list();
        if (typeof deps.onChanged === 'function') deps.onChanged();
        if (!chip) return;
        chip.classList.toggle('hidden', !items.length);
        if (countEl) {
            countEl.textContent = String(items.length);
            countEl.classList.toggle('hidden', !items.length);
        }
        if (deps.popKind() === 'pending') {
            if (items.length) deps.renderPop('pending');
            else deps.hidePop();
        }
    }

    /** 弹层内容：当前会话的待处理提问列表；主按钮回到底部提问卡并跳到原消息，行尾按钮关掉问题。 */
    function renderPop(hostEl: HTMLElement, opts?: { showTitle?: boolean; onNavigate?: () => void; session?: any; jumpToAsk?: (index: number) => void }): void {
        const session = opts?.session === undefined ? deps.currentSession() : opts.session;
        const items = list(session);
        if (!opts || opts.showTitle !== false) {
            const title = document.createElement('div');
            title.className = 'ai-chips-pop-title';
            const titleText = document.createElement('span');
            titleText.textContent = '待处理提问';
            title.appendChild(titleText);
            hostEl.appendChild(title);
        }
        if (!items.length) {
            const empty = document.createElement('div');
            empty.className = 'ai-chips-empty';
            empty.textContent = '没有待回答的提问';
            hostEl.appendChild(empty);
            return;
        }
        for (const item of items) {
            const row = document.createElement('div');
            row.className = 'ai-chips-row ai-pending-ask-row';
            // 主按钮：回到问题（复用 core/ui 工厂，禁裸 button）
            const main = createButton({
                label: '回到问题',
                appearance: 'plain',
                className: 'ai-chips-row-main',
                tip: '回到问题',
            });
            main.textContent = '';
            main.dataset.rowKey = 'ask:' + item.key;
            const icon = document.createElement('span');
            icon.className = 'ai-chips-status';
            icon.innerHTML = iconSvg('question', 12);
            main.appendChild(icon);
            const body = document.createElement('span');
            body.className = 'ai-chips-main';
            const name = document.createElement('span');
            name.className = 'ai-chips-name';
            name.textContent = item.question;
            body.appendChild(name);
            if (item.count > 1) {
                const sub = document.createElement('span');
                sub.className = 'ai-chips-sub';
                sub.textContent = '共 ' + item.count + ' 个问题';
                body.appendChild(sub);
            }
            main.appendChild(body);
            const go = document.createElement('span');
            go.className = 'ai-chips-go';
            go.innerHTML = iconSvg('chevron-right', 12);
            main.appendChild(go);
            main.addEventListener('click', () => {
                if (opts && typeof opts.onNavigate === 'function') opts.onNavigate();
                else deps.hidePop();
                deps.openAsk(item.message, session);
                (opts?.jumpToAsk || deps.jumpToAsk)(item.index);
            });
            // 行尾按钮：关掉问题
            const dismiss = createIconButton({
                icon: 'close',
                accessibleName: '关掉问题',
                appearance: 'plain',
                className: 'ai-chips-stop',
                tip: '关掉问题',
                iconSize: 12,
            });
            dismiss.addEventListener('click', (event?: any) => {
                if (event) {
                    event.preventDefault();
                    event.stopPropagation();
                }
                deps.dismissAsk(item.message, session);
            });
            row.append(main, dismiss);
            hostEl.appendChild(row);
        }
    }

    return {list, updateChip, renderPop};
}
