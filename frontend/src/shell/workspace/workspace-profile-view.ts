import type {WorkspaceProfile, WorkspaceReference} from '../../core/workspace/workspace-profile-path.ts';
import {legacyPathKey} from '../../core/path-key.ts';
import {IS_WINDOWS} from '../../core/platform/platform.ts';

export type MemberDirectoryEntry = {name: string; relativePath: string; isDir: boolean};
export type MemberDirectoryPage = {entries: MemberDirectoryEntry[]; truncated: boolean};
export type MemberDirectoryRequest = {ref: WorkspaceReference; revision: number; limit: number};
type MemberWatchRequest = {ref: WorkspaceReference; revision: number; token: string};
type WatchPort = {WorkspaceWatchMembers?: (epoch: number, requests: MemberWatchRequest[]) => Promise<unknown>};

export async function watchWorkspaceMembers(backend: WatchPort, epoch: number, requests: MemberWatchRequest[]) {
    const reply: unknown = await backend.WorkspaceWatchMembers?.(epoch, requests);
    if (!Array.isArray(reply) || reply.length > requests.length) return [];
    const pending = new Set(requests.map(req => req.token));
    return reply.filter((token): token is string => typeof token === 'string' && pending.delete(token));
}

type BrowsePort = {WorkspaceBrowseFolder?: (ref: WorkspaceReference, revision: number, limit: number) => Promise<unknown>};

let index = new Map<string, WorkspaceProfile>();
const subscriptions = new Set<() => void>();

export function publishWorkspaceProfiles(profiles: readonly WorkspaceProfile[]) {
    const next = new Map<string, WorkspaceProfile>();
    for (const p of profiles) {
        const major = p.roots.find(root => root.id === p.major);
        if (major) next.set(legacyPathKey(major.path), p);
    }
    index = next;
    for (const listener of subscriptions) listener();
}

export function workspaceProfileForPath(path: string): WorkspaceProfile | undefined {
    return index.get(legacyPathKey(path));
}

function gitHintPathKey(path: string, isWindows: boolean): string {
    // Only fold verified Windows drive/UNC syntax. POSIX names preserve their case.
    const windowsAbsolute = /^(?:[a-z]:[\\/]|[\\/]{2}[^?./\\][^/\\]*[\\/][^/\\]+)/i;
    if (isWindows && windowsAbsolute.test(path)) return legacyPathKey(path);
    return path.startsWith('/') ? path.replace(/\/+$/, '') : '';
}

// Display only: recheck the profile's main directory because its legacy index folds case.
export function workspaceQuickGitMainOnlyHint(viewRoot: string, gitRoot: string, isWindows = IS_WINDOWS): boolean {
    const view = gitHintPathKey(viewRoot, isWindows);
    if (!view || view !== gitHintPathKey(gitRoot, isWindows)) return false;
    const profile = workspaceProfileForPath(viewRoot);
    const major = profile?.roots.find(root => root.id === profile.major);
    return !!profile && !!major && gitHintPathKey(major.path, isWindows) === view
        && profile.roots.some(root => root.id !== profile.major);
}

export function observeWorkspaceProfiles(listener: () => void) {
    subscriptions.add(listener);
    return () => subscriptions.delete(listener);
}

function isDirectoryEntry(raw: unknown): raw is MemberDirectoryEntry {
    if (!raw || typeof raw !== 'object') return false;
    const entry = raw as Partial<MemberDirectoryEntry>;
    return typeof entry.name === 'string' && typeof entry.relativePath === 'string' && typeof entry.isDir === 'boolean';
}

export async function browseWorkspaceFolder(backend: BrowsePort, req: MemberDirectoryRequest): Promise<MemberDirectoryPage> {
    const answer: unknown = await backend.WorkspaceBrowseFolder?.(req.ref, req.revision, req.limit);
    if (answer && typeof answer === 'object') {
        const page = answer as Partial<MemberDirectoryPage> & Partial<WorkspaceReference> & {revision?: number};
        if (Array.isArray(page.entries) && page.entries.every(isDirectoryEntry) &&
            typeof page.truncated === 'boolean' && page.workspaceId === req.ref.workspaceId &&
            page.rootId === req.ref.rootId && page.relativePath === req.ref.relativePath &&
            page.revision === req.revision && page.entries.length <= req.limit) {
            return {entries: page.entries, truncated: page.truncated};
        }
    }
    throw new Error('没有收到对应目录的浏览结果，请重试。');
}
