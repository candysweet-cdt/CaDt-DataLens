// 支线内容区：新追问是可独立留存的无工具对话；旧支线沿用原权限与失联保护。
// 视图只拥有临时输入状态；数据、审批、流生命周期仍由会话宿主管理。
import {createButton, createTextarea} from '../../core/ui/public.ts';
import {createVirtualTabDoc} from './virtual-tab-doc.ts';

// 支线对话 doc 子集（sideChat 族；sideChat 在本分派路径必然存在）。
type SideChatDocLike = {
    sideChat: string;
    name?: string;
    sideChatMeta?: { ownerTitle?: string; snapAt?: number; };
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
    ownerGone?: boolean;
    askOnly?: boolean;
    sourceCount?: number;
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
    bridgeSideChatChip?: (kind: string) => void;
    bridgeSideChatClick?: (e: MouseEvent, sessionId: string) => { handled?: boolean; edit?: { index: number; text?: string; hasMedia?: boolean; }; } | null;
    bridgeSideChatDraft?: (id: string) => string;
    bridgeSaveSideChatDraft?: (id: string, text: string) => void;
    bridgeSideChatState?: (sessionId: string) => SideChatState | null;
    bridgeSideChatChips?: (sessionId: string) => Record<string, number> | null;
    bridgeSideChatStats?: (sessionId: string) => SideChatStats | null;
    bridgeRenderSideChat?: (body: HTMLElement, sessionId: string) => boolean;
    bridgeSideChatTakeover?: (takeover: HTMLElement, sessionId: string) => void;
    bridgeSideChatSend?: (sessionId: string, text: string, opts?: { editIndex?: number; } | undefined) => Promise<{ ok?: boolean; reason?: string; } | null>;
    bridgeSideChatSlash?: (sessionId: string, name: string) => Promise<{ message?: string; } | null>;
    bridgeSideChatStop?: (sessionId: string) => void;
    bridgeSideChatPromote?: (sessionId: string) => void;
    bridgeSideChatReturnToOwner?: (sessionId: string) => void;
    bridgeSideChatHostRegister?: (sessionId: string, host: SideChatHostLike) => void;
    bridgeSideChatHostUnregister?: (sessionId: string, host: SideChatHostLike) => void;
    bridgeOnSessionSwitch?: (fn: () => void) => () => void;
};
type SideChatTabSpecInput = { sessionId?: string; title?: string; ownerTitle?: string; snapAt?: number; };
// createBridgeSideChat 依赖（main.js 组合根传 getter）。
type BridgeSideChatDeps = {
    docs: SideChatDocLike[];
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
        const existing = deps.docs.find((d) => d.sideChat === sessionId);
        if (existing) {
            deps.activateDoc(existing);
            return existing;
        }
        const opened = deps.docs.filter((d) => d.sideChat);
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
                    ownerTitle: String((spec && spec.ownerTitle) || ''),
                    snapAt: Number((spec && spec.snapAt) || 0),
                },
            },
        })) as (SideChatDocLike);
        deps.docs.push(doc);
        deps.addDocToFocusedGroup(doc);
        deps.activateDoc(doc);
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
        const sourceButton = createButton({label: '来源摘录', size: 'sm'});
        const promoteButton = createButton({label: '转为独立会话', size: 'sm', tip: '保留本支线记录，以独立会话继续'});
        sourceButton.setAttribute('aria-expanded', 'false');
        sourceButton.addEventListener('click', () => {
            const open = root.classList.toggle('sidechat-source-open');
            sourceButton.setAttribute('aria-expanded', String(open));
        });
        promoteButton.addEventListener('click', () => {
            if (state().streaming || state().compacting) return;
            api()?.bridgeSideChatPromote?.(doc.sideChat);
            refresh();
        });
        toolbar.append(sourceButton, promoteButton);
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
        // 「编辑」由代理返回预填文本，截断在发送时进行（与面板 pendingEdit 同语义）。
        
        let editPending: { index: number; } | null = null; // {index}：标签页自己的编辑重发状态，成功发送后清空
        body.addEventListener('click', (e) => {
            const panel = api();
            if (!panel || typeof panel.bridgeSideChatClick !== 'function') return;
            const result = panel.bridgeSideChatClick(e, doc.sideChat);
            if (!result || !result.handled) return;
            if (result.edit) {
                editPending = {index: result.edit.index};
                input.value = String(result.edit.text || '');
                autoGrow();
                input.focus();
                hint.textContent = result.edit.hasMedia
                    ? '编辑中：原消息的图片 / 视频将随发送一并带上'
                    : '编辑中：发送将从这条消息重新开始';
            }
            scheduleRefresh();
        });

        // ---- 输入行 ----
        const composer = document.createElement('div');
        composer.className = 'sidechat-composer';
        const input = createTextarea({className: 'sidechat-input', rows: 1, spellcheck: false}).control;
        input.setAttribute('aria-label', '支线消息');
        input.value = api()?.bridgeSideChatDraft?.(doc.sideChat) || '';
        input.placeholder = '在支线里继续问…（Enter 发送，Shift+Enter 换行，/ 唤起命令）';
        const sendBtn = createButton({label: '发送', appearance: 'plain', className: 'sidechat-send'});
        const stopBtn = createButton({label: '停止', appearance: 'plain', className: 'sidechat-stop hidden'});
        const hint = document.createElement('span');
        hint.className = 'sidechat-hint';
        hint.setAttribute('role', 'status');
        composer.append(input, sendBtn, stopBtn, hint);

        // ---- 统计行（与面板底部统计行同口径）+ slash 子集弹层 ----
        const stats = document.createElement('div');
        stats.className = 'sidechat-stats hidden';
        const slashPop = document.createElement('div');
        slashPop.className = 'sidechat-slash hidden';

        root.append(head, toolbar, banner, body, takeover, composer, stats, slashPop);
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
            return st.ok && (!!st.inPlace || (!!st.askOnly && !st.ownerGone));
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
            sendBtn.disabled = !canAsk(st) || submitting || !!st.streaming || !!st.compacting;
            const n = st.sourceCount || 0;
            sourceButton.hidden = !n;
            sourceButton.textContent = '来源摘录 · ' + n;
            root.classList.toggle('sidechat-has-source', n > 0);
            promoteButton.hidden = !st.askOnly || !!st.ownerGone;
            promoteButton.disabled = !!st.streaming || !!st.compacting;
            note.textContent = [st.askOnly ? '仅问答' : '', st.ownerTitle || meta.ownerTitle || '', snap].filter(Boolean).join(' · ');
            toolbar.hidden = sourceButton.hidden && promoteButton.hidden;
            stopBtn.classList.toggle('hidden', !st.streaming);
            if (!st.ok || st.streaming) {
                hint.textContent = !st.ok ? '对话不可用' : '生成中…';
                hintUntil = 0;
            } else if (!editPending && Date.now() >= hintUntil) {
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
            // 流式与压缩都靠轮询推进：增量渲染路径指向面板，标签页这边整段重绘最省事；
            // 压缩收尾由面板侧 notifySideChatHosts 补一次主动刷新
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
                render();
            }, POLL_MS);
        }

        function stopPolling() {
            if (!pollTimer) return;
            clearInterval(pollTimer);
            pollTimer = 0;
        }

        function autoGrow() {
            input.style.height = 'auto';
            input.style.height = Math.min(input.scrollHeight, 160) + 'px';
        }

        function scheduleRefresh() {
            if (disposed) return;
            setTimeout(() => refresh(), 0);
        }

        async function submit() {
            const st = state();
            if (!canAsk(st) || submitting || st.streaming || st.compacting) return;
            const before = input.value;
            const text = before.trim();
            if (!text) return;
            const panel = api();
            if (!panel?.bridgeSideChatSend) return;
            const opts = editPending ? {editIndex: editPending.index} : undefined;
            submitting = true;
            sendBtn.disabled = true;
            // 本地接受成功才清理原稿；若请求期间已输入下一条，不覆盖新文。
            try {
                const result = await panel.bridgeSideChatSend(doc.sideChat, text, opts);
                if (!result?.ok) {
                    setHint(result?.reason === 'busy' ? '上一轮还没结束，草稿已保留' : '发送失败，草稿已保留', 4000);
                    return;
                }
                if (!disposed && input.value === before) {
                    input.value = ''; autoGrow(); dirty = true; saveDraft();
                } else if (disposed && panel.bridgeSideChatDraft?.(doc.sideChat) === before) {
                    panel.bridgeSaveSideChatDraft?.(doc.sideChat, '');
                }
                editPending = null;
                setHint('');
            } catch {
                setHint('发送失败，草稿已保留', 4000);
            } finally {
                submitting = false;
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
            autoGrow();
            updateSlashPop();
        });
        input.addEventListener('blur', () => {
            saveDraft();
            // 点弹层项时先失焦：延迟关，让 click 先拿到 dataset
            setTimeout(() => {
                if (document.activeElement !== input && !slashPop.contains(document.activeElement)) hideSlashPop();
            }, 120);
        });

        input.addEventListener('keydown', (e) => {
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
            if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                if (slashPopOpen()) {
                    const picked = ( (slashPop.querySelectorAll('.sidechat-slash-item')) as (NodeListOf<HTMLButtonElement>))[slashIndex];
                    if (picked && picked.dataset.cmd) {
                        void runSlash(picked.dataset.cmd);
                        return;
                    }
                }
                submit();
            }
        });
        sendBtn.addEventListener('click', () => submit());
        stopBtn.addEventListener('click', () => {
            const panel = api();
            if (panel && typeof panel.bridgeSideChatStop === 'function') panel.bridgeSideChatStop(doc.sideChat);
            refresh();
        });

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

        refresh();
        if (input.value) autoGrow();

        doc.tabUnmount = () => {
            saveDraft();
            disposed = true;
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
