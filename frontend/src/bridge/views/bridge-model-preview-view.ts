// bridge-model-preview-view.ts：AI 回答里 ```model 围栏的「预览」标签页。
// 本模块只建标签页并携带围栏文本；3D 渲染与旋转缩放交互在
// editor/views/editor-model-view.ts（createModelPreviewDoc），bridge 域不 import 渲染引擎。
import {createVirtualTabDoc} from './virtual-tab-doc.ts';

type ModelPreviewDeps = {
    docs: any[];
    activateDoc: (doc: any) => void;
    addDocToFocusedGroup: (doc: any) => void;
    closeDocNow: (doc: any, focus: boolean) => void;
};

// 3D 预览标签页上限：连点不同围栏的「预览」不会堆一排
const MODEL_PREVIEW_MAX = 8;

// 内容键：同一段围栏文本复用同一个标签页（不同围栏开新页）
function previewKey(text: string): string {
    let hash = 5381;
    for (let i = 0; i < text.length; i += 1) hash = (((hash << 5) + hash) + text.charCodeAt(i)) >>> 0;
    return text.length.toString(36) + '-' + hash.toString(36);
}

export function createBridgeModelPreviewView(deps: ModelPreviewDeps) {
    function openModelPreviewTab(code: unknown, title?: unknown) {
        const text = String(code || '');
        if (!text.trim()) return null;
        const key = previewKey(text);
        const existing = deps.docs.find((doc) => doc.modelPreview === key);
        if (existing) {
            deps.activateDoc(existing);
            return existing;
        }
        const opened = deps.docs.filter((doc) => doc.modelPreview);
        while (opened.length >= MODEL_PREVIEW_MAX) {
            const oldest = opened.shift();
            if (oldest) deps.closeDocNow(oldest, false);
        }
        const doc = createVirtualTabDoc({
            id: 'modelpreview-' + key,
            name: String(title || '3D 预览').slice(0, 80),
            format: {id: 'modelpreview', name: '3D 预览', extensions: [], aceMode: 'text', rawOnly: true},
            mode: 'modelPreview',
            marker: 'modelPreview',
            key,
            extra: {modelText: text},
        });
        deps.docs.push(doc);
        deps.addDocToFocusedGroup(doc);
        deps.activateDoc(doc);
        return doc;
    }

    return {openModelPreviewTab};
}
