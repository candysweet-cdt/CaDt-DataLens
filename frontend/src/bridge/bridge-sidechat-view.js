// @ts-check
// bridge-sidechat-view.js：支线对话在内容区的标签页（对齐子代理详情 / 后台终端的先例）。
// 本模块负责「建标签页 + 外壳 + 输入行 + 胶囊 + 三态」；正文渲染归 AI 面板
// （ai-panel 的 bridgeRenderSideChat，复用面板渲染函数，面板单例 UI 在外渲染时跳过）。
//
// 与子代理详情的差别：这里承载的是一条**完整会话**（持久化、可收发、有全部工具），
// 所以标签页上限取得更小；形态仍是虚拟文档（doc.sideChat = sessionId）。
//
// 不变量（见 docs/finished-plans/side-chat-tab.md §3）：支线只与它的母会话同时在场。
// 面板切走母会话时标签页进入「失联」——不销毁、消息只读、给一个回位按钮；正在跑的
// 流式允许跑完。
import {createTextarea} from '../core/form-controls.js';
import {iconSvg} from '../core/icons.js';
import {createVirtualTabDoc} from '../core/virtual-tab-doc.js';

/**
 * 支线对话 doc 子集（sideChat 族；sideChat 在本分派路径必然存在）。
 * @typedef {Object} SideChatDocLike
 * @property {string} sideChat 会话 id
 * @property {string} [name]
 * @property {{ownerTitle?: string, snapAt?: number}} [sideChatMeta]
 * @property {HTMLElement} [pane]
 * @property {HTMLElement} [sideChatRoot]
 * @property {HTMLElement} [sideChatBody]
 * @property {SideChatViewHandles | null} [sideChatView]
 * @property {(() => void) | null} [tabUnmount]
 */
/**
 * 面板外的支线视图句柄（增量更新路径用；面板单例 UI 在外渲染时跳过这些节点）。
 * @typedef {Object} SideChatViewHandles
 * @property {HTMLElement} banner
 * @property {HTMLElement} bannerText
 * @property {HTMLButtonElement} bannerBtn
 * @property {Map<string, {btn: HTMLButtonElement, badge: HTMLElement}>} chips
 * @property {HTMLTextAreaElement} input
 * @property {HTMLButtonElement} sendBtn
 * @property {HTMLButtonElement} stopBtn
 * @property {HTMLElement} hint
 * @property {HTMLElement} stats
 */
/**
 * 支线宿主（viewHosts 真表登记的形状，面板增量更新按此路由）。
 * @typedef {{root: HTMLElement, body: HTMLElement, refresh: () => void}} SideChatHostLike
 */
/**
 * 支线状态（aiPanel.bridgeSideChatState 的返回）。
 * @typedef {Object} SideChatState
 * @property {boolean} ok
 * @property {boolean} [inPlace] 母会话是否在前台
 * @property {boolean} [streaming]
 * @property {boolean} [compacting]
 * @property {boolean} [ownerGone] 母会话已删除
 * @property {string} [title]
 * @property {string} [ownerTitle]
 * @property {string} [reason] ok=false 时的原因码
 */
/**
 * 支线统计（aiPanel.bridgeSideChatStats 的返回，与面板底部统计行同口径）。
 * @typedef {Object} SideChatStats
 * @property {number} [rounds]
 * @property {number} [steps]
 * @property {number} [speed]
 * @property {number} [total]
 * @property {number} [cacheRate]
 * @property {number} [windowSize]
 * @property {number} [ctxPct]
 */
/**
 * AI 面板桥方法子集（bridge 域不 import ai 域）。
 * @typedef {Object} SideChatAIPanelLike
 * @property {(kind: string) => void} [bridgeSideChatChip]
 * @property {(e: MouseEvent, sessionId: string) => {handled?: boolean, edit?: {index: number, text?: string, hasMedia?: boolean}} | null} [bridgeSideChatClick]
 * @property {(sessionId: string) => SideChatState | null} [bridgeSideChatState]
 * @property {(sessionId: string) => Record<string, number> | null} [bridgeSideChatChips]
 * @property {(sessionId: string) => SideChatStats | null} [bridgeSideChatStats]
 * @property {(body: HTMLElement, sessionId: string) => boolean} [bridgeRenderSideChat]
 * @property {(takeover: HTMLElement, sessionId: string) => void} [bridgeSideChatTakeover]
 * @property {(sessionId: string, text: string, opts?: {editIndex?: number} | undefined) => Promise<{ok?: boolean, reason?: string} | null>} [bridgeSideChatSend]
 * @property {(sessionId: string, name: string) => Promise<{message?: string} | null>} [bridgeSideChatSlash]
 * @property {(sessionId: string) => void} [bridgeSideChatStop]
 * @property {(sessionId: string) => void} [bridgeSideChatPromote]
 * @property {(sessionId: string) => void} [bridgeSideChatReturnToOwner]
 * @property {(sessionId: string, host: SideChatHostLike) => void} [bridgeSideChatHostRegister]
 * @property {(sessionId: string, host: SideChatHostLike) => void} [bridgeSideChatHostUnregister]
 * @property {(fn: () => void) => () => void} [bridgeOnSessionSwitch]
 */
/** @typedef {{sessionId?: string, title?: string, ownerTitle?: string, snapAt?: number}} SideChatTabSpecInput */
/**
 * createBridgeSideChat 依赖（main.js 组合根传 getter）。
 * @typedef {Object} BridgeSideChatDeps
 * @property {SideChatDocLike[]} docs 内容区 doc 表
 * @property {(doc: SideChatDocLike) => void} activateDoc
 * @property {(doc: SideChatDocLike) => void} addDocToFocusedGroup
 * @property {(doc: SideChatDocLike, focus: boolean) => void} closeDocNow
 * @property {{editor: HTMLElement}} els
 * @property {SideChatAIPanelLike} [aiPanel] AI 面板桥（未就绪时视图降级）
 */

/** @param {BridgeSideChatDeps} deps */
export function createBridgeSideChat(deps) {
    // 支线比子代理视图重（完整会话、可能正在跑流式），上限取 3 而不是 8
    const MAX_TABS = 3;
    const POLL_MS = 400;

    /** @returns {SideChatAIPanelLike | null} */
    function api() {
        return deps.aiPanel || null;
    }

    /** @param {string | null | undefined} [title] @returns {string} */
    function tabName(title) {
        const line = String(title || '支线对话').replace(/\s+/g, ' ').trim() || '支线对话';
        return line.length > 20 ? line.slice(0, 20) + '…' : line;
    }

    /** @param {unknown} at @returns {string} */
    function snapLabel(at) {
        const ms = Number(at) || 0;
        if (!ms) return '';
        const d = new Date(ms);
        if (!Number.isFinite(d.getTime())) return '';
        /** @param {number} n */
        const pad = (n) => (n < 10 ? '0' : '') + n;
        return '自 ' + (d.getMonth() + 1) + '月' + d.getDate() + '日 ' +
            pad(d.getHours()) + ':' + pad(d.getMinutes()) + ' 的快照';
    }

    /** @param {SideChatTabSpecInput | null} spec @returns {SideChatDocLike | null} */
    function openSideChatTab(spec) {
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
        const doc = /** @type {SideChatDocLike} */ (createVirtualTabDoc({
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
        }));
        deps.docs.push(doc);
        deps.addDocToFocusedGroup(doc);
        deps.activateDoc(doc);
        return doc;
    }

    /** @param {SideChatDocLike} doc */
    function createSideChatView(doc) {
        const pane = document.createElement('div');
        pane.className = 'jsoneditor-pane active sidechat-pane';
        deps.els.editor.appendChild(pane);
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

        // ---- 胶囊条（三枚：智能体团队 / 后台终端 / 计时器；点开回到面板的对应弹层） ----
        const capsules = document.createElement('div');
        capsules.className = 'sidechat-capsules';
        const chipDefs = [
            {kind: 'agents', icon: 'agents', label: '智能体团队'},
            {kind: 'terms', icon: 'terminal', label: '后台终端'},
            {kind: 'timers', icon: 'clock', label: '计时器'},
        ];
        /** @type {Map<string, {btn: HTMLButtonElement, badge: HTMLElement}>} */
        const chips = new Map();
        for (const def of chipDefs) {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'sidechat-chip';
            btn.innerHTML = iconSvg(def.icon, 12);
            const badge = document.createElement('span');
            badge.className = 'sidechat-chip-badge';
            btn.appendChild(badge);
            btn.addEventListener('click', () => {
                const panel = api();
                if (panel && typeof panel.bridgeSideChatChip === 'function') panel.bridgeSideChatChip(def.kind);
            });
            capsules.appendChild(btn);
            chips.set(def.kind, {btn, badge});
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
        const body = document.createElement('div');
        body.className = 'sidechat-body ai-messages';
        // 标签页里的审批 / 提问接管区：支线要「工具完整」，写文件审批必须能在这里点
        const takeover = document.createElement('div');
        takeover.className = 'sidechat-takeover hidden';

        // 消息区的点击走面板的代理（审批 / 环境变量 / 用量徽标 / 会话域消息动作：
        // 复制、分支、重试、回退、新建支线、带回、投递——不会误改面板当前会话）。
        // 「编辑」由代理返回预填文本，截断在发送时进行（与面板 pendingEdit 同语义）。
        /** @type {{index: number} | null} */
        let editPending = null; // {index}：标签页自己的编辑重发状态，成功发送后清空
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
        input.placeholder = '在支线里继续问…（Enter 发送，Shift+Enter 换行，/ 唤起命令）';
        const sendBtn = document.createElement('button');
        sendBtn.type = 'button';
        sendBtn.className = 'sidechat-send';
        sendBtn.textContent = '发送';
        const stopBtn = document.createElement('button');
        stopBtn.type = 'button';
        stopBtn.className = 'sidechat-stop hidden';
        stopBtn.textContent = '停止';
        const hint = document.createElement('span');
        hint.className = 'sidechat-hint';
        composer.append(input, sendBtn, stopBtn, hint);

        // ---- 统计行（与面板底部统计行同口径）+ slash 子集弹层 ----
        const stats = document.createElement('div');
        stats.className = 'sidechat-stats hidden';
        const slashPop = document.createElement('div');
        slashPop.className = 'sidechat-slash hidden';

        root.append(head, capsules, banner, body, takeover, composer, stats, slashPop);
        doc.pane = pane;
        doc.sideChatRoot = root;
        doc.sideChatBody = body;
        doc.sideChatView = {banner, bannerText, bannerBtn, chips, input, sendBtn, stopBtn, hint, stats};

        // ---- 渲染与状态 ----
        let pollTimer = 0;
        let disposed = false;

        /** @returns {SideChatState} */
        function state() {
            const panel = api();
            if (!panel || typeof panel.bridgeSideChatState !== 'function') return {ok: false, reason: 'no_panel'};
            return panel.bridgeSideChatState(doc.sideChat) || {ok: false, reason: 'unknown'};
        }

        /** @param {SideChatState} st */
        function paintChips(st) {
            const panel = api();
            const counts = panel && typeof panel.bridgeSideChatChips === 'function'
                ? panel.bridgeSideChatChips(doc.sideChat)
                : null;
            if (!counts) return;
            for (const [kind, node] of chips) {
                const n = Number(counts[kind]) || 0;
                node.badge.textContent = n > 0 ? String(n) : '';
                node.btn.classList.toggle('active', n > 0);
                node.btn.disabled = false;
            }
        }

        // hint 粘滞：slash 返回消息与编辑提示不能被下一次 paintState 立刻冲掉。
        // busy（不可用 / 流式）总是覆盖；粘滞期内保留，过期后清空。
        let hintUntil = 0;
        /** @param {string} text @param {number} [stickyMs] */
        function setHint(text, stickyMs) {
            hint.textContent = text || '';
            hintUntil = stickyMs ? Date.now() + stickyMs : 0;
        }

        /** @param {SideChatState} st */
        function paintState(st) {
            const lost = st.ok && !st.inPlace;
            banner.classList.toggle('hidden', !lost);
            input.disabled = !st.ok || lost;
            sendBtn.disabled = !st.ok || lost || !!st.streaming;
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
                    bannerText.textContent = '主对话已不在前台（当前查看「' + (st.title || '') + '」之外）';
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
        function formatCompact(n) {
            n = Math.max(0, Math.round(Number(n) || 0));
            return n >= 10000 ? (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k' : String(n);
        }

        /** @param {SideChatState} st */
        function paintStats(st) {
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
            paintChips(st);
            paintStats(st);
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
            if (!st.ok || !st.inPlace) return;
            const text = String(input.value || '').trim();
            if (!text) return;
            const panel = api();
            if (!panel || typeof panel.bridgeSideChatSend !== 'function') return;
            const opts = editPending ? {editIndex: editPending.index} : undefined;
            input.value = '';
            autoGrow();
            sendBtn.disabled = true;
            const result = await panel.bridgeSideChatSend(doc.sideChat, text, opts);
            if (!result || !result.ok) {
                input.value = text;
                autoGrow();
                sendBtn.disabled = false;
                setHint(result && result.reason === 'busy' ? '上一轮还没结束' : '发送失败', 4000);
                return;
            }
            editPending = null;
            setHint('');
            refresh();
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
        function paintSlashPop(items) {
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
            const items = TAB_SLASH.filter((cmd) => cmd.name.slice(1).startsWith(query));
            if (!items.length) {
                hideSlashPop();
                return;
            }
            slashIndex = Math.max(0, Math.min(slashIndex, items.length - 1));
            paintSlashPop(items);
        }

        /** @param {string} name @returns {Promise<void>} */
        async function runSlash(name) {
            hideSlashPop();
            input.value = '';
            autoGrow();
            const panel = api();
            if (!panel || typeof panel.bridgeSideChatSlash !== 'function') return;
            const result = await panel.bridgeSideChatSlash(doc.sideChat, name);
            if (result && result.message) setHint(result.message, 6000);
            scheduleRefresh();
        }

        input.addEventListener('input', () => {
            autoGrow();
            updateSlashPop();
        });
        input.addEventListener('blur', () => {
            // 点弹层项时先失焦：延迟关，让 click 先拿到 dataset
            setTimeout(() => {
                if (document.activeElement !== input && !slashPop.contains(document.activeElement)) hideSlashPop();
            }, 120);
        });

        input.addEventListener('keydown', (e) => {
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
                    const picked = (/** @type {NodeListOf<HTMLButtonElement>} */ (slashPop.querySelectorAll('.sidechat-slash-item')))[slashIndex];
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
        /** @type {SideChatHostLike} */
        const hostObj = {root, body, refresh: () => refresh()};
        function ensureRegistered() {
            const panel = api();
            if (panel && typeof panel.bridgeSideChatHostRegister === 'function') {
                panel.bridgeSideChatHostRegister(doc.sideChat, hostObj);
            }
        }

        // 面板切换会话：立即重新判定在位 / 失联
        /** @type {(() => void) | null} */
        let offSwitch = null;
        const panel = api();
        if (panel && typeof panel.bridgeOnSessionSwitch === 'function') {
            offSwitch = panel.bridgeOnSessionSwitch(() => refresh());
        }

        refresh();

        doc.tabUnmount = () => {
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
