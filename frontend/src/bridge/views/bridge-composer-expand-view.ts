// bridge-composer-expand-view.ts：输入区「展开编辑」标签页（内容区）。
//
// 形态：标题条 + 失联横幅 + 大文本编辑区 + 底部附件条。真源在 AI 面板 composer
// （textarea 值 + attachments 数组），本视图只是第二个编辑面：
//   · 敲字实时回写 composer（按 sessionId 守卫，切会话后回写被桥拒绝）
//   · 附件条与输入区共用 renderAttachmentChips 的渲染口径（经桥取附件数组）
//   · 切回本标签页时对账一次（composer 侧改了才整段替换并恢复光标）
// 不变量（仿支线对话）：展开页只与它所属会话同时在场；面板切走该会话时
// 标签页进入失联——不销毁、只读、给「回到该会话」按钮。
// 本模块不 import ai 域：面板能力经 deps.aiPanel 的 bridge* 方法转发（薄桥在
// ai/chat/ai-composer-expand-bridge.ts）。

import {composerControl,composerInputHost} from '../../core/text/composer-editor.ts';
import { createTextarea } from '../../core/ui/form-controls.ts';
import { iconSvg } from '../../core/icons.ts';
import { snapshotPasteFiles } from '../../core/clipboard.ts';
import { createVirtualTabDoc } from './virtual-tab-doc.ts';

// 展开编辑 doc 子集（composerExpand 族；composerExpand 在本分派路径必然存在）。
type ComposerExpandDocLike = {
    composerExpand: string;
    name?: string;
    pane?: HTMLElement;
    composerExpandRoot?: HTMLElement;
    composerExpandView?: ComposerExpandViewHandles | null;
    tabUnmount?: (() => void) | null;
};
type ComposerExpandViewHandles = {
    banner: HTMLElement;
    bannerText: HTMLElement;
    bannerBtn: HTMLButtonElement;
    input: HTMLElement;
    attachBar: HTMLElement;
    attachBtn: HTMLButtonElement;
    hint: HTMLElement;
};
type ExpandState = {
    textOnly?:boolean;
    ok: boolean;
    inPlace?: boolean;
    title?: string;
};
// AI 面板桥方法子集（bridge 域不 import ai 域；形状与 ai-composer-expand-bridge 对齐）。
type ExpandAIPanelLike = {
    bridgeComposerExpandMount?: (id:string,host:HTMLElement)=>{current:()=>boolean;dispose:()=>void}|null;
    bridgeComposerExpandState?: (sessionId: string) => ExpandState | null;
    bridgeComposerExpandRead?: (sessionId: string) => string | null;
    bridgeComposerExpandWrite?: (sessionId: string, text: string) => boolean;
    bridgeComposerExpandAttachments?: (sessionId: string) => unknown[] | null;
    bridgeComposerExpandRenderAttachments?: (sessionId: string, container: HTMLElement) => void;
    bridgeComposerExpandAttachFromDataTransfer?: (sessionId: string, data: unknown) => Promise<unknown[]>;
    /** 从系统剪贴板的文件列表附加（资源管理器复制 / 剪切）；true = 已接管这次粘贴。 */
    bridgeComposerExpandAttachClipboard?: (sessionId: string) => Promise<boolean>;
    bridgeComposerExpandEditMenu?: (sessionId: string, e: MouseEvent, input: HTMLElement) => void;
    bridgeComposerExpandPasteText?: (sessionId: string, text: string, input: HTMLElement) => Promise<boolean> | null;
    bridgeComposerExpandAddAttachment?: (sessionId: string, item: unknown) => boolean;
    bridgeComposerExpandRemoveAttachment?: (sessionId: string, id: unknown) => void;
    bridgeComposerExpandPickFiles?: (sessionId: string) => Promise<unknown[]>;
    bridgeComposerExpandOpenAttachment?: (sessionId: string, item: unknown) => void;
    bridgeComposerExpandOpenImage?: (sessionId: string, item: unknown) => void;
    bridgeComposerExpandOpenQuote?: (sessionId: string, item: unknown) => void;
    bridgeComposerExpandRegisterOpen?: (sessionId: string) => void;
    bridgeComposerExpandUnregisterOpen?: (sessionId: string) => void;
    bridgeComposerExpandHostRegister?: (sessionId: string, host: { refresh: () => void }) => void;
    bridgeComposerExpandHostUnregister?: (sessionId: string, host: { refresh: () => void }) => void;
    bridgeOnSessionSwitch?: (fn: () => void) => () => void;
    bridgeSwitchSession?: (id: string, origin?: string) => unknown;
};
type ComposerExpandTabSpecInput = { sessionId?: string; title?: string };
type BridgeComposerExpandDeps = {
    docs: ComposerExpandDocLike[];
    activateDoc: (doc: ComposerExpandDocLike) => void;
    addDocToFocusedGroup: (doc: ComposerExpandDocLike) => void;
    els: { tabsHost: HTMLElement };
    aiPanel?: ExpandAIPanelLike;
};

export function createBridgeComposerExpand(deps: BridgeComposerExpandDeps) {
    function api(): ExpandAIPanelLike | null {
        return deps.aiPanel || null;
    }

    function tabName(title?: string | null): string {
        const line = String(title || '展开编辑').replace(/\s+/g, ' ').trim() || '展开编辑';
        return line.length > 24 ? line.slice(0, 24) + '…' : line;
    }

    function openComposerExpandTab(spec: ComposerExpandTabSpecInput | null): ComposerExpandDocLike | null {
        const sessionId = String((spec && spec.sessionId) || '');
        if (!sessionId) return null;
        const existing = deps.docs.find((d) => d.composerExpand === sessionId);
        if (existing) {
            deps.activateDoc(existing);
            return existing;
        }
        const doc = createVirtualTabDoc({
            id: 'composer-expand-' + sessionId,
            name: tabName(spec && spec.title),
            format: { id: 'composerExpand', name: '展开编辑', extensions: [], aceMode: 'text', rawOnly: true },
            mode: 'composerExpand',
            marker: 'composerExpand',
            key: sessionId,
        }) as ComposerExpandDocLike;
        deps.docs.push(doc);
        deps.addDocToFocusedGroup(doc);
        deps.activateDoc(doc);
        return doc;
    }

    function createComposerExpandView(doc: ComposerExpandDocLike) {
        const pane = document.createElement('div');
        pane.className = 'jsoneditor-pane active composer-expand-pane';
        deps.els.tabsHost.appendChild(pane);
        const root = document.createElement('div');
        root.className = 'composer-expand-root';
        pane.appendChild(root);

        // ---- 标题条 ----
        const head = document.createElement('div');
        head.className = 'composer-expand-head';
        const title = document.createElement('span');
        title.className = 'composer-expand-title';
        title.textContent = doc.name || '展开编辑';
        const note = document.createElement('span');
        note.className = 'composer-expand-note';
        note.textContent = '与输入区同步 · 发送请回面板';
        head.append(title, note);

        // ---- 失联横幅（在位时不显示） ----
        const banner = document.createElement('div');
        banner.className = 'composer-expand-banner hidden';
        const bannerText = document.createElement('span');
        bannerText.className = 'composer-expand-banner-text';
        const bannerBtn = document.createElement('button');
        bannerBtn.type = 'button';
        bannerBtn.className = 'composer-expand-banner-btn';
        banner.append(bannerText, bannerBtn);

        // ---- 编辑区 ----
        const plain = createTextarea({ className: 'composer-expand-input', rows: 1, spellcheck: false }).control;
        plain.placeholder = '在这里写长消息…（内容与输入区实时同步）';
        const input = composerInputHost(plain);
        let shared: {current:()=>boolean;dispose:()=>void}|null = null;

        // ---- 底部附件条（与输入区共用 renderAttachmentChips） ----
        const attachBar = document.createElement('div');
        attachBar.className = 'ai-attach composer-expand-attach hidden';
        const attachRow = document.createElement('div');
        attachRow.className = 'composer-expand-attach-row';
        const attachBtn = document.createElement('button');
        attachBtn.type = 'button';
        attachBtn.className = 'composer-expand-attach-btn';
        attachBtn.innerHTML = iconSvg('plus', 14);
        attachBtn.dataset.tip = '附加文件';
        attachBtn.setAttribute('aria-label', '附加文件');
        const hint = document.createElement('span');
        hint.className = 'composer-expand-hint';
        attachRow.append(attachBtn, hint);
        attachBar.appendChild(attachRow);

        root.append(head, banner, input, attachBar);
        doc.pane = pane;
        doc.composerExpandRoot = root;
        doc.composerExpandView = { banner, bannerText, bannerBtn, input, attachBar, attachBtn, hint };

        let disposed = false;
        let syncingFromComposer = false;

        function state(): ExpandState {
            const panel = api();
            if (!panel || typeof panel.bridgeComposerExpandState !== 'function') return { ok: false };
            return panel.bridgeComposerExpandState(doc.composerExpand) || { ok: false };
        }

        function paintState(st: ExpandState) {
            const lost = st.ok && !st.inPlace;
            banner.classList.toggle('hidden', !lost);
            if (input !== plain && !shared?.current()) {
                shared?.dispose();
                shared = st.ok && !lost ? api()?.bridgeComposerExpandMount?.(doc.composerExpand,input) ?? null : null;
                if (!shared) input.contentEditable='false';
            }
            if (input===plain || shared) composerControl(input).disabled = !st.ok || lost;
            attachRow.hidden=!!st.textOnly;
            attachBtn.disabled = !st.ok || lost || (input!==plain && !shared);
            if (lost) {
                bannerText.textContent = '这个会话已不在前台，展开编辑暂时只读';
                bannerBtn.textContent = '回到该会话';
                bannerBtn.onclick = () => {
                    const panel = api();
                    if (panel && typeof panel.bridgeSwitchSession === 'function') {
                        panel.bridgeSwitchSession(doc.composerExpand, 'composer-expand');
                    }
                };
                bannerBtn.classList.remove('hidden');
            }
        }

        function paintAttachments() {
            const panel = api();
            if (!panel || typeof panel.bridgeComposerExpandRenderAttachments !== 'function') return;
            panel.bridgeComposerExpandRenderAttachments(doc.composerExpand, attachBar);
            // 面板侧渲染会清空容器（含附加按钮行）：把按钮行重新挂回
            if (!attachRow.parentElement) attachBar.appendChild(attachRow);
        }

        function reconcileFromComposer() {
            if (input!==plain) return;
            const panel = api();
            if (!panel || typeof panel.bridgeComposerExpandRead !== 'function') return;
            const text = panel.bridgeComposerExpandRead(doc.composerExpand);
            if (text == null) return;
            if (text === plain.value) return;
            const selStart = plain.selectionStart;
            const selEnd = plain.selectionEnd;
            syncingFromComposer = true;
            try {
                plain.value = text;
                if (typeof selStart === 'number' && typeof selEnd === 'number') {
                    const clampedStart = Math.min(selStart, text.length);
                    const clampedEnd = Math.min(selEnd, text.length);
                    try { plain.setSelectionRange(clampedStart, clampedEnd); } catch { /* 选区恢复失败不拦同步 */ }
                }
            } finally {
                syncingFromComposer = false;
            }
        }

        function refresh() {
            if (disposed) return;
            const st = state();
            paintState(st);
            if (st.ok && st.inPlace) reconcileFromComposer();
            paintAttachments();
        }

        input.addEventListener('input', () => {
            if (input!==plain || syncingFromComposer || disposed) return;
            const panel = api();
            if (!panel || typeof panel.bridgeComposerExpandWrite !== 'function') return;
            panel.bridgeComposerExpandWrite(doc.composerExpand, plain.value);
        });

        // 共享菜单的默认插入不会触发 paste；在展开页也必须走 composer 分派。
        input.addEventListener('contextmenu', e => {
            const panel = api();
            if (disposed || attachBtn.disabled || !panel?.bridgeComposerExpandEditMenu) return;
            e.preventDefault();
            panel.bridgeComposerExpandEditMenu(doc.composerExpand, e, input);
        });

        input.addEventListener('paste', async (e: ClipboardEvent) => {
            if (input!==plain) e.preventDefault();
            const data = e.clipboardData;
            if (!data) return;
            const panel = api();
            if (disposed || !panel || attachBtn.disabled) return;
            const text = data.getData('text/plain');
            if(state().textOnly){
                e.preventDefault();
                if(text) composerControl(input).pastePlain?.(text);
                return;
            }
            const hasFile = Array.from(data.items || []).some((item) => item && item.kind === 'file');
            const pasted = hasFile ? snapshotPasteFiles(data) : null;
            const pending = text && panel.bridgeComposerExpandPasteText?.(doc.composerExpand, text, input);
            if (pending || (hasFile && !text)) e.preventDefault();
            if (!pending && shared && text) composerControl(input).pastePlain?.(text,data.getData('application/x-cadt-composer-cut'));
            if (!pasted) return;
            // 剪贴板里是文件列表（资源管理器复制 / 剪切）就先按路径附加：DataTransfer 的 File
            // 拿不到路径，非图片 / 视频会被附件通道整批丢掉（与面板输入区同一口径）。
            // 贴图内容没有文件列表，attachClipboard 返回 false，继续走快照通道。
            if (typeof panel.bridgeComposerExpandAttachClipboard === 'function'
                && await panel.bridgeComposerExpandAttachClipboard(doc.composerExpand)) {
                paintAttachments();
                return;
            }
            if (typeof panel.bridgeComposerExpandAttachFromDataTransfer !== 'function') return;
            await panel.bridgeComposerExpandAttachFromDataTransfer(doc.composerExpand, pasted);
            paintAttachments();
        });

        attachBtn.addEventListener('click', async () => {
            const panel = api();
            if (!panel || typeof panel.bridgeComposerExpandPickFiles !== 'function') return;
            await panel.bridgeComposerExpandPickFiles(doc.composerExpand);
            paintAttachments();
        });

        // 宿主登记：面板附件变化时通知重绘（经 bridge 的 notify 路径由面板侧转发到本视图的 refresh）
        const hostObj = { refresh: () => refresh() };
        const panel0 = api();
        if (panel0 && typeof panel0.bridgeComposerExpandRegisterOpen === 'function') {
            panel0.bridgeComposerExpandRegisterOpen(doc.composerExpand);
        }
        if (panel0 && typeof panel0.bridgeComposerExpandHostRegister === 'function') {
            panel0.bridgeComposerExpandHostRegister(doc.composerExpand, hostObj);
        }

        let offSwitch: (() => void) | null = null;
        const panel = api();
        if (panel && typeof panel.bridgeOnSessionSwitch === 'function') {
            offSwitch = panel.bridgeOnSessionSwitch(() => refresh());
        }

        // 切回本标签页时对账一次（composer 侧可能改过正文/附件）
        const observer = new MutationObserver(() => {
            if (pane.classList.contains('active')) refresh();
        });
        observer.observe(pane, { attributes: true, attributeFilter: ['class'] });

        refresh();

        doc.tabUnmount = () => {
            disposed = true;
            shared?.dispose();
            observer.disconnect();
            const panelNow = api();
            if (panelNow && typeof panelNow.bridgeComposerExpandUnregisterOpen === 'function') {
                panelNow.bridgeComposerExpandUnregisterOpen(doc.composerExpand);
            }
            if (panelNow && typeof panelNow.bridgeComposerExpandHostUnregister === 'function') {
                panelNow.bridgeComposerExpandHostUnregister(doc.composerExpand, hostObj);
            }
            if (offSwitch) offSwitch();
            offSwitch = null;
            doc.tabUnmount = null;
            doc.composerExpandView = null;
        };
    }

    return { openComposerExpandTab, createComposerExpandView };
}
