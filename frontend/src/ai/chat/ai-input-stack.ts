// 输入区是 composer、队列与信箱的唯一装配点。草稿、流、计划和模型策略由各自所有者注入：
// 展开页不保留第二份文本/附件，队列也不能直接起模型请求或重写草稿。
import {mountComposerSurface,type ComposerSurfaceServices} from './composer-surface.ts';
import {createComposerDelivery} from './composer-delivery.ts';
import {composerDisplayPolicy} from '../../core/ai-settings/composer-display.ts';
import {createDraftChannel} from '../session/conversation-drafts.ts';
import {composerControl} from '../../core/text/composer-editor.ts';
import {createAIComposer, type AIComposerDeps as Composer} from './ai-composer.ts';
import {createAIInputBindings,type AIInputBindingsDeps} from './ai-input-bindings.ts';
import {createInboxWaiters} from './ai-inbox-wait.ts';
import {createAIMailboxView, type AIMailboxViewDeps as Mailbox} from './ai-mailbox-view.ts';
import {composerActivityHint,createAIMessageQueue, type AIMessageQueueDeps as Queue} from './ai-message-queue.ts';
import {objectProof} from './composer-object-access.ts';
import {isSessionReloading} from '../session/ai-session-inflight.ts';
import {turnStartFailureText} from '../panel/pure-format.ts';
import {createAttachmentMenu, createAttachmentPreview} from './ai-input-attachments.ts';

type SurfaceHost=Omit<Parameters<typeof mountComposerSurface>[1],'signal'|'getAttachments'|'input'|'activity'>;
export type AIInputStackDeps = {
    view: Pick<Composer, 'ui' | 'el' | 'flash' | 'showNote'> &
        Pick<Queue, 'positionOverlays' | 'notifyFailure'> & {
            settings: Composer['settings'] & {aiTodosDefaultExpanded?: boolean};
            showContextMenu: Composer['showContextMenu'] & Parameters<typeof createAttachmentMenu>[1];
            updateSendState: () => void;
            updateContextCount: () => void;
        };
    files: Pick<Composer, 'backend' | 'getSelection' | 'getWorkspaceContext' | 'listSkills' | 'pickFiles' |
        'readTextFile' | 'readVideoFile' | 'showImagePreview' | 'imageLimits' | 'getScopeRoot' |
        'nextAttachSeq' | 'openVirtualDoc' | 'openTargets' | 'navigation'> & Pick<Parameters<typeof createAttachmentPreview>[0], 'readTextFile'>;
    turn: Pick<Composer, 'compactOf' | 'currentSession' | 'syncStreamView' | 'stopGeneration' |
        'entryOf' | 'submitText' | 'dropComposerDraft'> &
        Pick<Queue, 'streams' | 'getStream' | 'startSessionTurn' | 'setSessionUnread' | 'videoSteerAllowed' | 'onQueueOverBudget'> & {
            drafts?:ReturnType<typeof createDraftChannel>;
            canSubmit?:()=>boolean;
            isSessionBusy: (id: string, opts: {includeCompactStarting: true}) => boolean;
            sessionById: NonNullable<Queue['sessionById']>;
        };
    commands: Pick<Composer, 'hideSlash' | 'moveSlashSelection' | 'runSlashCommand' | 'handleSlashText' | 'slashState' | 'suggestion'>;
    pending: Pick<Queue, 'planApprovalMessage' | 'hasPendingAsk' | 'getDismissedPlanApproval' | 'setDismissedPlanApproval'>;
    mailbox: Pick<Mailbox, 'notices' | 'setChipCount' | 'popKind' | 'renderPop' | 'hidePop' | 'switchSession'>;
    menu: Parameters<typeof createAttachmentMenu>[3];
    expand: Pick<Composer, 'openComposerExpandTab' | 'notifyComposerExpandPage'>;
};

export function createAIInputStack(deps: AIInputStackDeps) {
    const {ui: aiUiPort, el, flash, settings, showNote, showContextMenu, positionOverlays, notifyFailure} = deps.view;
    const {backend, getSelection, getWorkspaceContext, listSkills, pickFiles, readTextFile, readVideoFile,
        showImagePreview, imageLimits, getScopeRoot, nextAttachSeq, openVirtualDoc, openTargets} = deps.files;
    const {compactOf, currentSession, syncStreamView, stopGeneration, entryOf, submitText, dropComposerDraft,
        isSessionBusy, streams, getStream, sessionById, startSessionTurn, setSessionUnread,
        videoSteerAllowed, onQueueOverBudget} = deps.turn;
    const {hideSlash, moveSlashSelection, runSlashCommand, handleSlashText, slashState, suggestion} = deps.commands;
    const {planApprovalMessage, hasPendingAsk, getDismissedPlanApproval, setDismissedPlanApproval} = deps.pending;
    const {openComposerExpandTab, notifyComposerExpandPage} = deps.expand;
    const openAttachmentDoc = createAttachmentPreview({openVirtualDoc, readTextFile, flash});
    // 所有宿主通过这个入口创建编辑器。延迟连接事件，允许面板先完成命令和队列装配。
    const activities=new Set<(id?:string)=>void>();
    function refreshActivity(id?:string) {
        for(const sync of activities) {
            try { sync(id); } catch(error) { console.warn('会话操作按钮刷新失败',error); }
        }
    }
    const delivery=createComposerDelivery(id=>!!sessionById(id));
    function createConversationComposer(overrides: Partial<Composer>,allowed:()=>boolean=()=>true,attachmentMenu=deps.menu) {
        const options:Composer={
        ui: aiUiPort,
        el,
        backend,
        compactOf,
        currentSession,
        flash,
        getSelection,
        getWorkspaceContext,
        listSkills,
        pickFiles,
        readTextFile,
        readVideoFile,
        settings,
        showContextMenu,
        showImagePreview: (item: any) => showImagePreview(item),
        showNote,
        syncStreamView,
        // 与起轮内核同源的直发门禁：忙 / 压缩准备中 / 正文重读中。少判一维就会出现
        // 「生成中按 Enter 被顶回输入区并提示该会话正忙」（见 ai-composer 的 isTurnBlocked）。
        isTurnBlocked: (id: any) => {
            const key = String(id || '');
            return isSessionBusy(key, {includeCompactStarting: true}) || isSessionReloading(key);
        },
        // 双击 Esc 停止生成（ai-composer.js）：惰性转发，与停止按钮同一条路径
        stopGeneration: (...args: Parameters<typeof stopGeneration>) => stopGeneration(...args),
        hideSlash,
        // 方向键移动斜杠补全选中：只换高亮 + 容器内滚动跟随（不重建列表）
        moveSlashSelection,
        runSlashCommand,
        handleSlashText,
        // 惰性转发：queueMod 构造于本模块之后（composer 提交流与队列互引）
        enqueueComposerMessage:o=>outbox.deliver(o?.text,'queue'),
        interjectComposerMessage:o=>outbox.deliver(o?.text,'steer'),
        preemptComposerMessage:o=>outbox.deliver(o?.text,'preempt'),
        entryOf,
        imageLimits,
        // 超长粘贴落盘：写到工作区 .cadt/tmp/paste/（无可写会话根时提示重试，不发截断附件）
        getScopeRoot,
        // 排队消息的读写一律经队列模块（所有权在 ai-message-queue.js，阶段 A 迁移）
        queue: {
            enqueue: (...args: Parameters<typeof queueMod.enqueueItem>) => queueMod.enqueueItem(...args),
            itemsForSession: (...args: Parameters<typeof queueMod.itemsForSession>) => queueMod.itemsForSession(...args),
            indexOfItem: (...args: Parameters<typeof queueMod.indexOfItem>) => queueMod.indexOfItem(...args),
            removeItem: (...args: Parameters<typeof queueMod.removeItem>) => queueMod.removeItem(...args),
        },
        slashState,
        submitText,
        // 停止后暂停态：直发成功起轮时解除（队列侧在用户主动排队 / 插话时也会解除）
        clearPause: (id) => queueMod.clearPause(id),
        nextAttachSeq,
        // 排队/插话/抢占消费输入后作废会话草稿（防切回会话时复活出已排队文本）
        dropComposerDraft: (sessionId) => dropComposerDraft(sessionId),
        // 引用卡片点击开全文：复用主窗只读虚拟文档标签
        openVirtualDoc,
        // 路径引用 chip 点击跳源文件行列（主窗 openTargets；浮窗未注入时降级）
        sessionLinks: {
            sessionInfo:id=>{
                const target=sessionById(id);
                return target?.id===id ? {title:target.title,archived:!!target.archivedAt} : null;
            },
            openSession:async id=>{
                try {await deps.mailbox.switchSession(id,'composer-link');}
                catch {flash('打开会话失败',true);}
            },
        },
        navigation:deps.files.navigation,
        openTargets: openTargets ? (targets: any) => openTargets(targets) : undefined,
        // 附件 chip 点击开只读预览（与已发送卡片 / 编辑区共用）
        openAttachmentDoc,
        // 预测下一句：Tab 采纳走协调器终检；输入 / 附件 / 发送变化即作废
        suggestion,
        // 展开编辑出口：浮窗无内容区时 outlet 为 null，composer 内部判空不打开
        openComposerExpandTab,
        // 输入区正文变化：转发给该会话的展开页对账（正文未变时是空操作，不会回声）
        notifyComposerExpandPage,
        ...overrides,
        };
        const editor=createAIComposer({...options,submitText:text=>outbox.deliver(text)});
        const outbox=delivery.attach(options,editor,()=>queueMod,allowed);
        function connect(host:Pick<AIInputBindingsDeps,'stop'|'layout'|'invalidateSuggestion'> & {
            active?:()=>boolean;
            surface?:{services:ComposerSurfaceServices;host:SurfaceHost};
        }){
            const {el}=options;
            const bindings=createAIInputBindings({
                el,composer:editor,stop:host.stop,layout:host.layout,
                invalidateSuggestion:host.invalidateSuggestion,
            });
            const lifetime=new AbortController();
            const {signal}=lifetime;
            function blockDrop(event:Event){event.preventDefault();event.stopPropagation();}
            function edit(event:MouseEvent){
                event.preventDefault();event.stopPropagation();
                editor.showAIEditMenu(event,el.input,host.active);
            }
            const surface=host.surface && el.input ? mountComposerSurface(host.surface.services,{
                ...host.surface.host,signal,input:el.input,getAttachments:editor.getAttachments,
                activity:id=>{
                    const compacting=!!compactOf(id);
                    return {busy:streams.has(id) || compacting,hint:composerActivityHint(compacting,queueMod.itemsForSession(id))};
                },
            }) : undefined;
            if(surface){
                activities.add(surface.syncActivity);
                signal.addEventListener('abort',()=>activities.delete(surface.syncActivity),{once:true});
            }
            return {
                surface,
                composing:bindings.composing,
                mount(){
                    bindings.mount();
                    outbox.mount(signal);
                    el.input?.addEventListener('contextmenu',edit,{signal});
                    if(options.textOnly) for(const event of ['dragover','drop']){
                        el.input?.addEventListener(event,blockDrop,{signal,capture:true});
                    }
                },
                dispose(){lifetime.abort();bindings.dispose();editor.rich?.dispose();},
            };
        }
        // 附件菜单、展开页、输入事件、停止动作与所有常规控件只在这里装配。
        // 宿主提供会话解析和布局出口，不决定功能列表。
        const tools=bindHost(options.el,editor,options.currentSession,{
            updateSendState:()=>options.ui.updateSendState(),
            updateContextCount:()=>options.ui.updateContextCount(),
        },{suggestion:options.suggestion || undefined,menu:attachmentMenu});
        function connectView(view:{
            active?:()=>boolean;runningBackgroundCountOf:AIInputBindingsDeps['stop']['runningBackgroundCountOf'];
            positionOverlays?:()=>void;following?:()=>boolean;scrollToBottom?:(smooth:boolean)=>void;
            toggleMailbox?:()=>void;sessionId?:()=>string;
            surface?:ComposerSurfaceServices;refs?:any;panel?:SurfaceHost['panel'];
            actions?:Omit<SurfaceHost['actions'],'showAttachMenu'|'openExpandEditor'>;
        }){
            const noop=()=>{};
            const {ui,currentSession,stopGeneration}=options;
            const currentSessionId=view.sessionId || (()=>currentSession()?.id || '');
            const controls=view.surface && view.actions && !options.textOnly ? {
                services:view.surface,host:{
                    refs:view.refs,todos:view.refs.todos,currentSession:()=>sessionById(currentSessionId()) || currentSession(),
                    panel:view.panel,refresh:()=>ui.updateContextCount(),
                    actions:{...view.actions,showAttachMenu:tools.showAttachMenu,openExpandEditor:editor.openExpandEditor},
                },
            }:undefined;
            const binding=connect({
                active:view.active,surface:controls,
                layout:{positionOverlays:view.positionOverlays || noop,scrollToBottom:view.scrollToBottom || noop,
                    following:view.following,updateSendState:()=>ui.updateSendState(),updateSlash:()=>ui.updateSlash(),
                    hideSlash:()=>options.hideSlash?.(),toggleMailbox:view.toggleMailbox || noop},
                invalidateSuggestion:reason=>options.suggestion?.invalidate(reason),
                stop:{stopGeneration,currentSessionId,hasLiveStream:()=>!!streams.get(currentSessionId()),
                    runningBackgroundCountOf:view.runningBackgroundCountOf},
            });
            return {...binding,repaint(hooks:{
                model:()=>void;scope:()=>void;send:()=>void;queue:()=>void;takeover:()=>void;tasks:()=>void;contextUpdated?:boolean;
            }){
                outbox.paint();
                hooks.model();
                hooks.scope();
                hooks.send();
                if(!hooks.contextUpdated) ui.updateContextCount();
                ui.updateSlash();
                hooks.takeover();
                hooks.queue();
                hooks.tasks();
            }};
        }
        return Object.assign(editor,{connectView,...tools,recover:outbox.recover,refreshRecovery:outbox.paint});
    }
    const drafts=deps.turn.drafts || createDraftChannel();
    let panelDraft:AbortController|undefined, boundId='',publishPanel:(()=>void)|undefined;
    function bindDraft(id:string,input:HTMLElement,editor:typeof composerMod,signal:AbortSignal,applied=deps.view.updateSendState){
        if(input!==el.input && currentSession()?.id===id){
            bindPanelDraft(id);
            publishPanel?.();
        }
        return drafts.bind(id,input,()=>({text:composerControl(input).value,
            attachments:editor.getAttachments(),links:editor.rich?.sessionSpans()}),draft=>{
            if(input===el.input && currentSession()?.id!==id) return;
            editor.setAttachments(draft.attachments.slice());
            if(editor.rich) editor.rich.reset(draft.text,draft.links || []);
            else composerControl(input).value=draft.text;
            editor.resizeInput();
            editor.renderAttachments();
            queueMicrotask(()=>{if(!signal.aborted && (input!==el.input || currentSession()?.id===id)) applied();});
        },signal);
    }
    function bindPanelDraft(id:string){
        if(!el.input || id===boundId) return;
        panelDraft?.abort();
        boundId=id;
        panelDraft=new AbortController();
        publishPanel=undefined;
        publishPanel=id ? bindDraft(id,el.input,composerMod,panelDraft.signal) : undefined;
    }
    const composerMod = createConversationComposer({notifyComposerExpandPage:id=>{
        notifyComposerExpandPage?.(id);
        if(id && currentSession()?.id===id){
            bindPanelDraft(id);
            publishPanel?.();
        }
    }},deps.turn.canSubmit);

    const {editQueuedMessage, captureComposerMessage} = composerMod;
    // 等待原语（ai-inbox-wait.js）：wait_agent 等「自己下一步的新输入」，不再指向具体子代理。三个入队方 notify 它——会话信箱
    // （ai-agent-notices）、子代理收件箱（ai-subagents）、用户插话/排队（ai-message-queue）。这里只持有单例，语义与接线分在各域模块内。
    const inboxWaiters = createInboxWaiters();

    // 消息排队 / 插话（阶段 3 拆出：ai-message-queue.js；队列状态与所有权都在该模块内部，
    // attachments / dismissedPlanApproval / stream 经访问器读写）
    const queueMod = createAIMessageQueue({
        ui: aiUiPort, refreshActivity,
        el,
        inboxWaiters,
        streams,
        flash,
        notifyFailure,
        positionOverlays,
        compactOf,
        currentSession,
        syncStreamView,
        planApprovalMessage,
        editQueuedMessage,
        captureComposerMessage,
        handleSlashText: () => composerMod.submitFromComposer(),
        stopGeneration,
        hasPendingAsk,
        getAttachments: () => composerMod.getAttachments(),
        getDismissedPlanApproval, setDismissedPlanApproval, getStream,
        // 视频 steer 的协议门禁与正常发送同源（startSessionTurn 的 video_protocol 预检）。
        videoSteerAllowed,
        // 排队消息走会话级内核起轮（所有会话同一条路径）：目标会话 / 起轮内核 / 未读标记
        // / 失败文案单一来源，见 ai-message-queue.js 的 dispatchQueuedItem。
        sessionById,
        startSessionTurn,
        setSessionUnread,
        // 起轮失败的文案（与手动发送同一张表）：队列冲刷在 queued 语境下说「留在队列」，
        // 非当前会话再带上会话名，让用户认出是哪个会话的队列。
        describeTurnFailure: (result: any, session: any) => {
            const cur = currentSession();
            const isCurrent = !!(cur && session && cur.id === session.id);
            return turnStartFailureText(result, {
                queued: true,
                sessionTitle: isCurrent ? '' : (session && session.title),
            });
        },
        // 队列消息被内核预检拦下（over_budget）时兜底触发一次自动压缩腾地方——
        // 与手动路径 autoCompactOnGateBlocked 对称；压缩完成后 flushMessageQueue 自动重发。
        onQueueOverBudget,
    });
    const renderMessageQueue = () => { queueMod.renderMessageQueue(); updateMailboxChip(); };
    // ---------- 信箱胶囊（头部 #ai-chip-queue）----------
    // 只列当前会话已排入信箱、等轮边界注入的通知（子代理回执 / 提问、后台命令与终端退出、会话间投递、计时唤醒）；
    // 运行中但没到点的计时器不算——它还没产生消息，由计时胶囊负责。角标与弹层同源，切会话时重算。
    const mailboxView = createAIMailboxView({
        el,
        notices: deps.mailbox.notices,
        session: {current: () => currentSession(), byId: (id) => sessionById(id)},
        setChipCount: deps.mailbox.setChipCount,
        popKind: deps.mailbox.popKind,
        renderPop: deps.mailbox.renderPop,
        hidePop: deps.mailbox.hidePop,
        switchSession: deps.mailbox.switchSession,
        onChanged: () => deps.view.ui.onSummaryInvalidate?.('mailbox'),
    });
    function updateMailboxChip() {
        return mailboxView.updateChip();
    }
    function renderMailboxPopInto(host: any) {
        return mailboxView.renderInto(host);
    }

    // 新页面持有的是桥接口；所有变更仍经当前输入区和其已有会话守卫。
    function bindHost(el:Composer['el'],composerMod:ReturnType<typeof createAIComposer>,
        currentSession:Composer['currentSession'],view:Pick<AIInputStackDeps['view'],'updateSendState'|'updateContextCount'>,
        options:{suggestion?: Pick<NonNullable<Composer['suggestion']>,'invalidate'>;menu?:AIInputStackDeps['menu']}) {
        const expanded = {
            currentSession,
            document: {
                editor: composerMod.rich,
                read: () => el.input ? String(composerControl(el.input).value || '') : '',
                write: (text: string) => {
                    if (!el.input) return;
                    composerControl(el.input).value = text;
                    // 旧版展开编辑回写不派发 input，主动刷新预测、发送态和上下文。
                    options.suggestion?.invalidate('input');
                    composerMod.resizeInput();
                    view.updateSendState();
                    view.updateContextCount();
                },
            },
            getAttachments: composerMod.getAttachments,
            addAttachment: composerMod.addAttachment,
            removeAttachmentById: composerMod.removeAttachmentById,
            attachmentsFromDataTransfer: composerMod.attachmentsFromDataTransfer,
            pickAttachmentFiles: composerMod.pickAttachmentFiles,
            clipboard: {
                files: composerMod.attachmentItemsFromClipboard,
                text: composerMod.routePastedText,
                menu: composerMod.showAIEditMenu,
            },
            openAttachmentDoc, showImagePreview, openVirtualDoc, openTargets,
            renderAttachmentsInto: composerMod.renderAttachmentsInto,
        };
        const showAttachMenu = createAttachmentMenu(el, showContextMenu, composerMod, options.menu || deps.menu, currentSession);
        return {expanded,showAttachMenu};
    }
    const {expanded,showAttachMenu} = composerMod;
    const sessionPorts = {buildComposer:createConversationComposer,bindDraft,drafts, compactOf, menu:deps.menu, showContextMenu, streams, stopGeneration, sessionById,
        navigation:deps.files.navigation,todoSettings: settings};
    let displaySignature=composerDisplayPolicy(settings).signature;
    function applyComposerDisplay(refreshSide:()=>void,refreshMessages:()=>void) {
        const next=composerDisplayPolicy(settings).signature;
        if(next===displaySignature) return;
        displaySignature=next;
        composerMod.applyDisplay();refreshSide();refreshMessages();
    }
    return {refreshActivity,bindPanelDraft,delivery,applyComposerDisplay,sessionPorts, composerMod, expanded, showAttachMenu, openAttachmentDoc, inboxWaiters,
        queueMod, renderMessageQueue, updateMailboxChip, renderMailboxPopInto, mailboxView};
}
