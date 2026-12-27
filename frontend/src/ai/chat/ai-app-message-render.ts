// ai-app-message-render.ts：应用注入消息卡的渲染（AP-17a 自 ai-panel.js 拆出）——Git 快捷操作 / 定时任务 / 浏览器截图 /
// 会话投递等「不是用户手打」的消息用全宽卡片展示：来源标识 + 指令全文默认收起 + 「查看指令 / 查看渲染」切换 + 长卡片懒渲染。
// 展开和原文视图状态与派生 Markdown 缓存独立：淘汰 HTML 不改变折叠状态，重放需要时重新渲染。
// deps：appendUserVideos / buildImageStrip（宿主里与用户消息共用的媒体挂载）/ renderMarkdown（宿主构造期注入的渲染器，懒加载 mermaid 等由它自己管）。
import {iconSvg} from '../../core/icons.ts';
import {createStringByteCache} from '../../core/render/string-byte-cache.ts';
import {aiTextOf, aiFormatTime} from '../core/ai-constants.ts';
import {splitTurnReminderPrefix} from './ai-turn-reminder.ts';
import {appMessageIcon, appMessageMarkdownEligible, appMessageSource, type AppMessageSender} from '../security/ai-app-message.ts';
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
    renderMarkdown: (text: string) => string;
} & AISourceLinkDeps;

/**
 * deps
 */
export function createAIAppMessageRender(deps: AIAppMessageRenderDeps, htmlBudget = 1024 * 1024) {
    // 应用消息默认收起指令全文；展开状态按消息 key 记住，避免重渲染后弹回。
    const appMsgExpanded = new Set<string>();
    // 「查看原文」切换：记住哪些卡片被用户切到原文视图（默认 Markdown 视图）。
    const appMsgRawView = new Set<string>();
    // 渲染好的 Markdown HTML 缓存：卡片正文内容不变，重放时直接取缓存，不重跑 markdown。
    const appMsgHtmlCache = createStringByteCache(htmlBudget);

    /**
     * 消息
     * 消息在会话里的下标
     * 所属会话（跨会话同一 index/ts 也不能撞 key）
     */
    function appMessageKey(message: AppChatMessage, index: number, session: AppMessageSession | null): string {
        return (session ? session.id : '') + ':' + index + ':' + (Number(message.ts) || 0);
    }

    /**
     * 承载卡片的外层节点（renderMessage 已建好并挂上 ai-app-msg）
     * 消息
     * 消息在会话里的下标
     * 所属会话
     */
    function renderAppMessage(wrap: HTMLElement, message: AppChatMessage, index: number, session: AppMessageSession | null): void {
        wrap.classList.add('ai-app-msg');
        const app: AppMessageMeta = message.app || {};
        const card = document.createElement('div');
        card.className = 'ai-app-msg-card';

        const head = document.createElement('div');
        head.className = 'ai-app-msg-head';
        const icon = document.createElement('span');
        icon.className = 'ai-app-msg-icon';
        icon.innerHTML = iconSvg(appMessageIcon(app), 12);
        const label = document.createElement('span');
        label.className = 'ai-app-msg-label';
        const appLabel = app.label || '应用消息';
        // 会话投递两类（session / session-user）的来源会话 id 可点跳回原会话；
        // 宿主未注入跳转能力时保持旧版纯文本（不改变既有渲染形态）。
        const source = appMessageSource(app, message.content);
        const sourceTarget = source ? resolveSourceLink(deps, source.id, source.title) : null;
        if (source && sourceTarget) {
            const senderText = source.id + (source.title ? '「' + source.title + '」' : '');
            const prefix = appLabel.endsWith(senderText) ? appLabel.slice(0, appLabel.length - senderText.length) : '';
            if (prefix) {
                const pre = document.createElement('span');
                pre.className = 'ai-app-msg-source-prefix';
                pre.textContent = prefix;
                label.appendChild(pre);
            }
            const openable = sourceTarget.state === 'open';
            const srcLabel = prefix ? senderText : appLabel;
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
            label.appendChild(srcEl);
        } else {
            label.textContent = appLabel;
        }
        const tag = document.createElement('span');
        tag.className = 'ai-app-msg-tag';
        tag.textContent = '应用消息';
        const time = document.createElement('span');
        time.className = 'ai-app-msg-time';
        time.textContent = aiFormatTime(message.ts);
        head.append(icon, label, tag, time);
        card.appendChild(head);

        // 带图片的应用消息（浏览器截图）：直接铺图片，不显示「查看指令」折叠区
        const images = Array.isArray(message.images) ? message.images : [];
        const videos = Array.isArray(message.videos) ? message.videos : [];
        if (videos.length) {
            deps.appendUserVideos(card, videos);
            const hint = document.createElement('div');
            hint.className = 'ai-app-msg-hint';
            hint.textContent = '视频已自动附加到对话，模型可直接查看';
            card.appendChild(hint);
        }
        if (images.length) {
            const strip = deps.buildImageStrip(images, 'ai-app-msg-images', 'ai-app-msg-image');
            if (strip) {
                card.appendChild(strip);
                const hint = document.createElement('div');
                hint.className = 'ai-app-msg-hint';
                hint.textContent = app.kind === 'browser'
                    ? '由浏览器工具截图后自动附加，模型可直接查看'
                    : (app.kind === 'app'
                        ? '应用窗口截图，已自动附加到对话'
                        // 其它带图应用消息（read_image）用正文做页脚，去掉注入用的方括号
                        : String(message.content || '').trim().replace(/^\[|\]$/g, ''));
                card.appendChild(hint);
                wrap.appendChild(card);
                return;
            }
        }

        const key = appMessageKey(message, index, session);
        const expanded = appMsgExpanded.has(key);
        // 结论型通知（子代理结算 / 提问、支线结论）的正文按 Markdown 渲染；指令型保持原文。
        // 开头的宿主环境块（system-reminder）始终原文弱化显示，不参与渲染——排查注入要核对它。
        const parsed = splitTurnReminderPrefix(aiTextOf(message.content));
        const bodyText = parsed.reminder ? parsed.body : (message.content || '');
        // 用正文（去掉宿主环境块后）判断长度，避免带大环境块的通知被误判为超长而退回原文。
        const mdEligible = appMessageMarkdownEligible(app.kind, bodyText);

        const foot = document.createElement('div');
        foot.className = 'ai-app-msg-foot';
        const hint = document.createElement('span');
        hint.className = 'ai-app-msg-hint';
        // 会话投递两种身份在接收方语义相反：模型投递只是参考，用户投递是用户指令
        hint.textContent = app.kind === 'session'
            ? '由应用自动注入 · 其他会话的模型消息，仅供参考'
            : (app.kind === 'session-user'
                ? '由应用自动注入 · 用户发出的消息，AI 按这条指令执行'
                : (app.kind === 'plan'
                    // 计划批准是应用代按「执行计划」，不是用户手打的指令
                    ? '由应用自动注入 · 计划已批准，AI 按上面的计划开始执行'
                    : (app.kind === 'ask-answer'
                        // 非阻塞提问的回答：用户在提问卡里作答后由应用投递回会话
                        ? '由应用投递 · 你对 AI 提问的回答'
                        : '由应用自动注入，AI 按这条指令执行')));
        const toggle = document.createElement('button');
        toggle.type = 'button';
        toggle.className = 'ai-app-msg-toggle' + (expanded ? ' expanded' : '');
        const chev = document.createElement('span');
        chev.className = 'ai-app-msg-chev';
        chev.innerHTML = iconSvg('chevron-down', 12);
        const toggleText = document.createElement('span');
        const subject = messageSubject(app.kind);
        toggleText.textContent = (expanded ? '收起' : '查看') + subject;
        toggle.append(chev, toggleText);

        const body = document.createElement('div');
        body.className = 'ai-app-msg-body' + (expanded ? '' : ' hidden');
        if (parsed.reminder) {
            const env = document.createElement('pre');
            env.className = 'ai-app-msg-env';
            env.textContent = parsed.reminder;
            body.appendChild(env);
        }

        // 懒渲染：仅「展开且当前是渲染视图」时才跑 markdown，结果按 key 缓存，重放零成本。
        let ensureMd: (() => void) | null = null;
        // 「查看渲染/查看原文」切换按钮：只在卡片展开后才有意义（收起时正文 hidden，
        // 点了看不到任何变化）。提升到外层，展开/收起时同步显隐。
        let viewToggle: HTMLButtonElement | null = null;
        if (mdEligible) {
            const mdView = document.createElement('div');
            mdView.className = 'ai-md ai-app-msg-md';
            const rawView = document.createElement('pre');
            rawView.className = 'ai-app-msg-text';
            rawView.textContent = bodyText as string;
            const showRaw = appMsgRawView.has(key);
            rawView.classList.toggle('hidden', !showRaw);
            mdView.classList.toggle('hidden', showRaw);
            body.append(mdView, rawView);

            ensureMd = () => {
                if (mdView.dataset.rendered) return;
                // Slots can be reused by edit/truncate/replay. Never return HTML for old text.
                const source = bodyText as string;
                const cacheKey = key + ':' + source;
                let html = appMsgHtmlCache.get(cacheKey);
                if (html === undefined) {
                    html = deps.renderMarkdown(source);
                    appMsgHtmlCache.set(cacheKey, html);
                }
                mdView.innerHTML = html;
                mdView.dataset.rendered = '1';
            };
            if (expanded && !showRaw) ensureMd();

            viewToggle = document.createElement('button');
            viewToggle.type = 'button';
            viewToggle.className = 'ai-app-msg-toggle ai-app-msg-view-toggle';
            // 未展开时先藏起来，展开时再显示（见下方 toggle 的 click 处理）
            viewToggle.classList.toggle('hidden', !expanded);
            const viewToggleText = document.createElement('span');
            viewToggleText.textContent = showRaw ? '查看渲染' : '查看原文';
            viewToggle.appendChild(viewToggleText);
            viewToggle.addEventListener('click', () => {
                const nowRaw = !appMsgRawView.has(key);
                if (nowRaw) appMsgRawView.add(key);
                else appMsgRawView.delete(key);
                rawView.classList.toggle('hidden', !nowRaw);
                mdView.classList.toggle('hidden', nowRaw);
                viewToggleText.textContent = nowRaw ? '查看渲染' : '查看原文';
                if (!nowRaw) ensureMd?.();
            });
            foot.append(hint, viewToggle, toggle);
        } else {
            const pre = document.createElement('pre');
            pre.className = 'ai-app-msg-text';
            pre.textContent = bodyText as string;
            body.appendChild(pre);
            foot.append(hint, toggle);
        }

        toggle.addEventListener('click', () => {
            const next = !appMsgExpanded.has(key);
            if (next) appMsgExpanded.add(key);
            else appMsgExpanded.delete(key);
            body.classList.toggle('hidden', !next);
            toggle.classList.toggle('expanded', next);
            toggleText.textContent = (next ? '收起' : '查看') + subject;
            // 渲染/原文切换只在展开时有意义：收起时正文 hidden，按钮点了没反馈
            if (viewToggle) viewToggle.classList.toggle('hidden', !next);
            if (next && ensureMd) ensureMd();
        });

        // 引用块里一行一步：点整行（来源行）也能展开 / 收起，与工具行 / 思考行一致；
        // 卡片样式不接管（仍只点「查看指令」文字），所以按当时所处样式判定，切样式不需要重绘。
        head.addEventListener('click', () => {
            if (typeof wrap.closest === 'function' && wrap.closest('.ai-tool-chain-quote')) toggle.click();
        });

        card.append(foot, body);
        wrap.appendChild(card);
    }

    function forgetAppMessages(sessionId: string) {
        const prefix = sessionId + ':';
        for (const key of appMsgExpanded) if (key.startsWith(prefix)) appMsgExpanded.delete(key);
        for (const key of appMsgRawView) if (key.startsWith(prefix)) appMsgRawView.delete(key);
        appMsgHtmlCache.deleteWhere(key => key.startsWith(prefix));
    }

    function clearAppMessages() {
        appMsgExpanded.clear();
        appMsgRawView.clear();
        appMsgHtmlCache.clear();
    }

    return {appMessageKey, renderAppMessage, forgetAppMessages, clearAppMessages};
}


function messageSubject(kind?: string): string {
    switch (kind) {
        case 'ask-answer': return '回答';
        case 'subagent-ask': return '提问';
        case 'plan': return '计划';
        case 'subagent': case 'sidechat': case 'bgjob': case 'bgterm': return '结果';
        case 'session': case 'session-user': case 'subagent-round': return '消息';
        case 'wipeguard': case 'scope-warning': case 'desktop-emergency': return '告警';
        default: return '指令';
    }
}
