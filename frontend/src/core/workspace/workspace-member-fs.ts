// core/workspace/workspace-member-fs.ts：附加目录成员文件管理的纯逻辑层。
//
// 这里只回答「路径怎么拼、目标是谁、要不要拦」，不碰 DOM、不碰后端绑定，
// 因此可以用真实临时目录直接验证（测试用 node:fs 实现 MemberFsPort）。
//
// 语义前提（docs/finished-plans/multi-root-workspace.md §3.3 / §4.2）：
//   · 成员根（relativePath 为空）是顶层项：可以往里新建，不能被重命名 / 删除 / 移动；
//   · 源文件夹之间可以「复制后粘贴」，不能「移动」（剪切 / 拖放都算移动）；
//   · 删除 / 移动 / 重命名前都要先看打开的标签有没有未保存修改。
import {fsPathContains, fsPathEquals, legacyPathKey} from '../path-key.ts';

/** 成员引用：工作区 ID + 成员 ID + 成员根内相对路径。 */
export type MemberRef = {workspaceId: string; rootId: string; relativePath: string};

/** 一个可选中的成员节点（文件 / 文件夹 / 成员根本身）。 */
export type MemberTarget = {
    ref: MemberRef;
    /** 成员短名（别名），用于展示与跨源文件夹判定 */
    alias: string;
    /** 成员根内的相对路径（正斜杠分隔；成员根为空串） */
    relativePath: string;
    /** 末级名字（成员根用短名） */
    name: string;
    isDir: boolean;
};

/**
 * 文件系统操作端口。生产环境接 Wails 后端（CreateEntry / RenameEntry / …），
 * 测试环境接 node:fs —— 两侧语义一致，所以同一份判定逻辑能被真实文件系统验证。
 */
export type MemberFsPort = {
    createEntry(dir: string, name: string, isDir: boolean): Promise<string>;
    renameEntry(path: string, newName: string): Promise<string>;
    deleteEntry(path: string): Promise<void>;
    copyEntry(src: string, destDir: string, newName: string): Promise<string>;
    moveEntry(src: string, destDir: string, newName: string): Promise<string>;
    suggestCopyName?(dir: string, name: string, isDir: boolean): Promise<string>;
};

/** 打开中的文档（未保存保护判定用）。 */
export type MemberOpenDoc = {path?: string; name?: string; dirty?: boolean};

/** 绝对路径目标（判定「某个打开的标签是否落在目标里」用）。 */
export type MemberAbsTarget = {path: string; isDir: boolean};

/** 应用内剪贴板内容。 */
export type MemberClipboard = {items: MemberTarget[]; cut: boolean};

export const MEMBER_ROOT_PROTECTED = '成员根目录不能重命名、删除或移动';
export const MEMBER_CROSS_ROOT_MOVE = '不能在源文件夹之间移动文件，请改用复制后粘贴。';

/** 成员根内的相对路径 → 末级名字。 */
export function memberRelativeName(rel: string): string {
    const text = String(rel || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const i = text.lastIndexOf('/');
    return i >= 0 ? text.slice(i + 1) : text;
}

/** 成员根内的相对路径 → 父目录的相对路径（顶层返回空串）。 */
export function memberRelativeParent(rel: string): string {
    const text = String(rel || '').replace(/\\/g, '/').replace(/\/+$/, '');
    const i = text.lastIndexOf('/');
    return i >= 0 ? text.slice(0, i) : '';
}

/** 父目录相对路径 + 名字 → 子项相对路径。 */
export function memberRelativeChild(parent: string, name: string): string {
    const base = String(parent || '').replace(/\\/g, '/').replace(/\/+$/, '');
    return base ? base + '/' + name : name;
}

/** 是否是成员根本身（相对路径为空）。 */
export function memberIsRoot(rel: string): boolean {
    return String(rel || '').replace(/\\/g, '/').replace(/\/+$/, '').length === 0;
}

/** 成员根保护：非空返回拒绝理由，空串表示放行。 */
export function memberRootGuard(rel: string): string {
    return memberIsRoot(rel) ? MEMBER_ROOT_PROTECTED : '';
}

/** 名字是否可用作单级条目名（不含路径分隔符、不为空）。 */
export function memberValidEntryName(name: string): boolean {
    const text = String(name || '').trim();
    return !!text && !/[\\/]/.test(text) && text !== '.' && text !== '..';
}

/**
 * 目标去重，并丢掉「已选父目录」的子项（拖动 / 删除父目录已经带走子项）。
 * 根目录行一旦混入，整批停止 —— 由调用方检查 memberRootGuard。
 */
export function memberUniqueTargets(targets: readonly MemberTarget[]): MemberTarget[] {
    const unique: MemberTarget[] = [];
    for (const target of targets) {
        if (!target) continue;
        const dup = unique.some(other => other.ref.rootId === target.ref.rootId &&
            legacyPathKey(other.relativePath) === legacyPathKey(target.relativePath));
        if (dup) continue;
        unique.push(target);
    }
    return unique.filter(target => !unique.some(other => other !== target && other.isDir &&
        other.ref.rootId === target.ref.rootId &&
        legacyPathKey(other.relativePath) !== legacyPathKey(target.relativePath) &&
        fsPathContains(other.relativePath, target.relativePath)));
}

/**
 * 找出「落在目标里且有未保存修改」的打开文档。
 * 文件目标按路径相等匹配；目录目标按「目录包含该路径」匹配。
 */
export function memberDirtyDocs(docs: readonly MemberOpenDoc[], targets: readonly MemberAbsTarget[]): MemberOpenDoc[] {
    const hit: MemberOpenDoc[] = [];
    for (const doc of docs || []) {
        if (!doc || !doc.path || !doc.dirty) continue;
        const matched = targets.some(target =>
            target.isDir ? fsPathContains(target.path, doc.path!) : fsPathEquals(target.path, doc.path!));
        if (matched) hit.push(doc);
    }
    return hit;
}

/** 目标里是否包含打开且未保存的文档（布尔版，UI 只需要「要不要拦」）。 */
export function memberHasDirtyDocs(docs: readonly MemberOpenDoc[], targets: readonly MemberAbsTarget[]): boolean {
    return memberDirtyDocs(docs, targets).length > 0;
}

/** 冲突时的备用名字：config.json → config (1).json。 */
export function memberConflictName(base: string, taken: Iterable<string>): string {
    const keys = new Set(Array.from(taken || [], key => legacyPathKey(key)));
    if (!keys.has(legacyPathKey(base))) return base;
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : '';
    let i = 1;
    while (keys.has(legacyPathKey(stem + ' (' + i + ')' + ext))) i += 1;
    return stem + ' (' + i + ')' + ext;
}

/** 跨源文件夹移动的拦截理由（同源文件夹返回空串）。 */
export function memberCrossRootMoveReason(sourceAlias: string, destAlias: string): string {
    if (sourceAlias === destAlias) return '';
    return MEMBER_CROSS_ROOT_MOVE;
}

/** 展示用的工作区路径：api::src/config.json。 */
export function memberDisplayPath(alias: string, rel: string): string {
    return String(alias || '') + '::' + String(rel || '').replace(/\\/g, '/');
}

/**
 * 同名标签的区分名：api · config.json。
 * 前缀放在扩展名之前，扩展名识别（图标 / 语法 / 表格视图）不受影响。
 */
export function memberTabName(alias: string, name: string): string {
    const text = String(name || '');
    return alias ? alias + ' · ' + text : text;
}
