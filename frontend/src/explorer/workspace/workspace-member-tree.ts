// explorer/workspace/workspace-member-tree.ts：附加文件夹（成员目录）的文件树。
//
// 这里只做「渲染 + 接线」：行怎么画、点了做什么、快捷键落到哪个动作。
// 真正的判定与文件操作在 core/workspace/workspace-member-ops.ts（引擎）与
// explorer/workspace/workspace-member-ops.ts（界面编排），右键菜单项在
// workspace-member-menu.ts——本文件不复制任何一份逻辑。
import {el} from '../../core/dom.ts';
import {createButton, createIconButton} from '../../core/ui/public.ts';
import type {WorkspaceProfile, WorkspaceReference} from '../../core/workspace/workspace-profile-path.ts';
import {
    memberRelativeName,
    memberRelativeParent,
    type MemberTarget,
} from '../../core/workspace/workspace-member-fs.ts';
import {createWorkspaceMemberWatches, type MemberWatchPort} from './workspace-member-watches.ts';
import {decodeMemberDragPayload, encodeMemberDragPayload} from './workspace-member-clipboard.ts';
import {openMemberMenu, type MemberMenuItem} from './workspace-member-menu.ts';
import type {MemberTreeOps} from './workspace-member-ops.ts';

export type MemberDirectoryEntry = {name: string; relativePath: string; isDir: boolean};
export type MemberDirectoryPage = {entries: MemberDirectoryEntry[]; truncated: boolean};
type DirectoryRequest = {ref: WorkspaceReference; revision: number; limit: number};
export type MemberTreeDependencies = {
    browse: (request: DirectoryRequest) => Promise<MemberDirectoryPage>;
    copyPath: (path: string) => void;
    preview?: (ref: WorkspaceReference, revision: number, path: string) => Promise<void>;
    // 正常打开：交给常规编辑器（可编辑、可保存、标签页复用）。缺失时才退回只读预览。
    open?: (ref: WorkspaceReference, revision: number, path: string) => void;
    watch?: MemberWatchPort;
    // 文件管理操作口（新建 / 重命名 / 删除 / 剪贴板 / 拖放）。缺失时树只读。
    ops?: MemberTreeOps;
    // 宿主右键菜单入口（应用统一的右键菜单实例）。
    openMenu?: (items: MemberMenuItem[], x: number, y: number) => void;
    // 全局只读模式：写盘动作置灰。
    readOnly?: () => boolean;
};
type Source = {ref: WorkspaceReference; revision: number; alias: string};
type Row = {element: HTMLElement; dir?: Branch; rename(label: string): void; target?: MemberTarget};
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

/** 选中项的稳定键：成员 ID + 节点类型 + 根内相对路径。 */
function targetKey(target: MemberTarget): string {
    return target.ref.rootId + '|' + (target.isDir ? 'd:' : 'f:') + target.relativePath;
}

// Editable legacy explorer actions do not recognize these independent rows.
// Local notifications reconcile one expanded folder; they never rebuild the
// panel, open a preview, change the workspace, or traverse unopened folders.
export function createWorkspaceMemberTree(deps: MemberTreeDependencies) {
    const panel = el('section', 'workspace-member-tree');
    panel.setAttribute('aria-label', '附加文件夹');
    const watches = createWorkspaceMemberWatches(deps.watch);
    const open = new Set<Branch>();
    const roots: Branch[] = [];
    // 多选：键 → 目标。顺序即选择顺序（Shift 连选按树的显示顺序补齐）。
    const selection = new Map<string, MemberTarget>();
    // 行元素索引：键 → 元素（选中态、定位滚动用）。
    const rowElements = new Map<string, HTMLElement>();
    // 元素 → 目标节点（右键菜单定位用；不用 data 属性，避免改名后残留旧载荷）。
    const targetByElement = new Map<HTMLElement, MemberTarget>();
    let anchorKey = '';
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

    /** 全部分支（含未展开的子目录），用于刷新与选中态同步。 */
    function allBranches(): Branch[] {
        const out: Branch[] = [];
        const walk = (branch: Branch) => {
            out.push(branch);
            for (const row of branch.rows.values()) if (row.dir) walk(row.dir);
        };
        for (const root of roots) walk(root);
        return out;
    }

    function applySelectionClasses(): void {
        for (const [key, element] of rowElements) {
            element.classList.toggle('selected', selection.has(key));
        }
    }

    function setSelection(targets: MemberTarget[], anchor?: string): void {
        selection.clear();
        for (const target of targets) selection.set(targetKey(target), target);
        anchorKey = anchor ?? (targets.length ? targetKey(targets[targets.length - 1]) : '');
        applySelectionClasses();
    }

    function selectedTargets(): MemberTarget[] {
        return [...selection.values()];
    }

    /** 目录节点（含成员根）自身作为目标。 */
    function branchTarget(branch: Branch): MemberTarget {
        return {
            ref: {...branch.ref},
            alias: branch.alias,
            relativePath: branch.ref.relativePath,
            name: branch.ref.relativePath ? memberRelativeName(branch.ref.relativePath) : branch.alias,
            isDir: true,
        };
    }

    /** 粘贴目标：选中的目录本身；选中的文件则用它的父目录；没有选择用成员根。 */
    function pasteDestination(): WorkspaceReference | undefined {
        const targets = selectedTargets();
        if (targets.length === 1) {
            const only = targets[0];
            if (only.isDir) return {...only.ref};
            return {...only.ref, relativePath: memberRelativeParent(only.relativePath)};
        }
        if (targets.length > 1) {
            const first = targets[0];
            return {...first.ref, relativePath: memberRelativeParent(first.relativePath)};
        }
        const root = roots[0];
        return root ? {...root.ref} : undefined;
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
        installDropTarget(details, branch);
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
        for (const child of branch.rows.values()) {
            if (child.dir) release(child.dir);
            if (child.target) {
                rowElements.delete(targetKey(child.target));
                targetByElement.delete(child.element);
            }
        }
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
        const target: MemberTarget = {
            ref,
            alias: branch.alias,
            relativePath: entry.relativePath,
            name: entry.name,
            isDir: entry.isDir,
        };
        const key = targetKey(target);
        if (entry.isDir) {
            const label = branch.alias + ' · ' + entry.name;
            const dir = makeDirectory(label, {ref, revision: branch.revision, alias: branch.alias}, branch);
            const row: Row = {element: dir.details, dir, target, rename: next => {
                const text = branch.alias + ' · ' + next;
                if (dir.summary.textContent !== text) dir.summary.textContent = text;
                dir.reload.setAttribute('aria-label', '刷新 ' + text);
            }};
            dir.summary.addEventListener('click', (event) => {
                selectFromPointer(event, target);
            });
            dir.summary.draggable = true;
            dir.summary.addEventListener('dragstart', (event) => {
                writeDragPayload(event as DragEvent, [target]);
            });
            rowElements.set(key, dir.summary);
            targetByElement.set(dir.details, target);
            return row;
        }
        const displayPath = branch.alias + '::' + entry.relativePath;
        const row = el('div', 'workspace-member-file-row');
        const item = createButton({
            label: entry.name, appearance: 'plain', className: 'workspace-member-file', onClick: (event) => {
                // 正常打开优先：可编辑、可保存、复用标签页；没有 open 能力时才退回只读预览。
                selectFromPointer(event, target);
                if (deps.open) deps.open(ref, branch.revision, displayPath);
                else if (deps.preview) void deps.preview(ref, branch.revision, displayPath);
                else deps.copyPath(displayPath);
            },
        });
        item.title = (deps.open || deps.preview ? '打开 ' : '复制工作区路径 ') + displayPath;
        item.draggable = true;
        item.addEventListener('dragstart', (event) => {
            writeDragPayload(event as DragEvent, [target]);
        });
        row.append(item, createIconButton({
            icon: 'copy', appearance: 'plain', accessibleName: '复制工作区路径 ' + displayPath,
            onClick: () => deps.copyPath(displayPath),
        }));
        const result: Row = {element: row, target, rename: label => { if (item.textContent !== label) item.textContent = label; }};
        rowElements.set(key, row);
        targetByElement.set(row, target);
        return result;
    }

    /** 写拖放载荷：只认本应用自己的载荷，外部拖入一律忽略。 */
    function writeDragPayload(drag: DragEvent, targets: MemberTarget[]): void {
        try {
            drag.dataTransfer?.setData('text/plain', encodeMemberDragPayload(targets));
            if (drag.dataTransfer) drag.dataTransfer.effectAllowed = 'move';
        } catch (e) {
            // 忽略原因：部分环境不允许写 dataTransfer，拖放会退化为无效拖动，不影响其它操作。
        }
    }

    /** 点选：普通点击替换选择，Ctrl 点切换，Shift 点按显示顺序连选。 */
    function selectFromPointer(event: MouseEvent, target: MemberTarget): void {
        const key = targetKey(target);
        if (event.ctrlKey || event.metaKey) {
            if (selection.has(key)) selection.delete(key);
            else selection.set(key, target);
            anchorKey = key;
            applySelectionClasses();
            return;
        }
        if (event.shiftKey && anchorKey) {
            const ordered = visibleOrder();
            const from = ordered.findIndex(item => targetKey(item) === anchorKey);
            const to = ordered.findIndex(item => targetKey(item) === key);
            if (from >= 0 && to >= 0) {
                const [start, end] = from <= to ? [from, to] : [to, from];
                selection.clear();
                for (let i = start; i <= end; i += 1) selection.set(targetKey(ordered[i]), ordered[i]);
                applySelectionClasses();
                return;
            }
        }
        setSelection([target]);
    }

    /** 当前可见节点（按树的显示顺序），用于 Shift 连选。 */
    function visibleOrder(): MemberTarget[] {
        const out: MemberTarget[] = [];
        const walk = (branch: Branch) => {
            if (!branch.details.open && branch.parent) return;
            out.push(branchTarget(branch));
            for (const row of branch.rows.values()) {
                if (row.dir) walk(row.dir);
                else if (row.target) out.push(row.target);
            }
        };
        for (const root of roots) walk(root);
        return out;
    }

    function installDropTarget(element: HTMLElement, branch: Branch): void {
        // 嵌套目录的 details 在父 details 内部：不阻断冒泡会让一次 drop 依次命中子目录与父目录
        // 两层监听，同一文件被 move 两次（实测在原目录留下「- 副本」文件）。
        element.addEventListener('dragover', (event) => {
            const drag = event as DragEvent;
            if (!drag.dataTransfer) return;
            drag.preventDefault();
            drag.stopPropagation();
            drag.dataTransfer.dropEffect = 'move';
            element.classList.add('workspace-member-drop-target');
        });
        element.addEventListener('dragleave', (event) => {
            event.stopPropagation();
            element.classList.remove('workspace-member-drop-target');
        });
        element.addEventListener('drop', (event) => {
            const drag = event as DragEvent;
            element.classList.remove('workspace-member-drop-target');
            if (!deps.ops) return;
            const raw = drag.dataTransfer?.getData('text/plain') || '';
            const targets = decodeMemberDragPayload(raw);
            if (!targets || !targets.length) return;
            drag.preventDefault();
            drag.stopPropagation();
            deps.ops.move(targets, {...branch.ref});
        });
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
            if (row.target) {
                rowElements.delete(targetKey(row.target));
                targetByElement.delete(row.element);
            }
            row.element.remove();
        }
        let i = 0;
        for (const row of next.values()) {
            const at = branch.records.children[i++];
            if (at !== row.element) branch.records.insertBefore(row.element, at ?? null);
        }
        branch.rows = next;
        applySelectionClasses();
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
        selection.clear();
        rowElements.clear();
        targetByElement.clear();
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
            const key = targetKey(branchTarget(branch));
            rowElements.set(key, branch.summary);
            targetByElement.set(branch.details, branchTarget(branch));
            branch.summary.addEventListener('click', (event) => {
                selectFromPointer(event, branchTarget(branch));
            });
        }
        applySelectionClasses();
    }

    // —— 变更后刷新受影响的分支 ——
    function refreshForRefs(refs: readonly WorkspaceReference[]): void {
        for (const ref of refs || []) {
            const parent = memberRelativeParent(ref.relativePath);
            for (const branch of allBranches()) {
                if (branch.ref.rootId !== ref.rootId) continue;
                if (branch.ref.relativePath === ref.relativePath || branch.ref.relativePath === parent) {
                    queueRefresh(branch);
                }
            }
        }
    }

    const unsubscribe = deps.ops?.subscribeChanges(refs => refreshForRefs(refs));

    // —— 键盘：Delete / F2 / Ctrl+C / Ctrl+X / Ctrl+V ——
    panel.addEventListener('keydown', (event) => {
        const ops = deps.ops;
        if (!ops) return;
        const node = event.target as HTMLElement | null;
        if (node && /^(INPUT|TEXTAREA|SELECT)$/.test(node.tagName)) return;
        if (event.key === 'Delete') {
            event.preventDefault();
            ops.remove(selectedTargets());
            return;
        }
        if (event.key === 'F2') {
            const targets = selectedTargets();
            if (targets.length !== 1) return;
            event.preventDefault();
            ops.promptRename(targets[0]);
            return;
        }
        if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
        const key = event.key.toLowerCase();
        if (key === 'c') {
            event.preventDefault();
            ops.copy(selectedTargets());
        } else if (key === 'x') {
            event.preventDefault();
            ops.cut(selectedTargets());
        } else if (key === 'v') {
            const dest = pasteDestination();
            if (!dest) return;
            event.preventDefault();
            void ops.paste(dest);
        }
    });

    // 焦点落在成员树时，全局快捷键要让位（成员树自己处理复制 / 剪切 / 粘贴）。
    panel.addEventListener('focusin', () => { panel.dataset.active = '1'; });
    panel.addEventListener('focusout', (event) => {
        const next = (event as FocusEvent).relatedTarget as Node | null;
        if (next && panel.contains(next)) return;
        delete panel.dataset.active;
    });
    panel.addEventListener('pointerdown', () => { panel.dataset.active = '1'; });

    // —— 右键菜单 ——
    panel.addEventListener('contextmenu', (event) => {
        const ops = deps.ops;
        const openMenu = deps.openMenu;
        if (!ops || !openMenu) return;
        const node = event.target as HTMLElement | null;
        let holder: HTMLElement | null = node;
        while (holder && !targetByElement.has(holder)) holder = holder.parentElement;
        if (!holder) return;
        const target = targetByElement.get(holder);
        if (!target) return;
        event.preventDefault();
        const key = targetKey(target);
        if (!selection.has(key)) setSelection([target]);
        openMemberMenu({
            ops,
            target,
            selection: selectedTargets(),
            x: event.clientX,
            y: event.clientY,
            openMenu,
            readOnly: !!(deps.readOnly && deps.readOnly()),
        });
    });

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
        /** 当前选择（宿主可据此同步状态栏等）。 */
        getSelection: () => selectedTargets(),
        /** 定位到成员内的一个文件 / 目录：逐级展开并选中。 */
        async reveal(ref: WorkspaceReference): Promise<boolean> {
            const root = roots.find(item => item.ref.rootId === ref.rootId);
            if (!root) return false;
            root.details.open = true;
            if (!open.has(root)) {
                open.add(root);
                syncWatches();
            }
            await load(root, true);
            const segments = String(ref.relativePath || '').split('/').filter(Boolean);
            let branch = root;
            for (let i = 0; i < segments.length - 1; i += 1) {
                const childRel = branch.ref.relativePath
                    ? branch.ref.relativePath + '/' + segments[i]
                    : segments[i];
                const row = branch.rows.get('dir:' + childRel);
                if (!row?.dir) return false;
                branch = row.dir;
                branch.details.open = true;
                await load(branch, true);
            }
            const last = segments[segments.length - 1];
            if (!last) {
                setSelection([branchTarget(branch)]);
                return true;
            }
            const rel = branch.ref.relativePath ? branch.ref.relativePath + '/' + last : last;
            const row = branch.rows.get('file:' + rel) || branch.rows.get('dir:' + rel);
            if (!row?.target) return false;
            setSelection([row.target]);
            const element = rowElements.get(targetKey(row.target));
            element?.scrollIntoView?.({block: 'nearest'});
            return true;
        },
        reset: render,
        dispose: () => { unsubscribe?.(); },
    };
}
