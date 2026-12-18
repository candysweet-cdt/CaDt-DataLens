// db-modal.ts：DB 域对话框的「皮肤层」——把 db-preview 那套视觉叠在 core/ui/modal-shell 上。
//
// 分层：modal-shell 只管行为（遮罩 / 栈 / Esc / 点遮罩 / 关闭收口 / 挂载拆除），
// 这里只管「DB 对话框长什么样」：卡片 .db-preview（+ 变体类）、头部 .db-preview-head、
// 主体 .db-preview-body、脚部 .db-preview-foot；遮罩直接用外壳的 .modal-mask（主题变量底色）。
// 家族 CSS（overlay.css，晚于 app.css 加载）负责压回 .dialog* 的默认值，见 overlay.css 的
// 「db-preview 外套」注释块；本文件不写样式。
import {createModal, type ModalShell} from '../../core/ui/public.ts';

export type DbDialogParts = {
    modal: ModalShell;
    /** 脚部按钮行（已挂到卡片底部），调用方往里 append 按钮 */
    foot: HTMLElement;
    close: () => void;
};

/**
 * 打开一个 DB 对话框。
 * @param cfg id / 标题 / 卡片变体类 / 主体节点 / 主体变体类 / 关闭回调
 */
export function openDbDialog(cfg: {
    id: string;
    title: string;
    /** 追加到卡片上的变体类（如 db-redis-confirm / db-conn-dialog） */
    cardClass?: string[];
    /** 追加到主体上的变体类（如 db-redis-confirm-body） */
    bodyClass?: string[];
    body: HTMLElement[];
    onClose?: () => boolean | void;
    restoreFocus?: boolean;
    /** 头部关闭按钮（×）。默认不建（DB 家族靠底部按钮 / Esc 关）；新对话框可传 true。 */
    showClose?: boolean;
}): DbDialogParts {
    const modal = createModal({
        id: cfg.id,
        mask: 'auto',
        tier: 'dialog',
        cardClass: ['db-preview', ...(cfg.cardClass || [])],
        onClose: cfg.onClose,
        restoreFocus: cfg.restoreFocus,
    });
    modal.open({title: cfg.title, showClose: !!cfg.showClose, body: cfg.body});
    modal.el.head!.classList.add('db-preview-head');
    modal.el.body.classList.add('db-preview-body', ...(cfg.bodyClass || []));
    const foot = document.createElement('div');
    foot.className = 'db-preview-foot';
    modal.el.card.appendChild(foot);
    return {modal, foot, close: () => modal.close()};
}
