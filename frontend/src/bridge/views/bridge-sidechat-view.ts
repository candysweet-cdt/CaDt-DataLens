// 编辑区侧聊视图。工作侧聊按父选择暂存，旧问答保留原能力边界。
// 视图只拥有临时输入状态；数据、审批、流生命周期仍由会话宿主管理。
import {composerControl,composerInputHost} from '../../core/text/composer-editor.ts';
import {createButton, createIconButton, openActionMenu, type ActionMenuItem} from '../../core/ui/public.ts';
import {createVirtualTabDoc} from './virtual-tab-doc.ts';

import {createConversationView,renderConversationMetrics,syncConversationAction} from '../../core/ui/public.ts';
import {bindConversationMessages,mountConversationTab} from '../../core/conversation/conversation-lifecycle.ts';
import {conversationPolicy,conversationCommandAllowed,sideDefaultTitle,type ConversationKind} from '../../core/conversation-policy.ts';

// 支线对话 doc 子集（sideChat 族；sideChat 在本分派路径必然存在）。
type SideChatDocLike = {
    activation?: Promise<unknown>;
    sideChat: string;
    name?: string;
    sideChatMeta?: { generation?:number; edit?:unknown;sourceOpen?:boolean; cursor?:number[]; ownerId?:string; scroll?:number; initialQuestion?:string; ownerTitle?: string; snapAt?: number; };
    pane?: HTMLElement;
    sideChatRoot?: HTMLElement;
    sideChatBody?: HTMLElement;
    sideChatView?: SideChatViewHandles | null;
    tabUnmount?: (() => void) | null;
};
// 面板外的支线视图句柄（增量更新路径用；面板单例 UI 在外渲染时跳过这些节点）。
type SideChatViewHandles = {
    scrollToBottom: () => void;
    banner: HTMLElement;
    bannerText: HTMLElement;
    bannerBtn: HTMLButtonElement;
    input: HTMLElement;
    sendBtn: HTMLButtonElement;
    stopBtn: HTMLButtonElement;
    hint: HTMLElement;
    stats: HTMLElement;
};
// 支线宿主（viewHosts 真表登记的形状，面板增量更新按此路由）。
type SideChatHostLike = { root: HTMLElement; body: HTMLElement; refresh: () => void; refreshTakeover: () => void; };
// 支线状态（aiPanel.bridgeSideChatState 的返回）。
type SideChatState = {
    kind?:ConversationKind; visualOff?:boolean; count?:number;
    ok: boolean;
    inPlace?: boolean;
    streaming?: boolean;
    compacting?: boolean;
    busy?:boolean;hasHistory?:boolean;ownerGone?: boolean; scopeLabel?:string; starting?:boolean;
    askOnly?: boolean; canUpgrade?: boolean;
    desktopActive?:boolean;desktopEnabled?:boolean;blocked?:boolean; queued?:number; paused?:boolean; ctrlEnter?:boolean; stub?:boolean; draft?:boolean; work?: boolean; viewingId?:string; ownerId?:string; scope?:string; plan?:boolean;
    sourceCount?: number;
    source?: {capturedAt:number;truncated:boolean;parts:{role:string;content:string}[]};
    title?: string;
    ownerTitle?: string;
    reason?: string;
};
// 支线统计（aiPanel.bridgeSideChatStats 的返回，与面板底部统计行同口径）。
type DraftEstimate={percent:number;windowSize:number;tokens:number};
type SideChatStats = {
    rounds?: number;
    steps?: number;
    speed?: number;
    total?: number;
    cacheRate?: number;
    windowSize?: number;
    ctxPct?: number;
};
// AI 面板桥方法子集（bridge 域不 import ai 域）。
type SideChatAIPanelLike = {
    bridgeConversationGoal?:(button:HTMLButtonElement,id:string)=>{refresh:()=>void;dispose:()=>void};
    bridgeConversationMenu?:(id:string,anchor:HTMLElement,extra:ActionMenuItem[])=>void;
    bridgeConversationSummary?:(panel:HTMLElement,id:string)=>{refresh:()=>void;dispose:()=>void}|undefined;
    bridgeConversationTitle?:(id:string,auto:boolean)=>void;
    bridgeSuspendEdit?:(host:HTMLElement)=>unknown;
    bridgeResumeEdit?:(host:HTMLElement,id:string,snap:unknown)=>void;
    bridgeSideUpgrade?:(id:string)=>boolean;
    bridgeSideChatChip?: (kind: string) => void;
    bridgeSideChatContextMenu?: (event: MouseEvent, target: {
        sessionId: string; body: HTMLElement; addMessageQuote?: (quote: unknown) => void;
    }) => void;
    bridgeOpenTargets?:Parameters<typeof bindConversationMessages>[2]['openTargets'];
    bridgeSideChatClick?: (e: MouseEvent, sessionId: string) => { handled?: boolean; } | null;
    bridgeLoadSide?: (id:string)=>unknown;
    bridgeSideChatDraft?: (id: string) => string;
    bridgeSideChatState?: (sessionId: string) => SideChatState | null;
    bridgeSideChatChips?: (sessionId: string) => Record<string, number> | null;
    bridgeSideChatStats?: (sessionId: string,estimate?:DraftEstimate) => SideChatStats | null;
    bridgeRenderSideChat?: (body: HTMLElement, sessionId: string) => boolean;
    bridgeSideChatTakeover?: (takeover: HTMLElement, sessionId: string) => void;
    bridgeSideChatSend?: (sessionId: string, text: string, opts?: { items?:any[]; } | undefined) => Promise<{ ok?: boolean; reason?: string; } | null>;
    bridgeSideChatSlash?: (sessionId: string, name: string) => Promise<{ message?: string; } | null>;
    bridgeSideChatStop?: (sessionId: string) => void;
    bridgeSideChatPromote?: (sessionId: string) => void;
    bridgeSideChatReturnToOwner?: (sessionId: string) => void;
    bridgeSideChatHostRegister?: (sessionId: string, host: SideChatHostLike) => void;
    bridgeSideChatHostUnregister?: (sessionId: string, host: SideChatHostLike) => void;
    bridgeSideInput?: (id:string, host:any) => {surface?:{refresh:(locked:boolean,sticky:boolean)=>DraftEstimate|undefined;blocked:()=>string|undefined};addMessageQuote?:(quote:unknown)=>void;resize:()=>void; repaint:()=>void; send:()=>void;dispose:()=>void};
    bridgeSideOptions?: (id:string,key?:string,value?:string,body?:HTMLElement) => {scope?:string;plan:boolean}|null;
    bridgeSideDraftClosed?: (id:string) => void;
    bridgeOnSessionSwitch?: (fn: (id:string) => void) => () => void;
};
type SideChatTabSpecInput = { parked?:boolean; scroll?:number;sourceOpen?:boolean; initialQuestion?:string; ownerId?:string; sessionId?: string; title?: string; ownerTitle?: string; snapAt?: number; };
// createBridgeSideChat 依赖（main.js 组合根传 getter）。
type BridgeSideChatDeps = {
    docs: SideChatDocLike[];
    renderTabs?: () => void;
    activateDoc: (doc: SideChatDocLike) => void;
    addDocToFocusedGroup: (doc: SideChatDocLike) => void;
    closeDocNow: (doc: SideChatDocLike, focus: boolean) => void;
    els: { tabsHost: HTMLElement; };
    aiPanel?: SideChatAIPanelLike;
};

/** @param {BridgeSideChatDeps} deps */
export function createBridgeSideChat(deps: BridgeSideChatDeps) {
    // 支线比子代理视图重（完整会话、可能正在跑流式），上限取 3 而不是 8
    const MAX_TABS = 3;

    /** @returns {SideChatAIPanelLike | null} */
    function api() {
        return deps.aiPanel || null;
    }

    /** @param {string | null | undefined} [title] @returns {string} */
    function tabName(title?: string | null | undefined): string {
        const line = String(title || sideDefaultTitle).replace(/\s+/g, ' ').trim() || sideDefaultTitle;
        return line.length > 20 ? line.slice(0, 20) + '…' : line;
    }


    /** @param {SideChatTabSpecInput | null} spec @returns {SideChatDocLike | null} */
    function openSideChatTab(spec: SideChatTabSpecInput | null): SideChatDocLike | null {
        const sessionId = String((spec && spec.sessionId) || '');
        if (!sessionId) return null;
        const panel = api();
        const state = panel?.bridgeSideChatState?.(sessionId);
        const ownerId = state?.work ? state.ownerId : spec?.ownerId;
        if (ownerId && (!state?.work || (!state.inPlace && !state.ownerGone && !spec?.parked) || state.ownerId !== ownerId || (spec?.ownerId && spec.ownerId !== ownerId))) return null;
        const existing = deps.docs.find((d) => d.sideChat === sessionId);
        if (existing) {
            existing.activation = Promise.resolve(deps.activateDoc(existing)).then(() => {
                if (ownerId && spec?.scroll == null) existing.sideChatView?.scrollToBottom();
            });
            return existing;
        }
        const opened = !state?.askOnly ? [] : deps.docs.filter(d=>d.sideChat && panel?.bridgeSideChatState?.(d.sideChat)?.askOnly);
        while (opened.length >= MAX_TABS) {
            const oldest = opened.shift();
            if (oldest) deps.closeDocNow(oldest, false);
        }
        // createVirtualTabDoc 返回 Record<string, any>（core 声明），按本模块 doc 合同 cast
        const doc =  (createVirtualTabDoc({
            id: 'sidechat-' + sessionId,
            name: tabName(spec && spec.title),
            format: {id: 'sidechat', name: state?.ownerId ? '侧边聊天' : state?.kind==='chat' ? '聊天' : '主会话', extensions: [], aceMode: 'text', rawOnly: true},
            mode: 'sidechat',
            marker: 'sideChat',
            key: sessionId,
            extra: {
                sideChatMeta: {
                    ownerId, initialQuestion:spec?.initialQuestion,scroll:spec?.scroll,sourceOpen:spec?.sourceOpen,
                    ownerTitle: String((spec && spec.ownerTitle) || ''),
                    snapAt: Number((spec && spec.snapAt) || 0),
                },
            },
        })) as (SideChatDocLike);
        if (spec?.parked) return doc;
        deps.docs.push(doc);
        deps.addDocToFocusedGroup(doc);
        const generation = doc.sideChatMeta?.generation;
        doc.activation = Promise.resolve(deps.activateDoc(doc)).then(() => {
            // 等待保存期间若切走又恢复，旧的打开请求不能聚焦新挂载的输入框。
            if (generation !== doc.sideChatMeta?.generation) return;
            if (doc.pane?.classList.contains('active')) doc.sideChatView?.input.focus();
        });
        return doc;
    }

    /** @param {SideChatDocLike} doc */
    function createSideChatView(doc: SideChatDocLike) {
        const pane = document.createElement('div');
        pane.className = 'jsoneditor-pane active sidechat-pane';
        deps.els.tabsHost.appendChild(pane);
        const root = document.createElement('div');
        root.className = 'sidechat-root';
        pane.appendChild(root);

        const initial=api()?.bridgeSideChatState?.(doc.sideChat);
        const kind=initial?.kind ?? (initial?.ownerId ? 'side' : 'main');
        const meta = doc.sideChatMeta || {};
        const more = createIconButton({appearance: 'plain', className: 'sidechat-more',
            icon: 'more', iconSize: 16, accessibleName: kind==='side'?'侧聊操作':'会话操作'});
        more.setAttribute('aria-expanded', 'false');
        let menu: ReturnType<typeof openActionMenu> | undefined;
        const sourceBox = document.createElement('div');
        sourceBox.className = 'sidechat-source-box';
        sourceBox.id = 'side-source-' + doc.sideChat;
        let shownSource:SideChatState['source'];
        root.classList.toggle('sidechat-source-open', !!meta.sourceOpen);
        const desktop = createButton({label: '收回桌面控制', size: 'sm', className: 'sidechat-desktop'});
        desktop.addEventListener('click', () => option('desktop', 'false'));
        function menuItems(st: SideChatState) {
            const items: ActionMenuItem[] = [];
            if (st.sourceCount) {
                const label = st.source ? '来源摘录' : '继承历史';
                items.push({icon: 'history', label: (meta.sourceOpen ? '收起' : '查看') + label + ' · ' + st.sourceCount +
                    (st.source?.truncated ? '（节选）' : ''), action: () => {
                    meta.sourceOpen = root.classList.toggle('sidechat-source-open');
                    refresh();
                }});
            }
            if (st.streaming && composerControl(input).value.trim()) {
                items.push({label:'停止生成',icon:'stop',action:()=>stopTurn()});
            }
            if(st.ok && !st.stub && !st.draft && api()?.bridgeConversationTitle){
                items.push({label:'重命名…',icon:'rename',action:()=>api()?.bridgeConversationTitle?.(doc.sideChat,false)});
                items.push({label:'重新生成标题',icon:'refresh',action:()=>api()?.bridgeConversationTitle?.(doc.sideChat,true)});
            }
            if (st.ownerId && (st.askOnly || (st.work && !st.draft)) && !st.ownerGone) {
                items.push({label: '转为独立会话', icon: 'new-window', disabled: !!st.streaming || !!st.compacting, action: () => {
                    const live = state();
                    if (live.streaming || live.compacting) return;
                    api()?.bridgeSideChatPromote?.(doc.sideChat);
                    refresh();
                }});
            }
            if (st.askOnly && st.canUpgrade && st.inPlace && api()?.bridgeSideUpgrade) {
                items.push({label: '新建工作副本', icon: 'copy', disabled: !!st.streaming || !!st.compacting, action: () => {
                    const live = state();
                    if (!live.inPlace || live.streaming || live.compacting) return;
                    if (!api()?.bridgeSideUpgrade?.(doc.sideChat)) setHint('请先回到主会话并等待问答结束', 4000);
                }});
            }
            return items;
        }
        more.addEventListener('click', () => {
            if (menu) return menu.close();
            const items = menuItems(state());
            const show=api()?.bridgeConversationMenu;
            if(show) return show(doc.sideChat,more,items);
            if (!items.length) return;
            menu = openActionMenu(root, more, items, {className: 'sidechat-menu', itemClass: 'sidechat-menu-item',
                separatorClass: 'sidechat-menu-sep', onClose: () => { menu = undefined; }});
        });
        const textOnly=!!initial?.askOnly;
        const local=createConversationView(root,kind,false,textOnly);
        const model = local.button('model-chip');
        const plan = local.button('plan');
        const permission = local.button('permission');
        function option(key:string,value:string) {
            if (lifetime.aborted || !canAsk(state())) return;
            api()?.bridgeSideOptions?.(doc.sideChat,key,value,body);
            refresh();
        }
        // ---- 三态横幅（在位时不显示） ----
        const banner = document.createElement('div');
        banner.className = 'sidechat-banner hidden';
        const bannerText = document.createElement('span');
        bannerText.className = 'sidechat-banner-text';
        const bannerBtn = document.createElement('button');
        bannerBtn.type = 'button';
        bannerBtn.className = 'sidechat-banner-btn';
        banner.append(bannerText, bannerBtn);

        // ---- 消息区（渲染目标） ----
        const body = local.body;
        body.classList.add('sidechat-body','ai-messages');
        body.setAttribute('aria-label', kind!=='side'?'会话记录':'侧边聊天记录');
        body.id = 'sidechat-body-' + doc.sideChat;
        const todos = local.todos;
        todos.className = 'ai-todos hidden';
        // 标签页里的审批 / 提问接管区：支线要「工具完整」，写文件审批必须能在这里点
        const takeover = local.takeover;
        takeover.classList.add('sidechat-takeover', 'hidden');

        // ---- 输入行 ----
        const {root:composer,input:plain,hint,stats}=local;
        plain.setAttribute('aria-label',kind!=='side'?'会话消息':'侧聊消息');
        const initialText=api()?.bridgeSideChatDraft?.(doc.sideChat) || '';
        const input=api()?.bridgeSideInput ? composerInputHost(plain) : plain;
        if(input===plain) plain.value=initialText;
        const sendBtn=local.button('send'), stopBtn=local.button('stop');
        hint.setAttribute('role','status');
        const slashPop=document.createElement('div');
        slashPop.className='ai-slash hidden';
        const chips = local.chips;
        const pick = local.button('attach-btn');
        const queueList = local.queue;
        const expand = local.button('expand-btn');
        const mic = local.button('voice-input');
        root.append(desktop, banner, sourceBox, body, todos, composer, local.statsWrap, slashPop, more);
        if(local.refs.ctxBanner) todos.before(local.refs.ctxBanner);
        const visualNotice = kind==='chat' ? composer.querySelector<HTMLElement>('.ai-visual-notice') : null;
        if (kind==='chat') {
            const greeting=document.createElement('div');
            greeting.className='ai-chat-greeting';
            composer.before(greeting);
        }
        const {lifecycle,scroll}=mountConversationTab(body);
        const goal=conversationPolicy[kind].continuousGoal && api()?.bridgeConversationGoal ?
            api()?.bridgeConversationGoal?.(createGoalButton(),doc.sideChat) : undefined;
        function createGoalButton(){
            const button=createIconButton({icon:'infinity',tip:'持续模式',accessibleName:'持续模式',appearance:'plain',className:'sidechat-more conversation-goal hidden'});
            button.setAttribute('aria-haspopup','dialog');
            more.before(button);
            return button;
        }
        const summary = api()?.bridgeConversationSummary?.(root,doc.sideChat);
        doc.pane = pane;
        doc.sideChatRoot = root;
        doc.sideChatBody = body;
        doc.sideChatView = {scrollToBottom:scroll.end, banner, bannerText, bannerBtn, input, sendBtn, stopBtn, hint, stats};

        // ---- 渲染与状态 ----
        const lifetime=lifecycle.signal;

        /** @returns {SideChatState} */
        function state(): SideChatState {
            const panel = api();
            if (!panel || typeof panel.bridgeSideChatState !== 'function') return {ok: false, reason: 'no_panel'};
            const live=panel.bridgeSideChatState(doc.sideChat);
            if(!live) return {ok:false,reason:'unknown'};
            return {...live,work:live.work || !live.ownerId};
        }

        function canAsk(st: SideChatState): boolean {
            return st.ok && !st.stub && !st.blocked && (!!st.inPlace || (!!st.askOnly && !st.ownerGone));
        }
        let submitting = false;
        // hint 粘滞：slash 返回消息与编辑提示不能被下一次 paintState 立刻冲掉。
        // busy（不可用 / 流式）总是覆盖；粘滞期内保留，过期后清空。
        let hintUntil = 0;
        /** @param {string} text @param {number} [stickyMs] */
        function setHint(text: string, stickyMs?: number) {
            hint.textContent = text || '';
            hintUntil = stickyMs ? Date.now() + stickyMs : 0;
        }

        /** @param {SideChatState} st */
        function paintState(st: SideChatState) {
            const lost = st.ok && !st.inPlace;
            banner.classList.toggle('hidden', !lost);
            const port = composerControl(input);
            port.disabled = !canAsk(st);
            const busy=st.busy ?? !!(st.streaming || st.compacting);
            shared?.repaint();
            if (st.source !== shownSource) {
                shownSource = st.source;
                const roles:Record<string,string>={user:'用户',assistant:'助手',summary:'压缩摘要',tasks:'任务状态',plan:'计划',tool:'工具结果'};
                sourceBox.textContent = shownSource?.parts.map(p =>
                    (roles[p.role] || '资料') + '　' + p.content).join('\n\n') || '';
            }
            const n = st.sourceCount || 0;
            root.classList.toggle('sidechat-has-source', n > 0);
            more.hidden = !(api()?.bridgeConversationMenu && st.ok && !st.stub && !st.askOnly) && !menuItems(st).length;
            if (more.hidden) menu?.close();
            if (visualNotice) {
                visualNotice.hidden=!st.visualOff;
                visualNotice.textContent=st.visualOff?'配图已禁用':'';
            }
            desktop.hidden=!st.work || !st.desktopEnabled;
            desktop.textContent=st.desktopActive?'控制中 · 立即收回':'收回桌面控制';
            if (permission && model && plan && pick) {
                pick.disabled = !canAsk(st);
                permission.disabled = !canAsk(st);
                model.disabled = !canAsk(st) || submitting || !!st.starting;
                plan.disabled = model.disabled || busy;
                plan.classList.toggle('active',!!st.plan);
                plan.setAttribute('aria-pressed',String(!!st.plan));
                if (st.title && doc.name !== tabName(st.title)) {
                    doc.name = tabName(st.title);
                    deps.renderTabs?.();
                }
            }
            if(st.streaming || st.compacting) hintUntil=0;
            if(!shared?.surface) syncPrimary(st);
            if(!st.ok) hint.textContent='对话不可用';
            if (lost) {
                if (st.ownerGone) {
                    bannerText.textContent = '主对话已删除，这条支线失去了归属';
                    bannerBtn.textContent = '转为独立会话';
                    bannerBtn.onclick = () => {
                        // 与「提升为独立会话」同一个动作：清 sideOf，之后就是普通会话
                        const panel = api();
                        if (panel && typeof panel.bridgeSideChatPromote === 'function') {
                            panel.bridgeSideChatPromote(doc.sideChat);
                        }
                        refresh();
                    };
                    bannerBtn.classList.remove('hidden');
                } else {
                    bannerText.textContent = st.askOnly ? '主面板已切换，仍可在这里追问。' : '当前主面板未显示此支线的来源对话。';
                    bannerBtn.textContent = '回到「' + (st.ownerTitle || '主对话') + '」';
                    bannerBtn.onclick = () => {
                        const panel = api();
                        if (panel && typeof panel.bridgeSideChatReturnToOwner === 'function') {
                            panel.bridgeSideChatReturnToOwner(doc.sideChat);
                        }
                    };
                    bannerBtn.classList.remove('hidden');
                }
            }
        }

        let estimate:DraftEstimate|undefined;
        function syncPrimary(st:SideChatState) {
            const busy=st.busy ?? !!(st.streaming || st.compacting);
            const hasContent=!!composerControl(input).value.trim();
            if(!shared?.surface){
                sendBtn.disabled=!canAsk(st) || submitting || busy || !hasContent;
                syncConversationAction({send:sendBtn,stop:stopBtn},busy,!!st.work && hasContent);
            }
            estimate=shared?.surface?.refresh(!canAsk(st)||submitting||!!st.starting,Date.now()<hintUntil);
        }

        function paintStats(st: SideChatState) {
            const s=kind==='chat' && st.count===0 ? null : api()?.bridgeSideChatStats?.(doc.sideChat,estimate);
            if(!st.ok || !s){stats.classList.add('hidden');return;}
            const jobs=kind==='chat' ? undefined : api()?.bridgeSideChatChips?.(doc.sideChat);
            const extra=[jobs?.agents && '子代理 '+jobs.agents,jobs?.terms && '后台任务 '+jobs.terms,
                jobs?.timers && '计时器 '+jobs.timers].filter(Boolean).join(' · ');
            renderConversationMetrics(local.statNodes,{...s,extra},{hasHistory:st.hasHistory});
        }

        function render() {
            const panel = api();
            if (lifetime.aborted || !panel || typeof panel.bridgeRenderSideChat !== 'function') {
                body.textContent = '支线对话视图不可用：AI 面板尚未就绪。';
                body.classList.add('empty');
                return;
            }
            const ok = panel.bridgeRenderSideChat(body, doc.sideChat);
            if (!ok) {
                body.textContent = '这个对话已不存在（可能已被删除）';
                body.classList.add('empty');
                return;
            }
            body.classList.remove('empty');
            if (meta.edit && !state().stub) {
                panel.bridgeResumeEdit?.(body,doc.sideChat,meta.edit);
                delete meta.edit;
            }
        }

        function refreshTakeover() {
            if (lifetime.aborted) return;
            api()?.bridgeSideChatTakeover?.(takeover, doc.sideChat);
            const active = !takeover.classList.contains('hidden');
            if (active) slashPop.classList.add('hidden');
        }

        function refresh() {
            if (lifetime.aborted) return;
            ensureRegistered();
            const st = state();
            paintState(st);
            if (!st.askOnly) paintStats(st);
            else stats.classList.add('hidden');
            render();
            goal?.refresh();
            summary?.refresh();
            if(!shared?.surface) refreshTakeover();
        }

        function scheduleRefresh() {
            if (lifetime.aborted) return;
            lifecycle.schedule();
        }

        function canSubmit(){
            const st=state();
            if(st.askOnly && (st.streaming || st.compacting)) return false;
            if(lifetime.aborted || !takeover.classList.contains('hidden') || !canAsk(st) || submitting) return false;
            if(st.starting && !st.streaming && !st.compacting){setHint('正在启动，请稍后发送',2000);return false;}
            const warning=shared?.surface?.blocked();
            if(warning){setHint(warning,3000);return false;}
            return true;
        }
        async function submit(outgoing:string,opts:{items:any[];composerLayout?:unknown}) {
            const st=state();
            const text=outgoing.trim();
            if (!conversationCommandAllowed(kind,text)) {
                setHint('当前会话不支持此命令',2000);
                return;
            }
            if (!text && !opts?.items.length) return;
            const panel = api();
            if (!panel?.bridgeSideChatSend) return;
            submitting = true;
            sendBtn.disabled = true;
            if (st.work) paintState(st);
            try {
                const result=await panel.bridgeSideChatSend(doc.sideChat,text,opts);
                if (!result?.ok) {
                    setHint(result && 'reason' in result && result.reason === 'busy' ? '上一轮还没结束，草稿已保留' : '发送失败，草稿已保留', 4000);
                    return;
                }
                setHint('');
                return true;
            } catch {
                setHint('发送失败，草稿已保留', 4000);
            } finally {
                submitting = false;
                refresh();
            }
        }

        const stopTurn = () => {
            api()?.bridgeSideChatStop?.(doc.sideChat);
            refresh();
        };
        const shared = api()?.bridgeSideInput?.(doc.sideChat,{
            textOnly,refs:local.refs,refresh,syncPrimary:()=>syncPrimary(state()),refreshTakeover,input,initialText,send:sendBtn,stop:stopBtn,submit,canSubmit,stopTurn,pick,chips,expand,mic,queueList,slashPop,todos,
            refreshStats:()=>{if(!lifetime.aborted) paintStats(state());},scrollToBottom:scroll.end,following:scroll.following,
            save:()=>queueMicrotask(()=>{
                if(lifetime.aborted) return;
                const st=state();
                syncPrimary(st);
                if(!st.askOnly) paintStats(st);
            }),
            command:async (name:string)=>{
                if (!canAsk(state()) || lifetime.aborted) return '';
                const res = await api()?.bridgeSideChatSlash?.(doc.sideChat,name);
                if (res?.message) setHint(res.message,5000);
                scheduleRefresh();
                return res?.message || '';
            },
            suggestion:composer.querySelector('.ai-suggestion'),model,permission,option,
        });
        bindConversationMessages(body,lifetime,{
            openTargets:api()?.bridgeOpenTargets,
            handleMessageClick:event=>{
                if(api()?.bridgeSideChatClick?.(event,doc.sideChat)?.handled) scheduleRefresh();
            },
            showAIMessageContextMenu:event=>api()?.bridgeSideChatContextMenu?.(event,{
                sessionId:doc.sideChat,body,addMessageQuote:canAsk(state())?shared?.addMessageQuote:undefined,
            }),
        });
        // ---- 宿主登记（viewHosts 真表）：增量更新与数据改动通知按此路由 ----
        
        const hostObj: SideChatHostLike = {root, body, refresh:lifecycle.refresh, refreshTakeover};
        function ensureRegistered() {
            const panel = api();
            if (panel && typeof panel.bridgeSideChatHostRegister === 'function') {
                panel.bridgeSideChatHostRegister(doc.sideChat, hostObj);
            }
        }

        // 面板切换会话：立即重新判定在位 / 失联
        
        const panel=api();
        lifecycle.mount(goal,summary,shared,()=>menu?.close(),
            panel?.bridgeOnSessionSwitch?.(()=>lifecycle.refresh()),
            ()=>api()?.bridgeSideChatHostUnregister?.(doc.sideChat,hostObj));
        lifecycle.switchSession(doc.sideChat,{
            refresh,position:meta.scroll,
            hydrate:state().stub && panel?.bridgeLoadSide ? async()=>panel.bridgeLoadSide!(doc.sideChat) : undefined,
            failed:()=>setHint('侧聊历史加载失败，请重新打开',4000),
            leave:()=>{
                meta.edit=api()?.bridgeSuspendEdit?.(body);
                meta.cursor=[composerControl(input).selectionStart,composerControl(input).selectionEnd];
                if(body.clientHeight) meta.scroll=scroll.following()?undefined:body.scrollTop;
            },
        });
        if(composerControl(input).value) shared?.resize();
        if(meta.cursor) composerControl(input).setSelectionRange(meta.cursor[0],meta.cursor[1]);
        if (meta.initialQuestion && composerControl(input).value === meta.initialQuestion) {
            delete meta.initialQuestion;
            shared?.send();
        }

        doc.tabUnmount = () => {
            lifecycle.dispose();
            doc.tabUnmount = null;
            doc.sideChatView = null;
        };
    }

    return {openSideChatTab, createSideChatView};
}
