// ai-message-render.ts：会话消息的分发渲染（AP-17d 自 ai-panel.js 拆出）——
// 按 role / kind 路由到对应渲染器：文件改动汇总卡 → 工具卡 → 助手气泡（含稀疏信息行判定）
// → 模型切换分隔线 → 应急收缩留痕 → 应用注入卡片 → 用户气泡（图片/视频/附件卡/引用块/折叠）。
// 另带三条与它同进同出的规则：稀疏信息行判定（shouldShowTurnMeta）、两条分隔线的文案
// （renderModelSwitchNote / renderSlimShrinkNote）、纯附件占位常量（AI_ATTACH_PLACEHOLDER，
// 与发送端 startSessionTurn 同源，改动要两边一起）。
// 本模块只构造 DOM、不持有状态；渲染目标会话一律由参数传入（不取 currentSession），
// 支线标签页借用同一套渲染时不会误伤面板当前会话。
import {iconSvg} from '../../core/icons.ts';
import {renderSavedAgentMessage} from '../agent/agent-history-view.ts';
import {aiTextOf} from '../core/ai-constants.ts';
import {AI_PERSONA_NAME_DEFAULTS} from '../core/ai-persona.ts';
// 用户超长消息折叠：判定与 UI 在 chat/ai-user-fold.ts（B48），不再经宿主端口转手。
import {AI_USER_FOLD_PX, attachUserFold, isLongUserMessage} from './ai-user-fold.ts';
import {splitTurnReminderPrefix} from './ai-turn-reminder.ts';
import {isAgentPost,parseAgentReply, type projectAgentDialogues} from './ai-agent-dialogue.ts';
import {createAgentDialogueView,renderAgentPost} from './ai-agent-dialogue-view.ts';
import {AI_QUOTE_KIND,quoteChipLabel,quoteCardExcerpt, quoteFullDoc, quoteTipText, splitQuotePrefix} from './ai-quote.ts';
import {buildPrivacyNoteElement} from './ai-privacy-note.ts';
import {normalizeMessageAttachments} from './ai-inline-edit.ts';
import {splitComposerMessage} from './composer-message.ts';
import {composerDisplayPolicy} from '../../core/ai-settings/composer-display.ts';
import {composerBubbleNode} from './composer-selection.ts';
import {numberComposerImages} from './composer-resources.ts';
import type {ComposerAtom} from './composer-document.ts';
import {
    resolveSourceLink, createSourceButton, wireSourceLink, type AISourceLinkDeps,
} from './ai-source-session-link.ts';

type ChatMessage = {
    sideInherited?: boolean;
    role?: string;
    kind?: string;
    status?: string;
    content?: unknown;
    reasoning?: unknown;
    silent?: boolean;
    systemNote?: boolean;
    app?: Record<string, unknown> | null;
    images?: unknown[] | null;
    videos?: unknown[] | null;
    attachments?: unknown;
    ts?: number | string | null;
    modelNote?: {effortOnly?: boolean};
    slimNote?: Record<string, unknown> | null;
    /** 跨会话来源（ai_new_session 从别的会话发来的用户消息）：有它就画来源标签。 */
    crossSession?: {fromSessionId?: string; fromSessionTitle?: string} | null;
} & Record<string, unknown>;
type ChatSession = {
    id?: string;
    messages?: ChatMessage[];
} & Record<string, unknown>;
type RenderOptions = {
    archived?: boolean; session?: ChatSession;
    agentNotices?: ReturnType<typeof projectAgentDialogues>['notices'];
} & Record<string, unknown>;
type OpenVirtualDoc = (name: string, content: string, options: {readOnlyFixed: boolean; viewKind: string}) => void;
type AIMessageRenderDeps = {
    sourceMenu?: {
        show: (items: {label: string; icon: string; action: () => void}[], x: number, y: number, options: {variant: 'compact'}) => void;
        outlet: () => ((spec: {sessionId: string; title?: string}) => void) | null;
        byId: (id: string) => {title?: string; sideOf?: string; archivedAt?: unknown} | null | undefined;
    };
    renderChangesSummaryCard: (message: ChatMessage, session: ChatSession) => Node;
    renderToolMessage: (wrap: HTMLElement, message: ChatMessage, options: RenderOptions | undefined, session: ChatSession) => void;
    updateAssistantElement: (wrap: HTMLElement, message: ChatMessage, streaming: boolean, options: RenderOptions) => void;
    renderAppMessage: (wrap: HTMLElement, message: ChatMessage, index: number, session: ChatSession) => void;
    openInlineItem?:(item:ComposerAtom)=>void;
    openEntity?:(item:ComposerAtom,session:ChatSession)=>void;
    appendUserImages: (bubble: HTMLElement, images: unknown[] | null | undefined) => void;
    appendUserVideos: (bubble: HTMLElement, videos: unknown[] | null | undefined) => void;
    appendUserAttachmentCards: (bubble: HTMLElement, message: ChatMessage) => void;
    appendActions: (wrap: HTMLElement, message: ChatMessage, index: number, session: ChatSession, target: HTMLElement) => void;
    msgHost: () => HTMLElement;
    openVirtualDoc: OpenVirtualDoc | null;
    /** 助手展示名（个性化改名后跟着变）；缺省回落默认名「甜澄」。 */
    assistantName?: () => string;
    settings: {aiShowEveryTurnMeta?: boolean} & import('../../core/ai-settings/composer-display.ts').ComposerDisplaySettings & Record<string, unknown>;
} & AISourceLinkDeps;

// 纯文本附件占位：startSessionTurn 在「只有附件、没有输入」时用它保证 API 收到非空 content，
// 但它是发给模型的提示，不该在用户气泡里显示（用户反馈：消息显示成这句占位）。
export const AI_ATTACH_PLACEHOLDER = '（已附加引用/文件，见 <attachments>）';

// ===== 工厂与渲染依赖 =====
/**
 * deps
 */
export function createAIMessageRender(deps: AIMessageRenderDeps) {
    const dialogueCard = createAgentDialogueView();
    const postStates = new WeakMap<object, {open?: boolean; context?: boolean}>();

    function renderDialogue(wrap: HTMLElement, message: ChatMessage, index: number, session: ChatSession, options?: RenderOptions) {
        const notice = options?.agentNotices?.get(index);
        // 历史分页或跨轮回复可能缺少原问题。仍展示实际调用文字，不猜配对也不补写问题。
        const reply = notice ? null : parseAgentReply(message);
        if (!notice && !reply) return false;
        const ctx = {ts: message.ts, nested: !!session.parentSessionId, archived: options?.archived,
            quote: deps.settings.aiToolChainStyle === 'quote',
            base: typeof options?.aiIndexBase === 'number' ? options.aiIndexBase : undefined};
        wrap.classList.add('ai-app-msg');
        if (notice) {
            for (const entry of notice.dialogues) wrap.appendChild(dialogueCard(message, entry, ctx));
            if (notice.remaining.length) {
                const rest = {...message, content: notice.remaining.join('\n\n———\n\n'),
                    app: {kind: 'subagent', label: '后台通知 · ' + notice.remaining.length + ' 条'}};
                deps.renderAppMessage(wrap, rest, index, session);
            }
        } else if (reply) {
            wrap.appendChild(dialogueCard(message, {agentId: reply.agentId, askId: reply.askId,
                name: reply.name || reply.agentId, raw: '', questions: [], reply}, ctx));
        }
        return true;
    }
// ===== 分隔线文案（模型切换 / 应急收缩） =====
    // 对话内模型切换记录：分隔线 + 文案 + 影响说明 ⓘ。原先那个 info 图标用的是原生 title，
    // 悬停不弹出成了摆设；现在改挂 data-tip（tooltip 运行时唯一认的属性）并立即显示。
    /**
     * 消息外层节点
     * 消息
     */
    function renderModelSwitchNote(wrap: HTMLElement, message: ChatMessage): void {
        const row = document.createElement('div');
        row.className = 'ai-model-switch';
        const text = document.createElement('span');
        text.className = 'ai-model-switch-text';
        text.textContent = (message.content as string) || '模型已切换';
        if (message.modelNote?.effortOnly) {
            const brain = document.createElement('span');
            brain.style.display = 'flex';
            brain.innerHTML = iconSvg('brain', 14);
            row.append(brain, text);
            wrap.appendChild(row);
            return;
        }
        const info = document.createElement('span');
        info.className = 'ai-model-switch-info';
        info.innerHTML = iconSvg('info', 12);
        info.setAttribute('aria-label', '切换模型的影响');
        // 只说本应用真实存在的代价：缓存失效与上下文压缩；不提积分 / 计费（本应用没有）。
        info.dataset.tip = '对话中途切换模型会使上下文缓存失效，历史信息可能被自动压缩，' +
            '新模型对这一轮的理解可能短暂下降。';
        // 明确来求解释的 ⓘ：不等 1 秒停留窗口，悬停即出。
        info.dataset.tipDelay = '0';
        row.append(text, info);
        wrap.appendChild(row);
    }

    // 应急收缩留痕行：与模型切换行同款低调分隔样式；详情（触发占用 / 影响范围 / 解除
    // 条件）收进 ⓘ 的 data-tip，行位留给布局本身。
    /**
     * 消息外层节点
     * 消息
     */
    function renderSlimShrinkNote(wrap: HTMLElement, message: ChatMessage): void {
        const note = message.slimNote && typeof message.slimNote === 'object' ? message.slimNote : {};
        const row = document.createElement('div');
        row.className = 'ai-model-switch';
        const text = document.createElement('span');
        text.className = 'ai-model-switch-text';
        text.textContent = (message.content as string) || '上下文应急瘦身已介入';
        const info = document.createElement('span');
        info.className = 'ai-model-switch-info';
        info.innerHTML = iconSvg('info', 12);
        info.setAttribute('aria-label', '应急收缩说明');
        const tipLines: string[] = [];
        if (note.percent) tipLines.push('触发时估算占用：约 ' + note.percent + '%');
        tipLines.push('窗口占用达到 90% 时，组装请求会把最近 ' + (note.keptToolResults || 5) +
            ' 个工具结果之外的历史工具结果修剪或换成落盘指针（会话历史原样保留），占用回落后自动解除。');
        info.dataset.tip = tipLines.join('\n');
        row.append(text, info);
        wrap.appendChild(row);
    }

// ===== 跨会话来源标签 =====
    function showSourceMenu(event: MouseEvent, id: string) {
        const menu = deps.sourceMenu;
        if (!menu) return;
        event.preventDefault();
        event.stopPropagation();
        const source = menu.byId(id);
        if (!source || source.archivedAt) return;
        const items = [{label: '在面板打开', icon: 'sidebar', action: () => deps.openSession?.(id)}];
        if (!source.sideOf && menu.outlet()) {
            items.push({label: '在标签页打开', icon: 'layout-dock', action: () => {
                // 菜单打开期间来源可能被归档、删除或改名。
                const current = menu.byId(id);
                if (current && !current.archivedAt && !current.sideOf)
                    menu.outlet()?.({sessionId: id, title: current.title});
            }});
        }
        menu.show(items, event.clientX, event.clientY, {variant: 'compact'});
    }

    // 跨会话来源标签（ai_new_session 从另一个会话发来的用户消息）：气泡上方一行小字 +
    // 看板娘头像，让用户一眼分清「这条是我自己打的」还是「这是 AI 从别处转过来的」。
    // 头像与流式状态条同源（/brand/mascot.png）；文案用**当前**助手名，改名后重渲染即跟着变。
    /**
     * 消息外层节点
     * 消息
     */
    function renderCrossSessionLabel(wrap: HTMLElement, message: ChatMessage): void {
        const source = message.crossSession;
        if (!source || typeof source !== 'object') return;
        const name = (typeof deps.assistantName === 'function' ? deps.assistantName() : '') || AI_PERSONA_NAME_DEFAULTS.zh;
        const savedTitle = aiTextOf(source.fromSessionTitle).trim();
        const target = resolveSourceLink(deps, aiTextOf(source.fromSessionId).trim(), savedTitle);
        const title = target?.title || savedTitle || '另一个会话';
        const openable = target?.state === 'open';
        const label: HTMLElement = openable
            ? createSourceButton('ai-cross-session-label', '打开来源会话：' + title)
            : document.createElement(target ? 'span' : 'div');
        if (!openable) {
            label.className = 'ai-cross-session-label';
            if (target) label.tabIndex = 0;
        }
        const avatar = document.createElement('img');
        avatar.className = 'ai-cross-session-avatar';
        avatar.src = '/brand/mascot.png';
        avatar.alt = '';
        avatar.draggable = false;
        const prefix = document.createElement('span');
        prefix.className = 'ai-cross-session-prefix';
        prefix.textContent = '由 ' + name + ' 从';
        const origin = document.createElement('bdi');
        origin.className = 'ai-cross-session-title';
        origin.textContent = title;
        const suffix = document.createElement('span');
        suffix.textContent = '发来';
        label.append(avatar, prefix, origin, suffix);
        if (target) {
            wireSourceLink(label, target, deps);
            if (openable && deps.sourceMenu) label.addEventListener('contextmenu', event => showSourceMenu(event, target.id));
        } else if (savedTitle) {
            label.dataset.tip = '来源会话：' + savedTitle;
            label.dataset.tipDelay = '300';
        }
        wrap.appendChild(label);
    }

// ===== 稀疏信息行判定 =====
    // 回复头「AI 模型 时间」信息行的稀疏显示判定（默认关）：只在**轮次开头**（上一条
    // 非工具消息不是 AI 回复——用户消息 / 系统注记等）与**模型切换**时显示；连续工具轮
    // 的中间回复全部隐藏，时间跳变不算节点（连续对话隔几分钟很正常）。设置
    // 「每条回复都显示 AI 信息行」开启后恢复全显。
    /**
     * 会话
     * 本条消息下标
     * 消息
     */
    function shouldShowTurnMeta(session: ChatSession | null | undefined, index: number, message: ChatMessage): boolean {
        if (deps.settings.aiShowEveryTurnMeta === true) return true;
        const messages = (session && session.messages) || [];
        for (let i = index - 1; i >= 0; i -= 1) {
            const prev = messages[i];
            if (!prev || prev.role === 'tool') continue;
            if (prev.role !== 'assistant') return true;
            // 上一条也是 AI 回复：只在模型换了才显示信息行（连续工具轮的中间回复隐藏）
            return aiTextOf(prev.model) !== aiTextOf(message.model);
        }
        return true;
    }

// ===== 按 role / kind 分发渲染 =====
    /**
     * 消息
     * 消息在会话里的下标
     * 所属会话（渲染目标，不取 currentSession）
     * 挂载父节点（缺省挂消息区宿主）
     * {archived} 归档回看时置只读、清索引
     */
    function renderMessage(message: ChatMessage, index: number, session: ChatSession, parent: HTMLElement | null, options: RenderOptions | undefined): HTMLElement {
        const wrap = document.createElement('div');
        wrap.className = 'ai-msg ' + message.role;
        if (renderSavedAgentMessage(wrap,message)) {
            wrap.dataset.aiArchived='1';
            (parent || deps.msgHost()).appendChild(wrap);
            return wrap;
        }
        if (message.sideInherited || message.kind === 'sidechat-context') wrap.classList.add('sidechat-source-message');
        // 渲染后按实际高度补折叠的候选（见 renderMessage 末尾）
        let pendingFold: {bubble: HTMLElement; text: HTMLElement; foldKey: string} | null = null;
        // silent 机械提醒（给模型的注入块）：保留 DOM 与索引（buildApiMessages / 定位都用），
        // 视觉隐藏——用户不需要看模型上下文的内部维护信息
        if (message.silent) wrap.classList.add('msg-silent');
        // 系统注记（轮次提醒 / 待办检查等 user 注入）同理藏视觉：只留在数据层参与请求
        // 与回合切分。模型切换（kind=model-switch）与应急收缩（kind=slim-note）留痕
        // 是给用户看的分隔线，例外保留。
        if (message.systemNote && message.kind !== 'model-switch' && message.kind !== 'slim-note') wrap.classList.add('msg-silent');
        // 归档回看：索引指向的是「当前 messages」，直接复用会让复制/编辑重发/重新生成
        // 打到错误的条目。标记只读并清掉索引，appendActions 会据此跳过全部操作按钮。
        // 但归档原文仍要能被会话滑轨定位（DSH 口径：被压缩的对话仍在正文里）：
        // 宿主给各个来源段固定的定位区间（aiIndexBase），归档条目按局部下标定位，
        // 滑轨读取 data-ai-archive-idx，编辑/重试/审批不会把归档当 live 下标。
        const archivedView = !!(options && options.archived);
        if (archivedView) {
            wrap.classList.add('archived');
            wrap.dataset.aiArchived = '1';
            const aiIndexBase = Number(options && options.aiIndexBase);
            if (Number.isFinite(aiIndexBase)) wrap.dataset.aiArchiveIdx = String(aiIndexBase + index);
        } else {
            wrap.dataset.aiIdx = String(index);
        }
        // 文件改动汇总卡：任何渲染路径（正常轮尾 / 防御性兜底）都按卡片呈现
        if (message.role === 'assistant' && (message.kind === 'changes-summary' || message.kind === 'turn-review-summary')) {
            wrap.appendChild(deps.renderChangesSummaryCard(message, session));
            return wrap;
        }
        if ((message.app || message.name === 'agent_send') && renderDialogue(wrap, message, index, session, options)) {
            (parent || deps.msgHost()).appendChild(wrap);
            return wrap;
        }
        if (message.role === 'tool') {
            // 带上这张卡所属的会话：支线标签页渲染时 card 内动作（查看计划）不能落到面板会话
            deps.renderToolMessage(wrap, message, options, session);
        } else if (message.role === 'assistant') {
            if (message.status === 'error') wrap.classList.add('error');
            if (message.status === 'streaming') wrap.classList.add('streaming');
            // 回复头「AI 模型 时间」信息行稀疏显示（默认关）：连续工具轮的中间回复隐藏，
            // 只在轮次开头与模型切换时出现；设置「每条回复都显示 AI 信息行」恢复全显
            const sparseMeta = !shouldShowTurnMeta(session, index, message);
            if (!sparseMeta) {
                const meta = document.createElement('div');
                meta.className = 'ai-msg-meta';
                wrap.appendChild(meta);
            }
            // 连续工具轮的空回复（无正文无思考、非流式非错误）整条压没——信息行没了但
            // 空 wrap 还占一格 gap，视觉上「不显示了还隔这么远」；display:none 后只剩
            // 工具卡之间的标准间距。流式期间正常渲染（内容到达即显示）。
            // 正文按 trim 判空：只有 "\n\n" 的思考轮不算「有回复正文」（与 processItemKind 同口径）。
            if (sparseMeta && message.status !== 'streaming' && message.status !== 'error' && message.status !== 'stopped'
                && !(Number(message.finishedAt) > 0)
                && !aiTextOf(message.content).trim() && !aiTextOf(message.reasoning)) {
                wrap.classList.add('turn-blank');
            }
            const bubble = document.createElement('div');
            bubble.className = 'ai-bubble';
            const md = document.createElement('div');
            md.className = 'ai-md';
            bubble.appendChild(md);
            wrap.appendChild(bubble);
            deps.updateAssistantElement(wrap, message, message.status === 'streaming', Object.assign({}, options, {session}));
        } else if (message.kind === 'model-switch') {
            wrap.classList.add('model-switch');
            renderModelSwitchNote(wrap, message);
        } else if (message.kind === 'slim-note') {
            wrap.classList.add('model-switch');
            renderSlimShrinkNote(wrap, message);
        } else if (isAgentPost(message.app)) {
            wrap.classList.add('ai-app-msg');
            const state = postStates.get(message) || {};
            postStates.set(message, state);
            wrap.appendChild(renderAgentPost(aiTextOf(message.content), message.app, message.ts, state));
        } else if (message.app) {
            deps.renderAppMessage(wrap, message, index, session);
        } else {
            const bubble = document.createElement('div');
            bubble.className = 'ai-user-bubble';
            // 先分配行内节点，再把未认领的实物交给旧附件栏。图片条保留原对象引用（归档懒加载）。
            const parsedReminder = splitTurnReminderPrefix(message.content || '');
            const parsedQuote = splitQuotePrefix(parsedReminder.body);
            const files = normalizeMessageAttachments(message.attachments);
            const fileItems=files.map((f,i)=>({...f,id:'f'+i} as ComposerAtom));
            const quotes=parsedQuote.quotes.map((q,i)=>({...q,id:'q'+i,kind:AI_QUOTE_KIND,label:quoteChipLabel(q),content:q.text}));
            const raw=Array.isArray(message.images)?message.images:[];
            const shots=new Set(files.flatMap(f=>f.shotName?[f.shotName]:[]));
            const images=raw.map((img:any,i)=>({...img,id:'i'+i,kind:'image',label:img?.name||'图片'} as ComposerAtom));
            const standalone=images.filter(img=>!shots.has(img.name?.slice(0,32)||''));
            const videos=(message.videos||[]).map((v:any,i)=>({...v,id:'v'+i,kind:'video',label:v?.name||'视频'} as ComposerAtom));
            for(const [i,f] of files.entries()) if(f.kind==='element' && f.shotName) {
                fileItems[i].shot=images.find(img=>img.name?.slice(0,32)===f.shotName);
            }
            const {parts,inline}=splitComposerMessage(parsedQuote.body,[...standalone,...videos,...fileItems,...quotes],{
                layout:message.composerLayout,settings:deps.settings,links:deps,
            });
            const imageNumbers=numberComposerImages(parts);
            // 缺图时部分槽位留作原文，后图仍按发送时冻结的编号显示。
            for(const [position,info] of imageNumbers) {
                const n=standalone.findIndex(img=>img.id===position.resourceId);
                if(n>=0) info.number=n+1;
            }
            const remaining=new Set(standalone.filter(img=>!inline.has(img)));
            const trayImages=images.filter(img=>remaining.has(img));
            deps.appendUserImages(bubble,raw.filter((_,i)=>remaining.has(images[i])));
            if(trayImages.length && bubble.querySelectorAll) {
                const thumbs=bubble.querySelectorAll<HTMLElement>('.ai-user-images > .ai-user-image, .ai-user-images > .ai-user-image-missing');
                if(thumbs.length===trayImages.length) thumbs.forEach((thumb,i)=>{
                    const span=document.createElement('span');span.className='composer-tray-thumb';
                    const badge=document.createElement('span');badge.className='composer-image-number';
                    badge.textContent='图 '+(standalone.indexOf(trayImages[i])+1);
                    thumb.replaceWith(span);span.append(thumb,badge);
                });
            }
            deps.appendUserVideos(bubble, message.videos?.filter((_,i)=>!inline.has(videos[i])));
            if(fileItems.some(f=>inline.has(f))) deps.appendUserAttachmentCards(bubble,{...message,attachments:files.filter((_,i)=>!inline.has(fileItems[i]))});
            else deps.appendUserAttachmentCards(bubble, message);
            const outsideQuotes=parsedQuote.quotes.filter((_,i)=>!inline.has(quotes[i]));
            if (outsideQuotes.length) {
                const quoteBox = document.createElement('div');
                quoteBox.className = 'ai-user-quote';
                for (const quote of outsideQuotes) {
                    const row = document.createElement('div');
                    row.className = 'ai-user-quote-row';
                    // 点击标签或摘要：在只读虚拟标签页打开引用全文（openVirtualDoc 由主窗注入）。
                    const openFull = () => {
                        if (typeof deps.openVirtualDoc !== 'function') return;
                        const doc = quoteFullDoc(quote);
                        deps.openVirtualDoc(doc.name, doc.content, {readOnlyFixed: true, viewKind: 'document'});
                    };
                    // 气泡里只展示引用正文：「引用 · 助手回复 #N」是内部下标噪声，不占版面
                    //（出处信息保留在悬浮气泡与点开的全文标题里）。点击热区只挂整行。
                    // 行首双引号标记（图标注册表 quote）：不用左边框竖线，避免与气泡框叠成多层框线。
                    const mark = document.createElement('span');
                    mark.className = 'ai-user-quote-mark';
                    mark.innerHTML = iconSvg('quote', 12);
                    row.appendChild(mark);
                    const excerpt = document.createElement('span');
                    excerpt.className = 'ai-user-quote-excerpt clickable';
                    excerpt.textContent = quoteCardExcerpt(quote.text, 120);
                    row.appendChild(excerpt);
                    row.dataset.tip = quoteTipText(quote);
                    row.dataset.tipDelay = '300';
                    row.classList.add('clickable');
                    row.setAttribute('tabindex', '0');
                    row.setAttribute('role', 'button');
                    row.addEventListener('click', openFull);
                    row.addEventListener('keydown', (e: KeyboardEvent) => {
                        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openFull(); }
                    });
                    quoteBox.appendChild(row);
                }
                bubble.appendChild(quoteBox);
            }
            const shownText = parts.map(p=>typeof p==='string'?p:'\uFFFC').join('');
            // 纯附件消息的占位是发给模型的提示，不是给用户看的正文：有附件卡片时不再显示它。
            const isAttachPlaceholder = shownText === AI_ATTACH_PLACEHOLDER && files.length > 0;
            if (shownText && !isAttachPlaceholder) {
                const text = document.createElement('div');
                text.className = 'ai-user-text';
                const {mode,enabled}=composerDisplayPolicy(deps.settings);
                if(!parts.some(part=>typeof part!=='string')) text.textContent = shownText;
                else for(const part of parts) {
                    if(typeof part==='string') {text.appendChild(document.createTextNode(part));continue;}
                    const tip=part.kind===AI_QUOTE_KIND?quoteTipText(part):part.sessionId||part.path||part.label;
                    const node=composerBubbleNode(part,{tip,compact:mode!=='thumbnail',info:imageNumbers.get(part),enabled},()=>{
                        if(part.kind==='session') {
                            const target=resolveSourceLink(deps,part.sessionId);
                            if(target?.state==='open') deps.openSession?.(target.id);
                        } else if(part.kind===AI_QUOTE_KIND) {
                            const doc=quoteFullDoc(part);
                            deps.openVirtualDoc?.(doc.name,doc.content,{readOnlyFixed:true,viewKind:'document'});
                        } else if(part.raw || part.kind==='video') deps.openEntity?.(part,session);
                        else deps.openInlineItem?.(part);
                    });
                    text.appendChild(node);
                }
                bubble.appendChild(text);
                // 超长消息默认折叠：只露出开头一段 + 渐隐，点「展开全文」看完整内容
                //（展开后全文可选中复制）；手动展开/收起按消息 key 记住，重渲染不弹回。
                const foldKey = (session ? session.id : '') + ':' + (Number(message.ts) || 0) + ':' + shownText.length;
                if (isLongUserMessage(shownText)) {
                    attachUserFold(bubble, text, foldKey);
                } else if (shownText.length > 200) {
                    // 字符数没到阈值但可能已经很高（中文长段）：等元素进 DOM 后按实际渲染高度再判一次
                    pendingFold = {bubble, text, foldKey};
                }
            }
            // 来源标签在气泡**上方**：必须先挂（appendChild 顺序即视觉顺序），挂完再挂气泡。
            if (session?.advisorDialogue) {
                const label = document.createElement('div');
                label.className = 'ai-msg-meta';
                label.textContent = '主模型';
                wrap.appendChild(label);
            }
            renderCrossSessionLabel(wrap, message);
            wrap.appendChild(bubble);
            if (message.privacyInfo) {
                const privacyNote = buildPrivacyNoteElement(message.privacyInfo as any, String(message.content || ''));
                if (privacyNote) wrap.appendChild(privacyNote);
            }
            // 时间和操作仿 dsh：平时隐藏，hover 用户消息时显示在胶囊下方。
            // 时间由 appendActions 统一画进 .ai-msg-actions（.ai-msg-time），这里不再单独放 meta。
            const foot = document.createElement('div');
            foot.className = 'ai-user-foot';
            wrap.appendChild(foot);
            deps.appendActions(wrap, message, index, session, foot);
        }
        (parent || deps.msgHost()).appendChild(wrap);
        // 进 DOM 后按实际渲染高度补判一次：字符阈值没到、但中文长段在窄面板里已经很占屏幕时也折叠。
        // 先画进 DocumentFragment 再整体挂载的路径（增量重建 / 加载更早 / 归档列表）此刻量不到高度，
        // 推迟到下一帧、节点仍连接时再判（§3.2：依赖布局的判定放到挂载之后）。
        if (pendingFold) {
            const pending = pendingFold;
            const settle = () => {
                // 只认「明确断开」：真实 DOM 的 isConnected 恒为布尔值，桩环境可能没有这个属性。
                if (pending.text.isConnected === false) return;
                if (pending.text.offsetHeight > AI_USER_FOLD_PX) attachUserFold(pending.bubble, pending.text, pending.foldKey);
            };
            if (wrap.isConnected !== false) settle();
            else if (typeof requestAnimationFrame === 'function') requestAnimationFrame(settle);
        }
        return wrap;
    }

    return {renderMessage, renderModelSwitchNote, renderSlimShrinkNote, shouldShowTurnMeta};
}
