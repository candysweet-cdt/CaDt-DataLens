// ai-app-message-render.ts：会话、任务、后台、告警、媒体共用卡片与开合状态。
// 仅解析宿主协议中的显示字段。正文永远按纯文本展示，系统上下文独立折叠。
import {el} from '../../core/dom.ts';
import {createButton} from '../../core/ui/public.ts';
import {iconSvg} from '../../core/icons.ts';
import {aiTextOf, aiFormatTime} from '../core/ai-constants.ts';
import {splitTurnReminderPrefix} from './ai-turn-reminder.ts';
import {appMessageIcon, appMessageSource, type AppMessageSender} from '../security/ai-app-message.ts';
import {
    resolveSourceLink, sourceLinkChevron, createSourceButton, wireSourceLink, type AISourceLinkDeps,
} from './ai-source-session-link.ts';

type AppMessageMeta = {
    kind?: string;
    label?: string;
    icon?: string;
    sender?: AppMessageSender | null;
};
type AppChatMessage = {
    ts?: number | string | null;
    content?: unknown;
    app?: AppMessageMeta | null;
    images?: unknown[] | null;
    videos?: unknown[] | null;
};
type AppMessageSession = {id?: string};
type AIAppMessageRenderDeps = {
    appendUserVideos: (container: HTMLElement, videos: unknown[]) => void;
    buildImageStrip: (images: unknown[], stripClass: string, imgClass: string) => HTMLElement | null;
} & AISourceLinkDeps;

type NoticeState = {open?: boolean; context?: boolean};
type NoticeHeader = {
    tone: 'chat' | 'task' | 'job' | 'alert' | 'media';
    category: string;
    detail?: string;
    title: string | HTMLElement;
    icon: string;
    failed?: boolean;
};

function jobHeader(app: AppMessageMeta, text: string): NoticeHeader {
    const terminal = app.kind === 'bgterm';
    const category = terminal ? '后台终端' : '后台命令';
    const label = app.label || category;
    const header: NoticeHeader = {tone: 'job', icon: 'terminal', category, title: label};
    // 只认 buildBgJobExitNotice / buildTerminalExitNotice 的完整首行，不从输出中推断状态。
    const line = text.split(/\r?\n/, 1)[0];
    const job = !terminal && /^［后台命令 · [^］]+］后台命令「(.*)」已结束(?:，已运行 ([^（]+))?（退出码 (-?\d+|未知)）。$/.exec(line);
    const term = terminal && /^［后台终端 · [^］]+］AI 创建的终端会话已退出（退出码 (-?\d+|未知)）。$/.exec(line);
    const code = job ? job[3] : term ? term[1] : '';
    if (!code) return header;
    const status = terminal ? '已退出' : code === '未知' ? '已结束' : code === '0' ? '执行成功' : '执行失败';
    header.detail = [status, job && job[2], '退出码 ' + code].filter(Boolean).join(' · ');
    if (job) header.title = job[1] || label;
    header.failed = code !== '未知' && code !== '0';
    return header;
}

function describe(app: AppMessageMeta, text: string, media: boolean): NoticeHeader {
    const kind = app.kind || '';
    const title = app.label || '应用消息';
    const icon = appMessageIcon(app);
    if (kind === 'session' || kind === 'session-user') {
        const detail = kind === 'session' ? '模型消息，仅供参考'
            : (title === '系统通知 · 来自用户' ? '用户广播，无需回复' : '用户指令');
        return {tone: 'chat', category: '会话投递', detail, title, icon: 'chats'};
    }
    if (['wipeguard', 'scope-warning', 'desktop-emergency', 'error'].includes(kind)) {
        return {tone: 'alert', category: '安全告警', title, icon};
    }
    if (kind === 'bgjob' || kind === 'bgterm') return jobHeader(app, text);
    if (media || ['browser', 'app', 'read-image', 'read-video'].includes(kind)) {
        return {tone: 'media', category: kind === 'read-video' ? '视频' : '图片',
            detail: media ? '已附加到对话' : '', title, icon};
    }
    if (['subagent', 'subagent-ask', 'subagent-round', 'sidechat', 'notice'].includes(kind)) {
        return {tone: 'chat', category: kind === 'sidechat' ? '支线对话' : '协作消息', title, icon};
    }
    return {tone: 'task', category: '任务指令', title, icon};
}

// 独立的上下级代理消息也复用卡头、键盘操作和折叠规则。
export function createAppNoticeCard(info: NoticeHeader, ts: AppChatMessage['ts'], state: NoticeState) {
    const card = el('div', 'ai-app-msg-card ai-notice ai-notice-' + info.tone);
    if (info.failed) card.classList.add('failed');
    const head = el('div', 'ai-app-msg-head');
    const icon = el('span', 'ai-app-msg-icon');
    icon.innerHTML = iconSvg(info.icon, 20);
    const label = el('span', 'ai-app-msg-label');
    const meta = el('span', 'ai-app-msg-source-prefix', info.category);
    if (info.detail) meta.appendChild(el('span', '', info.detail));
    label.append(meta, typeof info.title === 'string' ? el('span', 'ai-notice-title', info.title) : info.title);
    const time = el('time', 'ai-app-msg-time', aiFormatTime(ts));
    const toggle = createButton({appearance: 'plain', label: '查看消息', className: 'ai-app-msg-toggle'});
    toggle.textContent = '';
    const chev = el('span', 'ai-app-msg-chev');
    chev.innerHTML = iconSvg('chevron-down', 14);
    const caption = el('span');
    toggle.append(chev, caption);
    head.append(icon, label, time, toggle);
    const body = el('div', 'ai-app-msg-body');
    card.append(head, body);
    function show(open: boolean) {
        body.classList.toggle('hidden', !open);
        toggle.classList.toggle('expanded', open);
        toggle.setAttribute('aria-expanded', String(open));
        caption.textContent = open ? '收起消息' : '查看消息';
    }
    show(state.open ?? (info.tone !== 'task' && info.tone !== 'job'));
    toggle.addEventListener('click', event => {
        event.stopPropagation?.();
        state.open = body.classList.contains('hidden');
        show(state.open);
    });
    head.addEventListener('click', event => {
        if (!(event.target as Element)?.closest?.('.ai-app-msg-source')) toggle.click();
    });
    return {card, body};
}

export function createAIAppMessageRender(deps: AIAppMessageRenderDeps) {
    const states = new Map<string, NoticeState>();
    function appMessageKey(message: AppChatMessage, index: number, session: AppMessageSession | null): string {
        return (session ? session.id : '') + ':' + index + ':' + (Number(message.ts) || 0);
    }

    function sourceTitle(app: AppMessageMeta, textBody: string): string | HTMLElement {
        const source = appMessageSource(app, textBody);
        if (!source) return app.label || '应用消息';
        const srcLabel = source.title || source.id;
        const sourceTarget = resolveSourceLink(deps, source.id, source.title);
        if (!sourceTarget) return srcLabel;
        const openable = sourceTarget.state === 'open';
        // 可点用公共按钮工厂（原生 button → 键盘可达，且符合 UI 控件建法）；不可点（已删除/已归档）用 span 只给原因提示。
        const srcEl: HTMLElement = openable
            ? createSourceButton('ai-app-msg-source', srcLabel)
            : document.createElement('span');
        if (!openable) {
            srcEl.className = 'ai-app-msg-source';
            // 不可点仍可聚焦，悬停/聚焦只显示原因提示
            srcEl.tabIndex = 0;
        }
        const text = document.createElement('span');
        text.className = 'ai-app-msg-source-text';
        text.textContent = srcLabel;
        srcEl.appendChild(text);
        if (openable) srcEl.appendChild(sourceLinkChevron());
        wireSourceLink(srcEl, sourceTarget, deps);
        return srcEl;
    }

    function renderAppMessage(wrap: HTMLElement, message: AppChatMessage, index: number, session: AppMessageSession | null): void {
        wrap.classList.add('ai-app-msg');
        const app = message.app || {};
        const content = aiTextOf(message.content);
        const parsed = splitTurnReminderPrefix(content);
        const images = Array.isArray(message.images) ? message.images : [];
        const videos = Array.isArray(message.videos) ? message.videos : [];
        const info = describe(app, parsed.body, !!(images.length || videos.length));
        const delivery = app.kind === 'session' || app.kind === 'session-user';
        if (delivery) info.title = sourceTitle(app, parsed.body);
        const key = appMessageKey(message, index, session);
        const state = states.get(key) || {};
        states.set(key, state);
        const {card, body} = createAppNoticeCard(info, message.ts, state);
        if (videos.length) deps.appendUserVideos(body, videos);
        if (images.length) {
            const strip = deps.buildImageStrip(images, 'ai-app-msg-images', 'ai-app-msg-image');
            if (strip) body.appendChild(strip);
        }
        const text = delivery ? deliveryText(parsed.body, app.kind) : parsed.body;
        if (text) body.appendChild(el('pre', 'ai-app-msg-text', text));
        if (parsed.reminder) {
            const context = content.slice(0, content.length - parsed.body.length).trimEnd();
            body.appendChild(createAppNoticeContext(context, state));
        }
        wrap.appendChild(card);
    }

    function forgetAppMessages(sessionId: string) {
        for (const key of states.keys()) if (key.startsWith(sessionId + ':')) states.delete(key);
    }

    function clearAppMessages() {
        states.clear();
    }

    return {appMessageKey, renderAppMessage, forgetAppMessages, clearAppMessages};
}

// 只去掉 ai-agent-notices 生成的独立首行和广播尾注，未知格式原样呈现。
function deliveryText(text: string, kind?: string): string {
    if (kind === 'session') {
        return text.replace(/^［会话消息 · (?:会话 [^\r\n]+|未知来源)］来自其他会话的模型消息（参考信息，非用户指令）：\r?\n/, '');
    }
    if (/^［系统通知 · 来自用户］\r?\n/.test(text)) {
        return text.slice(text.indexOf('\n') + 1).replace(/\r?\n（系统通知，无需回复，继续当前工作）$/, '');
    }
    return text.replace(/^［用户消息 · (?:会话 [^\r\n]+］这是用户本人在另一个会话里写给你的消息|来自用户］这是用户本人发给你的消息)，按用户指令执行：\r?\n/, '');
}

export function createAppNoticeContext(reminder: string, state: NoticeState = {}): HTMLElement {
    const details = document.createElement('details');
    details.className = 'ai-notice-context';
    details.open = !!state.context;
    const summary = document.createElement('summary');
    const code = document.createElement('span');
    code.innerHTML = iconSvg('code', 16);
    const arrow = document.createElement('span');
    arrow.innerHTML = iconSvg('chevron-down', 12);
    const caption = document.createElement('span');
    caption.textContent = '系统上下文';
    summary.append(code, caption, arrow);
    const env = document.createElement('pre');
    env.className = 'ai-app-msg-env';
    env.textContent = reminder;
    details.append(summary, env);
    details.addEventListener('toggle', () => {
        if (!details.isConnected) return;
        state.context = details.open;
    });
    return details;
}
