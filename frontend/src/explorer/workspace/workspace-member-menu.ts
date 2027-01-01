// explorer/workspace/workspace-member-menu.ts：附加目录节点的右键菜单。
//
// 菜单项只描述「做什么」，执行体一律走成员树的操作口（MemberTreeOps），
// 这里不直接碰文件系统，也不直接改宿主状态。
import {memberRootGuard, type MemberTarget} from '../../core/workspace/workspace-member-fs.ts';
import type {MemberTreeOps} from './workspace-member-ops.ts';

export type MemberMenuItem = {
    label?: string;
    shortLabel?: string;
    row?: MemberMenuItem[];
    icon?: string;
    shortcut?: string;
    disabled?: boolean;
    danger?: boolean;
    sep?: boolean;
    submenu?: MemberMenuItem[];
    action?: () => void;
};

export type MemberMenuContext = {
    ops: MemberTreeOps;
    /** 光标下的节点 */
    target: MemberTarget;
    /** 当前多选（为空时只作用在光标节点上） */
    selection: readonly MemberTarget[];
    x: number;
    y: number;
    /** 宿主提供的菜单打开入口（应用统一的右键菜单实例） */
    openMenu: (items: MemberMenuItem[], x: number, y: number) => void;
    /** 只读模式（写盘动作置灰） */
    readOnly?: boolean;
};

/** 多选时作用在整批选择上，否则只作用在光标节点上。 */
export function memberMenuTargets(context: MemberMenuContext): MemberTarget[] {
    return context.selection.length ? [...context.selection] : [context.target];
}

function absoluteOf(ops: MemberTreeOps, target: MemberTarget): string {
    return ops.absolutePath(target.ref, target.isDir ? 'directory' : 'file');
}

/** 构造（不打开）某节点的右键菜单项。 */
export function memberMenuItems(context: MemberMenuContext): MemberMenuItem[] {
    const {ops, target} = context;
    const targets = memberMenuTargets(context);
    const readOnly = !!context.readOnly;
    const isRoot = !!memberRootGuard(target.relativePath);
    const containsRoot = targets.some(item => memberRootGuard(item.relativePath));
    const quick: MemberMenuItem[] = [
        {label: '剪切', shortLabel: '剪切', icon: 'cut', shortcut: 'Ctrl+X', disabled: readOnly || containsRoot, action: () => ops.cut(targets)},
        {label: '复制', shortLabel: '复制', icon: 'copy', shortcut: 'Ctrl+C', action: () => ops.copy(targets)},
        {label: '粘贴', shortLabel: '粘贴', icon: 'paste', shortcut: 'Ctrl+V', disabled: readOnly, action: () => ops.paste(target.ref)},
    ];
    if (!isRoot) {
        quick.push({
            label: '重命名…', shortLabel: '重命名', icon: 'rename', shortcut: 'F2',
            disabled: readOnly || targets.length !== 1,
            action: () => ops.promptRename(target),
        });
    }
    const items: MemberMenuItem[] = [{row: quick}, {sep: true}];

    if (target.isDir) {
        items.push({
            label: '新建',
            icon: 'plus',
            disabled: readOnly,
            submenu: [
                {label: '新建文件', icon: 'file', disabled: readOnly, action: () => ops.promptCreate(target.ref, false)},
                {label: '新建文件夹', icon: 'folder', disabled: readOnly, action: () => ops.promptCreate(target.ref, true)},
            ],
        });
    } else {
        items.push({label: '打开', icon: 'open-folder', action: () => ops.openTarget(target)});
    }

    if (!isRoot) {
        items.push({
            label: '删除',
            shortcut: 'Delete',
            icon: 'trash',
            danger: true,
            disabled: readOnly || containsRoot,
            action: () => ops.remove(targets),
        });
    }

    items.push({sep: true});
    items.push({
        label: '复制工作区路径',
        icon: 'copy',
        action: () => { void ops.copyText(ops.displayPath(target), '工作区路径'); },
    });
    items.push({
        label: '复制绝对路径',
        icon: 'copy',
        disabled: !absoluteOf(ops, target),
        action: () => { void ops.copyText(absoluteOf(ops, target), '绝对路径'); },
    });
    items.push({
        label: '在文件管理器中显示',
        icon: 'folder',
        action: () => ops.showInFolder(target),
    });
    return items;
}

/** 打开某节点的右键菜单。 */
export function openMemberMenu(context: MemberMenuContext): void {
    context.openMenu(memberMenuItems(context), context.x, context.y);
}
