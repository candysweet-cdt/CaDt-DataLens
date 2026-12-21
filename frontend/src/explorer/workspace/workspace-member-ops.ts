// explorer/workspace/workspace-member-ops.ts：附加目录文件管理的界面侧编排。
//
// 判定与文件系统调用在 core/workspace/workspace-member-ops.ts（可单测的引擎）；
// 这里只负责「弹窗、提示、剪贴板、变更通知」这些界面动作，
// 并对外暴露成员树需要的操作口（MemberTreeOps）。
import {
    MEMBER_ROOT_PROTECTED,
    memberDisplayPath,
    memberDirtyDocs,
    memberRootGuard,
    memberUniqueTargets,
    type MemberOpenDoc,
    type MemberRef,
    type MemberTarget,
} from '../../core/workspace/workspace-member-fs.ts';
import {
    memberAbsTargets,
    memberClipboardOf,
    memberCreateEntry,
    memberDeleteEntries,
    memberMoveEntries,
    memberPasteEntries,
    memberRenameEntry,
    type MemberOpsDeps,
} from '../../core/workspace/workspace-member-ops.ts';
import {createMemberClipboard} from './workspace-member-clipboard.ts';

export type MemberBackend = {
    CreateEntry?: (dir: string, name: string, isDir: boolean) => Promise<string>;
    RenameEntry?: (path: string, newName: string) => Promise<string>;
    DeleteEntry?: (path: string) => Promise<void>;
    CopyEntry?: (src: string, destDir: string, newName: string) => Promise<string>;
    MoveEntry?: (src: string, destDir: string, newName: string) => Promise<string>;
    SuggestCopyName?: (dir: string, name: string, isDir: boolean) => Promise<string>;
    ShowInFolder?: (path: string) => Promise<void>;
};

export type MemberUiOpsDeps = {
    backend: MemberBackend;
    /** 成员引用 → 真实绝对路径（宿主按工作区配置解析） */
    absolutePath: (ref: MemberRef, purpose: 'file' | 'directory') => string;
    /** 当前打开的文档（未保存保护判定用） */
    openDocs: () => readonly MemberOpenDoc[];
    /** 重命名 / 移动后把打开的标签指向新路径 */
    remapPath?: (oldPath: string, newPath: string) => void;
    /** 名称输入弹窗（宿主统一弹窗，不使用原生 prompt） */
    openNameDialog: (options: {
        title: string; label: string; value?: string; placeholder?: string;
        selectStem?: boolean; okLabel?: string; onSubmit: (value: string) => unknown;
    }) => void;
    /** 确认弹窗（宿主统一弹窗，不使用原生 confirm） */
    openConfirmDialog: (message: string, action: () => unknown, okLabel?: string, title?: string, variant?: string) => void;
    flash: (message: string, error?: boolean) => void;
    /** 打开文件（常规编辑器） */
    openPath?: (path: string) => void;
    /** 复制文本到系统剪贴板（宿主注入，core/clipboard.ts 是唯一实现） */
    copyText?: (text: string, label: string) => unknown;
    /** 只读模式（全局只读锁）下禁用写盘动作 */
    readOnlyMode?: () => boolean;
};

/** 成员树需要的操作口。 */
export type MemberTreeOps = {
    absolutePath: (ref: MemberRef, purpose: 'file' | 'directory') => string;
    displayPath: (target: MemberTarget) => string;
    promptCreate: (parent: MemberRef, isDir: boolean) => void;
    promptRename: (target: MemberTarget) => void;
    remove: (targets: readonly MemberTarget[]) => void;
    copy: (targets: readonly MemberTarget[]) => void;
    cut: (targets: readonly MemberTarget[]) => void;
    paste: (dest: MemberRef) => Promise<void>;
    move: (targets: readonly MemberTarget[], dest: MemberRef) => Promise<void>;
    showInFolder: (target: MemberTarget) => void;
    openTarget: (target: MemberTarget) => void;
    copyText: (text: string, label: string) => unknown;
    /** 变更通知：成员树据此刷新受影响的分支 */
    subscribeChanges: (listener: (refs: MemberRef[]) => void) => () => void;
};

export function createWorkspaceMemberUiOps(deps: MemberUiOpsDeps): MemberTreeOps {
    const clipboard = createMemberClipboard();
    const listeners = new Set<(refs: MemberRef[]) => void>();

    // 绑定缺失时在调用点报错，而不是构造期就崩（构造期抛错会让整个文件树起不来）。
    const engine: MemberOpsDeps = {
        fs: {
            createEntry: (dir, name, isDir) => {
                const fn = deps.backend.CreateEntry;
                if (!fn) throw new Error('当前版本不支持新建');
                return fn(dir, name, isDir);
            },
            renameEntry: (path, name) => {
                const fn = deps.backend.RenameEntry;
                if (!fn) throw new Error('当前版本不支持重命名');
                return fn(path, name);
            },
            deleteEntry: (path) => {
                const fn = deps.backend.DeleteEntry;
                if (!fn) throw new Error('当前版本不支持删除');
                return fn(path);
            },
            copyEntry: (src, dest, name) => {
                const fn = deps.backend.CopyEntry;
                if (!fn) throw new Error('当前版本不支持复制');
                return fn(src, dest, name);
            },
            moveEntry: (src, dest, name) => {
                const fn = deps.backend.MoveEntry;
                if (!fn) throw new Error('当前版本不支持移动');
                return fn(src, dest, name);
            },
            suggestCopyName: deps.backend.SuggestCopyName
                ? (dir, name, isDir) => deps.backend.SuggestCopyName!(dir, name, isDir)
                : undefined,
        },
        absolutePath: deps.absolutePath,
        openDocs: deps.openDocs,
        remapPath: deps.remapPath,
    };

    function notify(refs: MemberRef[]): void {
        for (const listener of listeners) {
            try {
                listener(refs);
            } catch {
                // 忽略原因：单个订阅者刷新失败不应阻断其它订阅者或文件操作本身。
            }
        }
    }

    function readOnly(): boolean {
        return !!(deps.readOnlyMode && deps.readOnlyMode());
    }

    function guardWritable(): boolean {
        if (readOnly()) {
            deps.flash('只读模式下不能修改附加文件夹', true);
            return false;
        }
        return true;
    }

    function promptCreate(parent: MemberRef, isDir: boolean): void {
        if (!guardWritable()) return;
        deps.openNameDialog({
            title: isDir ? '新建文件夹' : '新建文件',
            label: isDir ? '文件夹名称' : '文件名',
            value: '',
            placeholder: isDir ? '例如：config' : '例如：data.json',
            selectStem: !isDir,
            okLabel: '创建',
            onSubmit: async (value: string) => {
                const name = String(value || '').trim();
                const result = await memberCreateEntry(engine, parent, name, isDir);
                if (!result.ok) throw new Error(result.message || '新建失败');
                deps.flash((isDir ? '已新建文件夹：' : '已新建文件：') + name);
                notify([parent]);
                if (!isDir && result.path && deps.openPath) deps.openPath(result.path);
            },
        });
    }

    function promptRename(target: MemberTarget): void {
        if (!guardWritable()) return;
        if (memberRootGuard(target.relativePath)) {
            deps.flash(MEMBER_ROOT_PROTECTED, true);
            return;
        }
        deps.openNameDialog({
            title: target.isDir ? '重命名文件夹' : '重命名文件',
            label: '新名称',
            value: target.name,
            selectStem: !target.isDir,
            okLabel: '重命名',
            onSubmit: async (value: string) => {
                const name = String(value || '').trim();
                if (!name || name === target.name) return;
                const result = await memberRenameEntry(engine, target, name);
                if (!result.ok) throw new Error(result.message || '重命名失败');
                deps.flash('已重命名为：' + name + (result.dirty && result.dirty.length
                    ? '（该文件有未保存的修改，标签已跟随新路径）' : ''));
                notify([target.ref]);
            },
        });
    }

    function remove(targets: readonly MemberTarget[]): void {
        if (!guardWritable()) return;
        const list = memberUniqueTargets(targets);
        if (!list.length) return;
        if (list.some(target => memberRootGuard(target.relativePath))) {
            deps.flash(MEMBER_ROOT_PROTECTED, true);
            return;
        }
        const absTargets = memberAbsTargets(engine, list);
        if (absTargets.some(target => !target.path)) {
            deps.flash('该附加文件夹已失效或路径不可用。', true);
            return;
        }
        const dirty = memberDirtyDocs(deps.openDocs(), absTargets);
        const what = list.length === 1 ? '“' + list[0].name + '”' : '选中的 ' + list.length + ' 个项目';
        const message = dirty.length
            ? what + '已打开且有未保存的修改，删除后这些修改会一并丢失。\n确定移到回收站吗？'
            : what + '将被移到回收站，确定继续吗？';
        deps.openConfirmDialog(message, async () => {
            const result = await memberDeleteEntries(engine, list, {confirmed: true});
            if (!result.ok) {
                deps.flash(result.message || '删除失败', true);
                return;
            }
            deps.flash(list.length > 1 ? '已删除 ' + list.length + ' 个项目' : '已删除：' + list[0].name);
            notify(list.map(target => target.ref));
        }, '删除', '删除', 'danger');
    }

    function copy(targets: readonly MemberTarget[]): void {
        const clip = memberClipboardOf(targets, false);
        if (!clip) {
            deps.flash('没有可复制的项目', true);
            return;
        }
        clipboard.set(clip);
        deps.flash(clip.items.length === 1
            ? '已复制：' + clip.items[0].name
            : '已复制 ' + clip.items.length + ' 项');
    }

    function cut(targets: readonly MemberTarget[]): void {
        if (!guardWritable()) return;
        const clip = memberClipboardOf(targets, true);
        if (!clip) {
            deps.flash(MEMBER_ROOT_PROTECTED, true);
            return;
        }
        clipboard.set(clip);
        deps.flash(clip.items.length === 1 ? '已剪切：' + clip.items[0].name : '已剪切 ' + clip.items.length + ' 项');
    }

    async function paste(dest: MemberRef): Promise<void> {
        if (!guardWritable()) return;
        const clip = clipboard.get();
        if (!clip || !clip.items.length) {
            deps.flash('剪贴板中没有文件', true);
            return;
        }
        const result = await memberPasteEntries(engine, clip, dest);
        if (!result.ok && result.message && result.message.includes('不可用')) {
            deps.flash(result.message, true);
            return;
        }
        if (!result.ok && !result.landed?.length) {
            deps.flash(result.message || '粘贴失败', true);
            return;
        }
        if (result.failed?.length) {
            deps.flash('已粘贴 ' + (result.landed?.length || 0) + ' 项，' + result.failed.length + ' 项失败：' + result.failed[0], true);
        } else {
            deps.flash((clip.cut ? '已移动 ' : '已粘贴 ') + (result.landed?.length || 0) + ' 项');
        }
        if (clip.cut) clipboard.clear();
        notify([dest]);
    }

    async function move(targets: readonly MemberTarget[], dest: MemberRef): Promise<void> {
        if (!guardWritable()) return;
        const result = await memberMoveEntries(engine, targets, dest);
        if (!result.ok && !result.landed?.length) {
            deps.flash(result.message || '移动失败', true);
            return;
        }
        if (result.failed?.length) {
            deps.flash('已移动 ' + (result.landed?.length || 0) + ' 项，' + result.failed.length + ' 项失败：' + result.failed[0], true);
        } else {
            deps.flash('已移动 ' + (result.landed?.length || 0) + ' 项');
        }
        notify([dest]);
    }

    function showInFolder(target: MemberTarget): void {
        const path = deps.absolutePath(target.ref, target.isDir ? 'directory' : 'file');
        if (!path) {
            deps.flash('该附加文件夹已失效或路径不可用。', true);
            return;
        }
        if (!deps.backend.ShowInFolder) {
            deps.flash('当前版本不支持在文件管理器中显示', true);
            return;
        }
        void deps.backend.ShowInFolder(path).catch((e: unknown) => {
            deps.flash('打开文件位置失败：' + ((e as Error)?.message || e), true);
        });
    }

    function openTarget(target: MemberTarget): void {
        if (target.isDir) return;
        const path = deps.absolutePath(target.ref, 'file');
        if (!path) {
            deps.flash('该附加文件夹已失效或路径不可用。', true);
            return;
        }
        if (deps.openPath) deps.openPath(path);
    }

    return {
        absolutePath: deps.absolutePath,
        displayPath: (target) => memberDisplayPath(target.alias, target.relativePath),
        promptCreate,
        promptRename,
        remove,
        copy,
        cut,
        paste: (dest) => paste(dest),
        move: (targets, dest) => move(targets, dest),
        showInFolder,
        openTarget,
        copyText: (text, label) => (deps.copyText ? deps.copyText(text, label) : undefined),
        subscribeChanges: (listener) => {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
    };
}

