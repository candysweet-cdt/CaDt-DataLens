// 编辑区侧聊视图。工作侧聊按父选择暂存，旧问答保留原能力边界。
// 视图只拥有临时输入状态；数据、审批、流生命周期仍由会话宿主管理。
import {createButton, createTextarea} from '../../core/ui/public.ts';
import {createVirtualTabDoc} from './virtual-tab-doc.ts';

// 模块在主界面装配前加载，只取 index.html 的静态模板。后续挂载不读取活动面板。
const inputTemplate = typeof document === 'undefined' ? null :
    document.querySelector?.('#ai-input')?.closest('.ai-composer')?.cloneNode(true) as HTMLElement | undefined;
function localComposer() {
    if (!inputTemplate) throw Error('未加载会话输入模板');
    const root = inputTemplate.cloneNode(true) as HTMLElement;
    root.querySelectorAll('#ai-worktree,#ai-archived-banner,#ai-takeover').forEach(n=>n.remove());
    const nodes = new Map<string,HTMLElement>();
    for (const node of root.querySelectorAll<HTMLElement>('[id]')) {
        nodes.set(node.id,node);
        node.removeAttribute('id');
    }
    const button = (key:string)=>nodes.get('ai-'+key) as HTMLButtonElement;
    return {root,button,input:nodes.get('ai-input') as HTMLTextAreaElement,queue:nodes.get('ai-queue')!,
        chips:nodes.get('ai-attach')!,hint:nodes.get('ai-hint')!};
}

// 支线对话 doc 子集（sideChat 族；sideChat 在本分派路径必然存在）。
type SideChatDocLike = {
    activation?: Promise<unknown>;
    sideChat: string;
    name?: string;
    sideChatMeta?: { edit?:unknown;sourceOpen?:boolean; cursor?:number[]; ownerId?:string; scroll?:number; initialQuestion?:string; ownerTitle?: string; snapAt?: number; };
    pane?: HTMLElement;
    sideChatRoot?: HTMLElement;
    sideChatBody?: HTMLElement;
    sideChatView?: SideChatViewHandles | null;
    tabUnmount?: (() => void) | null;
};
// 面板外的支线视图句柄（增量更新路径用；面板单例 UI 在外渲染时跳过这些节点）。
type SideChatViewHandles = {
    banner: HTMLElement;
    bannerText: HTMLElement;
    bannerBtn: HTMLButtonElement;
    input: HTMLTextAreaElement;
    sendBtn: HTMLButtonElement;
    stopBtn: HTMLButtonElement;
    hint: HTMLElement;
    stats: HTMLElement;
};
// 支线宿主（viewHosts 真表登记的形状，面板增量更新按此路由）。
type SideChatHostLike = { root: HTMLElement; body: HTMLElement; refresh: () => void; };
// 支线状态（aiPanel.bridgeSideChatState 的返回）。
type SideChatState = {
    ok: boolean;
    inPlace?: boolean;
    streaming?: boolean;
    compacting?: boolean;
    ownerGone?: boolean; scopeLabel?:string; starting?:boolean;
    askOnly?: boolean;
    desktopActive?:boolean;desktopEnabled?:boolean;blocked?:boolean; queued?:number; paused?:boolean; ctrlEnter?:boolean; stub?:boolean; draft?:boolean; work?: boolean; viewingId?:string; ownerId?:string; scope?:string; plan?:boolean;
    sourceCount?: number;
    source?: {capturedAt:number;truncated:boolean;parts:{role:string;content:string}[]};
    title?: string;
    ownerTitle?: string;
    reason?: string;
};
// 支线统计（aiPanel.bridgeSideChatStats 的返回，与面板底部统计行同口径）。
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
    bridgeSuspendEdit?:(host:HTMLElement)=>unknown;
    bridgeResumeEdit?:(host:HTMLElement,id:string,snap:unknown)=>void;
    bridgeSideUpgrade?:(id:string)=>boolean;
    bridgeSideChatChip?: (kind: string) => void;
    bridgeSideChatClick?: (e: MouseEvent, sessionId: string) => { handled?: boolean; } | null;
    bridgeSideQueue?: (id:string,text:string,items:any[],intent:string)=>{ok:boolean};
    bridgeLoadSide?: (id:string)=>unknown;
    bridgeSideChatDraft?: (id: string) => string;
    bridgeSaveSideChatDraft?: (id: string, text: string) => void;
    bridgeSideChatState?: (sessionId: string) => SideChatState | null;
    bridgeSideChatChips?: (sessionId: string) => Record<string, number> | null;
    bridgeSideChatStats?: (sessionId: string) => SideChatStats | null;
    bridgeRenderSideChat?: (body: HTMLElement, sessionId: string) => boolean;
    bridgeSideChatTakeover?: (takeover: HTMLElement, sessionId: string) => void;
    bridgeSideChatSend?: (sessionId: string, text: string, opts?: { items?:any[]; } | undefined) => Promise<{ ok?: boolean; reason?: string; } | null>;
    bridgeSideChatSlash?: (sessionId: string, name: string) => Promise<{ message?: string; } | null>;
    bridgeSideChatStop?: (sessionId: string) => void;
    bridgeSideChatPromote?: (sessionId: string) => void;
    bridgeSideChatReturnToOwner?: (sessionId: string) => void;
    bridgeSideChatHostRegister?: (sessionId: string, host: SideChatHostLike) => void;
    bridgeSideChatHostUnregister?: (sessionId: string, host: SideChatHostLike) => void;
    bridgeSideInput?: (id:string, host:any) => {resize:()=>void; repaint:()=>void; send:()=>void; snapshot:()=>any[]|null;consume:(items:any[])=>()=>void;dispose:()=>void};
    bridgeSideOptions?: (id:string,key?:string,value?:string) => {scope?:string;plan:boolean}|null;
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
    const POLL_MS = 400;

    /** @returns {SideChatAIPanelLike | null} */
    function api() {
        return deps.aiPanel || null;
    }

    /** @param {string | null | undefined} [title] @returns {string} */
    function tabName(title?: string | null | undefined): string {
        const line = String(title || '支线对话').replace(/\s+/g, ' ').trim() || '支线对话';
        return line.length > 20 ? line.slice(0, 20) + '…' : line;
    }

    /** @param {unknown} at @returns {string} */
    function snapLabel(at: unknown): string {
        const ms = Number(at) || 0;
        if (!ms) return '';
        const d = new Date(ms);
        if (!Number.isFinite(d.getTime())) return '';
        /** @param {number} n */
        const pad = (n: number) => (n < 10 ? '0' : '') + n;
        return '自 ' + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' +
            pad(d.getHours()) + ':' + pad(d.getMinutes()) + ' 的快照';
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
            existing.activation = Promise.resolve(deps.activateDoc(existing));
            return existing;
        }
        const opened = ownerId ? [] : deps.docs.filter((d) => d.sideChat && !d.sideChatMeta?.ownerId);
        while (opened.length >= MAX_TABS) {
            const oldest = opened.shift();
            if (oldest) deps.closeDocNow(oldest, false);
        }
        // createVirtualTabDoc 返回 Record<string, any>（core 声明），按本模块 doc 合同 cast
        const doc =  (createVirtualTabDoc({
            id: 'sidechat-' + sessionId,
            name: tabName(spec && spec.title),
            format: {id: 'sidechat', name: '支线对话', extensions: [], aceMode: 'text', rawOnly: true},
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
        doc.activation = Promise.resolve(deps.activateDoc(doc)).then(() => {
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

        // ---- 标题条 ----
        const head = document.createElement('div');
        head.className = 'sidechat-head';
        const title = document.createElement('span');
        title.className = 'sidechat-title';
        title.textContent = doc.name || '支线对话';
        const meta = doc.sideChatMeta || {};
        const note = document.createElement('span');
        note.className = 'sidechat-note';
        const snap = snapLabel(meta.snapAt);
        note.textContent = (meta.ownerTitle ? '主对话「' + meta.ownerTitle + '」' : '') +
            (meta.ownerTitle && snap ? ' · ' : '') + snap;
        head.append(title, note);

        const toolbar = document.createElement('div');
        toolbar.className = 'sidechat-toolbar';
        const sourceBox = document.createElement('div');
        sourceBox.className = 'sidechat-source-box';
        sourceBox.id = 'side-source-' + doc.sideChat;
        let shownSource:SideChatState['source'];
        const sourceButton = createButton({label: '来源摘录', size: 'sm'});
        const promoteButton = createButton({label: '转为独立会话', size: 'sm', tip: '保留本支线记录，以独立会话继续'});
        root.classList.toggle('sidechat-source-open',!!meta.sourceOpen);
        sourceButton.setAttribute('aria-expanded', String(!!meta.sourceOpen));
        sourceButton.addEventListener('click', () => {
            const open = root.classList.toggle('sidechat-source-open');
            meta.sourceOpen=open;
            sourceButton.setAttribute('aria-expanded', String(open));
            render();
        });
        promoteButton.addEventListener('click', () => {
            if (state().streaming || state().compacting) return;
            api()?.bridgeSideChatPromote?.(doc.sideChat);
            refresh();
        });
        const upgrade=createButton({label:'新建工作副本',size:'sm',tip:'保留旧问答，复制历史到可使用工具的侧聊，继承主会话文件权限'});
        upgrade.addEventListener('click',()=>{
            if (!api()?.bridgeSideUpgrade?.(doc.sideChat)) setHint('请先回到主会话并等待问答结束',4000);
        });
        const desktop=createButton({label:'收回桌面控制',size:'sm'});
        desktop.addEventListener('click',()=>option('desktop','false'));
        toolbar.append(sourceButton, promoteButton,upgrade,desktop);
        const controls = api()?.bridgeSideOptions?.(doc.sideChat);
        const local = controls ? localComposer() : null;
        const model = local?.button('model-chip');
        const plan = local?.button('plan');
        const permission = local?.button('permission');
        function option(key:string,value:string) {
            if (disposed || !canAsk(state())) return;
            api()?.bridgeSideOptions?.(doc.sideChat,key,value);
            refresh();
        }
        plan?.addEventListener('click',()=>option('plan',String(!state().plan)));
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
        const body = document.createElement('div');
        body.className = 'sidechat-body ai-messages';
        body.setAttribute('aria-label', '支线聊天记录');
        body.id = 'sidechat-body-' + doc.sideChat;
        sourceButton.setAttribute('aria-controls', body.id);
        // 标签页里的审批 / 提问接管区：支线要「工具完整」，写文件审批必须能在这里点
        const takeover = document.createElement('div');
        takeover.className = 'sidechat-takeover hidden';

        // 消息区的点击走面板的代理（审批 / 环境变量 / 用量徽标 / 会话域消息动作：
        // 复制、分支、重试、回退、新建支线、带回、投递——不会误改面板当前会话）。
        body.addEventListener('click', (e) => {
            const panel = api();
            if (!panel || typeof panel.bridgeSideChatClick !== 'function') return;
            const result = panel.bridgeSideChatClick(e, doc.sideChat);
            if (!result || !result.handled) return;
            scheduleRefresh();
        });

        // ---- 输入行 ----
        const composer = local?.root || document.createElement('div');
        if (!local) composer.className = 'sidechat-composer';
        const input = local?.input || createTextarea({className: 'sidechat-input', rows: 1, spellcheck: false}).control;
        input.setAttribute('aria-label', controls ? '侧聊消息' : '支线消息');
        input.value = api()?.bridgeSideChatDraft?.(doc.sideChat) || '';
        input.placeholder = '输入消息…';
        const sendBtn = local?.button('send') || createButton({label: '发送', appearance: 'plain', className: 'sidechat-send'});
        const stopBtn = local?.button('stop') || createButton({label: '停止', appearance: 'plain', className: 'sidechat-stop hidden'});
        const hint = local?.hint || document.createElement('span');
        if (!local) hint.className = 'sidechat-hint';
        hint.setAttribute('role', 'status');
        if (!local) composer.append(input, sendBtn, stopBtn, hint);

        // ---- 统计行（与面板底部统计行同口径）+ slash 子集弹层 ----
        const stats = document.createElement('div');
        stats.className = 'sidechat-stats hidden';
        const slashPop = document.createElement('div');
        slashPop.className = 'sidechat-slash hidden';

        const chips = local?.chips;
        const pick = local?.button('attach-btn');
        const queueList = local?.queue;
        const expand = local?.button('expand-btn');
        const mic = local?.button('voice-input');
        if (local && controls && model) {
            slashPop.className='ai-slash hidden';
        }
        root.append(head,toolbar,banner,sourceBox,body,takeover,composer,stats,slashPop);
        doc.pane = pane;
        doc.sideChatRoot = root;
        doc.sideChatBody = body;
        doc.sideChatView = {banner, bannerText, bannerBtn, input, sendBtn, stopBtn, hint, stats};

        // ---- 渲染与状态 ----
        let pollTimer = 0;
        let disposed = false;

        /** @returns {SideChatState} */
        function state() {
            const panel = api();
            if (!panel || typeof panel.bridgeSideChatState !== 'function') return {ok: false, reason: 'no_panel'};
            return panel.bridgeSideChatState(doc.sideChat) || {ok: false, reason: 'unknown'};
        }

        function canAsk(st: SideChatState): boolean {
            return st.ok && !st.stub && !st.blocked && (!!st.inPlace || (!!st.askOnly && !st.ownerGone));
        }
        let submitting = false;
        let dirty = false;
        let saveTimer = 0;
        function saveDraft() {
            window.clearTimeout(saveTimer);
            if (!dirty) return;
            dirty = false;
            api()?.bridgeSaveSideChatDraft?.(doc.sideChat, input.value);
        }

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
            input.disabled = !canAsk(st);
            input.placeholder = input.disabled ? '当前会话只读' :
                (st.work && st.streaming ? 'Enter 排队，Ctrl+Enter 插话，Ctrl+Shift+Enter 抢占' :
                    '输入消息…（' + (st.ctrlEnter ? 'Ctrl+Enter' : 'Enter') + ' 发送，/ 查看命令）');
            const busy = !!st.streaming || !!st.compacting;
            const queue = st.work && !!api()?.bridgeSideQueue && busy;
            sendBtn.disabled = !canAsk(st) || submitting || (busy && !queue);
            if (controls) {
                sendBtn.dataset.tip = queue ? '排队' : '发送';
                sendBtn.setAttribute('aria-label',sendBtn.dataset.tip);
                shared?.repaint();
            } else sendBtn.textContent = queue ? '排队' : '发送';
            sendBtn.title = queue ? 'Enter 排队 · Ctrl+Enter 插话 · Ctrl+Shift+Enter 抢占' : '';
            if (st.source !== shownSource) {
                shownSource = st.source;
                const roles:Record<string,string>={user:'用户',assistant:'助手',summary:'压缩摘要',tasks:'任务状态',plan:'计划',tool:'工具结果'};
                sourceBox.textContent = shownSource?.parts.map(p =>
                    (roles[p.role] || '资料') + '　' + p.content).join('\n\n') || '';
                sourceButton.setAttribute('aria-controls', shownSource ? sourceBox.id : body.id);
            }
            const n = st.sourceCount || 0;
            sourceButton.hidden = !n;
            sourceButton.textContent = (shownSource ? '来源摘录 · ' : '继承历史 · ') + n + (shownSource?.truncated ? '（节选）' : '');
            root.classList.toggle('sidechat-has-source', n > 0);
            promoteButton.hidden = !(st.askOnly || (st.work && !st.draft)) || !!st.ownerGone;
            upgrade.hidden=!st.askOnly || !st.inPlace || !api()?.bridgeSideUpgrade;
            upgrade.disabled=!!st.streaming || !!st.compacting;
            promoteButton.disabled = !!st.streaming || !!st.compacting;
            note.textContent = [st.askOnly ? '仅问答' : '', st.ownerTitle || meta.ownerTitle || '', shownSource ? snapLabel(shownSource.capturedAt) : snap].filter(Boolean).join(' · ');
            desktop.hidden=!st.work || !st.desktopEnabled;
            desktop.textContent=st.desktopActive?'控制中 · 立即收回':'收回桌面控制';
            toolbar.hidden = sourceButton.hidden && promoteButton.hidden && desktop.hidden && upgrade.hidden;
            if (permission && model && plan && pick) {
                pick.disabled = !canAsk(st);
                permission.disabled = !canAsk(st);
                model.disabled = plan.disabled = !canAsk(st) || busy || submitting || !!st.starting;
                permission.textContent=st.scopeLabel || '只读访问';
                permission.setAttribute('aria-label','权限：'+permission.textContent);
                plan.classList.toggle('active',!!st.plan);
                plan.setAttribute('aria-pressed',String(!!st.plan));
                if (st.title && st.title !== '新会话' && doc.name !== tabName(st.title)) {
                    title.textContent = doc.name = tabName(st.title);
                    deps.renderTabs?.();
                }
            }
            stopBtn.classList.toggle('hidden', !(st.streaming || (st.work && (st.starting || st.compacting || submitting))));
            if (st.work && st.queued) {
                hint.textContent = '队列 ' + st.queued;
            } else if (!st.ok || st.streaming) {
                hint.textContent = !st.ok ? '对话不可用' : '生成中…';
                hintUntil = 0;
            } else if (Date.now() >= hintUntil) {
                hint.textContent = lost ? '' : '';
            }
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

        // 统计行：与面板底部统计行同口径（轮 / 步 / 速度 / 累计 / 缓存 / 上下文占用）
        /** @param {number} [n] @returns {string} */
        function formatCompact(n?: number): string {
            n = Math.max(0, Math.round(Number(n) || 0));
            return n >= 10000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(n);
        }

        /** @param {SideChatState} st */
        function paintStats(st: SideChatState) {
            const panel = api();
            const s = panel && typeof panel.bridgeSideChatStats === 'function'
                ? panel.bridgeSideChatStats(doc.sideChat)
                : null;
            if (!st.ok || !s) {
                stats.classList.add('hidden');
                return;
            }
            const parts = [];
            const jobs=st.work && panel?.bridgeSideChatChips?.(doc.sideChat);
            if (jobs) {
                if(jobs.agents) parts.push('子代理 '+jobs.agents);
                if(jobs.terms) parts.push('后台任务 '+jobs.terms);
                if(jobs.timers) parts.push('计时器 '+jobs.timers);
            }
            if (s.rounds || s.steps) parts.push(s.rounds + ' 轮 ' + s.steps + ' 步');
            // stats 字段可缺省：|| 0 与原 undefined 比较在真值上等价
            if ((s.speed || 0) > 0) parts.push((s.speed || 0) + ' tok/s');
            if ((s.total || 0) > 0) parts.push(formatCompact(s.total || 0) + ' tok');
            if ((s.cacheRate || 0) > 0) parts.push('缓存 ' + (s.cacheRate || 0) + '%');
            if ((s.windowSize || 0) > 0) parts.push('上下文 ' + (s.ctxPct || 0) + '%');
            stats.textContent = parts.join(' · ');
            stats.classList.toggle('hidden', !parts.length);
        }

        function render() {
            const panel = api();
            if (disposed || !panel || typeof panel.bridgeRenderSideChat !== 'function') {
                body.textContent = '支线对话视图不可用：AI 面板尚未就绪。';
                body.classList.add('empty');
                return;
            }
            const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 60;
            const prevTop = body.scrollTop;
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
            body.scrollTop = nearBottom ? body.scrollHeight : prevTop;
        }

        function refresh() {
            if (disposed) return;
            ensureRegistered();
            const st = state();
            paintState(st);
            if (!st.askOnly) paintStats(st);
            else stats.classList.add('hidden');
            render();
            const panelMod = api();
            if (panelMod && typeof panelMod.bridgeSideChatTakeover === 'function') {
                panelMod.bridgeSideChatTakeover(takeover, doc.sideChat);
            }
            // 流式正文由共享回合渲染器增量更新。这里只兜底检测停止、压缩结束及队列变化。
            if (st.ok && (st.streaming || st.compacting)) startPolling();
            else stopPolling();
        }

        function startPolling() {
            if (pollTimer || disposed) return;
            pollTimer = setInterval(() => {
                if (disposed) return stopPolling();
                const st = state();
                if (!st.ok || (!st.streaming && !st.compacting)) {
                    stopPolling();
                    refresh();
                    return;
                }
                paintState(st);
                if (st.work) paintStats(st);
            }, POLL_MS);
        }

        function stopPolling() {
            if (!pollTimer) return;
            clearInterval(pollTimer);
            pollTimer = 0;
        }

        function autoGrow() {
            if (shared) return shared.resize();
            input.style.height = 'auto';
            input.style.height = Math.min(input.scrollHeight, 160) + 'px';
        }

        function scheduleRefresh() {
            if (disposed) return;
            setTimeout(() => refresh(), 0);
        }

        async function submit(intent: string | Event = 'queue', outgoing?:string) {
            const st = state();
            const busy = st.streaming || st.compacting;
            if (!canAsk(st) || submitting || (busy && (!st.work || !api()?.bridgeSideQueue))) return;
            const before = input.value;
            const text = (outgoing ?? before).trim();
            if (controls && /^\/side(?:\s|$)/i.test(text)) { setHint('请在主会话中新建侧聊',2000); return; }
            const items = shared ? shared.snapshot() : [];
            if (!items) { setHint('正在准备附件',2000);return; }
            if (!text && !items.length) return;
            const panel = api();
            if (!panel?.bridgeSideChatSend) return;
            const opts = items.length ? {items} : undefined;
            submitting = true;
            sendBtn.disabled = true;
            if (st.work) paintState(st);
            let undo:(()=>void)|undefined;
            try {
                undo=shared?.consume(items);
                const result = busy
                    ? panel.bridgeSideQueue?.(doc.sideChat,text,items,typeof intent === 'string' ? intent : 'queue')
                    : await panel.bridgeSideChatSend(doc.sideChat, text, opts);
                if (!result?.ok) {
                    setHint(result && 'reason' in result && result.reason === 'busy' ? '上一轮还没结束，草稿已保留' : '发送失败，草稿已保留', 4000);
                    return;
                }
                undo=undefined;
                if (!shared && !disposed && input.value === before) {
                    input.value = ''; autoGrow(); dirty = true; saveDraft();
                } else if (!shared && disposed && panel.bridgeSideChatDraft?.(doc.sideChat) === before) {
                    panel.bridgeSaveSideChatDraft?.(doc.sideChat, '');
                }
                setHint('');
                return true;
            } catch {
                setHint('发送失败，草稿已保留', 4000);
            } finally {
                submitting = false;
                undo?.();
                refresh();
            }
        }

        // ---- slash 子集（会话域命令）：模型 / 技能 / 计划等面板外壳命令不进支线 ----
        const TAB_SLASH = [
            {name: '/compact', desc: '压缩这个支线的上下文'},
            {name: '/clear', desc: '清空会话全部消息'},
            {name: '/context', desc: '查看上下文占用'},
            {name: '/help', desc: '查看可用命令'},
        ];
        let slashIndex = 0;

        function hideSlashPop() {
            slashPop.classList.add('hidden');
            slashPop.innerHTML = '';
        }

        function slashPopOpen() {
            return !slashPop.classList.contains('hidden');
        }

        /** @param {ReadonlyArray<{name: string, desc: string}>} items */
        function paintSlashPop(items: ReadonlyArray<{ name: string; desc: string; }>) {
            slashPop.innerHTML = '';
            items.forEach((cmd, index) => {
                const item = document.createElement('button');
                item.type = 'button';
                item.className = 'sidechat-slash-item' + (index === slashIndex ? ' selected' : '');
                item.dataset.cmd = cmd.name;
                const name = document.createElement('span');
                name.textContent = cmd.name;
                const desc = document.createElement('span');
                desc.className = 'sidechat-slash-desc';
                desc.textContent = cmd.desc;
                item.append(name, desc);
                item.addEventListener('click', () => void runSlash(cmd.name));
                slashPop.appendChild(item);
            });
            slashPop.classList.remove('hidden');
        }

        function updateSlashPop() {
            const value = String(input.value || '');
            if (!value.startsWith('/') || value.includes(' ') || value.includes('\n')) {
                hideSlashPop();
                return;
            }
            const query = value.slice(1).toLowerCase();
            const ask = !!state().askOnly;
            const items = TAB_SLASH.filter(cmd => (!ask || cmd.name === '/context' || cmd.name === '/help') && cmd.name.slice(1).startsWith(query));
            if (!items.length) {
                hideSlashPop();
                return;
            }
            slashIndex = Math.max(0, Math.min(slashIndex, items.length - 1));
            paintSlashPop(items);
        }

        /** @param {string} name @returns {Promise<void>} */
        async function runSlash(name: string): Promise<void> {
            if (!canAsk(state())) return;
            hideSlashPop();
            input.value = ''; dirty = true; saveDraft();
            autoGrow();
            const panel = api();
            if (!panel || typeof panel.bridgeSideChatSlash !== 'function') return;
            const result = await panel.bridgeSideChatSlash(doc.sideChat, name);
            if (result && result.message) setHint(result.message, 6000);
            scheduleRefresh();
        }

        input.addEventListener('input', () => {
            dirty = true; window.clearTimeout(saveTimer); saveTimer = window.setTimeout(saveDraft, 200);
            if (!controls) { autoGrow(); updateSlashPop(); }
        });
        input.addEventListener('blur', () => {
            saveDraft();
            // 点弹层项时先失焦：延迟关，让 click 先拿到 dataset
            setTimeout(() => {
                if (document.activeElement !== input && !slashPop.contains(document.activeElement)) hideSlashPop();
            }, 120);
        });

        if (!controls) input.addEventListener('keydown', (e) => {
            if (e.isComposing || e.keyCode === 229) return;
            if (e.key === 'Escape' && slashPopOpen()) {
                e.preventDefault();
                hideSlashPop();
                return;
            }
            if (slashPopOpen() && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) {
                e.preventDefault();
                const items = [...slashPop.querySelectorAll('.sidechat-slash-item')];
                if (!items.length) return;
                slashIndex = (slashIndex + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length;
                items.forEach((node, index) => node.classList.toggle('selected', index === slashIndex));
                return;
            }
            if (e.key === 'Enter' && !e.altKey) {
                const st = state();
                const ctrl = e.ctrlKey || e.metaKey;
                const busy = st.work && (st.streaming || st.compacting);
                if (busy ? (!ctrl && e.shiftKey) : (st.ctrlEnter ? !ctrl : e.shiftKey)) return;
                e.preventDefault();
                if (e.repeat) return;
                if (slashPopOpen()) {
                    const picked = ( (slashPop.querySelectorAll('.sidechat-slash-item')) as (NodeListOf<HTMLButtonElement>))[slashIndex];
                    if (picked && picked.dataset.cmd) {
                        void runSlash(picked.dataset.cmd);
                        return;
                    }
                }
                void submit(busy && ctrl ? (e.shiftKey ? 'preempt' : 'steer') : 'queue');
            }
        });
        const stopTurn = () => {
            api()?.bridgeSideChatStop?.(doc.sideChat);
            refresh();
        };
        const shared = controls ? api()?.bridgeSideInput?.(doc.sideChat,{
            input,send:sendBtn,stop:stopBtn,submit,stopTurn,pick,chips,expand,mic,queueList,slashPop,
            refreshStats:()=>{if(!disposed) paintStats(state());},scrollToBottom:()=>{body.scrollTop=body.scrollHeight;},
            save:()=>{ dirty=true; saveDraft(); },
            command:async (name:string)=>{
                if (!canAsk(state()) || disposed) return '';
                const res = await api()?.bridgeSideChatSlash?.(doc.sideChat,name);
                if (res?.message) setHint(res.message,5000);
                scheduleRefresh();
                return res?.message || '';
            },
            suggestion:composer.querySelector('.ai-suggestion'),model,permission,option,
        }) : null;
        if (!shared) {
            sendBtn.addEventListener('click', () => submit());
            stopBtn.addEventListener('click', stopTurn);
        }

        // ---- 宿主登记（viewHosts 真表）：增量更新与数据改动通知按此路由 ----
        
        const hostObj: SideChatHostLike = {root, body, refresh: () => refresh()};
        function ensureRegistered() {
            const panel = api();
            if (panel && typeof panel.bridgeSideChatHostRegister === 'function') {
                panel.bridgeSideChatHostRegister(doc.sideChat, hostObj);
            }
        }

        // 面板切换会话：立即重新判定在位 / 失联
        
        let offSwitch: (() => void) | null = null;
        const panel = api();
        if (panel && typeof panel.bridgeOnSessionSwitch === 'function') {
            offSwitch = panel.bridgeOnSessionSwitch(() => refresh());
        }

        if (state().stub && panel?.bridgeLoadSide) {
            Promise.resolve(panel.bridgeLoadSide(doc.sideChat)).then(() => {
                if (disposed) return;
                refresh();
                if (meta.scroll != null) body.scrollTop = meta.scroll;
            }).catch(() => { if (!disposed) setHint('侧聊历史加载失败，请重新打开',4000); });
        }
        refresh();
        if (meta.scroll != null) body.scrollTop = meta.scroll;
        if (input.value) autoGrow();
        if(meta.cursor) input.setSelectionRange(meta.cursor[0],meta.cursor[1]);
        if (meta.initialQuestion && input.value === meta.initialQuestion) {
            delete meta.initialQuestion;
            if (shared) shared.send(); else void submit();
        }

        doc.tabUnmount = () => {
            meta.edit=api()?.bridgeSuspendEdit?.(body);
            meta.cursor=[input.selectionStart,input.selectionEnd];
            meta.scroll=body.scrollTop;
            saveDraft();
            disposed = true;
            shared?.dispose();
            stopPolling();
            const panelNow = api();
            if (panelNow && typeof panelNow.bridgeSideChatHostUnregister === 'function') {
                panelNow.bridgeSideChatHostUnregister(doc.sideChat, hostObj);
            }
            if (offSwitch) offSwitch();
            offSwitch = null;
            doc.tabUnmount = null;
            doc.sideChatView = null;
        };
    }

    return {openSideChatTab, createSideChatView};
}
