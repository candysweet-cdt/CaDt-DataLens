// ai-inline-edit-controller.ts：用户消息的原地编辑（正文 + 图片/视频/文件/引用附件就地增删）。
//
// 架构评估提交 5（原 ai-panel.js:11336-11699，约 364 行）。
// 数据层早就拆好了（ai-inline-edit.ts 的归一/快照纯函数、ai-inline-edit-state.ts 的编辑态），
// 这次搬的是**交互与保存流程**——它一直是面板里最长的一段「读 DOM → 改数据 → 起轮」。
//
// 五条语义（都是踩过的坑，改动按行为变化评审）：
//   ① **按 _mid 定位，不按 index**：整面重绘 / 磁盘重读会换掉消息序列，index 会指到别的消息上。恢复与保存都用 mid 现算下标，
//      找不到就放弃（宁可让用户重选，也不能截断错位置）；
//   ② **进编辑与保存都过同一个起轮闸门**（canStartTurn）：改造前保存只判「归档 + 忙」，漏了 _loadError，用户先被问
//      「将丢弃 N 条」才被告知发不出去；
//   ③ **注入类消息不可编辑**：截断重发会把系统注记 / 信箱通知 / 插话 / 应用消息的语义一起砍掉；
//   ④ 起轮成功后的编辑态收口要处理**「重绘恢复出的副本」**：startSessionTurn 内部的 renderMessages 会快照并恢复编辑态，
//      inlineEdit 已换成新对象，按对象身份比对恒失配，编辑框会挂在流式回复上不退——所以按「同会话同位置」命中即走统一收口；
//   ⑤ 起轮失败时编辑态**原样保留**（busy 复位、按钮复原），改完还能再试。
import {aiTextOf} from '../core/ai-constants.ts';
import {AI_QUOTE_KIND, quoteChipLabel, quoteFullDoc, splitQuotePrefix} from './ai-quote.ts';
import {inlineEditPayload, normalizeMessageAttachments} from './ai-inline-edit.ts';
import {inlineEditOf as panelEdit, setInlineEdit as setPanelEdit} from './ai-inline-edit-state.ts';
import {splitTurnReminderPrefix} from './ai-turn-reminder.ts';
import {snapshotPasteFiles} from '../../core/clipboard.ts';
import {createTextarea} from '../../core/ui/public.ts';
import {composerControl,composerInputHost} from '../../core/text/composer-editor.ts';
import {newId} from '../../core/id.ts';
import {composerImageEqual,reuseComposerImage} from './composer-resources.ts';
import {ComposerEditable} from './composer-editable.ts';
import {openComposerReference} from './composer-entity-open.ts';
import {composerMessageLayout,splitComposerMessage,type ComposerMessageLayout} from './composer-message.ts';
import {projectComposer,type ComposerSessionSpan} from './composer-serialization.ts';
import type {ComposerAtom} from './composer-document.ts';
import type {ComposerDisplaySettings} from '../../core/ai-settings/composer-display.ts';
import type {AIUiPort} from '../core/ai-ui-port.ts';
import type {AIFlash, SessionLike} from '../core/ai-contract-types.ts';

/** 消息形状从会话模型取（normalizeSession 的 messages 元素），不在这里另写一份。 */
type MessageLike = SessionLike['messages'][number];

/**
 * 宿主的会话对象在 `normalizeSession` 之外还挂一层**运行期派生字段**：`_mids`（已落盘消息的
 * mid 序列，ai-panel 的渲染链路写入、ai-session-disk 维护）。它不该进 `SessionLike`
 * （那不是读盘形状），所以在这里按需拓宽一次，而不是回头改共享类型。
 */
type SessionWithDerivedMids = SessionLike & {_mids?: unknown[]};

/** 取会话的 mid 序列（没有 / 形状不对时当空表：恢复编辑态会静默放弃，不会挂错消息）。 */
function midsOf(session: SessionLike): unknown[] {
    const mids = (session as SessionWithDerivedMids)._mids;
    return Array.isArray(mids) ? mids : [];
}

/** 编辑区附件条的渲染回调（与输入区同一组 handler）。 */
type InlineAttachHandlers = {
    allItems?: ComposerAtom[];
    onRemove?: (item: unknown) => void;
    onImageClick?: (item: unknown) => void;
    onQuoteClick?: (item: unknown) => void;
    onFileClick?: (item: unknown) => void;
    onRefClick?: (item: unknown) => void;
};

/** 编辑态附件项的来源数据（已发送消息里的图片 / 视频，或剪贴板 / 拖放载荷）。 */
type InlineAttachSources = unknown;

/** 起轮选项：本模块只给这四个（截断到原位、不截断用户正在编辑的那条、保滚动、带附件）。 */
type InlineTurnOptions = {
    composerLayout?:ComposerMessageLayout;
    truncateAt: number | null;
    allowPendingEdit: boolean;
    preserveScroll: boolean;
    attachments: {images: unknown[]; videos: unknown[]; texts: unknown[]};
};

export type AIInlineEditDeps = {
    /** 宿主界面重绘出口（D 类共享端口）：本模块只用 renderMessages。 */
    ui: AIUiPort;
    flash: AIFlash;
    /** 二次确认（真实现是宿主的 askConfirm；Enter 确认）。 */
    askConfirm: (
        message: string,
        onOk: () => void,
        okText: string,
        extra?: unknown,
        extra2?: unknown,
        opts?: unknown,
    ) => void;
    sessionById: (id: string) => SessionLike | null;
    currentSession: () => SessionLike | null;
    /** 会话是否正在生成 / 压缩 / 起轮中。 */
    isSessionBusy: (sessionId: string) => boolean;
    /** 起轮闸门：返回 {ok, reason}（archived / load_failed / busy）。 */
    canStartTurn: (session: SessionLike, opts: {busy?: boolean}) => {ok: boolean; reason?: string};
    /** 起一轮（会话级内核）。 */
    startSessionTurn: (
        session: SessionLike,
        text: string,
        opts: InlineTurnOptions,
    ) => Promise<{ok?: boolean; reason?: string; error?: string} | null>;
    /** 起轮失败的统一文案（与手动发送 / 排队冲刷同一张表）。 */
    flashTurnStartFailure: (result: unknown, opts: {context: string}) => void;
    /** 消息区宿主节点（多宿主：主面板 / 支线标签页）。 */
    msgHost: () => HTMLElement | null;
    /**
     * 借用输入区（composer）的附件链与编辑器工具——**一端口六项**，不是六个平铺回调：
     * 它们共同表达「编辑区复用输入区那套附件能力」，收在一起也让将来换实现只需改一处。
     */
    composer: {
        settings?:ComposerDisplaySettings;
        root?:(session:SessionLike)=>string;
        openSession?:(id:string)=>void;
        entityHost?:()=>Pick<ReturnType<typeof import('./ai-composer.ts').createAIComposer>,'entityActions'|'openEntity'|'navigate'>;
        /** 渲染附件 chip（与输入区同一份实现）。 */
        renderChips: (container: Element, items: unknown[], handlers: InlineAttachHandlers) => void;
        /** textarea 自适应高度。 */
        autoGrow: (input: HTMLElement) => void;
        /** 走文件选择框取附件（图片降采样 / 视频校验 / 文本读取降级）。 */
        pickFiles: (opts: unknown) => Promise<unknown[]>;
        /** 从剪贴板 / 拖放数据取附件。 */
        fromDataTransfer: (data: InlineAttachSources, opts: unknown) => Promise<unknown[]>;
        /**
         * 从系统剪贴板的文件列表取附件（资源管理器复制 / 剪切过来的）。
         * DataTransfer 里的 File 没有路径，非图片 / 视频走不通这条路；返回空数组 = 剪贴板里没有文件。
         */
        fromClipboardFiles: (opts: unknown) => Promise<unknown[]>;
        /** 已发送消息里的图片 → 编辑区附件项。 */
        fromImages: (images: InlineAttachSources) => unknown[];
        /** 已发送消息里的视频 → 编辑区附件项。 */
        fromVideos: (videos: InlineAttachSources) => unknown[];
    };
    // ---- 只读预览出口 ----
    openVirtualDoc: (name: string, content: string, opts?: {readOnlyFixed?: boolean; viewKind?: string}) => void;
    openAttachmentDoc: (item: unknown) => void;
    showImagePreview: (item: unknown) => void;
    /** 路径引用点击跳行列（主窗 openTargets；未注入时 chip 只显示悬浮信息）。 */
    openTargets?: (targets: Array<{path: string; line: number; column: number}>) => void;
};

export function createAIInlineEditController(deps: AIInlineEditDeps, local?: {editing: ReturnType<typeof panelEdit>}) {
    const inlineEditOf = local ? () => local.editing : panelEdit;
    const setInlineEdit: typeof setPanelEdit = local ? next => { local.editing?.rich?.dispose();local.editing = next; } : setPanelEdit;
    // 可编辑：用户亲手键入的一轮。注入类消息（系统注记 / 信箱通知 / 插话 / 应用消息 / 静默块）
    // 截断重发会把它们承载的语义一起砍掉，按黑名单排除。
    function canInlineEdit(message: MessageLike, session?: SessionLike) {
        if (!message || message.role !== 'user') return false;
        if (message.systemNote || message.notice || message.steer || message.silent) return false;
        // 归档会话只读：编辑会截断重发，与「不能发送消息」的门禁冲突
        const owner = session || deps.currentSession();
        if (owner && owner.archivedAt) return false;
        return !message.app;
    }

    // 消息 → 编辑区附件数组：媒体来自 images / videos，引用来自 content 前缀（旧消息也认），
    // 其余文本类附件来自本次改动之后落盘的 attachments 快照。
    // 元素截图并入卡片后本体在 images 里、快照只存认领名——组装时按名认领回元素项，
    // 认领到的图片项从独立图片条里摘掉（与输入区「截图并入元素卡」同口径）。
    function inlineAttachmentsOf(message: MessageLike) {
        const images = deps.composer.fromImages(message.images) as Array<Record<string, unknown>>;
        const items: unknown[] = [...images, ...deps.composer.fromVideos(message.videos)];
        const parsedReminder = splitTurnReminderPrefix(message.content || '');
        const parsedQuote = splitQuotePrefix(parsedReminder.body);
        for (const quote of parsedQuote.quotes) {
            items.push({
                kind: AI_QUOTE_KIND,
                label: quoteChipLabel(quote),
                source: quote.source,
                index: quote.index,
                scope: quote.scope,
                content: quote.text,
            });
        }
        for (const item of normalizeMessageAttachments(message.attachments)) {
            const entry: Record<string, unknown> = {...item};
            const shotName = (item as {shotName?: string}).shotName;
            if (item.kind === 'element' && shotName) {
                // 快照里的认领名截断到 32 字——比对时对图片名做同样截断，否则长名恒不命中
                const at = images.findIndex((img) => img && typeof img.name === 'string' && img.name.slice(0, 32) === shotName);
                if (at >= 0) {
                    const [shot] = images.splice(at, 1);
                    entry.shot = shot;
                    const standalone = items.indexOf(shot);
                    if (standalone >= 0) items.splice(standalone, 1);
                }
            }
            items.push(entry);
        }
        return {
            items,
            body: parsedQuote.quotes.length ? parsedQuote.body : parsedReminder.body,
            // 旧消息的文本类附件已固化成 <attachments> 环境块：结构上无法还原成 chip
            legacyPacked: /<attachments>[\s\S]*?<\/attachments>/.test(message.content || ''),
        };
    }

    /**
     * 退出编辑态并整面重画（编辑是低频操作，keepScroll 让滚动位置不跳）。
     *
     * 第二个参数是 forceFull：编辑器 DOM 就在这一轮节点里，增量重绘会把它原样保留
     * （keep 只比较消息描述，而编辑器替换了正文），所以收口必须是「声明式」的全量重建。
     */
    function endInlineEdit() {
        if (!inlineEditOf()) return;
        const state = inlineEditOf();
        setInlineEdit(null);
        state.wrap.classList.remove('editing');
        deps.ui.renderMessages(true, true);
    }

    function renderInlineAttachments(state: any) {
        if (!state || !state.attachEl) return;
        deps.composer.renderChips(state.attachEl, state.items.filter((item:ComposerAtom)=>!state.rich?.isInline(item)), {
            allItems:state.items,
            onRemove: (item: any) => {
                state.items = state.items.filter((current: any) => current !== item &&
                    !(item.resourceId && item.resourceId===current.resourceId && !state.rich?.isInline(current)));
                renderInlineAttachments(state);
            },
            onImageClick: (item: any) => deps.showImagePreview(item),
            onQuoteClick: (item: any) => {
                if (typeof deps.openVirtualDoc !== 'function') return;
                const doc = quoteFullDoc(item);
                deps.openVirtualDoc(doc.name, doc.content, {readOnlyFixed: true, viewKind: 'document'});
            },
            // 文本 chip 也走同一份只读预览（与输入区 / 已发送卡片一致）
            onFileClick: (item: any) => deps.openAttachmentDoc(item),
            // 路径引用点击跳源文件行列（与输入区同一出口）
            onRefClick: item => openComposerReference(deps.openTargets,item as ComposerAtom),
        });
        // 旧消息的文本类附件已固化进环境块：给出说明，避免用户以为「我的文件没了」
        if (state.noteEl) {
            const hasTextChip = (state.items || []).some((item: any) =>
                item.kind !== 'image' && item.kind !== 'video' && item.kind !== AI_QUOTE_KIND);
            const show = !!state.legacyPacked && !hasTextChip;
            state.noteEl.classList.toggle('hidden', !show);
            if (show) state.noteEl.textContent = '这条消息的文件附件已固化进上下文，无法单独编辑（可继续添加新附件）';
        }
    }

    function setupInlineDocument(state:any,plain:HTMLTextAreaElement) {
        const input=deps.composer.settings ? composerInputHost(plain) : plain;
        if(!deps.composer.settings) return input;
        const root=()=>{
            const session=deps.sessionById(state.sessionId);
            return session && deps.composer.root ? deps.composer.root(session) : '';
        };
        const sessionLinks={openSession:deps.composer.openSession,sessionInfo:(id:string)=>{
            const s=deps.sessionById(id);
            return s?{title:s.title,archived:!!s.archivedAt}:null;
        }};
        const spans:ComposerSessionSpan[]=state.documentLinks || [];
        if(!state.documentLinks) {
            const items=state.items.map((item:ComposerAtom)=>({...item,id:item.id || newId('edit-')}));
            const {parts,tray}=splitComposerMessage(state.text,items,{
                settings:input===plain?{aiRichComposer:false}:deps.composer.settings,links:sessionLinks,layout:state.composerLayout,
            });
            const projection=projectComposer(parts,root(),spans);
            state.text=projection.text;state.items=[...projection.items,...tray];
        }
        if(input===plain) {plain.value=state.text;return plain;}
        const host=deps.composer.entityHost?.();
        // 原地编辑可能在侧聊；过期的 sessionById 不能回退到面板会话。
        const owner=()=>deps.sessionById(state.sessionId) ?? null;
        const rich=new ComposerEditable(input,{
            settings:deps.composer.settings,root,session:()=>state.sessionId,sessionLinks,items:()=>state.items,
            layout:items=>{state.items=items;},
            actions:host?.entityActions && {...host.entityActions,
                openPath:host.entityActions.openPath && (path=>host.navigate({path,line:0,column:0},owner()))},
            navigate:target=>host?.navigate(target,owner()),
            tip:item=>item.sessionId || item.path || item.label,
            open:item=>{
                if(item.raw || item.kind==='video') return host?.openEntity(item,owner());
                if(item.kind==='image') return deps.showImagePreview(item);
                if(item.kind==='session' && item.sessionId) return deps.composer.openSession?.(item.sessionId);
                if(item.kind===AI_QUOTE_KIND) {
                    const doc=quoteFullDoc(item);
                    return deps.openVirtualDoc(doc.name,doc.content,{readOnlyFixed:true,viewKind:'document'});
                }
                if(item.path && (item.kind==='reference'||item.kind==='selection_reference')) {
                    return openComposerReference(deps.openTargets,item);
                }
                deps.openAttachmentDoc(item);
            },
            sync:(visible,removed)=>{
                const ids=new Set(visible.map(item=>item.id));
                state.items=[...visible,...state.items.filter((item:ComposerAtom)=>!removed.has(item.id) && !ids.has(item.id))];
                renderInlineAttachments(state);
            },
        });
        state.rich=rich;
        rich.reset(state.text,spans);
        state.text=composerControl(input).value;
        return input;
    }
    function appendEditItems(state:any,added:unknown[]) {
        for(const raw of added) {
            let item={...raw as ComposerAtom,id:newId('edit-')};
            if(item.kind==='image') {
                if(!state.rich?.inline(item) && state.items.some((i:ComposerAtom)=>i.kind==='image' && composerImageEqual(i,item))) continue;
                item=reuseComposerImage(item,state.items);
            }
            if(item.kind==='directory' && item.raw) {
                if(!state.rich?.inline(item) || !state.rich.insert(item)) deps.flash('未插入目录路径，请检查输入框设置或组字状态',true);
                continue;
            }
            if(!state.rich?.inline(item) || !state.rich.insert(item)) state.items.push(item);
        }
        renderInlineAttachments(state);
    }
    function renderInlineEditor(state: any) {
        const wrap = state.wrap;
        wrap.innerHTML = '';
        const box = document.createElement('div');
        box.className = 'ai-edit';

        const plain = createTextarea({rows:2}).control;
        plain.className = 'ai-edit-input';
        plain.value = state.text || '';
        plain.rows = 2;
        plain.setAttribute('aria-label', '编辑消息');
        const input=setupInlineDocument(state,plain);
        const port=composerControl(input);
        input.addEventListener('input', () => {
            state.text = port.value;
            deps.composer.autoGrow(input);
        });
        input.addEventListener('compositionstart',()=>{state.composing=true;});
        input.addEventListener('compositionend',()=>{state.composing=false;});
        input.addEventListener('keydown', (e: KeyboardEvent) => {
            // 输入法组词中的回车是「确认候选词」，不是发送（与输入区 handleComposerKey 同一判定）
            if (e.isComposing || e.keyCode === 229 || state.composing || state.rich?.composing) return;
            if (e.key === 'Escape') {
                e.preventDefault();
                e.stopPropagation();
                endInlineEdit();
                return;
            }
            if (e.key !== 'Enter') return;
            // Shift / Alt + Enter 换行（走 textarea 默认行为）；Enter 直接发送，与输入框一致
            if (e.shiftKey || e.altKey) return;
            e.preventDefault();
            e.stopPropagation();
            if (e.repeat || inlineEditOf()!==state) return;
            // Ctrl/Cmd+Enter：跳过「丢弃后续对话」确认，直接保存
            saveInlineEdit(e.ctrlKey || e.metaKey);
        });
        input.addEventListener('paste', (e: ClipboardEvent) => {
            if(state.busy || state.composing || state.rich?.composing || inlineEditOf()!==state) {e.preventDefault();return;}
            const data = e.clipboardData;
            if (!data || !data.items) return;
            const hasFile = Array.from(data.items).some((item: DataTransferItem) => item && item.kind === 'file');
            if(port.pastePlain) {
                e.preventDefault();
                port.pastePlain(data.getData('text/plain'),data.getData('application/x-cadt-composer-cut'));
            }
            if (!hasFile) return;
            e.preventDefault();
            const currentImages = state.items.filter((item: any) => item.kind === 'image');
            // 同步抓走 File 快照：下面要 await 回读剪贴板文件列表，DataTransfer 在那之后就失效了
            // （贴图内容没有文件列表，只能靠这份快照，否则复制图片后粘贴整批丢）。
            const pasted = snapshotPasteFiles(data);
            void prepareEditAttachments(state,async () => {
                // 剪贴板里是文件列表（资源管理器复制 / 剪切）就按路径附加：DataTransfer 的 File
                // 拿不到路径，非图片 / 视频此前被整批静默丢掉；贴图内容（没有文件列表）走快照，
                // 两条路与输入区 Ctrl+V 同一口径。
                const fromClipboard = await deps.composer.fromClipboardFiles({currentImages});
                if (inlineEditOf() !== state) return;
                const added = fromClipboard.length
                    ? fromClipboard
                    : await deps.composer.fromDataTransfer(pasted, {currentImages});
                if (inlineEditOf() !== state) return;
                if (!added.length) return;
                appendEditItems(state,added);
            });
        });
        box.appendChild(input);

        const attach = document.createElement('div');
        attach.className = 'ai-edit-attach ai-attach hidden';
        box.appendChild(attach);
        state.attachEl = attach;

        const note = document.createElement('div');
        note.className = 'ai-edit-note hidden';
        box.appendChild(note);
        state.noteEl = note;

        const toolbar = document.createElement('div');
        toolbar.className = 'ai-edit-toolbar';
        const addBtn = document.createElement('button');
        addBtn.type = 'button';
        addBtn.className = 'ai-edit-btn';
        addBtn.textContent = '＋ 添加';
        addBtn.dataset.tip = '添加图片 / 视频 / 文件';
        addBtn.addEventListener('click', () => { void addInlineAttachments(state); });
        const spacer = document.createElement('span');
        spacer.className = 'ai-edit-spacer';
        const cancelBtn = document.createElement('button');
        cancelBtn.type = 'button';
        cancelBtn.className = 'ai-edit-btn';
        cancelBtn.textContent = '取消';
        cancelBtn.dataset.tip = 'Esc';
        cancelBtn.addEventListener('click', () => endInlineEdit());
        const saveBtn = document.createElement('button');
        saveBtn.type = 'button';
        saveBtn.className = 'ai-edit-btn primary';
        saveBtn.textContent = '发送';
        saveBtn.dataset.tip = 'Enter 发送（Shift+Enter 换行）· 非末条时 Ctrl+Enter / Ctrl+点击可跳过确认';
        saveBtn.addEventListener('click', (e: MouseEvent) => saveInlineEdit(e.ctrlKey || e.metaKey));
        state.saveBtn = saveBtn;
        toolbar.append(addBtn, spacer, cancelBtn, saveBtn);
        box.appendChild(toolbar);

        wrap.appendChild(box);
        renderInlineAttachments(state);
        deps.composer.autoGrow(input);
        // 首帧再量一次：节点刚挂上时 scrollHeight 可能还是 0（宽度未定就换不了行）
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => deps.composer.autoGrow(input));
        input.focus();
        const end = (port.logicalText??port.value).length;
        port.setSelectionRange(end, end);
    }

    /** 起轮闸门的共用判定：失败时按 reason 给三种不同的用户文案。 */
    function gateOrFlash(session: SessionLike, savePhase: boolean) {
        const gate = deps.canStartTurn(session, {busy: deps.isSessionBusy(session.id)});
        if (gate.ok) return true;
        deps.flash(gate.reason === 'archived'
            ? (savePhase ? '该会话已归档，取消归档后再发送' : '该会话已归档，取消归档后再编辑')
            : (gate.reason === 'load_failed'
                ? (savePhase
                    ? '会话正文读取失败，已禁止追加；可清空该会话或检查 ai-sessions 目录'
                    : '会话正文读取失败，不能编辑；可清空该会话或检查 ai-sessions 目录')
                : (savePhase ? '该会话正在生成，结束后再保存' : '该会话正在生成，结束后再编辑')), true);
        return false;
    }

    function beginInlineEdit(wrap: HTMLElement, session: SessionLike, index: number) {
        if (!wrap || !session) return;
        const message = session.messages[index];
        if (!canInlineEdit(message, session)) return;
        // 与起轮内核同一判定（canStartTurn）：归档 / 正文读取失败 / 正在生成都不给进编辑态。
        if (!gateOrFlash(session, false)) return;
        // 同一时间只允许一条消息处于编辑态。收旧的不能只清状态：旧 wrap 里的编辑器 DOM
        // 还挂着（消息正文被它替换掉了），用户会看到两个编辑框，点旧框的「发送」还会按
        // 新编辑态保存。所以走统一收口（整面重建换掉旧 DOM），再按 index 从宿主重新取
        // 节点——重绘之后调用方传进来的 wrap 已经脱离文档。
        const current = inlineEditOf();
        if (current && (current.sessionId !== session.id || current.index !== index)) {
            endInlineEdit();
            const host = deps.msgHost();
            const fresh = host && typeof (host as any).querySelector === 'function'
                ? (host as any).querySelector('.ai-msg[data-ai-idx="' + index + '"]')
                : null;
            if (fresh) wrap = fresh;
            // 有宿主却找不到目标节点（消息不在当前渲染窗口里）：不开始编辑。
            else if (host) return;
        }
        if(message.composerLayout && message.images?.some((image:any)=>!image?.data)) {
            deps.flash('原图尚未恢复，请先加载图片再编辑',true);return;
        }
        const loaded = inlineAttachmentsOf(message);
        const state = {
            sessionId: session.id,
            index,
            // 消息身份（_mid）：整面重绘 / 磁盘重读可能换掉消息序列，恢复编辑态与保存时的
            // 截断位置都按它定位，不能只靠 index（会挂到别的消息上、截断错位置）。
            mid: aiTextOf(message && message._mid),
            wrap,
            items: loaded.items,
            text: loaded.body,composerLayout:message.composerLayout,
            legacyPacked: loaded.legacyPacked,
            attachEl: null,
            noteEl: null,
            saveBtn: null,
            busy: false,
        };
        setInlineEdit(state);
        wrap.classList.add('editing');
        renderInlineEditor(state);
    }

    // 保存编辑态的纯数据（不含 DOM 引用），供整面重绘后恢复。
    // 光标位置从当前 textarea 读——恢复后原样放回，用户打字位置不跳。
    function snapshotInlineEdit(state: any) {
        const input = state.wrap && state.wrap.querySelector('.ai-edit-input');
        const session = deps.sessionById(state.sessionId);
        const message = session && Array.isArray(session.messages) ? session.messages[state.index] : null;
        return {
            sessionId: state.sessionId,
            index: state.index,
            // 优先用编辑态自己记的 mid；老状态（构造时还没这字段）从当前消息现取。
            mid: aiTextOf(state.mid || (message && message._mid)),
            items: state.items.slice(),
            text: state.text,
            legacyPacked: state.legacyPacked,
            // 重绘快照已有逐位置附件，不能再按已发送消息的唯一资源数组解码。
            documentLinks:state.rich?.sessionSpans(),
            selStart: input ? composerControl(input).selectionStart : (state.text || '').length,
            selEnd: input ? composerControl(input).selectionEnd : (state.text || '').length,
        };
    }

    // 重绘后在新消息节点上恢复编辑态。定位优先按消息 _mid：磁盘重读可能换掉消息序列，
    // index 会指到别的消息上（原来的实现就是这么挂错的）。mid 找不到就放弃恢复（静默）。
    // 其余校验照旧：会话仍是当前查看的、目标消息仍可编辑。
    function restoreInlineEdit(snap: any) {
        if (!snap) return;
        const session = deps.sessionById(snap.sessionId);
        if (!session || session !== deps.currentSession()) return;
        const mids = midsOf(session);
        const index = snap.mid ? mids.indexOf(snap.mid) : snap.index;
        if (!(index >= 0) || index >= session.messages.length) return;
        const message = session.messages[index];
        if (!canInlineEdit(message, session)) return;
        const host = deps.msgHost();
        if (!host) return;
        const wrap = host.querySelector('.ai-msg[data-ai-idx="' + index + '"]');
        if (!wrap) return;
        const state = {
            sessionId: snap.sessionId,
            index,
            mid: snap.mid,
            wrap,
            items: snap.items,
            text: snap.text,documentLinks:snap.documentLinks,composerLayout:snap.composerLayout,
            legacyPacked: snap.legacyPacked,
            attachEl: null,
            noteEl: null,
            saveBtn: null,
            busy: false,
        };
        setInlineEdit(state);
        wrap.classList.add('editing');
        renderInlineEditor(state);
        // renderInlineEditor 默认把光标放末尾；恢复时放回保存的位置
        const input = wrap.querySelector('.ai-edit-input') as HTMLTextAreaElement | null;
        if (input) {
            try {
                const end = (state.text || '').length;
                const a = Math.max(0, Math.min(end, snap.selStart));
                const b = Math.max(a, Math.min(end, snap.selEnd));
                composerControl(input).setSelectionRange(a, b);
            } catch (e) { /* 光标恢复失败不影响编辑内容 */ }
        }
    }

    // 「＋ 添加」：走 composer 的同一条附件链（图片降采样 / 视频校验 / 文本读取降级），
    // 只是结果进编辑区而不是输入区。
    // 文件异步准备时不能提交半份消息。结束编辑后迟到的回包不触碰新编辑器。
    async function prepareEditAttachments(state:any,run:()=>Promise<void>) {
        if(inlineEditOf()!==state || state.busy || state.composing || state.rich?.composing) return;
        state.preparing=(state.preparing||0)+1;
        if(state.saveBtn) state.saveBtn.disabled=true;
        try {await run();}
        catch(error) {if(inlineEditOf()===state) deps.flash('添加附件失败：'+String((error as Error).message||error),true);}
        finally {
            state.preparing--;
            if(state.saveBtn && inlineEditOf()===state) state.saveBtn.disabled=!!(state.preparing || state.busy);
        }
    }
    async function addInlineAttachments(state: any) {
        if (!state || state.busy) return;
        await prepareEditAttachments(state,async()=>{
            const currentImages = state.items.filter((item: any) => item.kind === 'image');
            const added = await deps.composer.pickFiles({currentImages});
            if (!added.length) return;
            if (inlineEditOf() !== state) return; // 期间已退出编辑态
            appendEditItems(state,added);
        });
    }

    // skipConfirm：Ctrl/Cmd+Enter 或 Ctrl/Cmd+点击发送时跳过「丢弃后续对话」的二次确认。
    function saveInlineEdit(skipConfirm?: boolean) {
        const state = inlineEditOf();
        if (!state || state.busy || state.composing || state.rich?.composing) return;
        if(state.preparing || state.rich?.pending) {deps.flash('附件处理中，请稍后发送');return;}
        const session = deps.sessionById(state.sessionId);
        if (!session) {
            endInlineEdit();
            return;
        }
        if (!gateOrFlash(session, true)) return;
        // 编辑期间可能发生过磁盘重读（另一窗口写入）：按 mid 现算目标下标。
        // 找不到说明这条消息已被换掉——宁可让用户重新选择，也不能按错位下标截断历史。
        const mids = midsOf(session);
        const targetIndex = state.mid ? mids.indexOf(state.mid) : state.index;
        if (!(targetIndex >= 0) || targetIndex >= session.messages.length) {
            deps.flash('这条消息已不在会话里（可能被另一窗口改写），请重新选择要编辑的消息', true);
            endInlineEdit();
            return;
        }
        state.index = targetIndex;
        const payload = {...inlineEditPayload(state.items, state.text),...composerMessageLayout(state.text,state.items,state.rich?.sessionSpans())};
        if (!payload.value && !payload.images.length && !payload.videos.length && !payload.texts.length) {
            deps.flash('消息不能为空', true);
            return;
        }
        // 非末条：之后的对话会被丢弃，先确认（取消则编辑态原样保留）；Ctrl/Cmd 捷径跳过
        const tail = Math.max(0, session.messages.length - state.index - 1);
        if (tail > 0 && !skipConfirm) {
            const text=state.text,items=state.items.slice();
            deps.askConfirm('重新发送这条消息？将丢弃它之后的 ' + tail + ' 条对话。', () => {
                if(inlineEditOf()!==state || state.busy) return;
                if(state.preparing || state.composing || state.rich?.composing || text!==state.text ||
                    items.length!==state.items.length || items.some((item:unknown,i:number)=>item!==state.items[i])) {
                    deps.flash('编辑内容已变化，请重新确认发送',true);return;
                }
                void doSaveInlineEdit(state, session, payload);
            }, '重新发送', undefined, undefined, {keys: ['Enter']});
            return;
        }
        void doSaveInlineEdit(state, session, payload);
    }

    async function doSaveInlineEdit(state: any, session: SessionLike, payload: any) {
        if (inlineEditOf() !== state || deps.sessionById(state.sessionId)!==session) return;
        if (state.mid && midsOf(session)[state.index]!==state.mid) {
            deps.flash('确认期间历史已变化，请重新选择要编辑的消息',true);
            return;
        }
        state.busy = true;
        if (state.saveBtn) {
            state.saveBtn.disabled = true;
            state.saveBtn.textContent = '发送中…';
        }
        const result = await deps.startSessionTurn(session, payload.value, {
            truncateAt: state.index,
            allowPendingEdit: false,
            preserveScroll: true,
            ...(payload.composerLayout?{composerLayout:payload.composerLayout}:{}),
            attachments: {images: payload.images, videos: payload.videos, texts: payload.texts},
        });
        if (result && result.ok) {
            // 起轮成功：编辑态作废。不能只按对象身份清——startSessionTurn 内部的 renderMessages 会把编辑态快照并在重画后的
            // 新消息节点上原样恢复（防异步重读丢内容的机制），inlineEdit 已换成恢复出的新对象，身份比对恒失配，编辑框就会挂在
            // 流式回复上不退。恢复出的态与原态同会话同位置（截断重发后新消息恰好落回原 index），命中即走 endInlineEdit 统一收口：
            // 摘 .editing 类 + 整面重画还原正文（.ai-edit 不靠类显隐）。
            if (inlineEditOf() && inlineEditOf().sessionId === state.sessionId && inlineEditOf().index === state.index) {
                endInlineEdit();
            } else if (inlineEditOf() === state) {
                // 起轮没触发重画（面板没在看这个会话）：没有恢复副本，直接清即可，
                // 编辑器 DOM 会随下次重画自然消失
                setInlineEdit(null);
            }
            return;
        }
        // 失败：编辑态与内容原样保留，改完还能再试
        state.busy = false;
        if (state.saveBtn) {
            state.saveBtn.disabled = false;
            state.saveBtn.textContent = '发送';
        }
        // 文案统一走 turnStartFailureText（与手动发送 / 排队冲刷同一张表），编辑态专属的
        // busy / empty 由 context 区分。刻意不并「自动压缩」那个副作用：编辑保存的 session
        // 可能不是当前会话（支线 / 后台编辑），而 autoCompactOnGateBlocked 压的是当前会话；
        // 且压缩后不会自动重发这次编辑，与手动路径不同——这是独立的行为决策，留待单做。
        deps.flashTurnStartFailure(result, {context: 'inline-edit'});
    }

    return {
        canInlineEdit,
        inlineAttachmentsOf,
        beginInlineEdit,
        endInlineEdit,
        snapshotInlineEdit,
        restoreInlineEdit,
        addInlineAttachments,
        saveInlineEdit,
        /** 仅供测试与宿主诊断：当前编辑态（真源在 ai-inline-edit-state.ts）。 */
        stateOf: () => inlineEditOf(),
    };
}
