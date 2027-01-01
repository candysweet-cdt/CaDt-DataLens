// ai-inline-edit-state.ts：消息的「原地编辑会话」当前态（S4 自 ai-panel.js 闭包迁出）。
//
// 一次原地编辑从点「编辑」到保存/取消，跨好几个异步点（保存要走审批、重绘会让 DOM 悬空），
// 期间要能判断「回来的这个回调还是不是同一次编辑」。这块状态就是那个「当前这一次」。
//
// 为什么不塞进 ai-inline-edit.ts：那个文件是零状态的纯函数库（inlineEditPayload 等），加模块级 let 会毁掉纯度，
// 也让「纯转换」和「交互态」混在一处。
//
// 单例假设：一次只允许编辑一条消息（原实现如此——开新的会先收掉旧的）。

/** {sessionId, index, wrap, items, text, attachEl, noteEl, saveBtn, busy, legacyPacked} 或 null。 */
let editing: any = null;

/** 当前编辑会话（null 表示不在编辑）。 */
export function inlineEditOf(): any {
    return editing;
}

/** 替换当前编辑会话；传 null 表示收掉。 */
export function setInlineEdit(next: any): void {
    if(editing!==next) editing?.rich?.dispose();
    editing = next;
}
