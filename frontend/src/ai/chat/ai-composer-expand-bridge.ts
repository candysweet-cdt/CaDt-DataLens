// ai-composer-expand-bridge.ts：输入区「展开编辑」标签页 ↔ 面板 composer 的桥。
//
// 展开编辑标签页是内容区的另一个视图，但正文真源（textarea 值）、附件数组与
// 草稿都在面板闭包里（composer 私有 attachments + 草稿层）。本桥只做薄转发：
//   · 状态查询：该会话是否在前台（在位才可写，失联只读）
//   · 正文读写：读 = 当前会话的 textarea 值；写 = 按 sessionId 守卫后直写 textarea
//     （不派发 input 事件——slash 更新 / 预测作废都不该被标签页敲字触发，
//      发送态与字数由宿主的 updateSendState / updateContextCount 刷新）
//   · 附件：渲染复用 composer 的 renderAttachmentChips（唯一实现）；增删走
//     composer 的 addAttachment / removeAttachmentById，图片预算按当前会话附件算
//   · 粘贴图片：走 composer 的 attachmentsFromDataTransfer（降采样 / 预算同一口径；
//     事件里的 DataTransfer 由视图先做 snapshotPasteFiles 快照再传进来——它只在同步阶段有效）
// 桥内不复制任何状态；唯一内存态是「标签页已打开的会话集合」通知表
// （宿主在附件变化后通知各展开页重绘底部附件条）。

type ExpandState = {
    ok: boolean;
    inPlace?: boolean;
    title?: string;
};

type ExpandPanelLike = {
    bridgeComposerExpandState?: (sessionId: string) => ExpandState | null;
    bridgeComposerExpandRead?: (sessionId: string) => string | null;
    bridgeComposerExpandWrite?: (sessionId: string, text: string) => boolean;
    bridgeComposerExpandAttachments?: (sessionId: string) => unknown[] | null;
    bridgeComposerExpandRenderAttachments?: (sessionId: string, container: HTMLElement) => void;
    bridgeComposerExpandAttachFromDataTransfer?: (sessionId: string, data: unknown) => Promise<unknown[]>;
    /** 从系统剪贴板的文件列表附加（资源管理器复制 / 剪切）；返回 true = 已接管这次粘贴。 */
    bridgeComposerExpandAttachClipboard?: (sessionId: string) => Promise<boolean>;
    bridgeComposerExpandAddAttachment?: (sessionId: string, item: unknown) => boolean;
    bridgeComposerExpandRemoveAttachment?: (sessionId: string, id: unknown) => void;
    bridgeComposerExpandPickFiles?: (sessionId: string) => Promise<unknown[]>;
    bridgeComposerExpandOpenAttachment?: (sessionId: string, item: unknown) => void;
    bridgeComposerExpandOpenImage?: (sessionId: string, item: unknown) => void;
    bridgeComposerExpandOpenQuote?: (sessionId: string, item: unknown) => void;
    bridgeOnSessionSwitch?: (fn: () => void) => () => void;
};

type ExpandAIPanelLike = ExpandPanelLike;

type ComposerExpandBridgeDeps = {
    /** 当前查看会话（宿主活引用）。 */
    currentSession: () => { id?: string; title?: string } | null;
    /** 读当前会话输入区正文（textarea 值）。 */
    readComposerText: () => string;
    /** 直写当前会话输入区正文并刷新发送态/字数（不派发 input 事件）。 */
    writeComposerText: (text: string) => void;
    /** 当前会话附件数组（活引用，桥只读不写）。 */
    getAttachments: () => unknown[];
    /** 往输入区加附件（走 composer 的预算/去重全链路）；返回是否已附加。 */
    addAttachment: (item: unknown, opts?: { keepFocus?: boolean }) => boolean;
    /** 按 id 移除附件并重绘输入区附件条。 */
    removeAttachmentById: (id: unknown) => void;
    /** 从粘贴/拖放数据构造附件（不写输入区；预算按当前会话附件算）。 */
    attachmentsFromDataTransfer: (data: unknown) => Promise<unknown[]>;
    /** 从系统剪贴板的文件列表构造附件（不写输入区；预算按当前会话附件算）。 */
    clipboardAttachmentItems: (opts?: { currentImages?: unknown[] }) => Promise<unknown[]>;
    /** 弹文件对话框并构造附件（不写输入区）。 */
    pickAttachmentFiles: (opts?: { currentImages?: unknown[] }) => Promise<unknown[]>;
    /** 附件 chip 只读预览（与输入区共用）。 */
    openAttachmentDoc: (item: unknown) => void;
    /** 附件图片只读预览（与输入区共用）。 */
    showImagePreview: (item: unknown) => void;
    /** 引用卡片点开全文（与输入区共用）。 */
    openQuoteDoc: (item: unknown) => void;
    /** 路径引用点击跳源文件行列（与输入区共用）。 */
    openRefAt?: (item: unknown) => void;
    /** 附件变化通知（宿主转发给各展开页重绘底部附件条）。 */
    notifyExpandHosts: (sessionId: string) => void;
    /** 把当前会话附件渲染进展开页底部容器（复用 composer 的 renderAttachmentChips）。 */
    renderAttachmentsInto: (container: HTMLElement, handlers: {
        onRemove: (item: unknown) => void;
        onImageClick: (item: unknown) => void;
        onQuoteClick: (item: unknown) => void;
        onFileClick: (item: unknown) => void;
        onRefClick?: (item: unknown) => void;
    }) => void;
    /** 输入区正文变化通知（宿主转发给展开页对账；展开页回写后对账是空操作，不会回声）。 */
    onComposerTextChanged?: (sessionId: string) => void;
};

export function createAIComposerExpandBridge(deps: ComposerExpandBridgeDeps) {
    // 已打开展开页的会话集合（仅用于附件变化通知的路由，不存正文/附件副本）
    const openSessions = new Set<string>();
    let disposed = false;
    function dispose() {
        // 即使系统文件选择或读剪贴板尚未返回，销毁后也不再允许写回输入区。
        disposed = true;
        openSessions.clear();
    }

    function state(sessionId: string): ExpandState {
        if (disposed) return { ok: false };
        const cur = deps.currentSession();
        if (!cur || !cur.id) return { ok: false };
        if (String(cur.id) !== sessionId) return { ok: false };
        return { ok: true, inPlace: true, title: String(cur.title || '') };
    }

    function isViewing(sessionId: string): boolean {
        if (disposed) return false;
        const cur = deps.currentSession();
        return !!cur && !!cur.id && String(cur.id) === sessionId;
    }

    function readText(sessionId: string): string | null {
        if (!isViewing(sessionId)) return null;
        return deps.readComposerText();
    }

    function writeText(sessionId: string, text: string): boolean {
        if (!isViewing(sessionId)) return false;
        deps.writeComposerText(String(text == null ? '' : text));
        return true;
    }

    function attachmentsOf(sessionId: string): unknown[] | null {
        if (!isViewing(sessionId)) return null;
        return deps.getAttachments().slice();
    }

    // 输入区正文变化：通知展开页对账（切会话守卫在宿主侧；回写引发的触发是对账空操作）
    function notifyTextChanged(sessionId: string): void {
        if (disposed || !sessionId || typeof deps.onComposerTextChanged !== 'function') return;
        deps.onComposerTextChanged(sessionId);
    }

    function renderAttachmentsInto(sessionId: string, container: HTMLElement): void {
        if (!container || !isViewing(sessionId)) return;
        deps.renderAttachmentsInto(container, {
            onRemove: (item: unknown) => removeAttachment(sessionId, (item as any)?.id),
            onImageClick: (item: unknown) => openImage(sessionId, item),
            onQuoteClick: (item: unknown) => openQuote(sessionId, item),
            onFileClick: (item: unknown) => openAttachment(sessionId, item),
            onRefClick: (item: unknown) => openRef(sessionId, item),
        });
    }

    async function attachFromDataTransfer(sessionId: string, data: unknown): Promise<unknown[]> {
        if (!isViewing(sessionId)) return [];
        const items = await deps.attachmentsFromDataTransfer(data);
        if (!isViewing(sessionId)) return [];
        let added = false;
        for (const item of items) {
            if (deps.addAttachment(item, {keepFocus: false})) added = true;
        }
        if (added) deps.notifyExpandHosts(sessionId);
        return items;
    }

    // 剪贴板文件列表（资源管理器复制 / 剪切）→ 附件项，返回是否已接管这次粘贴。
    // DataTransfer 的 File 没有路径，非图片 / 视频文件在 attachFromDataTransfer 里会被整批丢掉；
    // 返回 false 让调用方落回 DataTransfer（贴图内容没有文件列表）。
    async function attachFromClipboard(sessionId: string): Promise<boolean> {
        if (!isViewing(sessionId)) return false;
        const currentImages = deps.getAttachments().filter((item: any) => item && item.kind === 'image');
        const items = await deps.clipboardAttachmentItems({ currentImages });
        if (!isViewing(sessionId) || !items.length) return false;
        let added = false;
        for (const item of items) {
            if (deps.addAttachment(item, {keepFocus: false})) added = true;
        }
        if (added) deps.notifyExpandHosts(sessionId);
        return added;
    }

    function addAttachment(sessionId: string, item: unknown): boolean {
        if (!isViewing(sessionId)) return false;
        const ok = deps.addAttachment(item, {keepFocus: false});
        if (ok) deps.notifyExpandHosts(sessionId);
        return ok;
    }

    function removeAttachment(sessionId: string, id: unknown): void {
        if (!isViewing(sessionId)) return;
        deps.removeAttachmentById(id);
        deps.notifyExpandHosts(sessionId);
    }

    async function pickFiles(sessionId: string): Promise<unknown[]> {
        if (!isViewing(sessionId)) return [];
        const currentImages = deps.getAttachments().filter((item: any) => item && item.kind === 'image');
        const items = await deps.pickAttachmentFiles({ currentImages });
        if (!isViewing(sessionId)) return [];
        let added = false;
        for (const item of items) {
            if (deps.addAttachment(item, {keepFocus: false})) added = true;
        }
        if (added) deps.notifyExpandHosts(sessionId);
        return items;
    }

    function openAttachment(sessionId: string, item: unknown): void {
        if (!isViewing(sessionId)) return;
        deps.openAttachmentDoc(item);
    }

    function openImage(sessionId: string, item: unknown): void {
        if (!isViewing(sessionId)) return;
        deps.showImagePreview(item);
    }

    function openQuote(sessionId: string, item: unknown): void {
        if (!isViewing(sessionId)) return;
        deps.openQuoteDoc(item);
    }

    function openRef(sessionId: string, item: unknown): void {
        if (!isViewing(sessionId)) return;
        if (typeof deps.openRefAt === 'function') deps.openRefAt(item);
    }

    function registerOpen(sessionId: string): void {
        if (!disposed && sessionId) openSessions.add(sessionId);
    }

    function unregisterOpen(sessionId: string): void {
        openSessions.delete(sessionId);
    }

    function hasOpen(sessionId: string): boolean {
        return openSessions.has(sessionId);
    }

    return {
        state,
        readText,
        writeText,
        attachmentsOf,
        notifyTextChanged,
        renderAttachmentsInto,
        attachFromDataTransfer,
        attachFromClipboard,
        addAttachment,
        removeAttachment,
        pickFiles,
        openAttachment,
        openImage,
        openQuote,
        openRef,
        registerOpen,
        unregisterOpen,
        hasOpen,
        dispose,
    };
}

export type { ExpandState, ExpandPanelLike, ExpandAIPanelLike };
