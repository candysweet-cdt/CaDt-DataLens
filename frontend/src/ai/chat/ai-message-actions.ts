import {canCreateSideChat,conversationKind,conversationPolicy} from '../../core/conversation-policy.ts';
// ai-message-actions.ts：消息区操作按钮（渲染 + 点击分发 + 「更多」菜单）。
//
// 架构评估提交 8（原 ai-panel.js 的 appendActions 92 行 + handleMessageClick 83 行）。
// 两者必须成对存在：`appendActions` 决定每个 `.ai-msg` 上挂哪些 `data-ai-act` 按钮，
// `handleClick` 就是这些按钮（外加审批卡 / 环境变量卡 / 用量徽标 / 正文外链）的唯一事件出口。
// 分开搬会让「画按钮」与「认按钮」漂移——按钮改名而点击分支没跟，表现为点了没反应。
//
// 收敛（作者反馈「按钮太多」）：assistant 末条只常驻【复制 / 重新生成 / 分支 / 更多】，
// 【重试 / 回退 / 支线 / 带回 / 投递 / 用量】收进「更多」菜单（overlayStack 注册，Esc 与外点由栈收口）。
// 右侧耗时改成该轮结束时刻（耗时已在回复头 aiThinkLabel 里显示过，不重复）；
// assistant 行最右追加浅色小字「由 AI 生成」，只在 hover 时出现（与按钮行同一 opacity 通道）。
//
// 定稿（作者拍板）：原「回复操作按钮」三档设置（aiMsgActions：full / mid-basic /
// last-only）整体删除，写死为「每轮收尾」口径——assistant 操作行（含「由 AI 生成」徽标）只画在
// **每一轮次收尾的那条 assistant 消息**上（下一条真实用户消息之前的最后一条 AI 回复，
// 停止后的末条同理），轮次中间的过渡回复（含思考过程下方）整行不出现。
// 旧轮收尾保留复制 / 更多 / 时刻 / 徽标；重新生成 / 重试 / 分支只给会话末条（操作目标是「最后一条」）。
//
// 三个容易踩的点，逐字保留原语义：
//   ① 归档消息（`data-ai-archived`）与系统注记（`systemNote`）没有可信的 messages 索引，
//      一个动作都不给——任何操作都会指错条目；
//   ② 只有「这条消息所属会话」在生成时才收起改写类操作（别的会话在跑不影响这里）；
//   ③ 正文里的 http(s) 链接必须 preventDefault 后交 openLink（markdown 渲染给了
//      target="_blank"，不拦就会弹一个裸 WebView2 窗口）。
import {iconSvg} from '../../core/icons.ts';
import {isChatSession} from '../session/ai-session-scope.ts';
import {aiFormatDateTime} from '../core/ai-constants.ts';
import {overlayStack} from '../../core/ui/overlay-stack.ts';
import {placePopover} from '../../core/ui/popover-position.ts';

type SessionLike = any;
type MessageLike = any;

// ===== 轮次收尾判定 =====
/** 轮次收尾判定：assistant 之后、下一条真实用户消息之前没有别的 assistant。
 *  工具卡（role='tool'）、系统注记 / 隐藏注入块、文件改动汇总卡不是回合边界，也不阻塞收尾判定——
 *  汇总卡自己走卡片渲染、不挂操作行，若把它当「后面的 assistant」会让该轮整轮丢操作行。
 *  流式中的消息（status='streaming'）不算收尾：它后面本来就没有下一条用户消息，
 *  只看「后面还有没有 user」会把它误判成收尾——流式期间提前挂出复制 / 「由 AI 生成」。
 *  轮次结束后由操作栏重刷（忙闲签名翻转）补画，这里只管「画早了」。 */
export function isTurnEndAssistant(session: SessionLike | null, index: number, turnRunning = false): boolean {
    const messages = (session && Array.isArray(session.messages)) ? session.messages : [];
    const msg = messages[index];
    if (!msg || msg.role !== 'assistant') return false;
    if (msg.status === 'streaming') return false;
    // 工具调用默认仍是过程步骤；停止 / 失败或已提交整轮结束时刻才允许承载轮尾操作栏。
    // finishedAt 只在 finishStream 写入，不把工具请求自身的 done 当成整轮结束。
    if (Array.isArray(msg.toolCalls) && msg.toolCalls.length &&
        msg.status !== 'stopped' && msg.status !== 'error' && !(Number(msg.finishedAt) > 0)) return false;
    for (let i = index + 1; i < messages.length; i += 1) {
        const m = messages[i];
        if (!m) continue;
        if (m.role === 'tool') continue;
        if (m.systemNote || m.silent || m.kind === 'changes-summary' || m.kind === 'turn-review-summary') continue;
        return m.role === 'user';
    }
    // 当前轮必须等流释放；旧轮遇到下一条用户消息已在上面返回，不受新轮忙态影响。
    return !turnRunning;
}

export type AIMessageActionsDeps = {
    currentSession: () => SessionLike | null;
    /** 设置（aiShowUsage）：**函数**读，配置对象会被整体替换。 */
    settings: () => {aiShowUsage?: boolean};
    /** 会话当前在跑的流（只判真值：有流 = 忙）。 */
    streamOf: (sessionId: string) => unknown;
    lastAssistantIndex: (session: SessionLike) => number;
    lastUserIndex: (session: SessionLike) => number;
    canInlineEdit: (message: MessageLike, session: SessionLike | null) => boolean;
    isSessionBusy: (sessionId: string) => boolean;
    turnUsageTotal: (message: MessageLike) => number;
    /** 回合用量胶囊节点（「更多」菜单里作为一项插入）。 */
    turnUsageChip: (message: MessageLike, icons: Record<string, string>) => Node;
    /** 「更多」菜单宿主（浮层挂载点；未注入时降级到 document.body）。 */
    menuHost?: () => HTMLElement | null;
    sessionSend: {openDeliver: (message: MessageLike, session: SessionLike) => void};
    usage: {matchesAnchor: (el: unknown) => boolean; closePop: () => void; showPop: (el: unknown, message: MessageLike) => void};
    /** 正文外链出口（内置浏览器标签页；未注入时宿主降级到系统浏览器）。 */
    openLink: (href: string) => void;
    /** 审批卡 / 环境变量卡的裁定出口。 */
    decideApproval: (message: MessageLike, approved: boolean, remember: string) => void;
    decideEnvCreation: (message: MessageLike, create: boolean, value: string) => void;
    /** 消息动作的出口；`rewind` 仍留在宿主（涉及写权与磁盘截断，单独一批）。 */
    actions: {
        copy: (message: MessageLike) => void;
        edit: (wrap: unknown, session: SessionLike, index: number) => void;
        regenerate: (sessionOverride: SessionLike | null) => void;
        retry: (sessionOverride: SessionLike | null) => void;
        rewind: (session: SessionLike, index: number) => void;
        branch: (session: SessionLike, index: number) => void;
        openSideChat: (opts: {session: SessionLike; index: number; quote: string; selected?:boolean}) => void;
        bringBack: (session: SessionLike, content: string) => void;
        deliver: (session: SessionLike, message: MessageLike, button: unknown) => void;
    };
};

export type AIMessageActions = {
    appendActions: (wrap: any, message: MessageLike, index: number, session: SessionLike | null, target?: any) => void;
    handleClick: (e: any, sessionOverride?: SessionLike | null) => void;
};

// ===== 工厂与「更多」菜单浮层句柄 =====
export function createAIMessageActions(deps: AIMessageActionsDeps): AIMessageActions {
    // 「更多」菜单的浮层句柄与元素：同一时刻只开一份，再点更多或点别处都先收旧的。
    let moreMenuHandle: {dispose: Function} | null = null;
    let moreMenuEl: HTMLElement | null = null;

    // 关闭收口：**DOM 必须自己拆**。handle.dispose() 只出栈 + 还原内联 z-index，不回调 onClose
    // （overlay-stack 的契约），菜单又挂在 body、CSS 自带 var(--ai-z-float)，于是它会原地留着、
    // 而外点与 Esc 已经找不到它——表现为「这个菜单关不掉了」（同 ai-model-settings 的 closeCardMenu）。
    function closeMoreMenu(): void {
        const node = moreMenuEl;
        const handle = moreMenuHandle;
        moreMenuEl = null;
        moreMenuHandle = null;
        if (node && node.parentNode) node.parentNode.removeChild(node);
        if (handle) handle.dispose();
    }

// ===== 操作行渲染（按角色与轮次位置决定按钮） =====
    function appendActions(wrap: any, message: MessageLike, index: number, session: SessionLike | null, target?: any): void {
        // 归档消息只读：没有可信的 messages 索引，任何操作都会指错条目。
        if (wrap && wrap.dataset.aiArchived === '1') return;
        // 系统注记（工具轮次提醒 / 模型切换记录）不是用户输入：不给复制、编辑重发。
        if (message && (message.systemNote || message.kind === 'sidechat-context')) return;
        const sessionNow = session || deps.currentSession();
        const instructionOnly = conversationPolicy[conversationKind(sessionNow)].submit==='agentInstruction';
        const lastAssistant = sessionNow ? deps.lastAssistantIndex(sessionNow) : -1;
        // assistant 操作行（含「由 AI 生成」徽标）只画在每一轮收尾的 assistant 消息上
        // （下一条真实用户消息之前的最后一条 AI 回复 / 停止后的末条）；轮次中间的过渡回复
        // 与流式中的消息整行不出现（流式判定在 isTurnEndAssistant 内，它对流式返回 false，
        // 等价于「轮次进行中不算收尾」）。作者拍板，原「回复操作按钮」三档
        // 设置（aiMsgActions）已删除；轮次结束后由忙闲签名翻转触发重刷补画。
        const sessionBusy = !!(sessionNow && deps.streamOf(sessionNow.id));
        if (message && message.role !== 'user' && !isTurnEndAssistant(sessionNow, index, sessionBusy)) return;
        const host = target || wrap;
        let actions = host.querySelector(':scope > .ai-msg-actions');
        if (!actions) {
            actions = document.createElement('div');
            actions.className = 'ai-msg-actions';
            host.appendChild(actions);
        }
        actions.innerHTML = '';
        // 只有「这条消息所属会话」在生成时才收起改写类操作：其他会话在跑不影响这里。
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
            more: iconSvg('more'),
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
            return button;
        };
        // 该轮结束时刻（assistant）/ 发送时刻（user）：带具体日期，画在按钮右边。耗时已在回复头显示过，不重复。
        const timeAt = Number(message && (message.finishedAt || message.ts)) || 0;
        const addTime = () => {
            if (timeAt <= 0) return;
            const time = document.createElement('span');
            time.className = 'ai-msg-time';
            time.textContent = aiFormatDateTime(timeAt);
            actions.appendChild(time);
        };
        if (instructionOnly) {
            // 子代理的投影没有自己的主会话动作委托，直接复制这条记录。
            add('copy','复制').onclick = event => {
                event.stopPropagation();
                deps.actions.copy(message);
            };
            addTime();
        } else if (message.sideInherited) {
            add('copy','复制');
            add('more','更多操作');
            addTime();
        } else if (message.role === 'user') {
            add('copy', '复制');
            // 原地编辑：任意一条「用户亲手键入」的消息都能改（注入类消息截断重发会砍掉
            // 注入语义，按黑名单排除）；生成中 / 归档会话不给入口。
            if (!sessionBusy && deps.canInlineEdit(message, sessionNow)) add('edit', '编辑');
            addTime();
        } else {
            // 轮次中间的过渡回复与流式中的消息已在上面早退：走到这里的一定是某一轮收尾的 assistant 消息。
            // 重新生成 / 重试 / 分支只对会话末条给出——它们的操作目标是「最后一条」，
            // 挂在旧轮上会打错条目；复制 / 更多 / 时刻 / 徽标则每轮收尾都有。
            const isLast = index === lastAssistant;
            add('copy', '复制');
            if (message.status === 'error') {
                // 失败轮：重试是主操作，直接常驻（不进「更多」），归档 / 生成中 / 旧轮不给
                if (isLast && !sessionBusy && !archived) add('retry', '重试');
            } else if (isLast && !sessionBusy && !archived) {
                add('regenerate', '重新生成');
            }
            if (conversationPolicy[conversationKind(sessionNow)].branch && isLast && !sessionBusy && !archived && !isChatSession(sessionNow)) add('branch', '在新对话中分支');
            // 更多：把低频动作（回退 / 支线 / 带回 / 投递 / 用量）收进一个菜单
            if (!archived && (!sessionBusy || (!sessionNow?.sideOf && !isChatSession(sessionNow)))) add('more', '更多操作');
            // 结束时刻画在所有按钮右边（badge 用 margin-left:auto 推到最右）
            addTime();
            // 浅色小字「由 AI 生成」：与按钮行同一 opacity 通道，只在 hover 时出现
            const badge = document.createElement('span');
            badge.className = 'ai-msg-ai-badge';
            badge.textContent = '由 AI 生成';
            actions.appendChild(badge);
        }
    }

// ===== 「更多」菜单弹出与定位 =====
    // 「更多」菜单：低频动作的统一收口。所有关闭路径（Esc / 外点 / 再点更多）走 overlayStack。
    // 注意：菜单挂在 body（menuHost 缺省），点击冒泡不到消息区 host 的委托监听，
    // 所以菜单行的动作必须在 menu 自己的 click 监听里直接分发，不能依赖 handleClick。
    function openMoreMenu(button: any, wrap: any, session: SessionLike, index: number, message: MessageLike, sessionOverride?: SessionLike | null): void {
        closeMoreMenu();
        // 只接受选中气泡内的文本。菜单获得焦点后，原 selection 可能已经收起。
        const selection = wrap?.ownerDocument?.getSelection?.();
        const bubble = wrap?.querySelector?.('.ai-bubble');
        const passage = selection && bubble && !selection.isCollapsed && bubble.contains(selection.anchorNode) &&
            bubble.contains(selection.focusNode) ? selection.toString().trim() : '';
        const menu = document.createElement('div');
        menu.className = 'ai-msg-more-menu';
        const icons: Record<string, string> = {
            rewind: iconSvg('rewind'),
            sidechat: iconSvg('sidechat'),
            bringback: iconSvg('bringback'),
            deliver: iconSvg('deliver'),
            usage: iconSvg('database'),
        };
        const sessionBusy = !!(session && deps.streamOf(session.id));
        const archived = !!(session && session.archivedAt);
        const canRewind = !message.sideInherited && !sessionBusy && !archived && !deps.isSessionBusy(session.id)
            && index < session.messages.length - 1;
        const items: Array<{act: string; label: string; icon: string; disabled?: boolean}> = [
            {act: 'rewind', label: '回退到此轮（丢弃之后的消息）', icon: 'rewind', disabled: !canRewind},
        ];
        if (canCreateSideChat(session)) {
            items.push({act:'sidechat',label:passage ? '用选中文字新建侧聊' : '引用这条消息新建侧聊',icon:'sidechat'});
        }
        if (session && session.sideOf) {
            items.push({act: 'bringback', label: '追加到主对话草稿（不发送）', icon: 'bringback', disabled: !!sessionBusy});
        }
        if (!isChatSession(session)) items.push({act: 'deliver', label: '投递到会话…', icon: 'deliver'});
        if (deps.settings().aiShowUsage !== false && deps.turnUsageTotal(message) > 0) {
            items.push({act: 'usage', label: '本轮用量', icon: 'database'});
        }
        for (const item of items) {
            const row = document.createElement('button');
            row.type = 'button';
            row.className = 'ai-msg-more-item';
            row.dataset.aiAct = item.act;
            row.disabled = !!item.disabled;
            const glyph = document.createElement('span');
            glyph.className = 'ai-msg-more-icon';
            glyph.innerHTML = icons[item.icon] || '';
            const text = document.createElement('span');
            text.textContent = item.label;
            row.append(glyph, text);
            menu.appendChild(row);
        }
        const hostEl = (typeof deps.menuHost === 'function' && deps.menuHost()) || document.body;
        moreMenuEl = menu;
        hostEl.appendChild(menu);
        placePopover(menu, button, {gap: 4});
        moreMenuHandle = overlayStack.open({
            id: 'ai-msg-more',
            kind: 'menu',
            el: menu,
            anchors: [button, menu],
            closeOnOutsideClick: true,
            onClose: () => {
                // 外点 / Esc 与「再点更多」走同一条收口：拆 DOM + 出栈 + 清句柄
                closeMoreMenu();
            },
        });
        // 菜单行点击：直接在这里分发（菜单挂 body，冒泡不到 host 委托）。先取上下文、关菜单，再派动作。
        menu.addEventListener('click', (e: Event) => {
            const target = e.target as HTMLElement | null;
            const row = target && target.closest ? (target.closest('.ai-msg-more-item') as HTMLElement | null) : null;
            if (!row) return;
            e.preventDefault();
            e.stopPropagation();
            closeMoreMenu();
            const action = row.dataset.aiAct;
            if (!action) return;
            if (action === 'usage') {
                deps.usage.showPop(row, message);
                return;
            }
            dispatchAction(action, sessionOverride || null, session, index, message, row, passage);
        });
        // 把 wrap / index / session / message 暂存到 menu 上，handleClick 取用时不再回溯 DOM。
        (menu as any)._aiMoreCtx = {wrap, index, session, message};
    }

// ===== 点击分发：按钮 / 审批卡 / 外链 =====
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
        // 「更多」菜单里的行由菜单自己的 click 监听分发（挂 body，冒泡不到 host），这里不处理。
        // 「更多」按钮：开菜单（再点同一按钮先关后开，由 openMoreMenu 顶部 closeMoreMenu 收口）
        const moreBtn = e.target.closest('.ai-msg-action[data-ai-act="more"]');
        if (moreBtn) {
            e.preventDefault();
            e.stopPropagation();
            const wrap = moreBtn.closest('.ai-msg');
            if (!wrap) return;
            const index = Number(wrap.dataset.aiIdx);
            const session = sessionOverride || deps.currentSession();
            const message = session && session.messages[index];
            if (!message) return;
            openMoreMenu(moreBtn, wrap, session, index, message, sessionOverride);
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
        dispatchAction(button.dataset.aiAct, sessionOverride || null, session, index, message, button);
    }

// ===== 动作执行 =====
    // 主按钮与「更多」菜单行共用的动作分发（copy/edit/regenerate/retry/rewind/branch/sidechat/bringback/deliver）。
    // 用量与「更多」在 handleClick 里提前 return，不进这里。
    // sessionOverride：标签页路径传非空（regenerate/retry 落到该会话），面板路径传 null。
    function dispatchAction(action: string, sessionOverride: SessionLike | null, session: SessionLike, index: number, message: MessageLike, button: unknown, passage = ''): void {
        const policy=conversationPolicy[conversationKind(session)];
        if (policy.submit==='agentInstruction' && action!=='copy') return;
        if (action==='deliver' && isChatSession(session)) return;
        if ((action==='branch' && !policy.branch) || (action==='sidechat' && !canCreateSideChat(session))) return;
        if (message.sideInherited && ['edit','rewind','retry','regenerate'].includes(action)) return;
        if (action === 'copy') deps.actions.copy(message);
        // 编辑：由消息宿主就地编辑，保留输入框草稿
        else if (action === 'edit') {
            deps.actions.edit(button && (button as any).closest ? (button as any).closest('.ai-msg') : null, session, index);
        } else if (action === 'regenerate') deps.actions.regenerate(sessionOverride);
        else if (action === 'retry') deps.actions.retry(sessionOverride);
        else if (action === 'rewind') deps.actions.rewind(session, index);
        else if (action === 'branch') deps.actions.branch(session, index);
        else if (action === 'sidechat') deps.actions.openSideChat({session, index, quote: passage || message.content, selected:!!passage});
        else if (action === 'bringback') deps.actions.bringBack(session, message.content);
        else if (action === 'deliver') deps.actions.deliver(session, message, button);
    }

    return {appendActions, handleClick};
}
