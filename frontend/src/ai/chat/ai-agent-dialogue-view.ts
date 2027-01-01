// ai-agent-dialogue-view.ts：子代理问答的双头像时间线、折叠状态、原文和本地回放。
// 信箱正文和调用参数只写入文本节点，回放不调用工具，也不改动会话。
import {el} from '../../core/dom.ts';
import {iconSvg} from '../../core/icons.ts';
import {createBadge, createButton} from '../../core/ui/public.ts';
import {aiFormatTime} from '../core/ai-constants.ts';
import {createAppNoticeCard, createAppNoticeContext} from './ai-app-message-render.ts';
import {splitTurnReminderPrefix} from './ai-turn-reminder.ts';
import type {AgentDialogue} from './ai-agent-dialogue.ts';

type Mode = 'open' | 'folded' | 'raw';
type Context = {ts?: number | string | null; nested: boolean; archived?: boolean; base?: number; quote: boolean};

function participant(name: string, action: string, asking: boolean) {
    const row = el('div', 'ai-dialogue-post ' + (asking ? 'asking' : 'replying'));
    const avatar = el('span', 'ai-dialogue-avatar');
    avatar.innerHTML = iconSvg(asking ? 'agent-ask-face' : 'agent-reply-face', 20);
    const body = el('div', 'ai-dialogue-body');
    const by = el('div', 'ai-dialogue-author');
    const role = el('span', '', action);
    by.append(el('strong', '', name), role);
    body.appendChild(by);
    row.append(avatar, body);
    return {row, body, role, by};
}

// 投影消息保留代理身份和作业号，开合状态由宿主按消息对象保存。
export function renderAgentPost(content: string, app: Record<string, unknown>, ts?: number | string | null,
    state: {open?: boolean; context?: boolean} = {}) {
    const report = app.agentReport === true;
    const job = report && app.kind === 'bgjob';
    const title = el('span', 'ai-notice-title', report ? '回报' : app.assignment ? '派单' : '补充指令');
    if (job && typeof app.label === 'string') title.appendChild(el('small', '', app.label));
    const {card, body} = createAppNoticeCard({
        tone: job ? 'job' : 'chat', category: report ? '下级代理' : '上级代理', title,
        icon: job ? 'terminal' : report ? 'agent-ask-face' : 'agent-reply-face',
    }, ts, state);
    card.classList.add(report ? 'ai-agent-report' : 'ai-parent-instruction');
    const parsed = splitTurnReminderPrefix(content);
    body.appendChild(el('pre', 'ai-app-msg-text ai-dialogue-text', parsed.body));
    if (parsed.reminder) body.appendChild(createAppNoticeContext(content.slice(0, content.length - parsed.body.length).trimEnd(), state));
    return card;
}

function questionPost(data: AgentDialogue) {
    const {row, body} = participant(data.name, '提问', true);
    for (const [i, question] of data.questions.entries()) {
        const words = el('div', 'ai-dialogue-text');
        if (data.questions.length > 1) words.appendChild(el('span', 'ai-dialogue-n', (i + 1) + '. '));
        // 仅给行内标识符加等宽样式，不触发 Markdown 的活动内容或外部资源加载。
        for (const part of question.text.split(/(\b[a-z]+[A-Z][a-zA-Z0-9]*\b)/)) {
            if (part) words.appendChild(el(/^[a-z]+[A-Z]/.test(part) ? 'code' : 'span', '', part));
        }
        body.appendChild(words);
        if (!question.options.length) continue;
        const choices = el('div', 'ai-dialogue-options');
        for (const option of question.options) {
            const selected = option === data.selected;
            const badge = createBadge({tone: selected ? 'success' : 'muted'});
            if (selected) {
                const tick = el('span', 'ai-dialogue-tick');
                tick.innerHTML = iconSvg('check', 14);
                badge.appendChild(tick);
                badge.setAttribute('aria-label', '已选 ' + option);
            }
            badge.appendChild(el('span', '', option));
            choices.appendChild(badge);
        }
        body.appendChild(choices);
    }
    return row;
}

function original(data: AgentDialogue) {
    const box = el('div', 'ai-dialogue-original');
    if (data.raw) box.append(el('strong', '', '子代理提问'), el('pre', '', data.raw));
    if (data.reply) {
        box.append(el('strong', '', 'agent_send'), el('pre', '', data.reply.args),
            el('strong', '', '投递回执'), el('pre', '', data.reply.receipt));
    }
    return box;
}

function renderCard(data: AgentDialogue, ctx: Context, modes: Map<string, Mode>) {
    const key = data.agentId + '\n' + data.askId;
    const card = el('section', 'ai-agent-dialogue ai-notice-chat');
    const parsed = splitTurnReminderPrefix(data.raw);
    const context = parsed.reminder ? createAppNoticeContext(data.raw.slice(0, data.raw.length - parsed.body.length).trimEnd()) : null;
    const content = el('div', 'ai-dialogue-content');
    const bar = el('div', 'ai-dialogue-bar');
    const button = (label: string, icon: string, cls: string) =>
        createButton({label, icon, appearance: 'plain', className: cls, iconSize: 16});
    const fold = button('代理问答', 'chats', 'ai-dialogue-fold');
    const caret = el('span', 'ai-dialogue-caret');
    fold.appendChild(caret);
    bar.appendChild(fold);
    if (ctx.ts) bar.appendChild(el('time', '', aiFormatTime(ctx.ts)));
    const {reply} = data;
    const brief = el('span', 'ai-dialogue-brief');
    brief.appendChild(el('span', '', data.name));
    if (reply) {
        const result = el('span', 'ai-dialogue-result');
        if (!reply.late) result.innerHTML = iconSvg('check', 14);
        result.appendChild(el('span', '', reply.late ? '已超时' : data.selected || '已回复'));
        brief.appendChild(result);
    }
    const play = button('回放', 'play', 'ai-dialogue-play');
    const source = button('原文', 'code', 'ai-dialogue-source');
    const tools = el('div', 'ai-dialogue-tools');
    if (reply) tools.appendChild(play);
    tools.appendChild(source);
    bar.append(brief, tools);
    const thread = el('div', 'ai-dialogue-thread');
    if (data.questions.length) thread.appendChild(questionPost(data));
    const recipient = data.questions.length ? '' : '「' + data.name + '」';
    const action = '回复' + recipient + (reply?.late ? ' · 已超时，作为普通消息排队' : '');
    const sender = ctx.nested ? '上级代理' : '主代理';
    const post = participant(sender, action, false);
    const words = el('div', 'ai-dialogue-text', reply?.text);
    if (reply) {
        if (data.replyIndex != null) {
            if (!ctx.archived) post.row.dataset.aiIdx = String(data.replyIndex);
            else if (ctx.base != null) post.row.dataset.aiArchiveIdx = String(ctx.base + data.replyIndex);
        }
        if (reply.late) post.row.classList.add('late');
        post.body.appendChild(words);
        thread.appendChild(post.row);
    } else {
        thread.appendChild(el('div', 'ai-dialogue-missing', '暂无回复记录'));
    }
    content.appendChild(thread);
    card.append(bar, content);
    if (context) card.appendChild(context);
    let raw: HTMLElement | undefined;
    let mode: Mode = modes.get(key) ?? (ctx.quote ? 'folded' : 'open');
    let timer: ReturnType<typeof setTimeout> | undefined;

    function finish() {
        clearTimeout(timer);
        timer = undefined;
        card.classList.toggle('replaying', false);
        post.role.textContent = action;
        words.textContent = reply?.text || '';
        if (words.style) words.style.minHeight = '';
        play.innerHTML = iconSvg('play', 14);
        play.appendChild(el('span', '', '回放'));
    }
    function show(next: Mode, manual = true) {
        if (timer != null) finish();
        mode = next;
        if (manual) modes.set(key, mode);
        const folded = mode === 'folded', isRaw = mode === 'raw';
        card.classList.toggle('folded', folded);
        fold.setAttribute('aria-expanded', String(!folded));
        caret.innerHTML = iconSvg(folded ? 'chevron-right' : 'chevron-down', 14);
        source.setAttribute('aria-pressed', String(isRaw));
        source.innerHTML = iconSvg(isRaw ? 'chevron-left' : 'code', 16);
        source.appendChild(el('span', '', isRaw ? '问答' : '原文'));
        thread.hidden = mode !== 'open';
        if (context) context.hidden = folded;
        if (isRaw && !raw) {
            raw = original({...data, raw: parsed.body});
            content.appendChild(raw);
        }
        if (raw) raw.hidden = !isRaw;
    }
    function replay() {
        if (!reply || timer != null) return finish();
        show('open');
        card.classList.add('replaying');
        play.innerHTML = iconSvg('stop', 14);
        play.appendChild(el('span', '', '跳过'));
        post.role.textContent = '正在回复…';
        const height = words.offsetHeight;
        if (height) words.style.minHeight = height + 'px';
        words.textContent = '';
        const chars = Array.from(reply.text);
        const step = Math.ceil(chars.length / 65);
        let count = 0;
        function advance() {
            if (card.isConnected === false || count + step >= chars.length ||
                globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return finish();
            count += step;
            card.classList.toggle('replaying', false);
            post.role.textContent = action;
            words.textContent = chars.slice(0, count).join('');
            timer = setTimeout(advance, 48);
        }
        timer = setTimeout(advance, 1000);
    }
    play.addEventListener('click', replay);
    fold.addEventListener('click', () => show(mode === 'folded' ? 'open' : 'folded'));
    source.addEventListener('click', () => show(mode === 'raw' ? 'open' : 'raw'));
    // 样式切换不重建消息，只同步尚未手动操作的问答。
    card.addEventListener('ai-dialogue-style', event => {
        if (!modes.has(key)) show((event as CustomEvent<boolean>).detail ? 'folded' : 'open', false);
    });
    show(mode, false);
    return card;
}

export function createAgentDialogueView() {
    // 跟随消息对象回收。重绘保留手动选择，绝不自动重新播放。
    const states = new WeakMap<object, Map<string, Mode>>();
    return (owner: object, data: AgentDialogue, ctx: Context) => {
        let modes = states.get(owner);
        if (!modes) states.set(owner, modes = new Map());
        return renderCard(data, ctx, modes);
    };
}
