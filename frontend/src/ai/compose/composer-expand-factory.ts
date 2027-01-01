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
import {openComposerReference} from '../chat/composer-entity-open.ts';
import type {ComposerAtom} from '../chat/composer-document.ts';

type ExpandHost = { refresh: () => void };

import {composerControl} from '../../core/text/composer-editor.ts';
import type {ComposerEditable} from '../chat/composer-editable.ts';
export type ComposerExpandFactoryDeps = {
    textOnly?:boolean;
    document: {editor?: ComposerEditable | null; read: () => string; write: (text:string) => void};
    currentSession: () => { id?: string; title?: string } | null;
    getAttachments: () => unknown[];
    addAttachment: (item: unknown) => boolean;
    removeAttachmentById: (id: unknown) => void;
    attachmentsFromDataTransfer: (data: unknown) => Promise<unknown[]>;
    clipboard: {
        files: (opts?: { currentImages?: unknown[] }) => Promise<unknown[]>;
        menu: (e: MouseEvent, input: HTMLElement, isCurrent: () => boolean) => void;
        text: (text: string, input: HTMLElement, isCurrent: () => boolean) => Promise<boolean> | null;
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
        readComposerText: deps.document.read,
        writeComposerText: deps.document.write,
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
        openRefAt: item => openComposerReference(deps.openTargets,item as ComposerAtom),
        notifyExpandHosts: notifyHosts,
        // 输入区正文变化：正文对账走宿主表（附件通知同一张表，语义不同只按 host 刷新）
        onComposerTextChanged: notifyHosts,
        renderAttachmentsInto: deps.renderAttachmentsInto,
    });

    // 面板 bridge* 方法的薄转发表（主文件只展开这一行，不逐个写转发）
    // 展开页始终按目标 ID 取输入实例；卸载后旧实例立即失效。
    const main = {textOnly:deps.textOnly,bridge, clipboard:deps.clipboard,editor:deps.document.editor};
    const mounted = new Map<string, typeof main>();
    const target = (id:string) => mounted.get(id) || main;
    function registerComposer(id:string, source:ComposerExpandFactoryDeps) {
        const instance = createAIComposerExpandDomain(source);
        const entry = {textOnly:source.textOnly,bridge:instance.bridge, clipboard:source.clipboard,editor:source.document.editor};
        mounted.set(id,entry);
        notifyHosts(id);
        return () => {
            instance.dispose();
            if (mounted.get(id) === entry) mounted.delete(id);
            notifyHosts(id);
        };
    }
    const bridgeMethods = {
        bridgeComposerExpandMount: (id:string,host:HTMLElement) => {
            const source=target(id);
            const current=()=>source===target(id) && source.bridge.state(id).ok;
            if (!source.editor || !current()) return null;
            return {current,dispose:source.editor.mount(host,current)};
        },
        bridgeComposerExpandState: (id: string) => {
            const source=target(id);
            const state=source.bridge.state(id);
            return source.textOnly ? {...state,textOnly:true} : state;
        },
        bridgeComposerExpandRead: (id: string) => target(id).bridge.readText(id),
        bridgeComposerExpandWrite: (id: string, text: string) => target(id).bridge.writeText(id, text),
        bridgeComposerExpandAttachments: (id: string) => target(id).bridge.attachmentsOf(id),
        bridgeComposerExpandRenderAttachments: (id: string, container: HTMLElement) => target(id).bridge.renderAttachmentsInto(id, container),
        bridgeComposerExpandAttachFromDataTransfer: (id: string, data: unknown) => target(id).bridge.attachFromDataTransfer(id, data),
        bridgeComposerExpandAttachClipboard: (id: string) => target(id).bridge.attachFromClipboard(id),
        bridgeComposerExpandEditMenu: (id: string, e: MouseEvent, input: HTMLElement) => {
            const isCurrent = () => target(id).bridge.state(id).ok && input.isConnected && !composerControl(input).disabled;
            if (isCurrent()) target(id).clipboard.menu(e, input, isCurrent);
        },
        bridgeComposerExpandPasteText: (id: string, text: string, input: HTMLElement) => {
            const isCurrent = () => target(id).bridge.state(id).ok;
            return isCurrent() ? target(id).clipboard.text(text, input, isCurrent) : Promise.resolve(false);
        },
        bridgeComposerExpandAddAttachment: (id: string, item: unknown) => target(id).bridge.addAttachment(id, item),
        bridgeComposerExpandRemoveAttachment: (id: string, attId: unknown) => target(id).bridge.removeAttachment(id, attId),
        bridgeComposerExpandPickFiles: (id: string) => target(id).bridge.pickFiles(id),
        bridgeComposerExpandOpenAttachment: (id: string, item: unknown) => target(id).bridge.openAttachment(id, item),
        bridgeComposerExpandOpenImage: (id: string, item: unknown) => target(id).bridge.openImage(id, item),
        bridgeComposerExpandOpenQuote: (id: string, item: unknown) => target(id).bridge.openQuote(id, item),
        bridgeComposerExpandRegisterOpen: (id: string) => target(id).bridge.registerOpen(id),
        bridgeComposerExpandUnregisterOpen: (id: string) => target(id).bridge.unregisterOpen(id),
        bridgeComposerExpandHostRegister: (id: string, host: ExpandHost) => registerHost(id, host),
        bridgeComposerExpandHostUnregister: (id: string, host: ExpandHost) => unregisterHost(id, host),
    };

    return {
        bridge,
        bridgeMethods, registerComposer,
        registerHost,
        unregisterHost,
        notifyHosts,
        dispose: () => {
            disposed = true;
            hosts.clear();
            for (const entry of mounted.values()) entry.bridge.dispose();
            mounted.clear();
            bridge.dispose();
        },
    };
}
