// ai/core/ai-workspace-paths.ts：多源工作区的「限定路径往返」层（纯逻辑，无宿主状态）。
//
// 为什么单独一层：限定路径要在**工具输入**、**工具输出**、**工具卡片**、**审批卡**、
// **文件引用**之间往返——同一条路径在各处必须解析成同一个目标，也必须显示成同一个名字。
// 正向（名字 → 目标）与反向（目标 → 名字）共用同一份成员快照
// （core/workspace/workspace-profile-registry.ts），不另存副本，避免两套快照打架。
//
// 显示口径（方案 §4.2 的路径契约）：
//   · 省略前缀 = 主目录；附加目录用「短名::相对路径」。
//   · 主目录内的路径**不显示**短名前缀（工作区相对路径），旧行为逐字不变。
//   · 附加目录内的路径显示为限定名（api::src/x.json）——可直接回填给任意工具。
//   · 不在任何成员内 / 单根工作区 → 返回空串，调用方保留原显示（行为不变）。
//
// 授权口径不变：本模块只做**寻址与显示**，不碰授权。限定路径解析出的真实目标
// 仍交给原授权链（附加目录在范围外就照旧走越界审批链）。
import {
    parseWorkspacePath,
    workspaceCandidateFromCanonicalPath,
    type WorkspacePathPurpose,
    type WorkspaceProfile,
} from '../../core/workspace/workspace-profile-path.ts';
import {workspaceProfileForPath} from '../../core/workspace/workspace-profile-registry.ts';

/** 一条限定路径解析出的**目标绑定**：名字、真实路径、所属成员三者一体。 */
export type WorkspacePathBinding = {
    /** 成员短名（alias）。 */
    alias: string;
    /** 成员 id。 */
    rootId: string;
    /** 成员真实根目录（绝对路径）。 */
    memberRoot: string;
    /** 成员内相对路径（'' = 根本身）。 */
    relativePath: string;
    /** 可回显的限定名（alias::relativePath）。 */
    displayPath: string;
    /** 真实绝对路径（执行侧真正访问的目标）。 */
    absolutePath: string;
    /** 是否主目录成员。 */
    isMajor: boolean;
};

export type WorkspacePathResolution =
    | {code: 'OK'; binding: WorkspacePathBinding}
    /** 不是限定路径，调用方按原语义处理。 */
    | {code: 'LEGACY'}
    /** 未知短名 / 越界 / 无效路径 / 根被当文件目标 → 明确拒绝，不回落主目录。 */
    | {code: 'REJECTED'; message: string};

/** 限定路径的拒绝文案（单一来源：解析层与卡片层共用同一套口径）。 */
export const WORKSPACE_PATH_REJECT_MESSAGES: Record<string, string> = {
    UNSUPPORTED_MEMBER_PATH: '该入口暂不支持附加文件夹路径；请改用主目录下的路径。',
    INVALID_MEMBER_PATH: '限定路径格式无效：短名后必须是该源文件夹内的相对路径。',
    PATH_ESCAPE: '限定路径超出了该源文件夹的范围。',
    ROOT_PROTECTED: '不能把源文件夹根本身当作文件目标。',
    SOURCE_UNAVAILABLE: '找不到该源文件夹（它可能已离线或已被移除）。',
    STALE_REFERENCE: '该引用已过期，请重新选择目标。',
};

/** 取某个主目录所属的工作区配置；没有配置的传统单目录返回 undefined。 */
export function workspaceProfileOf(root: string): WorkspaceProfile | undefined {
    return root ? workspaceProfileForPath(root) : undefined;
}

/**
 * 多源（≥2 成员）工作区才产出限定名；单根工作区返回 undefined——
 * 调用方据此保留旧显示与旧行为（逐字不变）。
 */
export function multiSourceProfileOf(root: string): WorkspaceProfile | undefined {
    const profile = workspaceProfileOf(root);
    return profile && profile.roots.length >= 2 ? profile : undefined;
}

/**
 * 正向解析：限定名 → 真实目标。
 * 输入不含 '::' → LEGACY（不是限定路径，调用方按原语义走）。
 * 解析不了 → REJECTED（绝不剥前缀回落主目录）。
 */
export function resolveWorkspacePathBinding(
    root: string,
    raw: unknown,
    purpose: WorkspacePathPurpose,
): WorkspacePathResolution {
    const text = String(raw == null ? '' : raw).trim().replace(/^["']|["']$/g, '');
    if (!text.includes('::')) return {code: 'LEGACY'};
    return resolveWorkspacePathBindingInProfile(workspaceProfileOf(root), text, purpose);
}

/**
 * 用**显式给定**的成员快照解析限定路径。
 * 群聊等「自带绑定」的调用方必须走这里——不能按根去索引全局快照，
 * 否则就变成从前台窗口继承权限（方案 §4.6 的硬要求）。
 */
export function resolveWorkspacePathBindingInProfile(
    profile: WorkspaceProfile | undefined,
    text: string,
    purpose: WorkspacePathPurpose,
): WorkspacePathResolution {
    if (!text.includes('::')) return {code: 'LEGACY'};
    if (!profile) return {code: 'REJECTED', message: '当前工作区没有多源配置，限定路径不可用。'};
    const result = parseWorkspacePath(profile, text, purpose, true);
    if (result.code === 'LEGACY') return {code: 'LEGACY'};
    if (result.code !== 'OK') {
        return {
            code: 'REJECTED',
            message: WORKSPACE_PATH_REJECT_MESSAGES[result.code] || ('限定路径无法解析：' + text),
        };
    }
    const target = result.target;
    // 成员根归一为正斜杠：绝对路径要与解析层（aiNormalizePath）同形态，
    // 否则同一条路径会出现「根用反斜杠、相对段用正斜杠」的混合形态，比对与展示都会漂。
    const base = target.actualRoot.replace(/\\/g, '/').replace(/\/+$/, '');
    const member = profile.roots.find(item => item.id === target.rootId);
    return {
        code: 'OK',
        binding: {
            alias: member ? member.alias : target.displayPath.split('::')[0],
            rootId: target.rootId,
            memberRoot: base,
            relativePath: target.relativePath,
            displayPath: target.displayPath,
            absolutePath: target.relativePath ? base + '/' + target.relativePath : base,
            isMajor: target.isMajor,
        },
    };
}

/** 绝对路径落在哪个成员根下（多源工作区才有意义）。不在任何成员内 → null。 */
export type WorkspaceMemberHit = {
    alias: string;
    rootId: string;
    memberRoot: string;
    relativePath: string;
    isMajor: boolean;
};

function memberHitOf(profile: WorkspaceProfile, target: any): WorkspaceMemberHit {
    const member = profile.roots.find(item => item.id === target.rootId);
    return {
        alias: member ? member.alias : '',
        rootId: target.rootId,
        memberRoot: target.actualRoot,
        relativePath: target.relativePath,
        isMajor: !!target.isMajor,
    };
}

/**
 * 反向查找：绝对路径 → 所属成员。
 * 文件语义先试（成员根本身不算文件），再退回目录语义（成员根本身是合法目录）。
 */
export function workspaceMemberOf(root: string, absolutePath: string): WorkspaceMemberHit | null {
    const profile = multiSourceProfileOf(root);
    if (!profile || !absolutePath) return null;
    const fileHit = workspaceCandidateFromCanonicalPath(profile, absolutePath, 'file');
    if (fileHit.code === 'OK') return memberHitOf(profile, fileHit.target);
    const dirHit = workspaceCandidateFromCanonicalPath(profile, absolutePath, 'directory');
    if (dirHit.code === 'OK') return memberHitOf(profile, dirHit.target);
    return null;
}

/**
 * 附加目录成员的限定名（api::src/x.json）。
 * **只认附加成员**：主目录与工作区外的路径一律返回空串——
 * 调用方据此保留旧显示，主目录行为逐字不变。
 */
export function workspaceMemberLabel(root: string, absolutePath: string): string {
    const hit = workspaceMemberOf(root, absolutePath);
    if (!hit || hit.isMajor) return '';
    return hit.alias + '::' + hit.relativePath;
}

/**
 * 扫描类工具（glob / search_text）结果的限定前缀。
 * 结果路径相对**扫描起点**，拼回前缀后才是可回填给其它工具的名字：
 *   · 附加成员起点 → 'api::src/'
 *   · 主目录起点   → 'src/'（工作区相对，仍可回填到主目录）
 *   · 不在任何成员内 / 单根工作区 → ''（结果保持旧形态，逐字不变）
 */
export function workspaceScanPrefix(root: string, startAbsolute: string): string {
    const hit = workspaceMemberOf(root, startAbsolute);
    if (!hit) return '';
    const rel = hit.relativePath;
    if (hit.isMajor) return rel ? rel + '/' : '';
    return hit.alias + '::' + rel + (rel ? '/' : '');
}
