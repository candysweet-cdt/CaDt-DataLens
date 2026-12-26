// ai/group/ai-group-view-parts.ts：群聊视图的纯渲染片段。\n//\n// 从 ai-group-view.ts 搬出（P2）。这批函数的共同形态是 **state 当参数**\n// （renderDeleted(state, …) / renderBoard(state, g, …)），不读闭包里的任何东西——\n// 所以搬走零风险，也不需要在两处之间同步状态。

import {Button, createInput, createTextarea, renderEmptyState} from '../../core/ui/public.ts';
import {el} from '../../core/dom.ts';
import {isComposingKey} from '../../core/keymap.ts';
import {createScrollGesture, createShrinkBurst, nextStickState} from '../chat/ai-scroll-follow.ts';
import {STANCE_LABELS, stripHandoffMarker} from './ai-group-model.ts';
import {buildRichHtml, memberColorHex, memberInitial} from './ai-group-ui-model.ts';

const COMPOSER_MAX_PX = 132;

// ── 本文件内容 ──
// 从宿主文件机器筛选外提：不碰任何可变状态、不调用其他工厂内函数。
// 共 20 个函数。对外只经 createXxx 工厂暴露。

// deps 只放**宿主能力**（提示 / 配置 / 运行时 / 跳转入口）。memberInitial / memberColorHex /
// buildRichHtml 是 ai-group-ui-model.ts 的纯函数，直接 import——外提时它们曾被误写成
// deps 键，而宿主的 deps 里从来没有这三个，群聊视图一挂载就抛 TypeError。
// flash 与 getAIConfig 在本文件里是无守卫直调的，所以是必填：由 createAIGroupView 传**已兜底**
// 的版本（原始 deps 上这两个键都可能缺失）。
export type GroupViewPartsDeps = {
    flash: (message: string, error?: boolean) => void;
    getAIConfig: () => any;
    openMemberTab?: ((spec: {groupId: string; agentId: string; name?: string; groupTitle?: string}) => void) | null;
    runtime: any;
    showSessions?: (() => void) | null;
    notifyFailure?: ((...args: any[]) => void) | null;
};

// ===== 工厂与视图部件 =====
export function createGroupViewParts(deps: GroupViewPartsDeps) {
    // 宿主 deps 上的能力（与原宿主同名）
    const flash = deps.flash;
    const getAIConfig = deps.getAIConfig;
    const openMemberTab = deps.openMemberTab;
    const runtime = deps.runtime;
    const showSessions = deps.showSessions;
    const notifyFailure = (...args: any[]) => (typeof deps.notifyFailure === 'function' ? deps.notifyFailure(...args) : undefined);

// ===== 已删除群聊占位 =====
    function renderDeleted(state: any) {
        if (state.deletedShown) return;
        state.deletedShown = true;
        closeMenu(state);
        state.shell.textContent = '';
        // 空态收编 core/empty-state.js：与其它域的空态同一套观感
        state.shell.appendChild(renderEmptyState({
            title: '群聊已删除或不可用',
            hint: '共享对话与成员私有过程已进回收站。',
            action: {label: '返回会话', onClick: () => { if (showSessions) showSessions(); }},
        }));
    }

// ===== 成员头像重建 =====
    function rebuildAvatars(state: any, meta: any) {
        const focused = document.activeElement instanceof HTMLElement && state.avatarsEl.contains(document.activeElement)
            ? document.activeElement.dataset.gcAgentId : undefined;
        state.avatarsEl.textContent = '';
        const config = getAIConfig();
        const agents = (config && Array.isArray(config.agents)) ? config.agents : [];
        const muted = meta.mutedAgentIds || [];
        for (const id of meta.memberIds) {
            const agent = agents.find((item: any) => item && item.id === id);
            const tips = [agent ? agent.name : '已删除成员'];
            if (meta.roles && meta.roles[id]) tips.push(meta.roles[id]);
            if (muted.includes(id)) tips.push('已静音');
            const avatar = Button({label: memberInitial(agent ? agent.name : '?'), tip: tips.join(' · '),
                appearance: 'plain', className: 'gc-avatar'});
            avatar.setAttribute('aria-label', tips.join(' · '));
            avatar.dataset.gcAgentId = id;
            avatar.style.background = memberColorHex(agent && agent.color);
            if (muted.includes(id)) avatar.classList.add('muted');
            if (meta.chair && meta.chair.kind === 'member' && meta.chair.agentId === id) avatar.classList.add('chair');
            avatar.addEventListener('click', () => {
                if (!openMemberTab) { flash('成员详情视图不可用'); return; }
                openMemberTab({groupId: state.groupId, agentId: id, name: agent ? agent.name : '', groupTitle: meta.title});
            });
            state.avatarsEl.appendChild(avatar);
            if (id === focused) avatar.focus({preventScroll: true});
        }
    }

// ===== 话题标题与讨论动作 =====
    function renderTopic(state: any, meta: any) {
        const topic = String(meta.topic || '').trim();
        state.topicEl.classList.toggle('hidden', !topic);
        if (topic && state.topicEl.textContent !== topic) {
            state.topicEl.textContent = topic;
            state.topicEl.classList.remove('expanded');
            state.topicEl.setAttribute('aria-expanded', 'false');
        }
    }

    function runDiscussionAction(state: any) {
        const meta = (runtime.groupById(state.groupId) || {}).meta;
        if (!meta || meta.mode === 'free') return;
        if (meta.mode === 'relay') {
            const run = runtime.relaySnapshot(state.groupId);
            if (run && run.running) {
                runtime.pauseRelay(state.groupId);
            } else if (run && run.paused) {
                runtime.resumeRelay(state.groupId);
            } else {
                runtime.startRelay(state.groupId);
            }
            return;
        }
        const disc = runtime.discussionSnapshot(state.groupId);
        if (disc && disc.running) {
            runtime.pauseDiscussion(state.groupId);
        } else if (disc && disc.paused) {
            runtime.resumeDiscussion(state.groupId);
        } else {
            runtime.startDiscussion(state.groupId);
        }
    }

    function closeMenu(state: any) {
        if (state.menuCleanup) { state.menuCleanup(); state.menuCleanup = null; }
        if (state.menuEl && state.menuEl.parentElement) state.menuEl.parentElement.removeChild(state.menuEl);
        state.menuEl = null;
    }

// ===== 空状态与时间线插入 =====
    function buildEmptyState(state: any, g: any) {
        const meta = g.meta;
        const empty = el('div', 'gc-empty-state');
        const config = getAIConfig();
        const agents = (config && Array.isArray(config.agents)) ? config.agents : [];
        const avatars = el('div', 'gc-avatars gc-avatars-lg');
        for (const id of meta.memberIds) {
            const agent = agents.find((item: any) => item && item.id === id);
            const avatar = el('span', 'gc-avatar');
            avatar.textContent = memberInitial(agent ? agent.name : '?');
            avatar.style.background = memberColorHex(agent && agent.color);
            avatar.dataset.tip = agent ? agent.name : '已删除成员';
            avatars.appendChild(avatar);
        }
        empty.appendChild(avatars);
        empty.appendChild(el('div', 'gc-empty-title', meta.title || '未命名群聊'));
        if (meta.topic) empty.appendChild(el('div', 'gc-empty-topic', meta.topic));
        empty.appendChild(el('div', 'gc-empty-hint',
            meta.mode === 'free'
                ? '发条消息开始：@点名谁谁回，@全体成员人人回'
                : (meta.mode === 'relay'
                    ? '发条需求开始接力：成员按链序交棒，后者可 @ 前棒回问'
                    : '发条消息或点「开始讨论」，@ 成员可以点名发言')));
        return empty;
    }

    function insertTimelineNode(state: any, node: any, ts: any) {
        if (state.streamingRow && state.streamingRow.parentElement === state.list) {
            state.list.insertBefore(node, state.streamingRow);
        } else {
            state.list.appendChild(node);
        }
        if (!state.stick.stickBottom) state.unseen++;
    }

    function agentOf(agents: any, agentId: any) {
        return (agents || []).find((item: any) => item && item.id === agentId) || null;
    }

// ===== 立场卡与流式渲染 =====
    function stanceCard(block: any) {
        const card = el('div', 'gc-stance');
        if (block.stance) card.appendChild(el('span', 'gc-badge gc-badge-stance-' + block.stance, '立场：' + ((STANCE_LABELS as Record<string, string>)[block.stance] || block.stance)));
        for (const point of block.keyPoints || []) card.appendChild(el('span', 'gc-badge', '要点：' + point));
        for (const concern of block.concerns || []) card.appendChild(el('span', 'gc-badge gc-badge-concern', '担忧：' + concern));
        for (const question of block.questions || []) card.appendChild(el('span', 'gc-badge gc-badge-question', '疑问：' + question));
        return card;
    }

    function renderStreaming(state: any, g: any) {
        const stream = runtime.activeStreamOf(state.groupId);
        if (!stream) {
            if (state.streamingRow) {
                state.streamingRow.remove();
                state.streamingRow = null;
                state.streamingKey = '';
                if (state.elapsedTimer) {
                    clearInterval(state.elapsedTimer);
                    state.elapsedTimer = null;
                }
            }
            return;
        }
        if (!state.streamingRow || state.streamingKey !== stream.roundId) {
            if (state.streamingRow) state.streamingRow.remove();
            state.streamingKey = stream.roundId;
            const row = el('div', 'gc-msg gc-msg-agent gc-msg-streaming');
            const head = el('div', 'gc-msg-head');
            const avatar = el('span', 'gc-avatar gc-avatar-sm');
            avatar.textContent = memberInitial(stream.agentName);
            avatar.style.background = memberColorHex(stream.agentColor);
            head.appendChild(avatar);
            head.appendChild(el('span', 'gc-msg-name', stream.agentName || '成员'));
            state.streamNoteEl = el('span', 'gc-msg-typing', '正在思考…');
            head.appendChild(state.streamNoteEl);
            state.elapsedEl = el('span', 'gc-msg-time', '0s');
            head.appendChild(state.elapsedEl);
            row.appendChild(head);
            state.streamingContentEl = el('div', 'gc-bubble gc-bubble-streaming');
            row.appendChild(state.streamingContentEl);
            state.list.appendChild(row); // 流式气泡固定最后，新消息用 insertBefore 插到它前面
            state.streamingRow = row;
            if (state.elapsedTimer) clearInterval(state.elapsedTimer);
            state.elapsedTimer = setInterval(() => {
                if (!state.elapsedEl || !stream) return;
                state.elapsedEl.textContent = Math.round((Date.now() - stream.startedAt) / 1000) + 's';
            }, 1000);
        }
        const hasContent = !!stream.content;
        state.streamingContentEl.textContent = hasContent ? stream.content : '';
        state.streamingContentEl.classList.toggle('typing', !hasContent);
        state.streamNoteEl.textContent = stream.statusNote || (stream.thinking && !hasContent ? '思考中…' : '正在输入…');
    }

// ===== 镜像样式与镜像渲染 =====
    function syncMirrorStyles(state: any) {
        const control = state.composerCtl.control;
        const mirror = state.inputMirror;
        if (!control || !mirror) return;
        const cs = getComputedStyle(control);
        const box = (prop: any, extra?: any) => (parseFloat(cs[prop]) || 0) + (extra || 0);
        mirror.style.fontFamily = cs.fontFamily;
        mirror.style.fontSize = cs.fontSize;
        mirror.style.fontWeight = cs.fontWeight;
        mirror.style.fontStyle = cs.fontStyle;
        mirror.style.lineHeight = cs.lineHeight;
        mirror.style.letterSpacing = cs.letterSpacing;
        mirror.style.whiteSpace = 'pre-wrap';
        mirror.style.overflowWrap = 'anywhere';
        mirror.style.wordBreak = cs.wordBreak === 'normal' ? 'normal' : cs.wordBreak;
        mirror.style.padding = [
            box('paddingTop', box('borderTopWidth')),
            box('paddingRight', box('borderRightWidth')),
            box('paddingBottom', box('borderBottomWidth')),
            box('paddingLeft', box('borderLeftWidth')),
        ].map((n: any) => n + 'px').join(' ');
    }

    function renderMirror(state: any) {
        const control = state.composerCtl.control;
        const mirror = state.inputMirror;
        if (!control || !mirror) return;
        mirror.innerHTML = buildRichHtml(String(control.value || ''), state.pills);
        mirror.scrollTop = control.scrollTop;
        mirror.scrollLeft = control.scrollLeft;
    }

// ===== 输入框与提及弹层 =====
    function insertComposerText(state: any, start: any, end: any, text: any) {
        const control = state.composerCtl.control;
        control.focus();
        try {
            control.setSelectionRange(start, end);
            if (document.execCommand('insertText', false, text)) return true;
        } catch (err) { /* execCommand 不可用走兜底 */ }
        control.setRangeText(text, start, end, 'end');
        control.dispatchEvent(new Event('input', {bubbles: true}));
        return false;
    }

    function autoGrow(control: any) {
        control.style.height = 'auto';
        control.style.height = Math.min(control.scrollHeight, COMPOSER_MAX_PX) + 'px';
    }

    function renderComposerState(state: any) {
        const stream = runtime.activeStreamOf(state.groupId);
        state.stopBtn.classList.toggle('hidden', !stream);
        if (stream) state.stopBtn.dataset.tip = '停止 ' + (stream.agentName || '当前发言');
    }

    function closeMentionPop(state: any) {
        state.mentionOpen = false;
        state.mentionItems = [];
        state.mentionPop.classList.add('hidden');
        state.mentionPop.textContent = '';
    }

// ===== 滚动跟随与看板渲染 =====
    function bindScrollFollow(state: any, scroll: any) {
        const note = () => state.gesture.note();
        scroll.addEventListener('wheel', note, {passive: true});
        scroll.addEventListener('touchstart', (e: any) => { state.gesture.begin(); note(); }, {passive: true});
        scroll.addEventListener('touchmove', note, {passive: true});
        scroll.addEventListener('touchend', () => state.gesture.end());
        scroll.addEventListener('keydown', (e: any) => {
            if (['PageUp', 'PageDown', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) note();
        });
        scroll.addEventListener('scroll', () => {
            const top = scroll.scrollTop;
            const distance = scroll.scrollHeight - scroll.clientHeight - top;
            const byUser = state.gesture.active() || state.burst.push(top < state.stick.lastTop);
            const next = nextStickState(state.stick, {top, distance});
            state.stick = {stickBottom: next.stickBottom, lastTop: top, byUser};
            if (next.refollow) scroll.scrollTop = scroll.scrollHeight;
            if (next.stickBottom) state.unseen = 0;
            state.scrollBtn.classList.toggle('hidden', !!next.stickBottom);
            state.scrollBtn.textContent = '回到底部' + (state.unseen ? ' · ' + state.unseen : '');
        }, {passive: true});
    }

    function followGrowth(state: any) {
        const scroll = state.scroll;
        if (!scroll) return;
        const distance = scroll.scrollHeight - scroll.clientHeight - scroll.scrollTop;
        if (state.stick.stickBottom) {
            scroll.scrollTop = scroll.scrollHeight;
            state.stick.lastTop = scroll.scrollTop;
            state.scrollBtn.classList.add('hidden');
        } else {
            // 用户在读历史：不抢滚动，只更新未读计数
            state.scrollBtn.textContent = '回到底部' + (state.unseen ? ' · ' + state.unseen : '');
            if (distance <= 4) {
                state.stick.stickBottom = true;
                state.unseen = 0;
                state.scrollBtn.classList.add('hidden');
            }
        }
    }

    function scrollToBottom(state: any, smooth: any) {
        const scroll = state.scroll;
        if (!scroll) return;
        if (smooth && scroll.scrollTo) {
            scroll.scrollTo({top: scroll.scrollHeight, behavior: 'smooth'});
        } else {
            scroll.scrollTop = scroll.scrollHeight;
        }
        state.stick.stickBottom = true;
        state.stick.lastTop = scroll.scrollTop;
        state.unseen = 0;
        state.scrollBtn.classList.add('hidden');
    }

    function renderBoard(state: any, g: any) {
        const d = g.meta.discussion;
        if (!d) return;
        const box = state.boardBody;
        box.textContent = '';
        const section = (title: any, items: any, renderer: any) => {
            if (!items || !items.length) return;
            box.appendChild(el('div', 'gc-drawer-sec-title', title));
            const sec = el('div', 'gc-drawer-sec');
            for (const item of items) sec.appendChild(renderer(item));
            box.appendChild(sec);
        };
        if (d.agenda.length) section('议程', d.agenda, (item: any) => el('div', 'gc-drawer-item', item));
        section('成员立场', (d.positions || []).filter((p: any) => p && p.stance), (pos: any) => {
            const row = el('div', 'gc-drawer-item');
            row.appendChild(el('span', 'gc-badge gc-badge-stance-' + pos.stance, `${pos.name || pos.agentId}：${(STANCE_LABELS as Record<string, string>)[pos.stance] || pos.stance}`));
            for (const point of pos.keyPoints || []) row.appendChild(el('div', 'gc-drawer-sub', '· ' + point));
            for (const concern of pos.concerns || []) row.appendChild(el('div', 'gc-drawer-sub', '· 担忧：' + concern));
            return row;
        });
        section('共识', d.agreements, (item: any) => el('div', 'gc-drawer-item', item));
        section('分歧', d.disagreements, (item: any) => {
            const row = el('div', 'gc-drawer-item');
            row.textContent = `${item.point}（${(item.sides || []).join(' vs ')}）${item.resolution ? ' → ' + item.resolution : ''}`;
            return row;
        });
        section('未决问题', d.openQuestions, (item: any) => el('div', 'gc-drawer-item', item));
        section('决定', d.decisions, (item: any) => el('div', 'gc-drawer-item', item));
        // 任务板（§1.2 任务模式可增改；圆桌模式只读展示）
        if ((d.actionItems || []).length || g.meta.mode === 'task') {
            box.appendChild(el('div', 'gc-drawer-sec-title', '任务板'));
            const taskBox = el('div', 'gc-drawer-sec');
            const statusOrder = ['todo', 'doing', 'done', 'blocked'];
            const statusLabel = {todo: '待办', doing: '进行中', done: '完成', blocked: '阻塞'};
            for (const item of d.actionItems || []) {
                const row = el('div', 'gc-drawer-item');
                row.appendChild(el('span', 'gc-drawer-task-title', `${item.title}（${item.ownerId || '待定'}）`));
                const cycleBtn = Button({label: (statusLabel as Record<string, string>)[item.status] || item.status || '状态',
                    appearance: 'plain', className: 'gc-btn gc-task-cycle'});
                cycleBtn.addEventListener('click', () => {
                    const next = statusOrder[(statusOrder.indexOf(item.status) + 1) % statusOrder.length];
                    runtime.updateActionItem(state.groupId, item.id, {status: next}).catch((e: any) => flash(((e as Error)?.message) || String(e)));
                });
                row.appendChild(cycleBtn);
                taskBox.appendChild(row);
            }
            if (g.meta.mode === 'task') {
                const addRow = el('div', 'gc-drawer-item gc-task-add');
                // 表单控件硬规范：一律走 core/form-controls.js 工厂
                const titleCtl = createInput({placeholder: '新任务（回车添加）'});
                titleCtl.control.addEventListener('keydown', (e) => {
                    if (isComposingKey(e)) return;
                    if (e.key === 'Enter' && titleCtl.control.value.trim()) {
                        runtime.addActionItem(state.groupId, titleCtl.control.value.trim()).then((result: any) => {
                            if (result.ok) titleCtl.control.value = '';
                            else flash(result.error);
                        }).catch((err: any) => flash((err && err.message) || String(err)));
                    }
                });
                addRow.appendChild(titleCtl.element);
                taskBox.appendChild(addRow);
            }
            box.appendChild(taskBox);
        }
        section('请求发言', (d.floorRequests || []).slice(-6), (req: any) => {
            const row = el('div', 'gc-drawer-item');
            row.textContent = `${req.fromName || req.from} → ${req.to}${req.reason ? '：' + req.reason : ''}`;
            return row;
        });
        if (d.lastRoundSummary) section('上一轮小结', [d.lastRoundSummary], (item: any) => el('div', 'gc-drawer-item', item));
        if (!box.children.length) {
            box.appendChild(el('div', 'gc-drawer-item', '看板还是空的：开始讨论后由主持人开场与成员立场自动填充。'));
        }
    }

    return {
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
    };
}
