// ai-message-actions.ts：消息区操作按钮（渲染 + 点击分发）。
//
// 2026-12-03 架构评估提交 8（原 ai-panel.js 的 appendActions 92 行 + handleMessageClick 83 行）。
// 两者必须成对存在：`appendActions` 决定每个 `.ai-msg` 上挂哪些 `data-ai-act` 按钮，
// `handleClick` 就是这些按钮（外加审批卡 / 环境变量卡 / 用量徽标 / 正文外链）的唯一事件出口。
// 分开搬会让「画按钮」与「认按钮」漂移——按钮改名而点击分支没跟，表现为点了没反应。
//
// 三个容易踩的点，逐字保留原语义：
//   ① 归档消息（`data-ai-archived`）与系统注记（`systemNote`）没有可信的 messages 索引，
//      一个动作都不给——任何操作都会指错条目；
//   ② 只有「这条消息所属会话」在生成时才收起改写类操作（别的会话在跑不影响这里）；
//   ③ 正文里的 http(s) 链接必须 preventDefault 后交 openLink（markdown 渲染给了
//      target="_blank"，不拦就会弹一个裸 WebView2 窗口）。
import {iconSvg} from '../../core/icons.ts';

type SessionLike = any;
type MessageLike = any;

export type AIMessageActionsDeps = {
    currentSession: () => SessionLike | null;
    /** 设置（aiMsgActions 颗粒度 / aiShowUsage）：**函数**读，配置对象会被整体替换。 */
    settings: () => {aiMsgActions?: string; aiShowUsage?: boolean};
    /** 会话当前在跑的流（只判真值：有流 = 忙）。 */
    streamOf: (sessionId: string) => unknown;
    lastAssistantIndex: (session: SessionLike) => number;
    lastUserIndex: (session: SessionLike) => number;
    canInlineEdit: (message: MessageLike, session: SessionLike | null) => boolean;
    isSessionBusy: (sessionId: string) => boolean;
    turnUsageTotal: (message: MessageLike) => number;
    /** 回合用量胶囊节点（直接 append 进操作行）。 */
    turnUsageChip: (message: MessageLike, icons: Record<string, string>) => Node;
    turnClockLabel: (message: MessageLike, session: SessionLike | null, index: number) => string;
    stepMode: (setting: string | undefined, isLast: boolean) => 'none' | 'basic' | 'full';
    sessionSend: {openDeliver: (message: MessageLike, session: SessionLike) => void};
    usage: {matchesAnchor: (el: unknown) => boolean; closePop: () => void; showPop: (el: unknown, message: MessageLike) => void};
    /** 正文外链出口（内置浏览器标签页；未注入时宿主降级到系统浏览器）。 */
    openLink: (href: string) => void;
    /** 审批卡 / 环境变量卡的裁定出口。 */
    decideApproval: (message: MessageLike, approved: boolean, remember: string) => void;
    decideEnvCreation: (message: MessageLike, create: boolean, value: string) => void;
    /** 八个消息动作的出口；`rewind` 仍留在宿主（涉及写权与磁盘截断，单独一批）。 */
    actions: {
        copy: (message: MessageLike) => void;
        edit: (wrap: unknown, session: SessionLike, index: number) => void;
        regenerate: (sessionOverride: SessionLike | null) => void;
        retry: (sessionOverride: SessionLike | null) => void;
        rewind: (session: SessionLike, index: number) => void;
        branch: (session: SessionLike, index: number) => void;
        openSideChat: (opts: {session: SessionLike; quote: string}) => void;
        bringBack: (session: SessionLike, content: string) => void;
        deliver: (session: SessionLike, message: MessageLike, button: unknown) => void;
    };
};

export type AIMessageActions = {
    appendActions: (wrap: any, message: MessageLike, index: number, session: SessionLike | null, target?: any) => void;
    handleClick: (e: any, sessionOverride?: SessionLike | null) => void;
};

export function createAIMessageActions(deps: AIMessageActionsDeps): AIMessageActions {
    function appendActions(wrap: any, message: MessageLike, index: number, session: SessionLike | null, target?: any): void {
        // 归档消息只读：没有可信的 messages 索引，任何操作都会指错条目。
        if (wrap && wrap.dataset.aiArchived === '1') return;
        // 系统注记（工具轮次提醒 / 模型切换记录）不是用户输入：不给复制、编辑重发。
        if (message && message.systemNote) return;
        const sessionNow = session || deps.currentSession();
        const lastAssistant = sessionNow ? deps.lastAssistantIndex(sessionNow) : -1;
        const settings = deps.settings();
        // 回复操作按钮颗粒度（设置 → AI 助手 → 回复操作按钮）：'last-only' 时中间步骤
        // 整行不出现——早退放在元素创建之前；中间步骤 'basic' 档在按钮分支里收敛。
        if (message && message.role !== 'user' &&
            deps.stepMode(settings.aiMsgActions, index === lastAssistant) === 'none') return;
        const host = target || wrap;
        let actions = host.querySelector(':scope > .ai-msg-actions');
        if (!actions) {
            actions = document.createElement('div');
            actions.className = 'ai-msg-actions';
            host.appendChild(actions);
        }
        actions.innerHTML = '';
        // 只有「这条消息所属会话」在生成时才收起改写类操作：其他会话在跑不影响这里。
        const sessionBusy = !!(sessionNow && deps.streamOf(sessionNow.id));
        // 归档会话只读：收起所有会改写当前会话的动作（编辑 / 重试 / 重新生成 / 回退 / 分支），
        // 只留复制、投递、支线引用等只读动作；横幅已就地给出「取消归档」出口。
        const archived = !!(sessionNow && sessionNow.archivedAt);
        // 消息动作图标统一走注册表（影子工厂已拆）：edit 与 rename 同为「笔」造型共用一键
        const icons: Record<string, string> = {
            copy: iconSvg('copy'),
            edit: iconSvg('rename'),
            regenerate: iconSvg('refresh'),
            retry: iconSvg('refresh'),
            rewind: iconSvg('rewind'),
            branch: iconSvg('git'),
            database: iconSvg('database'),
            sidechat: iconSvg('sidechat'),
            bringback: iconSvg('bringback'),
            deliver: iconSvg('deliver'),
        };
        const add = (act: string, label: string, disabled?: boolean) => {
            const button = document.createElement('button');
            button.type = 'button';
            button.className = 'ai-msg-action';
            button.dataset.aiAct = act;
            button.setAttribute('aria-label', label);
            // 纯图标按钮：tooltip 运行时只认 data-tip，aria-label 不会弹气泡。
            // 沿用 label 作文案——它本就是每个动作的准确说明（与无障碍名同源）。
            button.dataset.tip = label;
            button.innerHTML = icons[act] || label;
            button.disabled = !!disabled;
            actions.appendChild(button);
        };
        if (message.role === 'user') {
            add('copy', '复制');
            // 原地编辑：任意一条「用户亲手键入」的消息都能改（注入类消息截断重发会砍掉
            // 注入语义，按黑名单排除）；生成中 / 归档会话不给入口。
            if (!sessionBusy && deps.canInlineEdit(message, sessionNow)) add('edit', '编辑');
        } else {
            // 中间步骤按颗粒度收敛：'basic' 只留复制 + 回退（回合收尾信息也只属于最后一条）
            const stepMode = deps.stepMode(settings.aiMsgActions, index === lastAssistant);
            const isLast = index === lastAssistant;
            add('copy', '复制');
            if (message.status === 'error') {
                if (!sessionBusy && !archived && (isLast || stepMode === 'full')) add('retry', '重试');
            } else if (isLast && !sessionBusy && !archived) {
                add('regenerate', '重新生成');
            }
            if (!sessionBusy && !archived && !deps.isSessionBusy(sessionNow.id) && index < sessionNow.messages.length - 1) {
                add('rewind', '回退到此轮（丢弃之后的消息）');
            }
            // 回合收尾信息：分支 / 本轮用量 / 耗时。生成中与失败轮不显示（还没得看、也没意义）
            const finished = message.status !== 'streaming' && message.status !== 'error';
            if (finished && (isLast || stepMode === 'full')) {
                if (!sessionBusy && !archived) add('branch', '在新对话中分支');
                // 支线对话（旁路追问）：轻关联，不复制历史，只把这条消息作为引用带入新会话
                if (!sessionBusy) add('sidechat', '新建支线对话（带这条引用追问）');
                // 这条消息在支线会话里：一键把结论送回母会话的信箱
                if (sessionNow && sessionNow.sideOf) add('bringback', '把这条结论带回主对话');
                // 会话间投递（§4.12.3）：把这条消息作为「挂号信」发给另一个会话
                add('deliver', '投递到会话…');
                if (settings.aiShowUsage !== false && deps.turnUsageTotal(message) > 0) {
                    actions.appendChild(deps.turnUsageChip(message, icons));
                }
                const clock = deps.turnClockLabel(message, sessionNow, index);
                if (clock) {
                    const duration = document.createElement('span');
                    duration.className = 'ai-msg-duration';
                    duration.textContent = clock;
                    actions.appendChild(duration);
                }
            }
        }
    }

    function handleClick(e: any, sessionOverride?: SessionLike | null): void {
        // 回答正文（.ai-md）里的 http(s) 链接走内置浏览器标签页。
        // markdown 渲染给外链加了 target="_blank"，不拦就会弹一个裸 WebView2 窗口；
        // 这里 preventDefault 后交给 deps.openLink（未注入时宿主降级回系统浏览器）。
        const link = e.target.closest && e.target.closest('.ai-md a[href]');
        if (link) {
            const href = (link.getAttribute('href') || '').trim();
            if (/^https?:\/\//i.test(href)) {
                e.preventDefault();
                e.stopPropagation();
                deps.openLink(href);
                return;
            }
        }
        const approveBtn = e.target.closest('[data-ai-approve]');
        if (approveBtn) {
            const wrap = approveBtn.closest('.ai-msg');
            const session = sessionOverride || deps.currentSession();
            const index = wrap ? Number(wrap.dataset.aiIdx) : -1;
            const message = session && index >= 0 ? session.messages[index] : null;
            if (message) {
                const card = approveBtn.closest('.ai-tool-card');
                const always = card && card.querySelector('input[data-ai-remember="always"]');
                const sessionBox = card && card.querySelector('input[data-ai-remember="session"]');
                const remember = always && always.checked ? 'always' : (sessionBox && sessionBox.checked ? 'session' : '');
                deps.decideApproval(message, approveBtn.dataset.aiApprove === 'apply', remember);
            }
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        const envBtn = e.target.closest('[data-ai-env]');
        if (envBtn) {
            const wrap = envBtn.closest('.ai-msg');
            const session = sessionOverride || deps.currentSession();
            const index = wrap ? Number(wrap.dataset.aiIdx) : -1;
            const message = session && index >= 0 ? session.messages[index] : null;
            if (message) {
                const card = envBtn.closest('.ai-tool-card');
                const input = card && card.querySelector('[data-ai-env-value]');
                deps.decideEnvCreation(message, envBtn.dataset.aiEnv === 'create', input ? input.value : '');
            }
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        // 本轮用量徽标：开关浮层（不算 .ai-msg-action，单独处理）
        const usageChip = e.target.closest('[data-ai-act="usage"]');
        if (usageChip) {
            e.preventDefault();
            e.stopPropagation();
            const usageWrap = usageChip.closest('.ai-msg');
            const usageIndex = usageWrap ? Number(usageWrap.dataset.aiIdx) : -1;
            const usageSession = sessionOverride || deps.currentSession();
            const usageMessage = usageSession && usageIndex >= 0 ? usageSession.messages[usageIndex] : null;
            if (usageMessage) {
                if (deps.usage.matchesAnchor(usageChip)) deps.usage.closePop();
                else deps.usage.showPop(usageChip, usageMessage);
            }
            return;
        }
        const button = e.target.closest('.ai-msg-action');
        if (!button) return;
        const wrap = button.closest('.ai-msg');
        if (!wrap) return;
        const index = Number(wrap.dataset.aiIdx);
        const session = sessionOverride || deps.currentSession();
        const message = session && session.messages[index];
        if (!message) return;
        const action = button.dataset.aiAct;
        if (action === 'copy') deps.actions.copy(message);
        // 编辑：面板里就地编辑这条消息；标签页路径由 sideChatClick 返回预填文本，这里跳过
        else if (action === 'edit') {
            if (!sessionOverride) deps.actions.edit(wrap, session, index);
        } else if (action === 'regenerate') deps.actions.regenerate(sessionOverride || null);
        else if (action === 'retry') deps.actions.retry(sessionOverride || null);
        else if (action === 'rewind') deps.actions.rewind(session, index);
        else if (action === 'branch') deps.actions.branch(session, index);
        else if (action === 'sidechat') deps.actions.openSideChat({session, quote: message.content});
        else if (action === 'bringback') deps.actions.bringBack(session, message.content);
        else if (action === 'deliver') deps.actions.deliver(session, message, button);
    }

    return {appendActions, handleClick};
}
