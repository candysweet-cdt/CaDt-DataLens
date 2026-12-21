// explorer/workspace/workspace-member-clipboard.ts：附加目录的应用内剪贴板与拖放载荷。
//
// 成员目录有自己的剪贴板语义：复制 / 剪切的目标都带成员身份（rootId + 根内相对路径），
// 粘贴时才按目标目录解析真实绝对路径——这样跨源文件夹复制（允许）与
// 跨源文件夹移动（禁止）能分别判定。
import type {MemberClipboard, MemberTarget} from '../../core/workspace/workspace-member-fs.ts';

/** 拖放载荷的标记：只认本应用自己写的载荷，外部拖入一律忽略。 */
const DRAG_MARKER = 'cadt/workspace-member-drag';

export type MemberClipboardState = MemberClipboard | null;

export function createMemberClipboard() {
    let state: MemberClipboardState = null;
    return {
        get: (): MemberClipboardState => state,
        set: (next: MemberClipboardState): void => { state = next; },
        clear: (): void => { state = null; },
    };
}

/** 拖放载荷 → 文本（放进 dataTransfer）。 */
export function encodeMemberDragPayload(targets: readonly MemberTarget[]): string {
    const items = (targets || []).map(target => ({
        ref: {...target.ref},
        alias: target.alias,
        relativePath: target.relativePath,
        name: target.name,
        isDir: !!target.isDir,
    }));
    return JSON.stringify({marker: DRAG_MARKER, items});
}

/** 文本 → 拖放载荷；不是本应用的载荷或结构不完整时返回 null。 */
export function decodeMemberDragPayload(raw: string): MemberTarget[] | null {
    if (!raw) return null;
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    const payload = parsed as {marker?: unknown; items?: unknown};
    if (payload.marker !== DRAG_MARKER || !Array.isArray(payload.items)) return null;
    const items: MemberTarget[] = [];
    for (const item of payload.items) {
        if (!item || typeof item !== 'object') return null;
        const entry = item as Partial<MemberTarget>;
        const ref = entry.ref;
        if (!ref || typeof ref !== 'object') return null;
        if (typeof ref.rootId !== 'string' || !ref.rootId) return null;
        if (typeof ref.workspaceId !== 'string') return null;
        if (typeof entry.relativePath !== 'string' || typeof entry.name !== 'string') return null;
        items.push({
            ref: {workspaceId: ref.workspaceId, rootId: ref.rootId, relativePath: ref.relativePath || ''},
            alias: typeof entry.alias === 'string' ? entry.alias : '',
            relativePath: entry.relativePath,
            name: entry.name,
            isDir: !!entry.isDir,
        });
    }
    return items.length ? items : null;
}
