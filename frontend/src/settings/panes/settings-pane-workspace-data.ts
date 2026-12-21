// 设置 → 存储与清理 → 工作区数据：当前使用中、已移除保留、历史备份、迁移中断、
// 未知来源的按需清单与受控恢复/导入/重新关联/删除入口。读取与操作全部走宿主绑定。
import {el} from '../../core/dom.ts';
import {WORKSPACE_PROFILE_CHANNEL} from '../../core/storage-keys.ts';
import {createBadge, createButton, createModal, createSelect} from '../../core/ui/public.ts';
import {invalidateWorkspaceDataRoots} from '../../core/workspace/workspace-profile-path.ts';
import {
    confirmDeleteDataDialog, confirmImportDialog, formatDataBytes, formatDataTime, parseImportPreview,
    showDataCompositionDialog,
    type DataSkippedPath, type WorkspaceDataEntry, type WorkspaceDataOverview,
} from '../../core/workspace/workspace-data-ui.ts';
import {trackDestructiveOperation} from '../../core/settings/close-settlement.ts';

const KIND_ORDER = ['active', 'retired', 'backup', 'interrupted', 'unknown'] as const;

export type WorkspaceDataKind = typeof KIND_ORDER[number];

export function groupWorkspaceDataEntries(entries: WorkspaceDataEntry[] | undefined): Record<string, WorkspaceDataEntry[]> {
    const groups: Record<string, WorkspaceDataEntry[]> = {active: [], retired: [], backup: [], interrupted: [], unknown: []};
    for (const entry of Array.isArray(entries) ? entries : []) {
        const kind = KIND_ORDER.includes(entry.kind as WorkspaceDataKind) ? entry.kind : 'unknown';
        groups[kind].push(entry);
    }
    return groups;
}

export function workspaceDataEntryActions(entry: WorkspaceDataEntry): string[] {
    const actions: string[] = ['view', 'composition'];
    if (entry.kind === 'retired') {
        if (entry.canRestore) actions.push('restore');
        if (entry.canImport) actions.push('import');
        if (entry.canRelink) actions.push('relink');
        if (entry.canDelete) actions.push('delete');
    } else if (entry.kind === 'backup') {
        if (entry.canRestore) actions.push('restore');
        if (entry.canDelete) actions.push('delete');
    } else if (entry.kind === 'interrupted' && entry.canDelete) {
        actions.push('delete');
    }
    return actions;
}

export function workspaceDataActionLabel(action: string, entry: WorkspaceDataEntry): string {
    switch (action) {
        case 'view': return '查看位置';
        case 'composition': return '数据组成';
        case 'restore': return entry.kind === 'backup' ? '从备份恢复…' : '恢复';
        case 'import': return '导入到…';
        case 'relink': return '重新关联…';
        case 'delete': return entry.kind === 'interrupted' ? '清理' : '删除';
        default: return action;
    }
}

export function workspaceDataMetaText(entry: WorkspaceDataEntry): string {
    const parts: string[] = [];
    if (entry.location === 'app') parts.push('应用数据目录');
    else if (entry.location === 'project') parts.push('项目目录 .cadt');
    else if (entry.location === 'backup') parts.push('历史备份区');
    else if (entry.location === 'temp') parts.push('迁移临时目录');
    if (entry.files > 0 || entry.bytes > 0) parts.push(`${entry.files} 个文件 · ${formatDataBytes(entry.bytes)}`);
    if (entry.missing) parts.push('位置已不存在');
    return parts.join(' · ') || '—';
}

export function workspaceDataOverviewSummary(entries: WorkspaceDataEntry[] | undefined): string {
    const groups = groupWorkspaceDataEntries(entries);
    const total = Object.values(groups).reduce((sum, list) => sum + list.length, 0);
    if (!total) return '还没有工作区数据。';
    const parts = [`共 ${total} 项`];
    if (groups.active.length) parts.push(`使用中 ${groups.active.length}`);
    if (groups.retired.length) parts.push(`已移除保留 ${groups.retired.length}`);
    if (groups.backup.length) parts.push(`历史备份 ${groups.backup.length}`);
    if (groups.interrupted.length) parts.push(`迁移中断 ${groups.interrupted.length}`);
    if (groups.unknown.length) parts.push(`来源不明 ${groups.unknown.length}`);
    return parts.join(' · ');
}

function basenameOf(path: string): string {
    const trimmed = String(path || '').replace(/[\\/]+$/, '');
    return trimmed.split(/[\\/]/).at(-1) || trimmed;
}

function skippedNotice(skipped: DataSkippedPath[] | undefined, count: number | undefined): string {
    const total = Number(count) || (Array.isArray(skipped) ? skipped.length : 0);
    if (!total) return '';
    const reasons = new Set((skipped || []).map(item => item.reason).filter(Boolean));
    const detail = reasons.size ? `（${[...reasons].slice(0, 2).join('；')}）` : '';
    return `；${total} 个敏感或不可重定位项未自动导入${detail}`;
}

export type WorkspaceDataPaneDeps = {
    backend: Record<string, any>;
    root?: () => string;
    flash: (message: string, error?: boolean) => void;
    enhanceSetSelects?: () => void;
};

export function createWorkspaceDataPane(deps: WorkspaceDataPaneDeps) {
    let refreshButton: HTMLButtonElement | null = null;
    const refreshSlot = document.getElementById('stg-wd-refresh-slot');
    if (refreshSlot && !document.getElementById('stg-wd-refresh')) {
        refreshButton = createButton({label: '刷新', className: 'dlg-btn', onClick: () => void refresh()});
        refreshButton.id = 'stg-wd-refresh';
        refreshSlot.append(refreshButton);
    } else {
        refreshButton = document.getElementById('stg-wd-refresh') as HTMLButtonElement | null;
    }
    const els = {
        summary: document.getElementById('stg-wd-summary'),
        list: document.getElementById('stg-wd-list'),
        refresh: refreshButton,
    };
    const available = !!(els.summary && els.list);
    let overview: WorkspaceDataOverview | null = null;
    let busy = false;
    let busyLabel = '';
    let error = '';
    let generation = 0;
    let loadedOnce = false;

    function notifyChanged() {
        invalidateWorkspaceDataRoots();
        if (typeof BroadcastChannel !== 'undefined') {
            try {
                const channel = new BroadcastChannel(WORKSPACE_PROFILE_CHANNEL);
                channel.postMessage('changed');
                channel.close();
            } catch (e) {
                console.warn('广播工作区数据变更失败', e);
            }
        }
    }

    async function refresh(silent = false) {
        if (!available) return;
        if (!deps.backend.WorkspaceDataOverview) {
            overview = {entries: []};
            error = '当前后端版本不支持工作区数据管理';
            paint();
            return;
        }
        const request = ++generation;
        busy = true;
        error = '';
        paint();
        try {
            const raw: unknown = await deps.backend.WorkspaceDataOverview();
            if (request !== generation) return;
            const entries = (raw && typeof raw === 'object' ? (raw as WorkspaceDataOverview).entries : undefined);
            overview = {entries: Array.isArray(entries) ? entries.filter(entry => entry && typeof entry.key === 'string') : []};
            loadedOnce = true;
        } catch (e) {
            if (request !== generation) return;
            error = '读取工作区数据失败：' + String((e as Error)?.message || e);
            if (!silent) deps.flash(error, true);
        } finally {
            if (request === generation) {
                busy = false;
                paint();
            }
        }
    }

    function activeEntries(): WorkspaceDataEntry[] {
        return groupWorkspaceDataEntries(overview?.entries).active.filter(entry => entry.workspaceId && entry.revision);
    }

    function runAction(entry: WorkspaceDataEntry, action: string) {
        if (busy) return;
        if (action === 'view') {
            void viewLocation(entry);
            return;
        }
        if (action === 'composition') {
            void showDataCompositionDialog(entry);
            return;
        }
        if (action === 'delete') {
            void deleteEntry(entry);
            return;
        }
        if (action === 'restore') {
            if (entry.kind === 'backup') void restoreBackup(entry);
            else void restoreRetired(entry);
            return;
        }
        if (action === 'import') void importIntoWorkspace(entry);
        else if (action === 'relink') void relinkRetired(entry);
    }

    async function viewLocation(entry: WorkspaceDataEntry) {
        const target = entry.viewPath || entry.dataRoot;
        if (!target) {
            deps.flash('没有可查看的数据位置', true);
            return;
        }
        if (!deps.backend.ShowInFolder) {
            deps.flash('当前版本不支持打开位置：' + target, true);
            return;
        }
        try {
            await deps.backend.ShowInFolder(target);
        } catch (e) {
            deps.flash('打开位置失败：' + String((e as Error)?.message || e), true);
        }
    }

    async function withBusy(label: string, run: () => Promise<void>) {
        if (busy) return;
        busy = true;
        busyLabel = label;
        error = '';
        paint();
        try {
            await run();
        } catch (e) {
            deps.flash(String((e as Error)?.message || e), true);
        } finally {
            busy = false;
            busyLabel = '';
            await refresh(true);
        }
    }

    async function restoreRetired(entry: WorkspaceDataEntry) {
        if (!entry.workspaceId || !entry.majorPath) {
            deps.flash('缺少原主目录信息，无法直接恢复；请使用「重新关联」。', true);
            return;
        }
        const draft = {
            id: '', expectedRevision: 0, name: entry.workspaceName || basenameOf(entry.majorPath),
            icon: 'folder', color: 'blue', majorIndex: 0,
            roots: [{id: '', alias: '', path: entry.majorPath}],
        };
        await withBusy('正在恢复原有工作区数据…', async () => {
            const rawPreview = await deps.backend.WorkspacePrepareRestoreData?.(draft, 'retired', entry.workspaceId, false);
            const preview = parseImportPreview(rawPreview);
            if (!preview) throw new Error('未收到恢复预览，请重试');
            if (!(await confirmImportDialog(preview))) {
                await deps.backend.WorkspaceCancelDataMove?.(preview.ticket);
                return;
            }
            const result: any = await deps.backend.WorkspaceApplyRestoreData?.(preview.ticket, draft);
            const skipped = skippedNotice(result?.skipped, result?.skippedCount);
            deps.flash(`已恢复工作区数据${skipped}。已打开设置页外的新工作区配置可继续使用。`);
            notifyChanged();
        });
    }

    async function relinkRetired(entry: WorkspaceDataEntry) {
        if (!entry.workspaceId) return;
        if (!deps.backend.OpenFolderDialog) {
            deps.flash('当前版本不支持选择目录', true);
            return;
        }
        let picked = '';
        try {
            picked = String(await deps.backend.OpenFolderDialog(entry.majorPath || '') || '');
        } catch (e) {
            deps.flash('打开目录选择器失败：' + String((e as Error)?.message || e), true);
            return;
        }
        if (!picked.trim()) return;
        const draft = {
            id: '', expectedRevision: 0, name: entry.workspaceName || basenameOf(picked),
            icon: 'folder', color: 'blue', majorIndex: 0,
            roots: [{id: '', alias: '', path: picked}],
        };
        await withBusy('正在重新关联主目录…', async () => {
            const rawPreview = await deps.backend.WorkspacePrepareRestoreData?.(draft, 'retired', entry.workspaceId, true);
            const preview = parseImportPreview(rawPreview);
            if (!preview) throw new Error('未收到重新关联预览，请重试');
            if (!(await confirmImportDialog(preview))) {
                await deps.backend.WorkspaceCancelDataMove?.(preview.ticket);
                return;
            }
            const result: any = await deps.backend.WorkspaceApplyRestoreData?.(preview.ticket, draft);
            const skipped = skippedNotice(result?.skipped, result?.skippedCount);
            deps.flash(`已重新关联主目录并恢复数据${skipped}。`);
            notifyChanged();
        });
    }

    async function chooseTargetWorkspace(title: string, preferredId?: string): Promise<WorkspaceDataEntry | null> {
        const targets = activeEntries();
        if (!targets.length) {
            deps.flash('没有可用于导入的现有工作区。', true);
            return null;
        }
        return await new Promise(resolve => {
            let settled = false;
            const finish = (value: WorkspaceDataEntry | null) => {
                if (settled) return;
                settled = true;
                modal.close();
                resolve(value);
            };
            const preferredIndex = Math.max(0, targets.findIndex(entry => entry.workspaceId === preferredId));
            let index = preferredIndex;
            const modal = createModal({
                id: 'workspace-data-target', mask: 'auto', ariaLabel: title,
                restoreFocus: true,
                onClose: () => { if (!settled) { settled = true; resolve(null); } },
            });
            const body = el('div', 'wd-dialog');
            body.append(el('p', 'wd-meta', '选择要接收这份数据的工作区；当前数据会先转存为可恢复备份，敏感配置不会自动导入。'));
            const picker = createSelect({
                options: targets.map((entry, i) => ({
                    value: String(i),
                    label: `${entry.workspaceName || '工作区'} · ${entry.files} 个文件 · ${formatDataBytes(entry.bytes)}`,
                    selected: i === preferredIndex,
                })),
                ariaLabel: '目标工作区',
                onChange: () => { index = Math.max(0, Math.min(targets.length - 1, Number(picker.control.value) || 0)); },
            });
            body.append(picker.element);
            const cancel = createButton({label: '取消', onClick: () => finish(null)});
            const ok = createButton({label: '继续', variant: 'primary', onClick: () => finish(targets[index] || null)});
            modal.open({title: '选择目标工作区', body, footer: [cancel, ok]});
        });
    }

    async function importIntoWorkspace(entry: WorkspaceDataEntry) {
        if (!entry.workspaceId) return;
        const target = await chooseTargetWorkspace('导入已有工作区数据', '');
        if (!target?.workspaceId || !target.revision) return;
        await withBusy('正在导入工作区数据…', async () => {
            const rawPreview = await deps.backend.WorkspacePrepareImport?.(target.workspaceId, target.revision, 'retired', entry.workspaceId);
            const preview = parseImportPreview(rawPreview);
            if (!preview) throw new Error('未收到导入预览，请重试');
            if (!(await confirmImportDialog(preview))) {
                await deps.backend.WorkspaceCancelDataMove?.(preview.ticket);
                return;
            }
            const result: any = await deps.backend.WorkspaceApplyImport?.(preview.ticket);
            const skipped = skippedNotice(result?.skipped, result?.skippedCount);
            deps.flash(`已导入到「${target.workspaceName || '工作区'}」${skipped}。`);
            notifyChanged();
        });
    }

    async function restoreBackup(entry: WorkspaceDataEntry) {
        const backupId = entry.key.startsWith('backup:') ? entry.key.slice('backup:'.length) : '';
        if (!backupId) return;
        const target = await chooseTargetWorkspace('从备份恢复工作区数据', entry.workspaceId || '');
        if (!target?.workspaceId || !target.revision) return;
        await withBusy('正在从备份恢复…', async () => {
            const rawPreview = await deps.backend.WorkspacePrepareImport?.(target.workspaceId, target.revision, 'backup', backupId);
            const preview = parseImportPreview(rawPreview);
            if (!preview) throw new Error('未收到恢复预览，请重试');
            if (!(await confirmImportDialog(preview))) {
                await deps.backend.WorkspaceCancelDataMove?.(preview.ticket);
                return;
            }
            const result: any = await deps.backend.WorkspaceApplyImport?.(preview.ticket);
            const skipped = skippedNotice(result?.skipped, result?.skippedCount);
            deps.flash(`已从备份恢复到「${target.workspaceName || '工作区'}」${skipped}。`);
            notifyChanged();
        });
    }

    async function deleteEntry(entry: WorkspaceDataEntry) {
        if (!(await confirmDeleteDataDialog(entry))) return;
        await withBusy('正在删除所选工作区数据…', async () => {
            if (!deps.backend.WorkspaceDataDelete) throw new Error('当前版本不支持删除工作区数据');
            const result = await trackDestructiveOperation('删除工作区数据', () => deps.backend.WorkspaceDataDelete(entry.key));
            deps.flash(String(result?.message || '已删除所选工作区数据'));
            notifyChanged();
        });
    }

    function paint() {
        if (!available || !els.summary || !els.list) return;
        const entries = overview?.entries || [];
        els.summary.textContent = busy
            ? (busyLabel || (overview ? '正在处理工作区数据…' : '正在读取工作区数据…'))
            : (error || (loadedOnce ? workspaceDataOverviewSummary(entries) : '—'));
        els.list.setAttribute('aria-busy', String(busy));
        els.list.textContent = '';
        const groups = groupWorkspaceDataEntries(entries);
        for (const kind of KIND_ORDER) {
            const list = groups[kind];
            if (!list.length) continue;
            const section = el('div', 'stg-wd-group');
            const head = el('div', 'stg-wd-group-head');
            head.append(el('span', 'stg-wd-group-title', kindLabel(kind)), el('span', 'stg-wd-group-count', String(list.length)));
            section.append(head);
            for (const entry of list) section.append(buildRow(entry));
            els.list.append(section);
        }
        if (!busy && !error && loadedOnce && !entries.length) {
            els.list.append(el('div', 'stg-wd-empty', '还没有登记的工作区数据。'));
        }
    }

    function kindLabel(kind: string): string {
        switch (kind) {
            case 'active': return '当前使用中的工作区数据';
            case 'retired': return '已移除工作区保留的数据';
            case 'backup': return '历史迁移备份';
            case 'interrupted': return '迁移中断后可恢复的数据';
            default: return '无法自动确定归属的数据';
        }
    }

    function buildRow(entry: WorkspaceDataEntry): HTMLElement {
        const row = el('div', 'stg-wd-row' + (entry.missing ? ' stg-wd-missing' : ''));
        row.dataset.key = entry.key;
        const main = el('div', 'stg-wd-main');
        const titleLine = el('div', 'stg-wd-title-line');
        titleLine.append(el('span', 'stg-wd-title', entry.workspaceName || '工作区数据'));
        if (entry.kind === 'active') titleLine.append(badge('使用中', 'accent'));
        else if (entry.kind === 'retired') titleLine.append(badge('已移除', 'muted'));
        else if (entry.kind === 'backup') titleLine.append(badge('历史副本', 'warn'));
        else if (entry.kind === 'interrupted') titleLine.append(badge('中断', 'warn'));
        else titleLine.append(badge('来源不明', 'muted'));
        if (entry.missing) titleLine.append(badge('位置已不存在', 'danger'));
        if (entry.importedTo || entry.relinkedTo) titleLine.append(badge(entry.relinkedTo ? '已重新关联' : '已导入新工作区', 'success'));
        main.append(titleLine);
        const metaParts = [workspaceDataMetaText(entry)];
        if (entry.retainedAt) metaParts.push((entry.kind === 'backup' ? '创建：' : '保留：') + formatDataTime(entry.retainedAt));
        if (entry.updatedAt) metaParts.push('更新：' + formatDataTime(entry.updatedAt));
        if (entry.kind === 'backup' && entry.reason) metaParts.push('原因：' + backupReasonLabel(entry.reason));
        main.append(el('div', 'stg-wd-meta', metaParts.filter(Boolean).join(' · ')));
        const pathText = entry.kind === 'retired' || entry.kind === 'backup'
            ? (entry.majorPath ? `原主目录：${entry.majorPath} · ${entry.viewPath || entry.dataRoot || ''}` : (entry.viewPath || entry.dataRoot || ''))
            : (entry.viewPath || entry.dataRoot || '');
        const pathLine = el('div', 'stg-wd-path', pathText);
        pathLine.title = pathText;
        pathLine.tabIndex = 0;
        main.append(pathLine);
        if (entry.notice) main.append(el('div', 'stg-wd-note', entry.notice));
        const actions = el('div', 'stg-wd-actions');
        for (const action of workspaceDataEntryActions(entry)) {
            const label = workspaceDataActionLabel(action, entry);
            const danger = action === 'delete';
            const button = createButton({
                label, appearance: 'plain', disabled: busy,
                className: 'stg-wd-action' + (danger ? ' stg-wd-action-danger' : ''),
                onClick: () => runAction(entry, action),
            });
            button.setAttribute('aria-label', `${label}：${entry.workspaceName || '工作区数据'}`);
            actions.append(button);
        }
        row.append(main, actions);
        return row;
    }

    function badge(text: string, tone: 'accent' | 'success' | 'warn' | 'danger' | 'muted') {
        return createBadge({text, tone});
    }

    function backupReasonLabel(reason: string): string {
        switch (reason) {
            case 'previous-retained':
            case 'retained-replaced': return '迁移覆盖前备份的旧副本';
            case 'current-source-backup': return '冲突时保留的当前数据';
            case 'target-backup': return '来源不明目标数据的受控备份';
            case 'before-import': return '导入前备份的当前工作区数据';
            case 'before-restore-new': return '恢复前备份的目标数据';
            case 'transient-backup': return '中断留下的临时数据备份';
            default: return reason;
        }
    }

    if (els.refresh) els.refresh.addEventListener('click', () => void refresh());

    return {
        available,
        render: () => refresh(),
        refresh: () => refresh(true),
        dispose: () => { generation++; },
        // 纯测试/调试入口
        peek: () => overview,
    };
}
