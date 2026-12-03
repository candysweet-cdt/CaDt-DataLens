// editor/format-completion.ts：把当前格式补全设置应用到全部已打开文档（main.js 拆分 MB2）。
// docs / settings 是宿主活对象，经 getter 延迟求值；refreshCompletionSettings 从 editor 域 import。
import {refreshCompletionSettings} from '../engine/editor-completion.ts';

export function createApplyCompletionSettingsToAllDocs(deps: {getDocs: () => any[]; getSettings: () => any}) {
    return () => refreshCompletionSettings(
        (deps.getDocs() || []).map((d: any) => ({aceEditor: d && d.editor && d.editor.aceEditor, doc: d})),
        deps.getSettings(),
    );
}
