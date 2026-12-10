// editor/engine/column-mode.ts：列选择模式的状态开关（调研 #24）。
//
// 单独成文件而不是塞进 editor-ace-hooks.ts：那个文件里的多光标钩子是一组共享闭包
// 状态的函数，把「模式开关」这种被菜单和编辑器两处调用的入口混进去，会让
// 「谁改了这个 flag」更难追踪。这里只做一件事：置位 / 复位 ace 上的两个私有标记。
//
// 标记约定位（Ace 实例上的自定义属性，不参与持久化、不跨文档共享）：
//   ace.$cadtColumnMode    —— 是否处于列选择模式（左键直接拖矩形）
//   ace.$cadtBlockAnchor   —— Shift+方向键扩展矩形时的固定锚点

/** 列选择模式开关。不传 on 时按当前值取反；返回切换后的状态。 */
export function toggleAceColumnSelect(ace?: any, on?: boolean): boolean {
    if (!ace) return false;
    const next = typeof on === 'boolean' ? on : !ace.$cadtColumnMode;
    ace.$cadtColumnMode = next;
    if (next) {
        // 进模式时以当前光标为锚点：Shift+方向键从光标处开始拉矩形
        try {
            ace.$cadtBlockAnchor = ace.getCursorPosition();
        } catch (err) {
            ace.$cadtBlockAnchor = null;
        }
    }
    return next;
}

/** 是否处于列选择模式。 */
export function isColumnSelectMode(ace?: any): boolean {
    return !!(ace && ace.$cadtColumnMode);
}
