// state/doc-service.ts：文档域状态的所有者（main.js 阶段 B 试点）。
//
// 背景：main.js 顶层曾有 6 个散落的 let（file/docs/dirty/closedTabs/currentMode/editor），
// 没有所有者、无法独立测试，且每个消费者都要自己包一层 `get file() { return file; }`。
// 参照 deepseek-harness 的 "Give shared state an owner"：状态挂在实例上，消费者共享同一个实例。
//
// 本批只搬状态，不搬行为——打开/保存/关闭的编排仍在（或已拆到）各自模块，
// 它们通过本实例读写状态。后续可以把「只操作这些字段」的方法也收进来。
export class DocService {
    /** 当前活动文档（null = 无）。 */
    file: any = null;
    /** 打开的全部文档（含非活动）。 */
    docs: any[] = [];
    /** 当前文档有未保存修改。 */
    dirty = false;
    /** 已关闭但可重新打开的标签栈。 */
    closedTabs: any[] = [];
    /** 编辑器视图模式：tree / code / split / sql 等。 */
    currentMode = 'tree';
    /** 当前文档的编辑器宿主实例。 */
    editor: any = null;
    /** 取消挂起的自动保存（组合根注入；settings-ui 的 deps.cancelAutoSave）。 */
    cancelAutoSave: () => void = () => {};
    /** 排一次自动保存（组合根注入；settings-ui 的 deps.scheduleAutoSave）。 */
    scheduleAutoSave: () => void = () => {};
}
