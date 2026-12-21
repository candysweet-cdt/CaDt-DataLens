// core/workspace/workspace-profile-registry.ts：工作区配置快照索引（纯前端状态）。
//
// 配置由 shell 域发布，AI 域与其它域都从这里读——域模块之间不互相 import，
// 跨域共享的这份「已保存配置快照」下沉到 core，读侧一律经本模块。
//
// 索引按主目录归一化后的路径键组织：只认主目录，附加目录不会成为索引键
// （附加目录可以被多个工作区引用，按路径索引会张冠李戴）。
import {legacyPathKey} from '../path-key.ts';
import type {WorkspaceProfile} from './workspace-profile-path.ts';

let index = new Map<string, WorkspaceProfile>();
const subscriptions = new Set<() => void>();

/** 发布一份新的工作区配置快照（组合根在配置变化时调用）。 */
export function publishWorkspaceProfiles(profiles: readonly WorkspaceProfile[]): void {
    const next = new Map<string, WorkspaceProfile>();
    for (const p of profiles) {
        const major = p.roots.find(root => root.id === p.major);
        if (major) next.set(legacyPathKey(major.path), p);
    }
    index = next;
    for (const listener of subscriptions) listener();
}

/** 取某个主目录所属的工作区配置；没有配置的传统单目录返回 undefined。 */
export function workspaceProfileForPath(path: string): WorkspaceProfile | undefined {
    if (!path) return undefined;
    return index.get(legacyPathKey(path));
}

/** 订阅配置快照变化（成员增删、修订号变化）。 */
export function observeWorkspaceProfiles(listener: () => void): () => void {
    subscriptions.add(listener);
    return () => { subscriptions.delete(listener); };
}
