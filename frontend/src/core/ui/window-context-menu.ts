// 独立窗口的多级菜单只向视图提供打开操作。
// 窗口负责关闭，视图不持有菜单根节点或管理浮层状态。
import {createContextMenu} from './contextmenu.ts';

export function createWindowContextMenu(lifetime: {add(dispose: () => void): void}) {
    const menu = createContextMenu();
    lifetime.add(menu.close);
    return {open: menu.open};
}
