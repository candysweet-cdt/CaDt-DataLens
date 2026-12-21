// core/workspace/workspace-member-ops.ts：附加目录成员的文件操作引擎。
//
// 引擎只做「判定 + 调文件系统端口」，不含任何界面代码：弹窗、提示、菜单都在
// explorer/workspace 侧的接线层。这样同一份判定能被真实临时目录验证，
// 也能在没有 DOM 的环境里跑。
//
// 端口 MemberFsPort 的语义与 Wails 后端一致（CreateEntry / RenameEntry /
// DeleteEntry / CopyEntry / MoveEntry / SuggestCopyName），生产与测试各接一套实现。
import {
    MEMBER_CROSS_ROOT_MOVE,
    MEMBER_ROOT_PROTECTED,
    memberConflictName,
    memberDirtyDocs,
    memberRelativeParent,
    memberRootGuard,
    memberUniqueTargets,
    memberValidEntryName,
    type MemberClipboard,
    type MemberFsPort,
    type MemberOpenDoc,
    type MemberRef,
    type MemberTarget,
} from './workspace-member-fs.ts';

export type MemberOpsDeps = {
    /** 文件系统操作端口（生产接 Wails 后端，测试接 node:fs） */
    fs: MemberFsPort;
    /** 成员引用 → 真实绝对路径；解析不出来返回空串（调用方据此拒绝，不做猜测） */
    absolutePath: (ref: MemberRef, purpose: 'file' | 'directory') => string;
    /** 当前打开的文档（未保存保护判定用） */
    openDocs: () => readonly MemberOpenDoc[];
    /** 重命名 / 移动后把打开的标签指向新路径（宿主负责改 doc.path） */
    remapPath?: (oldPath: string, newPath: string) => void;
};

export type MemberOpResult = {ok: boolean; message?: string; path?: string};

export type MemberDeleteResult = {
    ok: boolean;
    message?: string;
    /** 'ROOT_PROTECTED' = 选中项里混进了成员根；'DIRTY' = 目标里有未保存的编辑 */
    blocked?: 'ROOT_PROTECTED' | 'DIRTY';
    /** 受影响的未保存文档（DIRTY 时给出，供确认框说明） */
    dirty?: MemberOpenDoc[];
    deleted?: string[];
    failed?: string[];
};

export type MemberPasteResult = {
    ok: boolean;
    message?: string;
    /** 实际落地的新绝对路径 */
    landed?: string[];
    failed?: string[];
    /** 被跳过的项（已在目标目录 / 目标落在自身内部） */
    skipped?: number;
};

function absOf(deps: MemberOpsDeps, target: MemberTarget): string {
    return deps.absolutePath(target.ref, target.isDir ? 'directory' : 'file');
}

/** 绝对路径目标集合（未保存保护判定用）。 */
export function memberAbsTargets(deps: MemberOpsDeps, targets: readonly MemberTarget[]) {
    return memberUniqueTargets(targets).map(target => ({path: absOf(deps, target), isDir: target.isDir}));
}

/**
 * 在成员目录内新建文件 / 文件夹。parent 指向目标目录（成员根或子目录）。
 */
export async function memberCreateEntry(
    deps: MemberOpsDeps, parent: MemberRef, name: string, isDir: boolean,
): Promise<MemberOpResult> {
    if (!memberValidEntryName(name)) return {ok: false, message: '名称无效'};
    const dir = deps.absolutePath(parent, 'directory');
    if (!dir) return {ok: false, message: '目录不可用或已从工作区移除'};
    try {
        const path = await deps.fs.createEntry(dir, String(name).trim(), isDir);
        return {ok: true, path};
    } catch (e) {
        return {ok: false, message: '新建失败：' + ((e as Error)?.message || e)};
    }
}

/**
 * 重命名成员内的文件 / 文件夹。成员根本身不允许重命名。
 * 打开的标签会跟随新路径（remapPath），未保存的编辑不会丢。
 */
export async function memberRenameEntry(
    deps: MemberOpsDeps, target: MemberTarget, newName: string,
): Promise<MemberOpResult & {dirty?: MemberOpenDoc[]}> {
    const guard = memberRootGuard(target.relativePath);
    if (guard) return {ok: false, message: guard};
    if (!memberValidEntryName(newName)) return {ok: false, message: '名称无效'};
    const oldPath = absOf(deps, target);
    if (!oldPath) return {ok: false, message: '目标不可用或已从工作区移除'};
    const dirty = memberDirtyDocs(deps.openDocs(), [{path: oldPath, isDir: target.isDir}]);
    try {
        const path = await deps.fs.renameEntry(oldPath, String(newName).trim());
        deps.remapPath?.(oldPath, path);
        return {ok: true, path, dirty};
    } catch (e) {
        return {ok: false, message: '重命名失败：' + ((e as Error)?.message || e)};
    }
}

/**
 * 删除成员内的文件 / 文件夹（整批）。
 * 选中项里混进成员根 → 整批停止；有未保存的编辑 → 未确认前不删。
 */
export async function memberDeleteEntries(
    deps: MemberOpsDeps, targets: readonly MemberTarget[], opts?: {confirmed?: boolean},
): Promise<MemberDeleteResult> {
    const list = memberUniqueTargets(targets);
    if (!list.length) return {ok: false, message: '没有可删除的项目'};
    if (list.some(target => memberRootGuard(target.relativePath))) {
        return {ok: false, blocked: 'ROOT_PROTECTED', message: MEMBER_ROOT_PROTECTED};
    }
    const absTargets = list.map(target => ({path: absOf(deps, target), isDir: target.isDir}));
    if (absTargets.some(target => !target.path)) {
        return {ok: false, message: '目标不可用或已从工作区移除'};
    }
    const dirty = memberDirtyDocs(deps.openDocs(), absTargets);
    if (dirty.length && !opts?.confirmed) {
        return {ok: false, blocked: 'DIRTY', dirty, message: '目标里有未保存的修改'};
    }
    const deleted: string[] = [];
    const failed: string[] = [];
    for (const target of list) {
        const path = absOf(deps, target);
        try {
            await deps.fs.deleteEntry(path);
            deleted.push(path);
        } catch (e) {
            failed.push(target.name + '：' + ((e as Error)?.message || e));
        }
    }
    return {ok: !failed.length, deleted, failed, dirty};
}

/**
 * 应用内剪贴板内容。剪切（cut）不允许包含成员根。
 */
export function memberClipboardOf(targets: readonly MemberTarget[], cut: boolean): MemberClipboard | null {
    const list = memberUniqueTargets(targets);
    if (!list.length) return null;
    if (cut && list.some(target => memberRootGuard(target.relativePath))) return null;
    return {items: list, cut};
}

/**
 * 粘贴到成员目录（成员根或子目录）。
 * 剪切 = 移动：跨源文件夹一律拒绝（方案要求用复制 + 粘贴）；复制则允许跨源文件夹。
 */
export async function memberPasteEntries(
    deps: MemberOpsDeps, clip: MemberClipboard | null, dest: MemberRef,
): Promise<MemberPasteResult> {
    if (!clip || !clip.items.length) return {ok: false, message: '剪贴板中没有文件'};
    const destAbs = deps.absolutePath(dest, 'directory');
    if (!destAbs) return {ok: false, message: '目标目录不可用或已从工作区移除'};
    if (clip.cut && clip.items.some(item => item.ref.rootId !== dest.rootId)) {
        return {ok: false, message: MEMBER_CROSS_ROOT_MOVE};
    }
    const landed: string[] = [];
    const failed: string[] = [];
    let skipped = 0;
    for (const item of clip.items) {
        const source = absOf(deps, item);
        if (!source) {
            failed.push(item.name + '：源文件不可用');
            continue;
        }
        // 目标落在自身内部（把文件夹粘到它自己里面，或粘到它自己）→ 跳过。
        if (item.isDir && item.ref.rootId === dest.rootId &&
            (dest.relativePath === item.relativePath || isInside(dest.relativePath, item.relativePath))) {
            skipped += 1;
            continue;
        }
        // 剪切到当前所在目录 → 没有变化，跳过。
        if (clip.cut && memberRelativeParent(item.relativePath) === dest.relativePath &&
            item.ref.rootId === dest.rootId) {
            skipped += 1;
            continue;
        }
        const name = await suggestName(deps, destAbs, item.name, item.isDir);
        try {
            const path = clip.cut
                ? await deps.fs.moveEntry(source, destAbs, name)
                : await deps.fs.copyEntry(source, destAbs, name);
            if (clip.cut) deps.remapPath?.(source, path);
            landed.push(path);
        } catch (e) {
            failed.push(item.name + '：' + ((e as Error)?.message || e));
        }
    }
    return {ok: !failed.length, landed, failed, skipped};
}

/**
 * 拖放移动（成员内）。跨源文件夹移动一律拒绝并提示改用复制 + 粘贴。
 */
export async function memberMoveEntries(
    deps: MemberOpsDeps, targets: readonly MemberTarget[], dest: MemberRef,
): Promise<MemberPasteResult & {dirty?: MemberOpenDoc[]}> {
    const list = memberUniqueTargets(targets);
    if (!list.length) return {ok: false, message: '没有可移动的项目'};
    if (list.some(target => memberRootGuard(target.relativePath))) {
        return {ok: false, message: MEMBER_ROOT_PROTECTED};
    }
    if (list.some(target => target.ref.rootId !== dest.rootId)) {
        return {ok: false, message: MEMBER_CROSS_ROOT_MOVE};
    }
    const destAbs = deps.absolutePath(dest, 'directory');
    if (!destAbs) return {ok: false, message: '目标目录不可用或已从工作区移除'};
    const absTargets = list.map(target => ({path: absOf(deps, target), isDir: target.isDir}));
    const dirty = memberDirtyDocs(deps.openDocs(), absTargets);
    const landed: string[] = [];
    const failed: string[] = [];
    let skipped = 0;
    for (const target of list) {
        if (target.relativePath === dest.relativePath) {
            skipped += 1;
            continue;
        }
        if (target.isDir && isInside(dest.relativePath, target.relativePath)) {
            failed.push(target.name + '：不能移动到它自己的子目录里');
            continue;
        }
        const source = absOf(deps, target);
        if (!source) {
            failed.push(target.name + '：源文件不可用');
            continue;
        }
        const name = await suggestName(deps, destAbs, target.name, target.isDir);
        try {
            const path = await deps.fs.moveEntry(source, destAbs, name);
            deps.remapPath?.(source, path);
            landed.push(path);
        } catch (e) {
            failed.push(target.name + '：' + ((e as Error)?.message || e));
        }
    }
    return {ok: !failed.length, landed, failed, skipped, dirty};
}

/** dest 是否落在 dirRel 之内（严格包含，不含自身）。 */
function isInside(destRel: string, dirRel: string): boolean {
    const dir = String(dirRel || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const dest = String(destRel || '').replace(/\\/g, '/').replace(/\/+$/, '');
    if (!dir) return false;
    return dest.toLowerCase().startsWith(dir.toLowerCase() + '/');
}

/** 目标目录里同名怎么办：优先用后端的建议名，后端缺失时本地兜底。 */
async function suggestName(deps: MemberOpsDeps, destAbs: string, name: string, isDir: boolean): Promise<string> {
    if (deps.fs.suggestCopyName) {
        try {
            const suggested = await deps.fs.suggestCopyName(destAbs, name, isDir);
            if (suggested) return suggested;
        } catch {
            // 建议名失败不阻断：落到本地兜底（真实写入仍由后端判定冲突）。
        }
    }
    return memberConflictName(name, []);
}
