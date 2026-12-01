// types/dialogs.d.ts：确认对话框的跨域契约（唯一真源）。
//
// 实现见 writing/writing-mode.ts 的 openConfirmDialog：它接受 6 个参数（message / action /
// okLabel / title / variant / options），后 4 个可选。各域 deps 里注入的「确认对话框函数」
// 就是它——历史上各 pane 分别声明过 4 参 / 5 参版本，宿主按 6 参转发时（组合根
// `(message, action, okLabel, title, variant, options) => openConfirmDialog(...)`）
// 就报「Target signature provides too few arguments」。新增消费方一律用本类型。
export type ConfirmDialogOptions = {
    /** 本次确认的触发键（KeyboardEvent.key），按下任一等同点确认按钮。 */
    keys?: string | string[];
};
export type ConfirmDialogFn = (
    /** 正文；缺省时用「有未保存的修改，关闭后将丢弃。」。 */
    message?: string | null,
    /** 确认回调；缺省时退化为强制关窗（backend.ForceClose）。 */
    action?: (() => unknown) | null,
    okLabel?: string,
    title?: string,
    /** 'danger' = 破坏性操作（确认按钮标红）。 */
    variant?: string,
    options?: ConfirmDialogOptions,
) => void;
