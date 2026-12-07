// ai-group-view.js：群聊视图（G6 面板化）——挂进 AI 面板的 #ai-group-host，
// QQ/微信群式气泡 + 贴底滚动 + @ 补全 + 看板覆盖层 + 讨论控制收敛。
// 状态来自 runtime（subscribe + groupById / activeStreamOf / discussionSnapshot）；DOM 只做渲染。
// 面板切换视图时 dispose（退订/清 timer/摘除文档级监听）；群讨论在 runtime 里继续跑。
import {createGroupViewParts} from './ai-group-view-parts.ts';
import {createInput, createTextarea} from '../../core/ui/form-controls.ts';
import {el} from '../../core/dom.ts';
import {iconSvg} from '../../core/icons.ts';
import {renderEmptyState} from '../../core/ui/empty-state.ts';
import {STANCE_LABELS, stripHandoffMarker} from './ai-group-model.ts';
import {
    buildRichHtml,
    dateLabel,
    discussionActionLabel,
    eventLineText,
    expandDeletionRange,
    filterMentionCandidates,
    groupStatusText,
    memberColorHex,
    memberInitial,
    mentionQuery,
    needsDateBreak,
    needsRoundBreak,
    scanMentions,
    shouldMerge,
    statusLineOf,
    timeLabel,
} from './ai-group-ui-model.ts';
import {createScrollGesture, createShrinkBurst, nextStickState} from '../chat/ai-scroll-follow.ts';

const FLUSH_THROTTLE_MS = 80;
// 输入框最大可视高度（约 6 行）
const COMPOSER_MAX_PX = 132;
const MENTION_ALL = '全体成员';

function icon(name: any, size: any) {
    const span = el('span', 'gc-icon');
    span.innerHTML = iconSvg(name, size || 14);
    return span;
}

// 工厂依赖：只列实际读取的键；runtime 是同域运行时实例（方法多，保持宽松），其余按使用点收窄。
interface GroupHub {
    list?: () => Array<{id: string; title: string}> | null;
    open?: (groupId: string, title: string) => void;
    create?: () => void;
}
interface GroupViewDeps {
    runtime: any;
    getAIConfig?: (() => any) | null;
    renderMarkdown?: ((text: string) => string) | null;
    enhanceAnswerBody?: ((root: HTMLElement) => void) | null;
    flash?: ((message: string, error?: boolean) => void) | null;
    openMemberTab?: ((spec: {groupId: string; agentId: string; name?: string; groupTitle?: string}) => void) | null;
    showSessions?: (() => void) | null;
    groupHub?: GroupHub | null;
    openGroupSettings?: ((groupId: string) => void) | null;
    notifyFailure?: ((...args: any[]) => void) | null;
}

export function createAIGroupView(deps: GroupViewDeps) {
    const runtime = deps.runtime;
    const getAIConfig = deps.getAIConfig || (() => null);
    const renderMarkdown = typeof deps.renderMarkdown === 'function' ? deps.renderMarkdown : null;
    const enhanceAnswerBody = typeof deps.enhanceAnswerBody === 'function' ? deps.enhanceAnswerBody : null;
    const flash = deps.flash || ((message: any) => console.warn('[group]', message));
    // 成员详情标签页（像子代理）：main 注入；不可用时点头像只提示
    const openMemberTab = typeof deps.openMemberTab === 'function' ? deps.openMemberTab : null;
    // 返回会话视图 / 群列表 / 新建群聊 / 群设置（main 注入，指向 panel bridge 与侧栏弹窗）
    const showSessions = typeof deps.showSessions === 'function' ? deps.showSessions : null;
    const groupHub = (deps.groupHub && typeof deps.groupHub === 'object') ? deps.groupHub : null;
    const openGroupSettings = typeof deps.openGroupSettings === 'function' ? deps.openGroupSettings : null;

    // 纯渲染片段（ai-group-view-parts.ts）：state 当参数，不读闭包。
    // 传的是上面**已兜底**的宿主能力，不是原始 deps——parts 里 flash / getAIConfig 是无守卫直调的，
    // 原始 deps 上这两个键都可能缺失。
    const parts = createGroupViewParts({
        runtime,
        getAIConfig,
        flash,
        openMemberTab,
        showSessions,
        notifyFailure: deps.notifyFailure,
    });
    const {
        renderDeleted,
        rebuildAvatars,
        renderTopic,
        runDiscussionAction,
        closeMenu,
        buildEmptyState,
        insertTimelineNode,
        agentOf,
        stanceCard,
        renderStreaming,
        syncMirrorStyles,
        renderMirror,
        insertComposerText,
        autoGrow,
        renderComposerState,
        closeMentionPop,
        bindScrollFollow,
        followGrowth,
        scrollToBottom,
        renderBoard,
    } = parts;

    const views = new Set();

    function mountPanel(spec: any, host: any) {
        if (!host) return null;
        const groupId = String((spec && spec.groupId) || '');
        if (!groupId) return null;
        const shell = el('div', 'gc-shell');
        host.appendChild(shell);

        const state: Record<string, any> = {
            groupId,
            shell,
            dead: false,
            unsub: null,
            flushTimer: null,
            elapsedTimer: null,
            // 时间线游标：messages / events 各自只追加；lastMsg/lastTs 供分隔与合并判定
            msgCursor: 0,
            evtCursor: 0,
            lastMsg: null,
            lastTs: null,
            emptyEl: null,
            // 滚动跟随（ai-scroll-follow 单一来源）
            gesture: createScrollGesture(),
            burst: createShrinkBurst(),
            stick: {stickBottom: true, lastTop: 0, byUser: false},
            unseen: 0,
            streamingRow: null,
            streamingKey: '',
            // 顶部/看板/弹层
            topbarStamp: '',
            boardOpen: false,
            menuEl: null,
            menuCleanup: null,
            mentionItems: [],
            mentionIndex: 0,
        };

        buildDom(state);
        state.unsub = runtime.subscribe(() => scheduleFlush(state));
        views.add(state);
        flushNow(state);
        // 首帧落在最新消息（延迟到布局完成后再量高度）
        requestAnimationFrame(() => scrollToBottom(state, false));

        return {
            dispose() {
                if (state.dead) return;
                state.dead = true;
                views.delete(state);
                if (state.unsub) state.unsub();
                state.unsub = null;
                if (state.flushTimer) { clearTimeout(state.flushTimer); state.flushTimer = null; }
                if (state.elapsedTimer) { clearInterval(state.elapsedTimer); state.elapsedTimer = null; }
                closeMenu(state);
                if (state.docListeners) {
                    for (const [target, name, fn] of state.docListeners) target.removeEventListener(name, fn);
                    state.docListeners = null;
                }
                if (shell.parentElement) shell.parentElement.removeChild(shell);
            },
            focus() {
                if (state.composerCtl && !state.dead) {
                    try { state.composerCtl.control.focus(); } catch (e) { /* 输入框可能尚未布局 */ }
                }
            },
        };
    }

    // ---------- DOM 骨架 ----------

    function buildDom(state: any) {
        const shell = state.shell;
        // 顶部工具栏：返回 · 模式/轮次 chips · 状态文案 · 主讨论按钮 · 成员头像堆 · 看板 · ⋯
        const topbar = el('div', 'gc-topbar');
        const backBtn = el('button', 'gc-icon-btn');
        (backBtn as HTMLButtonElement).type = 'button';
        backBtn.dataset.tip = '返回会话';
        backBtn.setAttribute('aria-label', '返回会话');
        backBtn.appendChild(icon('back', 15));
        backBtn.addEventListener('click', () => { if (showSessions) showSessions(); });
        state.chipsEl = el('div', 'gc-top-chips');
        state.statusEl = el('span', 'gc-top-status');
        state.actionBtn = el('button', 'gc-btn gc-btn-primary', '开始讨论');
        state.actionBtn.type = 'button';
        state.actionBtn.addEventListener('click', () => runDiscussionAction(state));
        const topMain = el('div', 'gc-top-main');
        topMain.append(state.chipsEl, state.statusEl);
        const topActions = el('div', 'gc-top-actions');
        state.avatarsEl = el('div', 'gc-avatars');
        topActions.appendChild(state.avatarsEl);
        const boardBtn = el('button', 'gc-icon-btn');
        (boardBtn as HTMLInputElement).type = 'button';
        boardBtn.dataset.tip = '讨论看板';
        boardBtn.setAttribute('aria-label', '讨论看板');
        boardBtn.appendChild(icon('list', 15));
        boardBtn.addEventListener('click', () => toggleBoard(state));
        state.boardBtn = boardBtn;
        const moreBtn = el('button', 'gc-icon-btn');
        (moreBtn as HTMLButtonElement).type = 'button';
        moreBtn.dataset.tip = '更多操作';
        moreBtn.setAttribute('aria-label', '更多操作');
        moreBtn.appendChild(icon('more', 15));
        moreBtn.addEventListener('click', () => openMoreMenu(state, moreBtn));
        topActions.append(boardBtn, moreBtn);
        topbar.append(backBtn, topMain, state.actionBtn, topActions);
        shell.appendChild(topbar);

        // 议题（1 行省略，点击展开）
        state.topicEl = el('div', 'gc-topic hidden');
        state.topicEl.addEventListener('click', () => {
            const open = state.topicEl.classList.toggle('expanded');
            state.topicEl.setAttribute('aria-expanded', open ? 'true' : 'false');
        });
        shell.appendChild(state.topicEl);

        // 消息区 + 看板覆盖层 + 回到底部按钮
        const bodyWrap = el('div', 'gc-body-wrap');
        const scroll = el('div', 'gc-scroll');
        state.list = el('div', 'gc-list');
        scroll.appendChild(state.list);
        const board = el('div', 'gc-board hidden');
        const boardHead = el('div', 'gc-board-head');
        boardHead.appendChild(el('div', 'gc-board-title', '讨论看板'));
        const boardClose = el('button', 'gc-icon-btn');
        (boardClose as HTMLButtonElement).type = 'button';
        boardClose.dataset.tip = '收起看板';
        boardClose.appendChild(icon('close', 14));
        boardClose.addEventListener('click', () => toggleBoard(state, false));
        boardHead.appendChild(boardClose);
        state.boardBody = el('div', 'gc-board-body');
        board.append(boardHead, state.boardBody);
        const scrollBtn = el('button', 'gc-scroll-btn hidden', '回到底部');
        (scrollBtn as HTMLButtonElement).type = 'button';
        scrollBtn.addEventListener('click', () => {
            state.unseen = 0;
            scrollToBottom(state, true);
        });
        state.scrollBtn = scrollBtn;
        bodyWrap.append(scroll, board, scrollBtn);
        shell.appendChild(bodyWrap);
        state.scroll = scroll;

        bindScrollFollow(state, scroll);

        // 输入区：@ 补全弹层 + 自增高输入框（镜像层画 @ 胶囊）+ 发送/停止
        const composerWrap = el('div', 'gc-composer-wrap');
        state.mentionPop = el('div', 'gc-mention-pop hidden');
        const composer = el('div', 'gc-composer');
        // QQ 式 @ 胶囊：textarea 文字透明，绝对定位镜像层按相同度量渲染文本 + 胶囊 span；
        // 文本仍是纯文本（复制/粘贴/选区/IME 全走原生），Backspace/Delete 命中胶囊时整段删
        state.inputWrap = el('div', 'gc-input-wrap');
        state.inputMirror = el('div', 'gc-input-mirror', '\u200b');
        state.composerCtl = createTextarea({rows: 1, placeholder: '发消息，@ 点名成员，@全体成员 全员回应'});
        state.composerCtl.element.classList.add('gc-input');
        state.inputWrap.append(state.inputMirror, state.composerCtl.element);
        const sendBtn = el('button', 'gc-send-btn');
        (sendBtn as HTMLInputElement).type = 'button';
        sendBtn.dataset.tip = '发送 (Enter)';
        sendBtn.setAttribute('aria-label', '发送');
        sendBtn.appendChild(icon('forward', 15));
        sendBtn.addEventListener('click', () => sendComposer(state));
        state.sendBtn = sendBtn;
        const stopBtn = el('button', 'gc-send-btn gc-stop-btn hidden');
        (stopBtn as HTMLButtonElement).type = 'button';
        stopBtn.dataset.tip = '停止当前发言';
        stopBtn.setAttribute('aria-label', '停止当前发言');
        stopBtn.appendChild(icon('stop', 14));
        stopBtn.addEventListener('click', () => {
            const stream = runtime.activeStreamOf(state.groupId);
            if (stream) runtime.stopOne(state.groupId, stream.agentId);
        });
        state.stopBtn = stopBtn;
        composer.append(state.inputWrap, stopBtn, sendBtn);
        composerWrap.append(state.mentionPop, composer);
        shell.appendChild(composerWrap);
        bindComposer(state);
    }

    // ---------- 刷新调度 ----------

    function scheduleFlush(state: any) {
        if (state.dead || state.flushTimer) return;
        state.flushTimer = setTimeout(() => {
            state.flushTimer = null;
            flushNow(state);
        }, FLUSH_THROTTLE_MS);
    }

    function flushNow(state: any) {
        if (state.dead) return;
        const g = runtime.groupById(state.groupId);
        if (!g) {
            renderDeleted(state);
            return;
        }
        renderTopbar(state, g);
        renderMessages(state, g);
        renderStreaming(state, g);
        renderComposerState(state);
        if (state.boardOpen) renderBoard(state, g);
        followGrowth(state);
    }


    // ---------- 顶部工具栏 ----------

    function renderTopbar(state: any, g: any) {
        const meta = g.meta;
        const isRelay = meta.mode === 'relay';
        const run = isRelay ? runtime.relaySnapshot(state.groupId) : runtime.discussionSnapshot(state.groupId);
        const running = !!(run && run.running);
        const paused = !!(run && run.paused);
        const stream = runtime.activeStreamOf(state.groupId);
        const stamp = [meta.updatedAt, meta.mode, running ? 'r' : '', paused ? 'p' : '',
            isRelay && run ? 's' + run.stage : '', stream ? stream.roundId : ''].join('|');
        if (state.topbarStamp !== stamp) {
            state.topbarStamp = stamp;
            state.chipsEl.textContent = '';
            state.chipsEl.appendChild(el('span', 'gc-badge gc-badge-mode',
                meta.mode === 'task' ? '任务' : (isRelay ? '接力' : (meta.mode === 'free' ? '自由' : '圆桌'))));
            if (isRelay) {
                state.chipsEl.appendChild(el('span', 'gc-badge',
                    run && run.stageCount
                        ? (running || paused ? `第 ${run.stage}/${run.stageCount} 棒 · ${run.stageName}` : `共 ${run.stageCount} 棒`)
                        : '接力链未建'));
                state.composerCtl.control.placeholder = '描述需求，发送后自动开始接力；运行中的插话在下一棒生效';
            } else if (meta.mode !== 'free') {
                const round = Math.max(1, (meta.discussion && meta.discussion.round) || 1);
                state.chipsEl.appendChild(el('span', 'gc-badge', run && run.unlimitedRounds ? `第 ${round} 轮 · 不限` : `第 ${round}/${meta.maxRounds} 轮`));
            }
            rebuildAvatars(state, meta);
            state.boardBtn.classList.toggle('hidden', meta.mode === 'free' || isRelay);
        }
        // 状态文案每帧更新（修掉旧版 phase 早退导致「N 次发言」冻结的问题）
        state.statusEl.textContent = groupStatusText(meta, run);
        const actionLabel = discussionActionLabel(meta, run);
        state.actionBtn.classList.toggle('hidden', !actionLabel);
        if (actionLabel) state.actionBtn.textContent = actionLabel;
        renderTopic(state, meta);
    }




    // ---------- 成员菜单（更多 / 群切换） ----------


    function openPopover(state: any, anchor: any, items: Array<{sep?: boolean; danger?: boolean; title?: string; label?: string; disabled?: boolean; action?: () => void}>) {
        closeMenu(state);
        const menu = el('div', 'gc-menu');
        for (const item of items) {
            if (item.sep) {
                menu.appendChild(el('div', 'gc-menu-sep'));
                continue;
            }
            const row = el('button', 'gc-menu-item' + (item.danger ? ' danger' : '') + (item.title ? ' title' : ''));
            (row as HTMLButtonElement).type = 'button';
            row.textContent = item.label || '';
            if (item.disabled) (row as HTMLButtonElement).disabled = true;
            row.addEventListener('click', () => {
                closeMenu(state);
                if (typeof item.action === 'function') item.action();
            });
            menu.appendChild(row);
        }
        state.shell.appendChild(menu);
        // 量尺寸后定位：默认贴锚点下方右对齐，越界翻转
        menu.style.visibility = 'hidden';
        requestAnimationFrame(() => {
            const rect = anchor.getBoundingClientRect();
            const shellRect = state.shell.getBoundingClientRect();
            const width = menu.offsetWidth;
            let left = rect.right - width;
            if (left < shellRect.left + 6) left = shellRect.left + 6;
            let top = rect.bottom + 4 - shellRect.top;
            const bottomOverflow = top + menu.offsetHeight - (shellRect.height - 6);
            if (bottomOverflow > 0) top = Math.max(6, rect.top - shellRect.top - menu.offsetHeight - 4);
            menu.style.left = Math.round(left - shellRect.left) + 'px';
            menu.style.top = Math.round(top) + 'px';
            menu.style.visibility = '';
        });
        state.menuEl = menu;
        const onDocDown = (e: any) => {
            if (!menu.contains(e.target) && e.target !== anchor && !anchor.contains(e.target)) closeMenu(state);
        };
        // 菜单挂在群聊视图 shell 内（面板层叠上下文），不进全局弹层栈：Esc 自管
        // （页面级弹层开着时栈先消费并抢占，本监听收不到）。
        const onDocKey = (e: any) => { if (e.key === 'Escape') closeMenu(state); };
        document.addEventListener('mousedown', onDocDown, true);
        document.addEventListener('keydown', onDocKey, true);
        state.menuCleanup = () => {
            document.removeEventListener('mousedown', onDocDown, true);
            document.removeEventListener('keydown', onDocKey, true);
        };
    }

    function openMoreMenu(state: any, anchor: any) {
        const g = runtime.groupById(state.groupId);
        if (!g) return;
        const meta = g.meta;
        const disc = meta.mode === 'relay' ? runtime.relaySnapshot(state.groupId) : runtime.discussionSnapshot(state.groupId);
        const items: any[] = [];
        if (meta.mode !== 'free' && disc && (disc.running || disc.paused)) {
            items.push(meta.mode === 'relay'
                ? {label: '结束并总结', action: () => runtime.endRelay(state.groupId)}
                : {label: '结束并总结', action: () => runtime.endDiscussion(state.groupId)});
        }
        items.push({label: '压缩群聊数据', action: () => {
            flash('正在压缩群聊数据…');
            runtime.compressShared(state.groupId, {keepRounds: 1}).then((result: any) => {
                if (!result.ok) flash(result.error || '压缩失败', true);
                else flash('已生成共享摘要');
            }).catch((e: any) => flash(((e as Error)?.message) || String(e), true));
        }});
        if (meta.minutes) {
            items.push({label: '润色纪要', action: () => {
                runtime.polishMinutes(state.groupId).then((result: any) => {
                    if (!result.ok) flash(result.error || '润色失败', true);
                }).catch((e: any) => flash(((e as Error)?.message) || String(e), true));
            }});
            items.push({label: '导出纪要…', action: () => {
                runtime.exportMinutes(state.groupId).then((result: any) => {
                    if (!result.ok && !result.canceled) flash(result.error || '导出失败', true);
                }).catch((e: any) => flash(((e as Error)?.message) || String(e), true));
            }});
        }
        if (openGroupSettings) items.push({sep: true}, {label: '群设置…', action: () => openGroupSettings(state.groupId)});
        // 群切换：列出全部群 + 新建群聊
        if (groupHub && typeof groupHub.list === 'function') {
            items.push({sep: true});
            for (const metaItem of (groupHub.list() || []).slice(0, 12)) {
                items.push({
                    label: (metaItem.id === state.groupId ? '· ' : '') + (metaItem.title || '未命名群聊'),
                    action: () => {
                        if (metaItem.id === state.groupId) return;
                        if (groupHub.open) groupHub.open(metaItem.id, metaItem.title);
                    },
                });
            }
            const hubCreate = groupHub.create;
            if (typeof hubCreate === 'function') items.push({label: '新建群聊…', action: () => hubCreate()});
        }
        openPopover(state, anchor, items);
    }

    // ---------- 时间线（消息 + 系统事件，增量追加） ----------

    function renderMessages(state: any, g: any) {
        const messages = g.messages || [];
        const events = g.events || [];
        // 空态：没有任何消息也没有流式发言时，给一块「发条消息开始」的引导卡
        const shouldEmpty = !messages.length && !runtime.activeStreamOf(state.groupId);
        if (shouldEmpty && !state.emptyEl) {
            state.emptyEl = buildEmptyState(state, g);
            state.list.appendChild(state.emptyEl);
        } else if (!shouldEmpty && state.emptyEl) {
            state.emptyEl.remove();
            state.emptyEl = null;
        }
        if (state.msgCursor >= messages.length && state.evtCursor >= events.length) return;
        // 新尾巴按 ts 合并（消息与事件都可能在一帧内追加）
        const tail: any[] = [];
        for (let i = state.msgCursor; i < messages.length; i++) tail.push({kind: 'msg', ts: messages[i].ts || 0, msg: messages[i]});
        for (let i = state.evtCursor; i < events.length; i++) {
            const text = eventLineText(events[i]);
            if (text) tail.push({kind: 'event', ts: events[i].ts || 0, text});
        }
        tail.sort((a: any, b: any) => (a.ts - b.ts));
        const meta = g.meta;
        for (const item of tail) {
            if (item.kind === 'event') {
                const node = el('div', 'gc-event-line', item.text);
                insertTimelineNode(state, node, item.ts);
            } else {
                const msg = item.msg;
                const prev = state.lastMsg;
                if (needsDateBreak(state.lastTs, msg.ts)) {
                    insertTimelineNode(state, el('div', 'gc-date-sep', dateLabel(msg.ts)), msg.ts);
                }
                if (needsRoundBreak(prev, msg, meta)) {
                    const round = Number(msg.round) || 1;
                    const unit = meta.mode === 'relay' ? '棒' : '轮';
                    const label = meta.mode === 'free' ? '' : `第 ${round} ${unit}`;
                    if (label) insertTimelineNode(state, el('div', 'gc-round-sep', label), msg.ts);
                }
                const merged = shouldMerge(prev, msg);
                const node = messageNode(msg, meta, state, merged);
                insertTimelineNode(state, node, msg.ts);
                state.lastMsg = msg;
            }
            state.lastTs = item.ts;
        }
        state.msgCursor = messages.length;
        state.evtCursor = events.length;
    }


    // 新节点插到流式气泡之前（流式气泡固定在时间线最后）


    function messageNode(msg: any, meta: any, state: any, merged: any) {
        if (msg.role === 'system') {
            // 系统通知（成员模型失效 / 无可用成员等）：不进成员上下文，居中灰条
            const pill = el('div', 'gc-msg-system', String(msg.content || ''));
            pill.dataset.tip = timeLabel(msg.ts);
            return pill;
        }
        const isMinutes = msg.kind === 'minutes';
        const isUser = msg.role === 'user';
        const config = getAIConfig();
        const agents = (config && Array.isArray(config.agents)) ? config.agents : [];
        const agent = isUser ? null : agentOf(agents, msg.agentId);
        const name = isMinutes ? '纪要' : (isUser ? '你' : (msg.chair ? '主持人' : (msg.agentName || (agent && agent.name) || '已删除成员')));
        const colorHex = isUser ? '' : memberColorHex(msg.agentColor || (agent && agent.color));

        const row = el('div', 'gc-msg' +
            (isUser ? ' gc-msg-user' : ' gc-msg-agent') +
            (isMinutes ? ' gc-msg-minutes' : '') +
            (merged ? ' merged' : ''));
        if (merged) {
            // 连续消息：只补正文，保留悬停定位
            row.dataset.tip = name + ' · ' + timeLabel(msg.ts);
        } else {
            const head = el('div', 'gc-msg-head');
            if (!isUser) {
                const avatar = el('span', 'gc-avatar gc-avatar-sm');
                avatar.textContent = memberInitial(name);
                avatar.style.background = colorHex;
                if (msg.chair && !isMinutes) avatar.classList.add('chair');
                avatar.addEventListener('click', () => openMemberOf(state, msg, meta));
                head.appendChild(avatar);
            }
            const nameEl = el('span', 'gc-msg-name' + (isUser ? ' gc-msg-name-user' : ''), name);
            const tips: any[] = [];
            if (!isUser && msg.model && !msg.chair) tips.push(msg.model);
            if (!isUser && meta.roles && meta.roles[msg.agentId]) tips.push('角色：' + meta.roles[msg.agentId]);
            if (msg.timing && msg.timing.ttftMs) tips.push(`首字 ${(msg.timing.ttftMs / 1000).toFixed(1)}s`);
            if (Number(msg.round) > 0 && meta.mode !== 'free') tips.push(`第 ${msg.round} ${meta.mode === 'relay' ? '棒' : '轮'}`);
            if (tips.length) nameEl.dataset.tip = tips.join(' · ');
            if (!isUser && !isMinutes) nameEl.addEventListener('click', () => openMemberOf(state, msg, meta));
            head.appendChild(nameEl);
            head.appendChild(el('span', 'gc-msg-time', timeLabel(msg.ts)));
            row.appendChild(head);
        }

        const bubble = el('div', 'gc-bubble' + (isUser ? ' gc-bubble-user' : '') + (isMinutes ? ' gc-bubble-minutes' : ''));
        // 接力成员的【交棒】标记只留给引擎判读，气泡里不显示（落盘保留原样）
        const bodyText = (isUser || isMinutes) ? String(msg.content || '') : stripHandoffMarker(String(msg.content || ''));
        if (isUser) {
            bubble.textContent = bodyText;
        } else if (renderMarkdown) {
            bubble.innerHTML = renderMarkdown(bodyText);
            if (enhanceAnswerBody) enhanceAnswerBody(bubble);
        } else {
            bubble.textContent = bodyText;
        }
        row.appendChild(bubble);

        // 失败/超时/停止：气泡下小状态行（不再让整条消息变红字）
        const statusText = statusLineOf(msg);
        if (statusText) row.appendChild(el('div', 'gc-msg-status', statusText));

        // 立场卡（§3.5）：结构化 stance 摘要
        if (msg.groupBlock && (msg.groupBlock.stance || (msg.groupBlock.keyPoints && msg.groupBlock.keyPoints.length))) {
            row.appendChild(stanceCard(msg.groupBlock));
        }

        // 纪要卡操作（§3.8 / G4）
        if (isMinutes && meta.minutes) {
            const actions = el('div', 'gc-minutes-actions');
            const copyBtn = el('button', 'gc-btn', '复制');
            (copyBtn as HTMLButtonElement).type = 'button';
            copyBtn.addEventListener('click', () => {
                navigator.clipboard.writeText(meta.minutes.text || '').then(() => flash('纪要已复制')).catch(() => flash('复制失败'));
            });
            const exportBtn = el('button', 'gc-btn', '导出 Markdown');
            (exportBtn as HTMLButtonElement).type = 'button';
            exportBtn.addEventListener('click', () => {
                runtime.exportMinutes(state.groupId).then((result: any) => {
                    if (!result.ok && !result.canceled) flash(result.error);
                }).catch((e: any) => flash(((e as Error)?.message) || String(e)));
            });
            const backBtn = el('button', 'gc-btn', '带回当前会话');
            (backBtn as HTMLButtonElement).type = 'button';
            backBtn.dataset.tip = '把纪要投递到当前打开的 AI 会话（出现投递卡）';
            backBtn.addEventListener('click', () => {
                runtime.bringMinutesBack(state.groupId).then((result: any) => {
                    if (!result.ok) flash(result.error);
                }).catch((e: any) => flash(((e as Error)?.message) || String(e)));
            });
            actions.append(copyBtn, exportBtn, backBtn);
            row.appendChild(actions);
        }

        // hover 动作：复制 / @TA / 成员详情
        const hover = el('div', 'gc-msg-actions');
        const copyAction = el('button', 'gc-icon-btn');
        (copyAction as HTMLButtonElement).type = 'button';
        copyAction.dataset.tip = '复制';
        copyAction.appendChild(icon('copy', 12));
        copyAction.addEventListener('click', () => {
            navigator.clipboard.writeText(String(msg.content || '')).then(() => flash('已复制')).catch(() => {});
        });
        hover.appendChild(copyAction);
        if (!isUser && !isMinutes && agent) {
            const atAction = el('button', 'gc-icon-btn');
            (atAction as HTMLButtonElement).type = 'button';
            atAction.dataset.tip = '@TA';
            atAction.textContent = '@';
            atAction.addEventListener('click', () => {
                if (!state.composerCtl || state.dead) return;
                const control = state.composerCtl.control;
                const value = String(control.value || '');
                const add = value && !value.endsWith(' ') ? ' ' : '';
                // 走 execCommand 插入：可撤销且自然触发 input → 重扫 @ 胶囊
                insertComposerText(state, value.length, value.length, add + '@' + (msg.agentName || (agent && agent.name) || '') + ' ');
                try { control.focus(); } catch (e) { /* 焦点失败不影响 */ }
            });
            hover.appendChild(atAction);
        }
        row.appendChild(hover);
        return row;
    }

    function openMemberOf(state: any, msg: any, meta: any) {
        if (!msg.agentId) return;
        if (!openMemberTab) { flash('成员详情视图不可用'); return; }
        const config = getAIConfig();
        const agents = (config && Array.isArray(config.agents)) ? config.agents : [];
        const agent = agentOf(agents, msg.agentId);
        openMemberTab({groupId: state.groupId, agentId: msg.agentId, name: agent ? agent.name : (msg.agentName || ''), groupTitle: meta.title});
    }


    // ---------- 流式气泡 ----------


    // ---------- 输入区 ----------

    function bindComposer(state: any) {
        const control = state.composerCtl.control;
        syncMirrorStyles(state);
        const refresh = () => {
            autoGrow(control);
            // @ 胶囊：文本是唯一真源，每次输入重扫（改到胶囊中间会自然溶解回纯文本）
            rescanPills(state);
            updateMentionPop(state);
            state.sendBtn.classList.toggle('disabled', !String(control.value || '').trim());
        };
        control.addEventListener('input', refresh);
        // 镜像层随文本域滚动（内容超过 6 行出现滚动条后保持对齐）
        control.addEventListener('scroll', () => {
            state.inputMirror.scrollTop = control.scrollTop;
            state.inputMirror.scrollLeft = control.scrollLeft;
        });
        control.addEventListener('keydown', (e: any) => {
            if (state.mentionOpen && handleMentionKeys(state, e)) return;
            // QQ 式原子删除：Backspace/Delete 命中胶囊整段删（execCommand 参与原生撤销栈）
            if ((e.key === 'Backspace' || e.key === 'Delete') && !e.isComposing) {
                const range = expandDeletionRange(state.pills, control.selectionStart, control.selectionEnd,
                    e.key === 'Backspace' ? 'backspace' : 'delete');
                if (range) {
                    e.preventDefault();
                    try {
                        control.setSelectionRange(range.start, range.end);
                        if (!document.execCommand('delete')) throw new Error('execCommand 不可用');
                    } catch (err) {
                        // 兜底：setRangeText 直接改值（丢撤销栈，输入事件手动补发）
                        control.setRangeText('', range.start, range.end, 'end');
                        control.dispatchEvent(new Event('input', {bubbles: true}));
                    }
                    return;
                }
            }
            if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                e.preventDefault();
                sendComposer(state);
            }
        });
        state.sendBtn.classList.add('disabled');
        refresh();
    }

    // 成员名单（胶囊识别用：全部成员，静音与否由 runtime 决定回不回）
    function memberNamesOf(meta: any) {
        if (!meta) return [];
        const config = getAIConfig();
        const agents = (config && Array.isArray(config.agents)) ? config.agents : [];
        return meta.memberIds
            .map((id: any) => agentOf(agents, id))
            .filter((agent: any) => agent)
            .map((agent: any) => agent.name)
            .concat([MENTION_ALL]);
    }

    function rescanPills(state: any) {
        const control = state.composerCtl.control;
        if (!control || state.dead) return;
        const meta = (runtime.groupById(state.groupId) || {}).meta;
        state.pills = scanMentions(String(control.value || ''), memberNamesOf(meta));
        renderMirror(state);
    }

    // 镜像层样式与文本域对齐（逐项 longhand 比 font 简写更可靠），只同步一次，主题变量跟随 CSS


    // 用 execCommand 插入文本：参与原生撤销栈并自然触发 input（失败回落直接赋值）


    function sendComposer(state: any) {
        const control = state.composerCtl.control;
        const text = String(control.value || '').trim();
        if (!text) return;
        runtime.sendUserMessage(state.groupId, text).then((result: any) => {
            if (result.ok) {
                control.value = '';
                rescanPills(state);
                autoGrow(control);
                state.sendBtn.classList.add('disabled');
                closeMentionPop(state);
                state.unseen = 0;
                scrollToBottom(state, true);
                try { control.focus(); } catch (e) { /* 已卸载时忽略 */ }
            } else {
                flash(result.error || '发送失败', true);
            }
        }).catch((e: any) => flash(((e as Error)?.message) || String(e), true));
    }


    // @ 补全弹层
    function updateMentionPop(state: any) {
        const control = state.composerCtl.control;
        const parsed = mentionQuery(String(control.value || ''), control.selectionStart);
        if (!parsed) { closeMentionPop(state); return; }
        const meta = (runtime.groupById(state.groupId) || {}).meta;
        if (!meta) { closeMentionPop(state); return; }
        const config = getAIConfig();
        const agents = (config && Array.isArray(config.agents)) ? config.agents : [];
        const names = meta.memberIds
            .map((id: any) => agentOf(agents, id))
            .filter((agent: any) => agent && agent.enabled && !(meta.mutedAgentIds || []).includes(agent.id))
            .map((agent: any) => agent.name);
        const candidates = filterMentionCandidates([MENTION_ALL, ...names], parsed.query).slice(0, 8);
        if (!candidates.length) { closeMentionPop(state); return; }
        state.mentionQuery = parsed;
        state.mentionItems = candidates;
        state.mentionIndex = 0;
        state.mentionOpen = true;
        state.mentionPop.textContent = '';
        candidates.forEach((name: any, index: any) => {
            const row = el('button', 'gc-mention-item' + (index === 0 ? ' active' : ''));
            (row as HTMLButtonElement).type = 'button';
            row.textContent = name === MENTION_ALL ? '@' + name : name;
            row.addEventListener('click', () => applyMentionChoice(state, name));
            state.mentionPop.appendChild(row);
        });
        state.mentionPop.classList.remove('hidden');
    }

    function handleMentionKeys(state: any, e: any) {
        if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault();
            const total = state.mentionItems.length;
            state.mentionIndex = (state.mentionIndex + (e.key === 'ArrowDown' ? 1 : total - 1)) % total;
            [...state.mentionPop.children].forEach((child: any, index: any) => child.classList.toggle('active', index === state.mentionIndex));
            return true;
        }
        if (e.key === 'Enter' || e.key === 'Tab') {
            e.preventDefault();
            applyMentionChoice(state, state.mentionItems[state.mentionIndex]);
            return true;
        }
        if (e.key === 'Escape') {
            e.preventDefault();
            closeMentionPop(state);
            return true;
        }
        return false;
    }

    function applyMentionChoice(state: any, name: any) {
        const control = state.composerCtl.control;
        // 弹层打开时的补全区（@xxx）；execCommand 替换可撤销且自然触发 input → 重扫胶囊
        const parsed = state.mentionQuery || mentionQuery(String(control.value || ''), control.selectionStart);
        const caret = control.selectionStart;
        closeMentionPop(state);
        if (!parsed) return;
        insertComposerText(state, parsed.start, caret, '@' + String(name || '') + ' ');
        autoGrow(control);
        state.sendBtn.classList.toggle('disabled', !String(control.value || '').trim());
        try { control.focus(); } catch (e) { /* 已卸载时忽略 */ }
    }


    // ---------- 贴底跟随（ai-scroll-follow 单一来源） ----------




    // ---------- 讨论看板覆盖层 ----------

    function toggleBoard(state: any, force?: any) {
        const open = typeof force === 'boolean' ? force : !state.boardOpen;
        state.boardOpen = open;
        state.boardBtn.classList.toggle('active', open);
        const board = state.boardBody ? state.boardBody.parentElement : null;
        if (board) board.classList.toggle('hidden', !open);
        if (open) {
            const g = runtime.groupById(state.groupId);
            if (g) renderBoard(state, g);
        }
    }


    return {mountPanel};
}
