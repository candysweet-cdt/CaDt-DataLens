// bridge-orchestration-view.js：编排看板的独立内容区标签页。
//
// 与「应用页面」入口共用同一个挂载器（main.js 的 orchestration mount）；这个标签页
// 只是把「某一条编排」作为业务对象打开，标题取 doc.orchestrationSpec.title。
// 视图型虚拟标签页的统一卸载契约是 doc.tabUnmount（closeDocNow 只调它）。
import {createVirtualTabDoc} from './virtual-tab-doc.ts';

// 编排标签页 doc 子集（orchestration 族；orchestrationSpec 在建标签时必然写入）。
type OrchestrationDocLike = {
    orchestration?: string;
    orchestrationSpec: { id: string; title: string; workspace: string; };
    pane?: HTMLElement;
    orchestrationRoot?: HTMLElement | null;
    // 内层 .apppage-scroll 的滚动位置（工厂实时记录，切页/重建后由 editor-groups 写回）
    orchestrationScrollTop?: number;
    tabUnmount?: (() => void) | null;
};
// createBridgeOrchestrationView 依赖（main.js 组合根传 getter）。
type BridgeOrchestrationViewDeps = {
    docs: OrchestrationDocLike[];
    activateDoc: (doc: OrchestrationDocLike) => void;
    addDocToFocusedGroup: (doc: OrchestrationDocLike) => void;
    els: { tabsHost: HTMLElement; };
    orchestrationMount: (root: HTMLElement, workspace: string, opts?: { selected?: string; }) => (() => void) | void;
};

/** @param {BridgeOrchestrationViewDeps} deps */
export function createBridgeOrchestrationView(deps: BridgeOrchestrationViewDeps) {
    /** @param {string | {id?: string, title?: string, workspace?: string} | null} [spec] @returns {OrchestrationDocLike | null} */
    function openOrchestrationTab(spec?: string | { id?: string; title?: string; workspace?: string; } | null): OrchestrationDocLike | null {
        const raw =  (spec && typeof spec === 'object' ? spec : {id: String(spec || '')}) as ({ id?: unknown; title?: unknown; workspace?: unknown; });
        const id = String(raw.id || '').trim();
        if (!id) return null;
        const existing = deps.docs.find((d) => d.orchestration === id);
        if (existing) {
            deps.activateDoc(existing);
            return existing;
        }
        const title = String(raw.title || '编排').slice(0, 80);
        // createVirtualTabDoc 返回 Record<string, any>（core 声明），按本模块 doc 合同 cast
        const doc =  (createVirtualTabDoc({
            id: 'orchestration-' + id,
            name: title,
            format: {id: 'orchestration', name: title, extensions: [], aceMode: 'text', rawOnly: true},
            mode: 'orchestration',
            marker: 'orchestration',
            key: id,
        })) as (OrchestrationDocLike);
        doc.orchestrationSpec = {id, title, workspace: String(raw.workspace || '')};
        deps.docs.push(doc);
        deps.addDocToFocusedGroup(doc);
        deps.activateDoc(doc);
        return doc;
    }

    /** @param {OrchestrationDocLike} doc */
    function createOrchestrationView(doc: OrchestrationDocLike) {
        const pane = document.createElement('div');
        pane.className = 'jsoneditor-pane active orchestration-pane';
        deps.els.tabsHost.appendChild(pane);
        const scroll = document.createElement('div');
        scroll.className = 'apppage-scroll';
        // 滚动位置实时存进 doc：切标签时 pane 被 display:none 隐藏、整段重建时被摘除插回，
        // DOM scrollTop 都会归零，必须靠 doc 上的值在回来时写回（同应用页面的 appPageScrollTop）。
        scroll.addEventListener('scroll', () => {
            doc.orchestrationScrollTop = Math.round(scroll.scrollTop || 0);
        });
        pane.appendChild(scroll);
        const root = document.createElement('div');
        root.className = 'apppage-root';
        scroll.appendChild(root);
        doc.pane = pane;
        doc.orchestrationRoot = root;
        const mount = deps.orchestrationMount;
        if (typeof mount !== 'function') {
            root.textContent = '编排看板不可用：界面尚未就绪。';
            return;
        }
        const unmount = mount(root, (doc.orchestrationSpec && doc.orchestrationSpec.workspace) || '', {
            selected: doc.orchestrationSpec && doc.orchestrationSpec.id,
        });
        doc.tabUnmount = () => {
            if (typeof unmount === 'function') unmount();
            doc.tabUnmount = null;
            doc.orchestrationRoot = null;
        };
    }

    return {openOrchestrationTab, createOrchestrationView};
}