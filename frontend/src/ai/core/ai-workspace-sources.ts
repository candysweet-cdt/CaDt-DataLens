// ai/core/ai-workspace-sources.ts：工作区多源路径解析与源清单（AI 侧纯逻辑）。
//
// 契约（方案 §4.2 / §4.4）：
//   · 原始输入先分类：识别到「短名::」才走多源解析，绝不先做普通路径归一化
//     （实测 normalizePath 会把 api::src/../../main.go 变成 main.go，前缀与越界一起丢）。
//   · 限定路径解析成真实目标后，真实路径交给原授权链；授权判定不因多源而放宽。
//   · 未知短名、越界、无效路径必须明确拒绝，不得剥前缀回落到主目录。
//   · 普通相对路径永远按主目录解析，单目录工作区不产生任何清单。
import type {WorkspaceProfile, WorkspacePathPurpose} from '../../core/workspace/workspace-profile-path.ts';
// 解析内核统一在 ai-workspace-paths.ts（正向解析 + 反向查名的单一来源），
// 本模块只保留「AI 侧源清单」这一层语义，避免两份解析实现漂移。
import {resolveWorkspacePathBinding, workspaceProfileOf} from './ai-workspace-paths.ts';

export type WorkspaceSourceResult = {
    /** LEGACY = 不是限定路径，调用方按原语义处理。 */
    code: 'OK' | 'LEGACY' | 'REJECTED';
    absolutePath?: string;
    displayPath?: string;
    isMajor?: boolean;
    rootId?: string;
    message?: string;
};

/** 取某个主目录所属的工作区配置；没有配置的传统单目录返回 undefined。 */
export function workspaceProfileForScope(root: string): WorkspaceProfile | undefined {
    return workspaceProfileOf(root);
}

/** 解析一条声明为本地路径的输入。purpose 区分文件与目录（目录允许指向根本身）。 */
export function resolveWorkspaceSourcePath(root: string, raw: unknown, purpose: WorkspacePathPurpose): WorkspaceSourceResult {
    const resolution = resolveWorkspacePathBinding(root, raw, purpose);
    if (resolution.code === 'LEGACY') return {code: 'LEGACY'};
    if (resolution.code === 'REJECTED') return {code: 'REJECTED', message: resolution.message};
    const binding = resolution.binding;
    return {
        code: 'OK', absolutePath: binding.absolutePath, displayPath: binding.displayPath,
        isMajor: binding.isMajor, rootId: binding.rootId,
    };
}

/** 源文件夹的显示名：只取末级目录名，不带盘符与父路径（§4.4 的隐私边界）。 */
export function workspaceSourceDisplayName(path: string): string {
    const parts = String(path || '').replace(/\\/g, '/').replace(/\/+$/, '').split('/');
    return parts[parts.length - 1] || String(path || '');
}

/**
 * 源文件夹清单文本（注入 <workspace_rules>）。单根工作区返回空串——
 * 保持旧行为逐字不变，不新增任何目录清单。
 */
export function workspaceSourceListText(profile: WorkspaceProfile | undefined): string {
    if (!profile || profile.roots.length < 2) return '';
    const major = profile.roots.find(root => root.id === profile.major);
    if (!major) return '';
    const rows = profile.roots.map(root => {
        const mark = root.id === major.id ? ' (primary, the only project root)' : ' (additional folder)';
        return '- ' + root.alias + ' → ' + workspaceSourceDisplayName(root.path) + mark;
    });
    return [
        'Source folders (alias → folder name):',
        ...rows,
        'Paths without a prefix start at ' + major.alias +
            '. Use alias::relative-path to target another folder, e.g. ' +
            major.alias + '::src/config.json for the primary folder and ' +
            (profile.roots.find(root => root.id !== major.id)?.alias || 'other') +
            '::src/config.json for another one; ' +
            (profile.roots.find(root => root.id !== major.id)?.alias || 'other') +
            ':: alone means that folder root.',
        'Only use the prefix in supported path fields. A visible folder is not an authorization to read or write it.',
    ].join('\n');
}

/** 清单的稳定签名：成员集合或修订号变化时必须让系统提示缓存失效。 */
export function workspaceSourceSignature(profile: WorkspaceProfile | undefined): string {
    if (!profile) return '';
    return profile.id + ':' + profile.revision + ':' +
        profile.roots.map(root => root.id + '=' + root.alias).join(',');
}
