// 工作区数据生命周期对话框：迁移旧副本确认、冲突差异与保留侧选择、发现旧数据恢复、
// 导入/备份恢复确认、数据组成与二次确认删除。只做界面，不直接改磁盘。
import {el} from '../dom.ts';
import {formatBytes, formatFullTime} from '../humanize.ts';
import {createBadge, createButton, createModal, createSegmentedControl, createSelect} from '../ui/public.ts';

export type DataSummaryView = {
    exists?: boolean; files: number; bytes: number; updatedAt?: number; digest?: string;
};
export type DataDiffEntry = {
    path: string; change: string; category?: string; categoryLabel?: string; sensitive?: boolean;
    currentBytes?: number; targetBytes?: number; currentUpdatedAt?: number; targetUpdatedAt?: number;
};
export type DataConflictInfo = {
    status?: string; modifiedSinceRetained?: boolean;
    addedCount: number; modifiedCount: number; removedCount: number; sameCount: number;
    added?: DataDiffEntry[]; modified?: DataDiffEntry[]; removed?: DataDiffEntry[];
    truncated?: boolean; categories?: DataCategoryStat[]; current?: DataSummaryView; target?: DataSummaryView;
    retainedAt?: number; notice?: string;
};
export type DataCategoryStat = {key: string; label: string; files: number; bytes: number; sensitive?: boolean};
export type DataMovePreview = {
    ticket: string; from: string; to: string; files: number; bytes: number;
    retained: boolean; adoptCopy: boolean; reservedId?: string; adopt?: boolean;
    status?: string; notice?: string; canReplace?: boolean; canUseTarget?: boolean;
    source?: DataSummaryView; target?: DataSummaryView; retainedAt?: number; conflict?: DataConflictInfo;
};
export type RetiredDataCandidate = {
    workspaceId: string; workspaceName?: string; majorPath: string; location?: string; dataRoot?: string;
    files: number; bytes: number; updatedAt?: number; retainedAt?: number;
    categories?: DataCategoryStat[]; sensitiveCount?: number; notice?: string;
};
export type DataSkippedPath = {path: string; reason: string};
export type DataImportPreview = {
    ticket: string; sourceKind: string; sourceId: string; sourceName?: string;
    targetWorkspaceId?: string; targetRevision?: number; targetName?: string;
    from: string; to: string; files: number; bytes: number;
    source?: DataSummaryView; target?: DataSummaryView; targetFiles?: number; targetBytes?: number;
    skipped?: DataSkippedPath[]; skippedCount?: number; needsBackup?: boolean;
    conflict?: DataConflictInfo; notice?: string; reservedId?: string; relink?: boolean;
    sourceLocation?: string; targetLocation?: string;
};
export type DataImportResult = {
    profile?: {id?: string; revision?: number; name?: string};
    backupId?: string; files?: number; bytes?: number; skipped?: DataSkippedPath[];
    skippedCount?: number; targetRoot?: string; notice?: string;
};
export type WorkspaceDataEntry = {
    key: string; kind: string; status: string; workspaceId?: string; revision?: number; workspaceName?: string;
    location?: string; majorPath?: string; dataRoot?: string; viewPath?: string;
    files: number; bytes: number; updatedAt?: number; retainedAt?: number; reason?: string;
    categories?: DataCategoryStat[]; sensitiveCount?: number; missing?: boolean;
    approx?: boolean; notice?: string; importedTo?: string; importedAt?: number; relinkedTo?: string;
    canRestore?: boolean; canImport?: boolean; canRelink?: boolean; canDelete?: boolean;
};
export type WorkspaceDataOverview = {entries?: WorkspaceDataEntry[]; generatedAt?: number};
export type DataDeleteResult = {key?: string; freedFiles?: number; freedBytes?: number; message?: string};

export function formatDataBytes(bytes: unknown): string {
    return formatBytes(Number(bytes) || 0);
}

export function formatDataTime(ts: unknown): string {
    const value = Number(ts) || 0;
    if (!value) return '—';
    return formatFullTime(value).slice(0, 16);
}

export function dataSummaryText(summary: DataSummaryView | undefined): string {
    const files = Math.max(0, Number(summary?.files) || 0);
    const bytes = Math.max(0, Number(summary?.bytes) || 0);
    return `文件 ${files} 个 · ${formatDataBytes(bytes)}`;
}

export function dataDiffSummaryText(conflict: DataConflictInfo | undefined): string {
    if (!conflict) return '';
    return `新增 ${Number(conflict.addedCount) || 0} 个文件 · 修改 ${Number(conflict.modifiedCount) || 0} 个文件 · 删除 ${Number(conflict.removedCount) || 0} 个文件 · 相同 ${Number(conflict.sameCount) || 0} 个文件`;
}

export function dataCategoriesText(categories: DataCategoryStat[] | undefined): string {
    const list = Array.isArray(categories) ? categories : [];
    if (!list.length) return '暂无内容';
    return list.map(item => `${item.label || item.key}（${item.files} 个文件）`).join('、');
}

export function dataChangeLabel(change: string): string {
    if (change === 'added') return '新增';
    if (change === 'modified') return '修改';
    if (change === 'removed') return '删除';
    return change || '变化';
}

export function dataReasonLabel(reason: string | undefined): string {
    switch (reason) {
        case 'previous-retained': return '迁移覆盖前备份的旧副本';
        case 'retained-replaced': return '迁移覆盖前备份的旧副本';
        case 'current-source-backup': return '冲突时保留的当前数据';
        case 'target-backup': return '来源不明目标数据的受控备份';
        case 'before-import': return '导入前备份的当前工作区数据';
        case 'before-restore-new': return '恢复前备份的目标数据';
        case 'transient-backup': return '中断留下的临时数据备份';
        default: return reason || '历史备份';
    }
}

export function workspaceDataKindLabel(kind: string): string {
    switch (kind) {
        case 'active': return '当前使用中';
        case 'retired': return '已移除工作区保留的数据';
        case 'backup': return '历史迁移备份';
        case 'interrupted': return '迁移中断后可恢复的数据';
        case 'unknown': return '无法自动确定归属的数据';
        default: return kind || '工作区数据';
    }
}

export function workspaceDataLocationLabel(entry: WorkspaceDataEntry): string {
    if (entry.kind === 'backup') return '应用数据目录 · 历史备份区';
    if (entry.kind === 'interrupted') return '迁移临时目录';
    if (entry.location === 'app') return '应用数据目录';
    if (entry.location === 'project') return '项目目录 .cadt';
    return entry.location || '—';
}

export function parseDataSummary(raw: unknown): DataSummaryView | undefined {
    if (!raw || typeof raw !== 'object') return undefined;
    const item = raw as Record<string, unknown>;
    return {
        exists: item.exists === true,
        files: Math.max(0, Number(item.files) || 0),
        bytes: Math.max(0, Number(item.bytes) || 0),
        updatedAt: Number(item.updatedAt) || 0,
    };
}

export function parseDataMovePreview(input: unknown): DataMovePreview | null {
    if (!input || typeof input !== 'object') return null;
    const raw = input as Record<string, any>;
    if (typeof raw.ticket !== 'string' || !raw.ticket ||
        typeof raw.from !== 'string' || typeof raw.to !== 'string' ||
        !Number.isFinite(Number(raw.files)) || !Number.isFinite(Number(raw.bytes))) return null;
    const source = parseDataSummary(raw.source) || {exists: raw.files > 0, files: Number(raw.files) || 0, bytes: Number(raw.bytes) || 0};
    const target = parseDataSummary(raw.target) || {exists: !!raw.adoptCopy, files: 0, bytes: 0};
    return {
        ticket: raw.ticket, from: raw.from, to: raw.to,
        files: Number(raw.files) || 0, bytes: Number(raw.bytes) || 0,
        retained: raw.retained === true, adoptCopy: raw.adoptCopy === true,
        reservedId: typeof raw.reservedId === 'string' ? raw.reservedId : undefined,
        adopt: raw.adopt === true,
        status: typeof raw.status === 'string' ? raw.status : undefined,
        notice: typeof raw.notice === 'string' ? raw.notice : undefined,
        canReplace: raw.canReplace === true, canUseTarget: raw.canUseTarget === true,
        source, target,
        retainedAt: Number(raw.retainedAt) || 0,
        conflict: raw.conflict && typeof raw.conflict === 'object' ? raw.conflict as DataConflictInfo : undefined,
    };
}

export function parseImportPreview(input: unknown): DataImportPreview | null {
    if (!input || typeof input !== 'object') return null;
    const raw = input as Record<string, any>;
    if (typeof raw.ticket !== 'string' || !raw.ticket || typeof raw.from !== 'string' || typeof raw.to !== 'string') return null;
    return {
        ticket: raw.ticket, sourceKind: String(raw.sourceKind || ''), sourceId: String(raw.sourceId || ''),
        sourceName: typeof raw.sourceName === 'string' ? raw.sourceName : undefined,
        targetWorkspaceId: typeof raw.targetWorkspaceId === 'string' ? raw.targetWorkspaceId : undefined,
        targetRevision: Number(raw.targetRevision) || 0,
        targetName: typeof raw.targetName === 'string' ? raw.targetName : undefined,
        from: raw.from, to: raw.to, files: Number(raw.files) || 0, bytes: Number(raw.bytes) || 0,
        source: parseDataSummary(raw.source), target: parseDataSummary(raw.target),
        targetFiles: Number(raw.targetFiles) || 0, targetBytes: Number(raw.targetBytes) || 0,
        skipped: Array.isArray(raw.skipped) ? raw.skipped : [], skippedCount: Number(raw.skippedCount) || 0,
        needsBackup: raw.needsBackup === true,
        conflict: raw.conflict && typeof raw.conflict === 'object' ? raw.conflict as DataConflictInfo : undefined,
        notice: typeof raw.notice === 'string' ? raw.notice : undefined,
        reservedId: typeof raw.reservedId === 'string' ? raw.reservedId : undefined,
        relink: raw.relink === true, sourceLocation: raw.sourceLocation, targetLocation: raw.targetLocation,
    };
}

function summaryLine(label: string, summary: DataSummaryView | undefined): HTMLElement {
    const row = el('div', 'wd-summary-row');
    row.append(el('span', 'wd-summary-label', label), el('span', 'wd-summary-value', dataSummaryText(summary)));
    if (summary?.updatedAt) row.append(el('span', 'wd-summary-time', '更新：' + formatDataTime(summary.updatedAt)));
    return row;
}

function pathLine(label: string, path: string): HTMLElement {
    const row = el('div', 'wd-path-row');
    const value = el('span', 'wd-path-value', path);
    value.title = path;
    value.tabIndex = 0;
    row.append(el('span', 'wd-summary-label', label), value);
    return row;
}

function skippedList(skipped: DataSkippedPath[] | undefined, count: number | undefined): HTMLElement | null {
    const list = Array.isArray(skipped) ? skipped : [];
    const total = Number(count) || list.length;
    if (!total) return null;
    const wrap = el('div', 'wd-skipped');
    const title = el('div', 'wd-notice-title', `未自动导入 ${total} 项（原数据仍保留在来源位置）`);
    wrap.append(title);
    const ul = el('ul', 'wd-skipped-list');
    for (const item of list.slice(0, 12)) {
        const li = el('li');
        li.append(el('span', 'wd-skipped-path', item?.path || ''), el('span', 'wd-skipped-reason', item?.reason || '敏感配置'));
        ul.append(li);
    }
    if (total > 12) ul.append(el('li', 'wd-skipped-more', `…另有 ${total - 12} 项`));
    wrap.append(ul);
    return wrap;
}

function conflictDetails(conflict: DataConflictInfo | undefined): {counts: HTMLElement; detail: HTMLElement} {
    const counts = el('div', 'wd-diff-counts', dataDiffSummaryText(conflict));
    counts.setAttribute('role', 'status');
    const detail = el('div', 'wd-diff-detail');
    detail.hidden = true;
    const cats = conflict?.categories || [];
    if (cats.length) {
        const catRow = el('div', 'wd-diff-categories');
        catRow.append(el('span', 'wd-summary-label', '涉及类别'));
        for (const cat of cats) {
            const badge = createBadge({text: `${cat.label} · ${cat.files}`, tone: cat.sensitive ? 'danger' : 'muted'});
            catRow.append(badge);
        }
        detail.append(catRow);
    }
    const groups: Array<[string, DataDiffEntry[] | undefined]> = [
        ['新增', conflict?.added], ['修改', conflict?.modified], ['删除', conflict?.removed],
    ];
    for (const [label, entries] of groups) {
        if (!entries?.length) continue;
        const section = el('div', 'wd-diff-group');
        section.append(el('div', 'wd-diff-group-title', `${label}（${entries.length}）`));
        for (const entry of entries.slice(0, 80)) {
            const row = el('div', 'wd-diff-entry');
            row.append(el('span', 'wd-diff-change wd-diff-' + (entry.change || 'modified'), dataChangeLabel(entry.change)));
            const path = el('span', 'wd-diff-path', entry.path);
            path.title = entry.path;
            row.append(path, el('span', 'wd-diff-cat', entry.categoryLabel || entry.category || '其他'));
            if (entry.sensitive) row.append(createBadge({text: '敏感', tone: 'danger'}));
            section.append(row);
        }
        if (entries.length > 80) section.append(el('div', 'wd-diff-more', `仅显示前 80 项，共 ${entries.length} 项`));
        detail.append(section);
    }
    if (conflict?.truncated) detail.append(el('p', 'wd-diff-more', '差异过多，仅显示部分清单。'));
    return {counts, detail};
}

export type DataMoveDialogResult = {choice: 'cancel' | 'current' | 'target'};
export type DataMoveDialogOptions = {reveal?: (path: string) => void};

export function confirmDataMoveDialog(preview: DataMovePreview, opts: DataMoveDialogOptions = {}): Promise<DataMoveDialogResult> {
    const status = preview.status || '';
    if (!status) {
        // Legacy/backward-compatible preview shape (mock backends and old tests).
        return new Promise(resolve => {
            let settled = false;
            const finish = (value: DataMoveDialogResult['choice']) => {
                if (settled) return;
                settled = true;
                modal.close();
                resolve({choice: value});
            };
            const cancel = createButton({label: '取消', onClick: () => finish('cancel')});
            const move = createButton({label: '迁移并保存', variant: 'primary', onClick: () => finish('current')});
            const modal = createModal({
                id: 'workspace-data-move-confirm', mask: 'auto', ariaLabel: '迁移工作区数据',
                restoreFocus: true, initialFocus: cancel,
                onClose: () => { if (!settled) { settled = true; resolve({choice: 'cancel'}); } },
            });
            const body = el('div', 'workspace-profile-migration-copy wd-dialog');
            body.append(
                el('p', '', '本次切换将把工作区数据从原位置复制到新位置：'),
                el('p', 'workspace-profile-migration-path', '从：' + preview.from),
                el('p', 'workspace-profile-migration-path', '到：' + preview.to),
                el('p', '', `共 ${preview.files} 个文件，${formatDataBytes(preview.bytes)}。原位置副本会保留，不会自动删除。`),
            );
            modal.open({title: '迁移工作区数据', body, footer: [cancel, move]});
        });
    }
    if (status === 'ready' || status === 'empty' || status === 'identical' || status === 'transient') {
        return new Promise(resolve => {
            let settled = false;
            const finish = (value: DataMoveDialogResult['choice']) => {
                if (settled) return;
                settled = true;
                modal.close();
                resolve({choice: value});
            };
            const cancel = createButton({label: '取消', onClick: () => finish('cancel')});
            const move = createButton({label: '迁移并保存', variant: 'primary', onClick: () => finish('current')});
            const modal = createModal({
                id: 'workspace-data-move-confirm', mask: 'auto', ariaLabel: '迁移工作区数据',
                restoreFocus: true, initialFocus: cancel,
                onClose: () => { if (!settled) { settled = true; resolve({choice: 'cancel'}); } },
            });
            const body = el('div', 'workspace-profile-migration-copy wd-dialog');
            body.append(
                el('p', '', status === 'identical'
                    ? '目标位置已有与当前完全相同的副本，无需重复复制，只需更新工作区数据位置。'
                    : '本次切换将把工作区数据从原位置复制到新位置：'),
                summaryLine('当前数据', preview.source || {files: preview.files, bytes: preview.bytes}),
                pathLine('从', preview.from), pathLine('到', preview.to),
                el('p', '', '原位置副本会保留，不会自动删除。'),
            );
            if (preview.notice) body.append(el('p', 'wd-notice', preview.notice));
            modal.open({title: '迁移工作区数据', body, footer: [cancel, move]});
        });
    }
    if (status === 'retained') {
        return new Promise(resolve => {
            let settled = false;
            const finish = (value: DataMoveDialogResult['choice']) => {
                if (settled) return;
                settled = true;
                modal.close();
                resolve({choice: value});
            };
            const cancel = createButton({label: '取消', onClick: () => finish('cancel')});
            const move = createButton({label: '备份旧副本并迁移', variant: 'primary', onClick: () => finish('current')});
            const modal = createModal({
                id: 'workspace-data-move-retained', mask: 'auto', ariaLabel: '迁移工作区数据',
                restoreFocus: true, initialFocus: cancel,
                onClose: () => { if (!settled) { settled = true; resolve({choice: 'cancel'}); } },
            });
            const body = el('div', 'workspace-profile-migration-copy wd-dialog');
            body.append(
                summaryLine('当前数据', preview.source || {files: preview.files, bytes: preview.bytes}),
                pathLine('目标位置', preview.to),
                el('div', 'wd-callout', '检测到上次迁移保留的旧副本'),
                summaryLine('旧副本', preview.target),
            );
            if (preview.retainedAt) body.append(el('p', 'wd-meta', '保留时间：' + formatDataTime(preview.retainedAt)));
            body.append(el('p', '', '该副本自上次迁移后未发生修改。迁移时将使用当前数据更新目标位置，旧副本会转存为可恢复备份。'));
            modal.open({title: '迁移工作区数据', body, footer: [cancel, move]});
        });
    }
    if (status === 'conflict') {
        return new Promise(resolve => {
            let settled = false;
            let selected = '';
            const finish = (value: DataMoveDialogResult['choice']) => {
                if (settled) return;
                settled = true;
                modal.close();
                resolve({choice: value});
            };
            const modal = createModal({
                id: 'workspace-data-move-conflict', mask: 'auto', ariaLabel: '检测到工作区数据冲突',
                restoreFocus: true,
                onClose: () => { if (!settled) { settled = true; resolve({choice: 'cancel'}); } },
            });
            const body = el('div', 'workspace-profile-migration-copy wd-dialog');
            const conflict = preview.conflict;
            body.append(el('p', '', '目标位置包含迁移后被修改的数据。'));
            body.append(summaryLine('当前使用的数据', preview.source), summaryLine('目标已有数据', preview.target));
            const details = conflictDetails(conflict);
            const toggle = createButton({label: '查看差异', appearance: 'plain', className: 'wd-diff-toggle', onClick: () => {
                const opening = details.detail.hidden;
                details.detail.hidden = !opening;
                toggle.textContent = opening ? '收起差异' : '查看差异';
                toggle.setAttribute('aria-expanded', String(opening));
            }});
            toggle.setAttribute('aria-expanded', 'false');
            body.append(details.counts, toggle, details.detail);
            if (conflict?.retainedAt) body.append(el('p', 'wd-meta', '旧副本保留时间：' + formatDataTime(conflict.retainedAt)));
            const hint = el('p', 'wd-choice-hint', '请选择保留哪一侧数据；未选中的一侧会先转存为可恢复备份。');
            const choice = createSegmentedControl([
                {value: 'current', label: '保留当前数据'},
                {value: 'target', label: '使用目标数据'},
            ], {
                value: '',
                allowEmpty: true,
                semantics: 'radio',
                ariaLabel: '选择保留哪一侧数据',
                block: true,
                onChange: (value: string) => {
                    selected = value;
                    confirm.disabled = !selected;
                    hint.textContent = value === 'current'
                        ? '保留当前数据：先备份目标旧副本，再用当前数据更新目标位置。'
                        : '使用目标数据：先备份当前数据，再使用目标位置的数据作为当前数据。';
                },
            });
            body.append(el('div', 'wd-choice-label', '保留哪一侧'), choice.element, hint);
            const cancel = createButton({label: '取消', onClick: () => finish('cancel')});
            const confirm = createButton({label: '确认操作', variant: 'primary', disabled: true, onClick: () => {
                if (selected) finish(selected as 'current' | 'target');
            }});
            modal.open({title: '检测到工作区数据冲突', body, footer: [cancel, confirm]});
        });
    }
    if (status === 'unknown' || status === 'foreign') {
        return new Promise(resolve => {
            let settled = false;
            const finish = (value: DataMoveDialogResult['choice']) => {
                if (settled) return;
                settled = true;
                modal.close();
                resolve({choice: value});
            };
            const modal = createModal({
                id: 'workspace-data-move-mismatch', mask: 'auto', ariaLabel: '目标数据来源不匹配',
                restoreFocus: true,
                onClose: () => { if (!settled) { settled = true; resolve({choice: 'cancel'}); } },
            });
            const body = el('div', 'workspace-profile-migration-copy wd-dialog');
            const foreign = status === 'foreign';
            body.append(el('p', '', foreign ? '目标位置属于其他工作区，不能覆盖或合并。' : '目标位置已有数据，但无法可靠确认它属于当前工作区。'));
            if (preview.notice) body.append(el('p', 'wd-notice', preview.notice));
            body.append(summaryLine('当前使用的数据', preview.source), summaryLine('目标已有数据', preview.target));
            body.append(pathLine('目标位置', preview.to));
            if (preview.conflict) {
                const details = conflictDetails(preview.conflict);
                body.append(details.counts, details.detail);
            }
            const buttons: HTMLElement[] = [];
            if (opts.reveal) {
                const reveal = createButton({label: '查看位置', appearance: 'plain', className: 'wd-diff-toggle', onClick: () => opts.reveal?.(preview.to)});
                buttons.push(reveal);
            }
            const cancel = createButton({label: '取消', onClick: () => finish('cancel')});
            buttons.push(cancel);
            if (!foreign && preview.canReplace !== false) {
                const replace = createButton({label: '备份目标数据并迁移', variant: 'primary', onClick: () => finish('current')});
                buttons.push(replace);
            }
            modal.open({title: foreign ? '目标位置属于其他工作区' : '目标数据来源不匹配', body, footer: buttons});
        });
    }
    return Promise.resolve({choice: 'cancel'});
}

export type DiscoverDialogResult = {action: 'cancel' | 'restore' | 'fresh'; candidate?: RetiredDataCandidate};

export function discoverExistingDataDialog(candidates: RetiredDataCandidate[]): Promise<DiscoverDialogResult> {
    return new Promise(resolve => {
        let settled = false;
        let selectedIndex = 0;
        let action: 'restore' | 'fresh' = 'restore';
        const finish = (result: DiscoverDialogResult) => {
            if (settled) return;
            settled = true;
            modal.close();
            resolve(result);
        };
        const modal = createModal({
            id: 'workspace-data-discover', mask: 'auto', ariaLabel: '发现已有工作区数据',
            restoreFocus: true,
            onClose: () => { if (!settled) { settled = true; resolve({action: 'cancel'}); } },
        });
        const body = el('div', 'workspace-profile-migration-copy wd-dialog');
        body.append(el('p', '', '该文件夹曾经使用过以下工作区数据：'));
        const detail = el('div', 'wd-discover-detail');
        const renderDetail = () => {
            const candidate = candidates[selectedIndex];
            detail.replaceChildren();
            if (!candidate) return;
            const nameRow = el('div', 'wd-summary-row');
            nameRow.append(el('span', 'wd-summary-label', '工作区名称'), el('span', 'wd-summary-value', candidate.workspaceName || '已移除的工作区'));
            detail.append(nameRow);
            detail.append(pathLine('原主目录', candidate.majorPath || '—'));
            const locRow = el('div', 'wd-summary-row');
            locRow.append(el('span', 'wd-summary-label', '存储位置'), el('span', 'wd-summary-value', candidate.location === 'app' ? '应用数据目录' : candidate.location || '应用数据目录'));
            detail.append(locRow);
            if (candidate.updatedAt) {
                const timeRow = el('div', 'wd-summary-row');
                timeRow.append(el('span', 'wd-summary-label', '最后使用'), el('span', 'wd-summary-value', formatDataTime(candidate.updatedAt)));
                detail.append(timeRow);
            }
            detail.append(summaryLine('数据大小', {files: candidate.files, bytes: candidate.bytes}));
            const cats = el('p', 'wd-meta', '包含：' + dataCategoriesText(candidate.categories));
            detail.append(cats);
            if (candidate.notice) detail.append(el('p', 'wd-notice', candidate.notice));
        };
        if (candidates.length > 1) {
            const picker = createSelect({
                options: candidates.map((candidate, index) => ({
                    value: String(index),
                    label: `${candidate.workspaceName || '已移除的工作区'} · ${formatDataSize(candidate.bytes)} · ${formatDataTime(candidate.updatedAt || candidate.retainedAt)}`,
                    selected: index === 0,
                })),
                ariaLabel: '选择要恢复的历史工作区数据',
                onChange: () => {
                    selectedIndex = Math.max(0, Math.min(candidates.length - 1, Number(picker.control.value) || 0));
                    renderDetail();
                },
            });
            body.append(picker.element);
        }
        renderDetail();
        body.append(detail);
        const choice = createSegmentedControl([
            {value: 'restore', label: '恢复原有工作区数据（推荐）'},
            {value: 'fresh', label: '创建全新的工作区，保留原有数据'},
        ], {
            value: 'restore',
            semantics: 'radio',
            ariaLabel: '旧数据的处理方式',
            block: true,
            onChange: (value: string) => { action = value === 'fresh' ? 'fresh' : 'restore'; },
        });
        body.append(el('p', 'wd-choice-label', '是否恢复原有工作区数据？'), choice.element);
        body.append(el('p', 'wd-meta', '恢复会创建新的工作区配置，使用新的数据容器并导入有价值的数据；权限规则、技能等敏感配置不会自动恢复。创建全新工作区时，原数据仍保留，可在 设置 → 存储与清理 → 工作区数据 中导入或删除。'));
        const cancel = createButton({label: '取消', onClick: () => finish({action: 'cancel'})});
        const go = createButton({label: '继续', variant: 'primary', onClick: () => {
            if (action === 'restore') finish({action: 'restore', candidate: candidates[selectedIndex]});
            else finish({action: 'fresh'});
        }});
        modal.open({title: '发现已有工作区数据', body, footer: [cancel, go]});
    });
}

function formatDataSize(bytes: unknown): string {
    return formatDataBytes(bytes);
}

export function confirmImportDialog(preview: DataImportPreview): Promise<boolean> {
    return new Promise(resolve => {
        let settled = false;
        const finish = (value: boolean) => {
            if (settled) return;
            settled = true;
            modal.close();
            resolve(value);
        };
        const isBackup = preview.sourceKind === 'backup';
        const modal = createModal({
            id: 'workspace-data-import-confirm', mask: 'auto',
            ariaLabel: isBackup ? '从备份恢复工作区数据' : (preview.relink ? '重新关联主目录' : '导入工作区数据'),
            restoreFocus: true,
            onClose: () => { if (!settled) { settled = true; resolve(false); } },
        });
        const body = el('div', 'workspace-profile-migration-copy wd-dialog');
        body.append(el('p', '', `来源：${preview.sourceName || preview.sourceId}（${isBackup ? '历史备份' : '已移除工作区保留的数据'}）`));
        body.append(pathLine('来源位置', preview.from));
        body.append(pathLine('导入到', preview.to));
        if (preview.targetName) {
            const row = el('div', 'wd-summary-row');
            row.append(el('span', 'wd-summary-label', '目标工作区'), el('span', 'wd-summary-value', preview.targetName));
            body.append(row);
        }
        body.append(summaryLine('将导入', preview.source || {files: preview.files, bytes: preview.bytes}));
        if (preview.target && (preview.target.files || preview.target.bytes)) {
            body.append(summaryLine('目标现有数据', preview.target));
        }
        if (preview.needsBackup) {
            body.append(el('p', 'wd-notice', '当前工作区的数据会先转存为可恢复备份，再替换为导入的数据。'));
        }
        const skipped = skippedList(preview.skipped, preview.skippedCount);
        if (skipped) body.append(skipped);
        if (preview.relink) body.append(el('p', 'wd-notice', '重新关联到新目录：旧补丁、隔离工作树与敏感配置不会自动迁移。'));
        if (preview.notice) body.append(el('p', 'wd-meta', preview.notice));
        const cancel = createButton({label: '取消', onClick: () => finish(false)});
        const ok = createButton({label: preview.needsBackup ? '备份当前数据并导入' : '确认导入', variant: 'primary', onClick: () => finish(true)});
        modal.open({title: isBackup ? '从备份恢复工作区数据' : (preview.relink ? '重新关联主目录' : '导入工作区数据'), body, footer: [cancel, ok]});
    });
}

export function showDataCompositionDialog(entry: WorkspaceDataEntry): Promise<void> {
    return new Promise(resolve => {
        let settled = false;
        const close = () => {
            if (settled) return;
            settled = true;
            modal.close();
        };
        const modal = createModal({
            id: 'workspace-data-detail', mask: 'auto', ariaLabel: '工作区数据组成',
            restoreFocus: true,
            onClose: () => { if (!settled) { settled = true; resolve(); } },
        });
        const body = el('div', 'wd-dialog');
        const titleRow = el('div', 'wd-summary-row');
        titleRow.append(el('span', 'wd-summary-label', '名称'), el('span', 'wd-summary-value', entry.workspaceName || '工作区数据'));
        body.append(titleRow);
        const kindRow = el('div', 'wd-summary-row');
        kindRow.append(el('span', 'wd-summary-label', '类型'), el('span', 'wd-summary-value', workspaceDataKindLabel(entry.kind)));
        body.append(kindRow);
        if (entry.majorPath) body.append(pathLine('历史主目录', entry.majorPath));
        body.append(pathLine('数据位置', entry.viewPath || entry.dataRoot || '—'));
        body.append(summaryLine('占用', {files: entry.files, bytes: entry.bytes}));
        if (entry.retainedAt) body.append(el('p', 'wd-meta', '保留 / 创建时间：' + formatDataTime(entry.retainedAt)));
        if (entry.updatedAt) body.append(el('p', 'wd-meta', '最后更新：' + formatDataTime(entry.updatedAt)));
        if (entry.notice) body.append(el('p', 'wd-notice', entry.notice));
        const cats = Array.isArray(entry.categories) ? entry.categories : [];
        const list = el('div', 'wd-composition');
        if (!cats.length) list.append(el('p', 'wd-meta', '没有可显示的数据组成。'));
        for (const cat of cats) {
            const row = el('div', 'wd-composition-row');
            row.append(el('span', 'wd-composition-label', cat.label || cat.key));
            if (cat.sensitive) row.append(createBadge({text: '敏感', tone: 'danger'}));
            row.append(el('span', 'wd-composition-meta', `${cat.files} 个文件 · ${formatDataBytes(cat.bytes)}`));
            list.append(row);
        }
        body.append(el('div', 'wd-choice-label', '数据组成'), list);
        const closeBtn = createButton({label: '关闭', onClick: close});
        modal.open({title: '工作区数据组成', body, footer: [closeBtn]});
    });
}

export function confirmDeleteDataDialog(entry: WorkspaceDataEntry): Promise<boolean> {
    return new Promise(resolve => {
        let settled = false;
        const finish = (value: boolean) => {
            if (settled) return;
            settled = true;
            modal.close();
            resolve(value);
        };
        const modal = createModal({
            id: 'workspace-data-delete', mask: 'auto', ariaLabel: '删除工作区数据',
            restoreFocus: true,
            onClose: () => { if (!settled) { settled = true; resolve(false); } },
        });
        const body = el('div', 'wd-dialog');
        body.append(el('p', 'wd-danger-text', `确定永久删除「${entry.workspaceName || '工作区数据'}」的${workspaceDataKindLabel(entry.kind)}吗？`));
        const rows: Array<[string, string]> = [
            ['数据类型', workspaceDataKindLabel(entry.kind)],
            ['存储位置', workspaceDataLocationLabel(entry)],
            ['具体位置', entry.viewPath || entry.dataRoot || '—'],
            ['占用空间', `${entry.files} 个文件 · ${formatDataBytes(entry.bytes)}`],
        ];
        for (const [label, value] of rows) {
            const row = el('div', 'wd-summary-row');
            const val = el('span', 'wd-summary-value', value);
            val.title = value;
            row.append(el('span', 'wd-summary-label', label), val);
            body.append(row);
        }
        if (entry.kind === 'interrupted') body.append(el('p', 'wd-meta', '只清理本次未完成迁移留下的临时目录，不会触碰当前工作区数据。'));
        else body.append(el('p', 'wd-meta', '该操作不可恢复；当前使用中的工作区和其他工作区的数据不会受影响。'));
        const cancel = createButton({label: '取消', onClick: () => finish(false)});
        const ok = createButton({label: '永久删除', variant: 'danger', onClick: () => finish(true)});
        modal.open({title: '删除工作区数据', body, footer: [cancel, ok]});
    });
}
