// composer-expand-factory.ts：输入区「展开编辑」标签页的桥装配（面板侧）。
//
// 展开编辑标签页是内容区的另一个视图，但正文真源（textarea 值）、附件数组都在
// 面板闭包里（composer 私有 attachments + 草稿层）。本工厂只做装配：
//   · 宿主登记表（sessionId → Set<host>）：附件变化时通知各展开页重绘底部附件条
//   · 桥实例化（createAIComposerExpandBridge）：状态查询 / 正文读写 / 附件增删
//     全部按 sessionId 守卫转发到 composer，桥内不复制任何状态
// 面板（ai-panel.ts）只保留接线：构造本工厂 + 把 bridge* 方法转发出去。
import { createAIComposerExpandBridge } from '../chat/ai-composer-expand-bridge.ts';
import { quoteFullDoc } from '../chat/ai-quote.ts';

type ExpandHost = { refresh: () => void };

export type ComposerExpandFactoryDeps = {
    currentSession: () => { id?: string; title?: string } | null;
    readComposerText: () => string;
    writeComposerText: (text: string) => void;
    getAttachments: () => unknown[];
    addAttachment: (item: unknown) => boolean;
    removeAttachmentById: (id: unknown) => void;
    attachmentsFromDataTransfer: (data: unknown) => Promise<unknown[]>;
    clipboard: {
        files: (opts?: { currentImages?: unknown[] }) => Promise<unknown[]>;
        menu: (e: MouseEvent, input: HTMLTextAreaElement, isCurrent: () => boolean) => void;
        text: (text: string, input: HTMLTextAreaElement, isCurrent: () => boolean) => Promise<boolean> | null;
    };
    pickAttachmentFiles: (opts?: { currentImages?: unknown[] }) => Promise<unknown[]>;
    openAttachmentDoc: (item: unknown) => void;
    showImagePreview: (item: unknown) => void;
    openVirtualDoc: (name: string, content: string, opts: { readOnlyFixed?: boolean; viewKind?: string }) => void;
    /** 路径引用点击跳行列（主窗 openTargets；未注入时展开页 chip 只显示悬浮信息）。 */
    openTargets?: (targets: Array<{ path: string; line: number; column: number }>) => void;
    renderAttachmentsInto: (container: HTMLElement, handlers: {
        onRemove: (item: unknown) => void;
        onImageClick: (item: unknown) => void;
        onQuoteClick: (item: unknown) => void;
        onFileClick: (item: unknown) => void;
        onRefClick?: (item: unknown) => void;
    }) => void;
};

export function createAIComposerExpandDomain(deps: ComposerExpandFactoryDeps) {
    // 展开编辑标签页宿主表：附件变化时通知重绘（正文以 textarea 为真源，不走此路）
    const hosts = new Map<string, Set<ExpandHost>>();
    let disposed = false;

    function registerHost(sessionId: string, host: ExpandHost): void {
        if (disposed || !sessionId || !host) return;
        let set = hosts.get(sessionId);
        if (!set) {
            set = new Set();
            hosts.set(sessionId, set);
        }
        set.add(host);
    }

    function unregisterHost(sessionId: string, host: ExpandHost): void {
        const set = hosts.get(sessionId);
        if (!set) return;
        set.delete(host);
        if (!set.size) hosts.delete(sessionId);
    }

    function notifyHosts(sessionId: string): void {
        const set = hosts.get(sessionId);
        if (!set) return;
        for (const host of set) {
            try { host.refresh(); } catch { /* 宿主已卸载等尽力而为通知，失败不阻塞主流程 */ }
        }
    }

    const bridge = createAIComposerExpandBridge({
        currentSession: deps.currentSession,
        readComposerText: deps.readComposerText,
        writeComposerText: deps.writeComposerText,
        getAttachments: deps.getAttachments,
        addAttachment: deps.addAttachment,
        removeAttachmentById: deps.removeAttachmentById,
        attachmentsFromDataTransfer: deps.attachmentsFromDataTransfer,
        clipboardAttachmentItems: deps.clipboard.files,
        pickAttachmentFiles: deps.pickAttachmentFiles,
        openAttachmentDoc: deps.openAttachmentDoc,
        showImagePreview: deps.showImagePreview,
        openQuoteDoc: (item: unknown) => {
            const doc = quoteFullDoc(item as any);
            deps.openVirtualDoc(doc.name, doc.content, { readOnlyFixed: true, viewKind: 'document' });
        },
        openRefAt: (item: unknown) => {
            if (typeof deps.openTargets !== 'function') return;
            const it = item as any;
            if (!it || !it.path) return;
            const start = (it.range && it.range.start) || it.start || {};
            deps.openTargets([{
                path: it.path,
                line: Number(start.line) || 0,
                column: Number(start.column) || 0,
            }]);
        },
        notifyExpandHosts: notifyHosts,
        // 输入区正文变化：正文对账走宿主表（附件通知同一张表，语义不同只按 host 刷新）
        onComposerTextChanged: notifyHosts,
        renderAttachmentsInto: deps.renderAttachmentsInto,
    });

    // 面板 bridge* 方法的薄转发表（主文件只展开这一行，不逐个写转发）
    const bridgeMethods = {
        bridgeComposerExpandState: (id: string) => bridge.state(id),
        bridgeComposerExpandRead: (id: string) => bridge.readText(id),
        bridgeComposerExpandWrite: (id: string, text: string) => bridge.writeText(id, text),
        bridgeComposerExpandAttachments: (id: string) => bridge.attachmentsOf(id),
        bridgeComposerExpandRenderAttachments: (id: string, container: HTMLElement) => bridge.renderAttachmentsInto(id, container),
        bridgeComposerExpandAttachFromDataTransfer: (id: string, data: unknown) => bridge.attachFromDataTransfer(id, data),
        bridgeComposerExpandAttachClipboard: (id: string) => bridge.attachFromClipboard(id),
        bridgeComposerExpandEditMenu: (id: string, e: MouseEvent, input: HTMLTextAreaElement) => {
            const isCurrent = () => bridge.state(id).ok && input.isConnected && !input.disabled;
            if (isCurrent()) deps.clipboard.menu(e, input, isCurrent);
        },
        bridgeComposerExpandPasteText: (id: string, text: string, input: HTMLTextAreaElement) => {
            const isCurrent = () => bridge.state(id).ok;
            return isCurrent() ? deps.clipboard.text(text, input, isCurrent) : Promise.resolve(false);
        },
        bridgeComposerExpandAddAttachment: (id: string, item: unknown) => bridge.addAttachment(id, item),
        bridgeComposerExpandRemoveAttachment: (id: string, attId: unknown) => bridge.removeAttachment(id, attId),
        bridgeComposerExpandPickFiles: (id: string) => bridge.pickFiles(id),
        bridgeComposerExpandOpenAttachment: (id: string, item: unknown) => bridge.openAttachment(id, item),
        bridgeComposerExpandOpenImage: (id: string, item: unknown) => bridge.openImage(id, item),
        bridgeComposerExpandOpenQuote: (id: string, item: unknown) => bridge.openQuote(id, item),
        bridgeComposerExpandRegisterOpen: (id: string) => bridge.registerOpen(id),
        bridgeComposerExpandUnregisterOpen: (id: string) => bridge.unregisterOpen(id),
        bridgeComposerExpandHostRegister: (id: string, host: ExpandHost) => registerHost(id, host),
        bridgeComposerExpandHostUnregister: (id: string, host: ExpandHost) => unregisterHost(id, host),
    };

    return {
        bridge,
        bridgeMethods,
        registerHost,
        unregisterHost,
        notifyHosts,
        dispose: () => {
            disposed = true;
            hosts.clear();
            bridge.dispose();
        },
    };
}
