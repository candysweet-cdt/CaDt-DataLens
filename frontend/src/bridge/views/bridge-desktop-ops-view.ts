// bridge-desktop-ops-view.ts：内容区「桌面控制」标签页（每会话一个，marker = sessionId）。
//
// 对齐子代理详情 / 后台终端的先例：本模块只负责「建标签页 + 提供容器 + 关标签时卸载」，
// 正文渲染归 AI 面板（ai/desktop/ai-desktop-ops-view.ts）——操作流水来自会话消息与
// 桌面控制域的内存状态，都在面板闭包里（bridge/ 不 import ai/）。
//
// 入口：AI 面板标题栏的「桌面控制」胶囊（点击打开本页而不是关掉控制）；
// 面板跑马灯保持原语义（点击立即收回），两条入口互不影响。
import {createVirtualTabDoc} from './virtual-tab-doc.ts';

// 桌面控制视图规格（doc.desktopOpsSpec）；sessionId 是唯一身份键。
type DesktopOpsSpecLike = {
    sessionId: string;
    title?: string;
};

// AI 面板桥方法子集（正文渲染与卸载）。
type DesktopOpsAIPanelLike = {
    bridgeMountDesktopOps?: (root: HTMLElement, spec: DesktopOpsSpecLike | undefined) => unknown;
    bridgeUnmountDesktopOps?: (root: HTMLElement) => void;
};

// 本模块的 doc 子集（desktopOps 族）。
type DesktopOpsDocLike = {
    desktopOps?: string;
    desktopOpsSpec?: DesktopOpsSpecLike;
    name?: string;
    pane?: HTMLElement;
    tabUnmount?: (() => void) | null;
};

export type BridgeDesktopOpsDeps = {
    docs: any[];
    aiPanel?: DesktopOpsAIPanelLike | null;
    activateDoc: (doc: any) => void;
    addDocToFocusedGroup: (doc: any) => void;
    els: {tabsHost: HTMLElement};
};

export function createBridgeDesktopOpsView(deps: BridgeDesktopOpsDeps) {
    function openDesktopOpsTab(spec?: {sessionId?: string; title?: string} | null): DesktopOpsDocLike | null {
        const sessionId = String((spec && spec.sessionId) || '').trim();
        if (!sessionId) return null;
        const existing = deps.docs.find((d: any) => d && d.desktopOps === sessionId);
        if (existing) {
            deps.activateDoc(existing);
            return existing;
        }
        const title = String((spec && spec.title) || '').trim();
        // createVirtualTabDoc 返回 Record<string, any>（core 声明），按本模块 doc 合同 cast
        const doc = (createVirtualTabDoc({
            id: 'desktopops-' + sessionId,
            name: '桌面控制',
            format: {id: 'desktopOps', name: '桌面控制', extensions: [], aceMode: 'text', rawOnly: true},
            mode: 'desktopOps',
            marker: 'desktopOps',
            key: sessionId,
            extra: {desktopOpsSpec: {sessionId, title}},
        })) as DesktopOpsDocLike;
        deps.docs.push(doc);
        deps.addDocToFocusedGroup(doc);
        deps.activateDoc(doc);
        return doc;
    }

    function createDesktopOpsView(doc: DesktopOpsDocLike) {
        const pane = document.createElement('div');
        pane.className = 'jsoneditor-pane active desktopops-pane';
        deps.els.tabsHost.appendChild(pane);
        const root = document.createElement('div');
        root.className = 'desktopops-root';
        pane.appendChild(root);
        doc.pane = pane;

        const api = deps.aiPanel;
        const mounted = api && api.bridgeMountDesktopOps ? api.bridgeMountDesktopOps(root, doc.desktopOpsSpec) : null;
        if (!mounted) {
            root.textContent = '桌面控制视图不可用：AI 面板尚未就绪。';
            root.classList.add('empty');
            return;
        }
        // 卸载契约：先清计时器与订阅（面板侧），再清空 doc.tabUnmount（避免重复调用）
        doc.tabUnmount = () => {
            if (deps.aiPanel && deps.aiPanel.bridgeUnmountDesktopOps) deps.aiPanel.bridgeUnmountDesktopOps(root);
            doc.tabUnmount = null;
        };
    }

    return {openDesktopOpsTab, createDesktopOpsView};
}
