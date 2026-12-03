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

    // 自动保存调度：实现只有一份（writing-ui 的 scheduleAutoSave / cancelAutoSave），
    // 本服务只持引用。组合根经 bindAutoSave 注入，不要在这里再实现一份定时器——
    // 两份实现的后果是编辑路径与设置路径分叉（2026-12 的实测故障）。
    private autoSaveSchedule: (() => void) | null = null;
    private autoSaveCancel: (() => void) | null = null;

    /** 绑定唯一的自动保存调度实现。同一引用重复绑定幂等；第二份实现直接报错。 */
    bindAutoSave(schedule: () => void, cancel: () => void): void {
        if (typeof schedule !== 'function' || typeof cancel !== 'function') {
            throw new Error('DocService.bindAutoSave 需要两个函数：schedule 与 cancel');
        }
        if (this.autoSaveSchedule && this.autoSaveSchedule !== schedule) {
            throw new Error('DocService.bindAutoSave 重复绑定：自动保存调度只能有一份实现');
        }
        this.autoSaveSchedule = schedule;
        this.autoSaveCancel = cancel;
    }

    /** 排一次自动保存。未接线时显式报错——静默 no-op 会让「设置里开了不生效」无从发现。 */
    scheduleAutoSave(): void {
        if (!this.autoSaveSchedule) {
            throw new Error('DocService.scheduleAutoSave 未接线：组合根应调用 bindAutoSave 注入 writing-ui 的调度器');
        }
        this.autoSaveSchedule();
    }

    /** 取消挂起的自动保存。未接线时显式报错（理由同上）。 */
    cancelAutoSave(): void {
        if (!this.autoSaveCancel) {
            throw new Error('DocService.cancelAutoSave 未接线：组合根应调用 bindAutoSave 注入 writing-ui 的调度器');
        }
        this.autoSaveCancel();
    }
}
