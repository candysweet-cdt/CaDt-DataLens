import {el} from '../../core/dom.ts';
import {createButton, createIconButton} from '../../core/ui/public.ts';
import type {WorkspaceProfile, WorkspaceReference} from '../../core/workspace/workspace-profile-path.ts';
import {createWorkspaceMemberWatches, type MemberWatchPort} from './workspace-member-watches.ts';

export type MemberDirectoryEntry = {name: string; relativePath: string; isDir: boolean};
export type MemberDirectoryPage = {entries: MemberDirectoryEntry[]; truncated: boolean};
type DirectoryRequest = {ref: WorkspaceReference; revision: number; limit: number};
type Dependencies = {
    browse: (request: DirectoryRequest) => Promise<MemberDirectoryPage>;
    copyPath: (path: string) => void;
    preview?: (ref: WorkspaceReference, revision: number, path: string) => Promise<void>;
    watch?: MemberWatchPort;
};
type Source = {ref: WorkspaceReference; revision: number; alias: string};
type Row = {element: HTMLElement; dir?: Branch; rename(label: string): void};
type Branch = Source & {
    parent?: Branch;
    details: HTMLDetailsElement;
    summary: HTMLElement;
    records: HTMLElement;
    reload: HTMLButtonElement;
    status: HTMLElement;
    rows: Map<string, Row>;
    loading?: symbol;
    dirty?: boolean;
    timer?: ReturnType<typeof setTimeout>;
    active: () => boolean;
    refresh: () => void;
};
const ENTRY_LIMIT = 256;
const MAX_OPEN_DIRECTORIES = 64;
const CHANGE_DELAY_MS = 120;

function memberError(error: unknown) {
    return typeof error === 'object' && error && 'message' in error && typeof error.message === 'string'
        ? error.message : '目录不可用或配置有变化。';
}

function clearActivity(branch: Branch): void {
    if (branch.timer !== undefined) clearTimeout(branch.timer);
    branch.timer = undefined;
    branch.loading = undefined;
    branch.dirty = false;
    branch.reload.disabled = false;
}

// Editable legacy explorer actions do not recognize these independent rows.
// Local notifications reconcile one expanded folder; they never rebuild the
// panel, open a preview, change the workspace, or traverse unopened folders.
export function createWorkspaceMemberTree(deps: Dependencies) {
    const panel = el('section', 'workspace-member-tree');
    panel.setAttribute('aria-label', '附加文件夹');
    const watches = createWorkspaceMemberWatches(deps.watch);
    const open = new Set<Branch>();
    const roots: Branch[] = [];
    let profile: WorkspaceProfile | undefined;
    let stamp = '';
    let watching = true;

    function syncWatches(retry?: Branch): void {
        watches.sync(watching ? open : [], retry);
    }

    function isActive(branch: Branch): boolean {
        if (!open.has(branch) || !panel.contains(branch.details)) return false;
        for (let node: Branch | undefined = branch; node; node = node.parent) {
            if (!node.details.open) return false;
        }
        return true;
    }

    function makeDirectory(label: string, source: Source, parent?: Branch): Branch {
        const details = document.createElement('details');
        const summary = el('summary', '', label);
        const children = el('div', 'workspace-member-children');
        const records = el('div', 'workspace-member-entries');
        const toolbar = el('div', 'workspace-member-controls');
        const status = el('span', 'workspace-member-status');
        status.setAttribute('role', 'status');
        const reload = createIconButton({
            icon: 'refresh', accessibleName: '刷新 ' + label, appearance: 'plain',
            onClick: () => { syncWatches(branch); void load(branch, false); },
        });
        const branch: Branch = {
            ...source, parent, details, summary, records, status, reload, rows: new Map(),
            active: () => watching && isActive(branch),
            refresh: () => queueRefresh(branch),
        };
        toolbar.append(reload, status);
        children.append(toolbar, records);
        details.append(summary, children);
        details.addEventListener('toggle', () => toggle(branch));
        return branch;
    }

    function toggle(branch: Branch): void {
        if (!panel.contains(branch.details)) return;
        if (!branch.details.open) {
            release(branch);
            branch.records.replaceChildren();
            branch.status.textContent = '';
            syncWatches();
            return;
        }
        if (open.has(branch)) return;
        if (open.size >= MAX_OPEN_DIRECTORIES || (branch.parent && !isActive(branch.parent))) {
            branch.details.open = false;
            return;
        }
        open.add(branch);
        syncWatches();
        void load(branch, false);
    }

    function release(branch: Branch): void {
        open.delete(branch);
        clearActivity(branch);
        for (const child of branch.rows.values()) if (child.dir) release(child.dir);
        branch.rows.clear();
    }

    function queueRefresh(branch: Branch): void {
        if (!branch.active()) return;
        if (branch.loading) {
            branch.dirty = true;
            return;
        }
        if (branch.timer !== undefined) return;
        branch.timer = setTimeout(() => {
            branch.timer = undefined;
            if (branch.active()) void load(branch, true);
        }, CHANGE_DELAY_MS);
    }

    async function load(branch: Branch, silent: boolean): Promise<void> {
        if (!isActive(branch) || branch.loading) return;
        if (branch.timer !== undefined) clearTimeout(branch.timer);
        branch.timer = undefined;
        const token = Symbol();
        branch.loading = token;
        branch.reload.disabled = true;
        if (!silent) branch.status.textContent = '正在读取…';
        try {
            const {ref, revision} = branch;
            const page = await deps.browse({ref, revision, limit: ENTRY_LIMIT});
            if (branch.loading !== token || !isActive(branch)) return;
            reconcile(branch, page.entries);
            const text = page.truncated ? '已达浏览上限，仅显示目录的一部分' : !page.entries.length ? '目录为空' : '';
            if (branch.status.textContent !== text) branch.status.textContent = text;
        } catch (error) {
            if (branch.loading === token && isActive(branch) && !silent) branch.status.textContent = memberError(error);
        } finally {
            if (branch.loading === token) {
                branch.loading = undefined;
                branch.reload.disabled = false;
                if (branch.dirty) {
                    branch.dirty = false;
                    queueRefresh(branch);
                }
            }
        }
    }

    function makeRow(branch: Branch, entry: MemberDirectoryEntry): Row {
        const ref = {...branch.ref, relativePath: entry.relativePath};
        if (entry.isDir) {
            const dir = makeDirectory(entry.name, {ref, revision: branch.revision, alias: branch.alias}, branch);
            return {element: dir.details, dir, rename: label => {
                if (dir.summary.textContent !== label) dir.summary.textContent = label;
                dir.reload.setAttribute('aria-label', '刷新 ' + label);
            }};
        }
        const displayPath = branch.alias + '::' + entry.relativePath;
        const row = el('div', 'workspace-member-file-row');
        const item = createButton({
            label: entry.name, appearance: 'plain', className: 'workspace-member-file', onClick: () => {
                if (deps.preview) void deps.preview(ref, branch.revision, displayPath);
                else deps.copyPath(displayPath);
            },
        });
        item.title = (deps.preview ? '只读预览 ' : '复制工作区路径 ') + displayPath;
        row.append(item, createIconButton({
            icon: 'copy', appearance: 'plain', accessibleName: '复制工作区路径 ' + displayPath,
            onClick: () => deps.copyPath(displayPath),
        }));
        return {element: row, rename: label => { if (item.textContent !== label) item.textContent = label; }};
    }

    function reconcile(branch: Branch, entries: readonly MemberDirectoryEntry[]): void {
        const focused = document.activeElement;
        const ownedFocus = focused instanceof HTMLElement && branch.records.contains(focused);
        const next = new Map<string, Row>();
        for (const entry of entries) {
            const key = (entry.isDir ? 'dir:' : 'file:') + entry.relativePath;
            if (next.has(key)) continue;
            const row = branch.rows.get(key) ?? makeRow(branch, entry);
            row.rename(entry.name);
            next.set(key, row);
        }
        let removedDirectory = false;
        for (const [key, row] of branch.rows) {
            if (next.has(key)) continue;
            if (row.dir) { release(row.dir); removedDirectory = true; }
            row.element.remove();
        }
        let i = 0;
        for (const row of next.values()) {
            const at = branch.records.children[i++];
            if (at !== row.element) branch.records.insertBefore(row.element, at ?? null);
        }
        branch.rows = next;
        if (ownedFocus && document.activeElement === document.body) {
            // Moving an existing DOM node can blur it. Don't steal focus when
            // the user is in another surface, including a file preview.
            const target = focused.isConnected ? focused : branch.summary;
            target.focus({preventScroll: true});
        }
        if (removedDirectory) syncWatches();
    }

    function render(): void {
        for (const root of roots.splice(0)) release(root);
        syncWatches();
        panel.replaceChildren();
        if (!profile) return;
        for (const root of profile.roots) {
            if (root.id === profile.major) continue;
            const branch = makeDirectory(root.alias + ' · 附加文件夹', {
                alias: root.alias, revision: profile.revision,
                ref: {workspaceId: profile.id, rootId: root.id, relativePath: ''},
            });
            roots.push(branch);
            panel.append(branch.details);
        }
    }

    return {
        element: panel,
        setProfile(next?: WorkspaceProfile) {
            const nextStamp = next ? next.id + ':' + next.revision : '';
            if (stamp === nextStamp) return;
            profile = next;
            stamp = nextStamp;
            render();
        },
        setWatching(next: boolean) {
            if (watching === next) return;
            watching = next;
            if (!next) for (const branch of open) {
                if (branch.timer !== undefined) clearTimeout(branch.timer);
                branch.timer = undefined;
                branch.dirty = false;
            }
            syncWatches();
        },
        handleMemberChange: watches.notice,
        reset: render,
    };
}
