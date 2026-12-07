// 文档自动保存的防抖与输入法接线。计时和待执行请求跟随文档。
import {isDocReadOnly} from '../../core/readonly.ts';

type AutoSaveDoc = {
    path?: string;
    draft?: boolean;
    dirty?: boolean;
    editor?: unknown;
    composing?: boolean;
};

type AutoSaveRequest = {
    auto: true;
    shouldSave: () => boolean;
};

type AutoSaveDeps = {
    getActiveDoc: () => AutoSaveDoc | null;
    getSettings: () => Record<string, any>;
    save: (doc: AutoSaveDoc, request: AutoSaveRequest) => Promise<boolean>;
    onError: (error: unknown) => void;
};

const AUTO_SAVE_DELAY = 1000;

export function createDocAutoSave(deps: AutoSaveDeps) {
    const pending = new WeakMap<AutoSaveDoc, ReturnType<typeof setTimeout>>();

    function cancelAutoSave(doc = deps.getActiveDoc()) {
        if (!doc) return;
        const timer = pending.get(doc);
        if (timer === undefined) return;
        clearTimeout(timer);
        pending.delete(doc);
    }

    function canAutoSave(doc: AutoSaveDoc) {
        const settings = deps.getSettings();
        return !!(doc.path && doc.editor && doc.dirty && !doc.composing &&
            (settings.autoSave || doc.draft) && !isDocReadOnly(doc, settings));
    }

    function scheduleAutoSave(doc = deps.getActiveDoc()) {
        cancelAutoSave(doc);
        if (!doc || !canAutoSave(doc)) return;
        const timer = setTimeout(async () => {
            // 请求可能排在前一笔慢写盘之后。只有最新一次防抖到期才允许取快照。
            const shouldSave = () => pending.get(doc) === timer && canAutoSave(doc);
            try {
                if (shouldSave()) await deps.save(doc, {auto: true, shouldSave});
            } catch (error) {
                deps.onError(error);
            } finally {
                if (pending.get(doc) === timer) pending.delete(doc);
            }
        }, AUTO_SAVE_DELAY);
        pending.set(doc, timer);
    }

    return {scheduleAutoSave, cancelAutoSave};
}

export function bindDocComposition(
    pane: EventTarget,
    doc: AutoSaveDoc & {pane?: EventTarget},
    autoSave: ReturnType<typeof createDocAutoSave>,
) {
    function finishComposition() {
        if (doc.pane !== pane || !doc.composing) return;
        doc.composing = false;
        autoSave.scheduleAutoSave(doc);
    }
    pane.addEventListener('compositionstart', () => {
        if (doc.pane !== pane) return;
        doc.composing = true;
        autoSave.cancelAutoSave(doc);
    }, true);
    pane.addEventListener('compositionend', finishComposition, true);
    // 切换视图时旧输入节点可能先失焦，再被移除。
    pane.addEventListener('blur', finishComposition, true);
}
