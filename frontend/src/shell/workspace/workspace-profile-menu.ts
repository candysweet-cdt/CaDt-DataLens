import {el} from '../../core/dom.ts';
import {WORKSPACE_PROFILE_CHANNEL} from '../../core/storage-keys.ts';
import {openWorkspaceRepoOwnership, invalidateWorkspaceRepoOwnership} from './workspace-repo-ownership.ts';
import {toPosixPath, stripTrailingSlashes} from '../../core/path-key.ts';
import {publishWorkspaceProfiles} from './workspace-profile-view.ts';
import {createButton, createModal} from '../../core/ui/public.ts';
import {invalidateWorkspaceDataRoots, workspaceDataRoot, type WorkspaceProfile, type WorkspaceProfileDraft} from '../../core/workspace/workspace-profile-path.ts';
import {createWorkspaceProfileDialog} from './workspace-profile-dialog.ts';
import {
    confirmDataMoveDialog, discoverExistingDataDialog, formatDataBytes, parseDataMovePreview, parseImportPreview,
    type DataMovePreview, type RetiredDataCandidate,
} from '../../core/workspace/workspace-data-ui.ts';

/** 新建外置存储工作区时用户的明确选择。取消与「保留在主目录」是两件事。 */
type NewDataChoice = 'migrate' | 'keep' | 'cancel';
type Port = {
    WorkspaceDataRoots?: (workspace: string) => Promise<unknown>;
    WorkspaceProfiles?: () => Promise<unknown>;
    WorkspaceRepoOwnership?: (id: string, revision: number) => Promise<unknown>;
    WorkspaceBrowseFolder?: (...args: never[]) => Promise<unknown>;
    WorkspaceSaveProfile?: (draft: WorkspaceProfileDraft) => Promise<unknown>;
    WorkspaceSaveProfileWithDataMove?: (draft: WorkspaceProfileDraft, ticket: string) => Promise<unknown>;
    WorkspacePrepareDataMove?: (id: string, revision: number, location: string) => Promise<unknown>;
    WorkspacePrepareProfileDataMove?: (draft: WorkspaceProfileDraft, location: string) => Promise<unknown>;
    WorkspaceCancelDataMove?: (ticket: string) => Promise<void>;
    WorkspaceRemoveProfile?: (id: string, revision: number) => Promise<void>;
    WorkspaceChooseDataMove?: (ticket: string, decision: string) => Promise<unknown>;
    WorkspaceDiscoverData?: (workspace: string) => Promise<unknown>;
    WorkspacePrepareRestoreData?: (draft: WorkspaceProfileDraft, sourceKind: string, sourceId: string, relink: boolean) => Promise<unknown>;
    WorkspaceApplyRestoreData?: (ticket: string, draft: WorkspaceProfileDraft) => Promise<unknown>;
    WorkspaceDataOverview?: () => Promise<unknown>;
    ShowInFolder?: (path: string) => Promise<unknown>;
    ReadDir?: (path: string, limit: number) => Promise<unknown>;
};
type DraftWithRelease = WorkspaceProfileDraft & {releaseRetired?: boolean};
type Dependencies = {
    backend: Port;
    pickFolder: () => Promise<string>;
    currentRoot?: () => string;
    boundRoot?: () => string | null;
    open: (path: string) => void | Promise<unknown>;
    flash: (message: string, error?: boolean) => void;
    /** 本窗口是否归属能管理工作区配置的编辑器窗口（主窗口）。独立设置窗/浮窗只构造 AI 面板
     *  设置域时返回 false：绑定仅主窗口可用，不去调用、也就不会弹「工作区配置不可用」。 */
    canManage?: () => boolean;
    /** 把工作区弹窗的拖放入口登记给窗口级拖放路由（仅主窗口接线）。 */
    registerDrop?: (handler: (paths: readonly string[]) => void) => void;
};

function isMovePreview(input: unknown): input is DataMovePreview {
    return parseDataMovePreview(input) !== null;
}

function isCandidate(input: unknown): input is RetiredDataCandidate {
    if (!input || typeof input !== 'object') return false;
    const raw = input as Partial<RetiredDataCandidate>;
    return typeof raw.workspaceId === 'string' && raw.workspaceId.length > 0 &&
        typeof raw.majorPath === 'string' && Number.isFinite(Number(raw.files)) && Number.isFinite(Number(raw.bytes));
}

function basenameOf(path: string): string {
    const trimmed = String(path || '').replace(/[\\/]+$/, '');
    return trimmed.split(/[\\/]/).at(-1) || trimmed;
}

// 新建外置工作区时的确认框：迁移 / 保留在主目录 / 取消创建是三件不同的事。
// 关闭弹窗或按 Esc 一律按「取消创建」处理——绝不能被解释成用户同意改回主目录。
function confirmNewDataMove(preview: DataMovePreview): Promise<NewDataChoice> {
    return new Promise(resolve => {
        let settled = false;
        const finish = (value: NewDataChoice) => {
            if (settled) return;
            settled = true;
            modal.close();
            resolve(value);
        };
        const cancel = createButton({label: '取消创建', onClick: () => finish('cancel')});
        const keep = createButton({label: '继续使用主目录', onClick: () => finish('keep')});
        const move = createButton({label: '迁移并使用应用目录', onClick: () => finish('migrate')});
        const modal = createModal({
            id: 'workspace-data-move-new', mask: 'auto', ariaLabel: '工作区数据存放位置',
            restoreFocus: true, initialFocus: cancel,
            onClose: () => { if (!settled) { settled = true; resolve('cancel'); } },
        });
        const body = el('div', 'workspace-profile-migration-copy');
        body.append(
            el('p', '', '主目录里已有工作区数据。请明确选择这份数据怎么处理：'),
            el('p', 'workspace-profile-migration-path', '从：' + preview.from),
            el('p', 'workspace-profile-migration-path', '到：' + preview.to),
            el('p', '', `共 ${preview.files} 个文件，${formatDataBytes(preview.bytes)}。迁移会把它们复制到应用数据目录，原位置副本会保留，不会自动删除。`),
            el('p', '', '「继续使用主目录」会把工作区数据留在主目录；「取消创建」不会创建任何工作区配置。'),
        );
        modal.open({title: '工作区数据存放位置', body, footer: [cancel, keep, move]});
    });
}

// 后端「需显式采用已有数据」的错误以文案透出（ErrDataNeedsAdoption）。
// 命中它就回到确认流程，绝不把主目录里已有的数据静默丢下。
function isAdoptionError(error: unknown): boolean {
    const text = String((error as any)?.message || error || '');
    return text.includes('已有工作区数据');
}

function isProfile(input: unknown): input is WorkspaceProfile {
    if (!input || typeof input !== 'object') return false;
    const p = input as Partial<WorkspaceProfile>;
    return typeof p.id === 'string' && typeof p.revision === 'number' && typeof p.name === 'string' &&
        typeof p.icon === 'string' && typeof p.color === 'string' && typeof p.major === 'string' &&
        Array.isArray(p.retiredAliases) && p.retiredAliases.every(a => typeof a === 'string') &&
        Array.isArray(p.roots) && p.roots.every(r => r && typeof r.path === 'string' &&
            typeof r.id === 'string' && typeof r.alias === 'string') && p.roots.some(r => r.id === p.major);
}

// This capability is installed only in the complete desktop panel's composition.
export function buildWorkspaceProfileMenu({backend, pickFolder, open, flash, currentRoot, boundRoot, canManage, registerDrop}: Dependencies) {
    if (!backend?.WorkspaceProfiles || !backend.WorkspaceSaveProfile || !backend.WorkspaceRemoveProfile ||
        typeof document === 'undefined') return {};
    const manageable = () => (typeof canManage === 'function' ? canManage() : true);
    let profiles: WorkspaceProfile[] = [];
    let generation = 0;
    const freshConfirmed = new Set<string>();
    // 「转为工作区」入口：保存后不重新打开/切换视图（根本来就是它）。
    let promotePending = false;
    let onChange: (() => void) | undefined;
    let channel: BroadcastChannel | undefined;
    // Mirror the backend's explicit bound root and preserve path case.
    const pathKey = (path: string | null | undefined) => stripTrailingSlashes(toPosixPath(path));
    const canInspect = (profile: WorkspaceProfile) => {
        const major = profile.roots.find(root => root.id === profile.major);
        const registered = pathKey(major?.path);
        return !!backend.WorkspaceRepoOwnership && !!registered && profile.roots.length > 1 &&
            pathKey(boundRoot?.()) === registered && pathKey(currentRoot?.()) === registered &&
            profiles.some(current => current.id === profile.id && current.revision === profile.revision);
    };
    async function refresh() {
        const request = ++generation;
        let next: WorkspaceProfile[];
        try {
            const raw: unknown = await backend.WorkspaceProfiles?.();
            if (!Array.isArray(raw) || !raw.every(isProfile)) throw new Error('文件内容无法读取');
            next = raw;
        } catch (e) {
            if (request !== generation) return false;
            invalidateWorkspaceRepoOwnership();
            profiles = [];
            publishWorkspaceProfiles(profiles);
            onChange?.();
            flash('工作区配置不可用，已保留原文件：' + String(e), true);
            return false;
        }
        if (request !== generation) return false;
        const stamp = (list: WorkspaceProfile[]) => list.map(p => [p.id,p.revision].join(':')).join(',');
        if (stamp(next) !== stamp(profiles)) {
            invalidateWorkspaceRepoOwnership();
            invalidateWorkspaceDataRoots();
            profiles = next;
            publishWorkspaceProfiles(profiles);
            for (const item of next) {
                const majorRoot = item.roots.find(root => root.id === item.major);
                if (majorRoot) void workspaceDataRoot(backend, majorRoot.path).catch((e: unknown) => {
                    console.warn('workspace data root prefetch failed', e);
                });
            }
            // 当前根也要预热：没有工作区配置的传统单目录不在 profiles 里，
            // 草稿等同步视图同样要拿到宿主确认过的数据目录。
            const activeRoot = currentRoot?.();
            if (activeRoot) void workspaceDataRoot(backend, activeRoot).catch((e: unknown) => {
                console.warn('workspace data root prefetch failed', e);
            });
            onChange?.();
        }
        return true;
    }

    function notify() {
        invalidateWorkspaceRepoOwnership();
        invalidateWorkspaceDataRoots();
        channel?.postMessage('changed');
        void refresh();
    }

    // 新建外置工作区用的宿主能力（读一次，后面按非空收窄使用）。
    const prepareNewMove = backend.WorkspacePrepareProfileDataMove;
    const saveWithMove = backend.WorkspaceSaveProfileWithDataMove;

    // 新建外置存储工作区。
    //
    // 关键约束：**未确认前不落任何可见的工作区配置**。宿主先给一份只读预览
    //（不写配置、不建目录），按预览结果决定走哪条路：
    //   · 主目录没有已有数据 → 直接创建 app 模式工作区（无迁移、无中间态）；
    //   · 主目录已有数据 → 用户明确选择「迁移」/「保留在主目录」/「取消创建」；
    //   · 关闭确认框或按 Esc → 取消创建（不得解释成同意改回主目录）。
    // 迁移需要的工作区 ID 由宿主在票据里预留（确定性派生），重试复用同一份票据语义，
    // 不会产生第二个数据目录或第二份配置。
    async function saveNewExternalProfile(draft: WorkspaceProfileDraft): Promise<WorkspaceProfile | null> {
        if (!prepareNewMove || !saveWithMove) {
            throw new Error('当前版本不支持把工作区数据改存到应用数据目录。');
        }
        const rawPreview: unknown = await prepareNewMove(draft, 'app');
        if (!isMovePreview(rawPreview)) throw new Error('未收到迁移预览，请重试');
        if (rawPreview.files === 0 && !rawPreview.retained) {
            try {
                const saved: unknown = await backend.WorkspaceSaveProfile?.({...draft, workspaceDataLocation: 'app'});
                if (!isProfile(saved)) throw new Error('未收到保存回执，请重新读取配置');
                return saved;
            } catch (e) {
                // 预览与保存之间主目录可能长出了数据：回到确认流程，不静默遗失。
                if (!isAdoptionError(e)) throw e;
                const again: unknown = await prepareNewMove(draft, 'app');
                if (!isMovePreview(again)) throw new Error('未收到迁移预览，请重试');
                return await applyNewDataChoice(draft, again);
            }
        }
        return await applyNewDataChoice(draft, rawPreview);
    }

    // 用户对「主目录已有数据」的明确选择。取消创建 = 什么都不做。
    async function applyNewDataChoice(draft: WorkspaceProfileDraft, preview: DataMovePreview): Promise<WorkspaceProfile | null> {
        if (!saveWithMove) throw new Error('当前版本不支持把工作区数据改存到应用数据目录。');
        const choice = await confirmNewDataMove(preview);
        if (choice === 'cancel') {
            await backend.WorkspaceCancelDataMove?.(preview.ticket);
            flash('已取消创建工作区，未生成任何配置。');
            return null;
        }
        if (choice === 'keep') {
            await backend.WorkspaceCancelDataMove?.(preview.ticket);
            const saved: unknown = await backend.WorkspaceSaveProfile?.({...draft, workspaceDataLocation: 'project'});
            if (!isProfile(saved)) throw new Error('未收到保存回执，请重新读取配置');
            flash('工作区已创建，工作区数据保留在主目录。可从工作区菜单再次切换存放位置。');
            return saved;
        }
        const moved: unknown = await saveWithMove(draft, preview.ticket);
        if (!isProfile(moved)) throw new Error('未收到保存回执，请重新读取配置');
        return moved;
    }

    async function discoverRetired(majorPath: string): Promise<RetiredDataCandidate[]> {
        const discover = backend.WorkspaceDiscoverData;
        if (!discover || !majorPath.trim()) return [];
        const raw: unknown = await discover(majorPath);
        return Array.isArray(raw) ? raw.filter(isCandidate) : [];
    }

    async function restoreCandidate(draft: DraftWithRelease, candidate: RetiredDataCandidate): Promise<WorkspaceProfile> {
        if (!backend.WorkspacePrepareRestoreData || !backend.WorkspaceApplyRestoreData) {
            throw new Error('当前版本不支持恢复已有工作区数据');
        }
        const major = draft.roots[draft.majorIndex];
        const folder = basenameOf(major?.path || '');
        const chosenName = draft.name && draft.name.trim() && draft.name.trim() !== folder
            ? draft.name : (candidate.workspaceName || draft.name);
        const restoreDraft: DraftWithRelease = {...draft, name: chosenName, workspaceDataLocation: 'app'};
        const rawPreview: unknown = await backend.WorkspacePrepareRestoreData(restoreDraft, 'retired', candidate.workspaceId, false);
        const preview = parseImportPreview(rawPreview);
        if (!preview) throw new Error('未收到恢复预览，请重试');
        const rawResult: unknown = await backend.WorkspaceApplyRestoreData(preview.ticket, restoreDraft);
        const result = rawResult && typeof rawResult === 'object'
            ? rawResult as {profile?: unknown; skippedCount?: number} : {};
        if (!isProfile(result.profile)) throw new Error('未收到保存回执，请重新读取配置');
        const skipped = Number(result.skippedCount) || 0;
        flash(skipped > 0
            ? `已恢复工作区数据，${skipped} 个敏感或不可重定位项未自动导入。`
            : '已恢复原有工作区数据。');
        return result.profile;
    }

    async function saveProfileDraft(draft: WorkspaceProfileDraft): Promise<WorkspaceProfile | null> {
        let effective: DraftWithRelease = {...draft};
        const target = effective.workspaceDataLocation || 'project';
        const existing = effective.id ? profiles.find(item => item.id === draft.id) : undefined;
        const current = existing?.workspaceDataLocation || 'project';
        const major = effective.roots[effective.majorIndex];
        const majorPath = major?.path || '';
        if (!existing && majorPath && !freshConfirmed.has(pathKey(majorPath)) &&
            backend.WorkspaceDiscoverData && backend.WorkspacePrepareRestoreData && backend.WorkspaceApplyRestoreData) {
            const candidates = await discoverRetired(majorPath);
            if (candidates.length) {
                const decision = await discoverExistingDataDialog(candidates);
                if (decision.action === 'cancel') {
                    flash('已取消创建工作区，未生成任何配置。');
                    return null;
                }
                if (decision.action === 'restore' && decision.candidate) {
                    const restored = await restoreCandidate(effective, decision.candidate);
                    freshConfirmed.delete(pathKey(majorPath));
                    return restored;
                }
                if (decision.action === 'fresh') {
                    freshConfirmed.add(pathKey(majorPath));
                    effective = {...effective, releaseRetired: true};
                }
            }
        }
        if (existing && target !== current) {
            if (!backend.WorkspacePrepareDataMove || !backend.WorkspaceSaveProfileWithDataMove) {
                throw new Error('当前版本不支持切换工作区数据存放位置');
            }
            const rawPreview: unknown = await backend.WorkspacePrepareDataMove(existing.id, existing.revision, target);
            const preview = parseDataMovePreview(rawPreview);
            if (!preview) throw new Error('未收到迁移预览，请重试');
            const reveal = backend.ShowInFolder
                ? (path: string) => { void Promise.resolve(backend.ShowInFolder?.(path)).catch(e => flash('打开位置失败：' + String(e), true)); }
                : undefined;
            const result = await confirmDataMoveDialog(preview, {reveal});
            if (result.choice === 'cancel') {
                await backend.WorkspaceCancelDataMove?.(preview.ticket);
                return null;
            }
            const needsChoice = ['retained', 'conflict', 'unknown'].includes(preview.status || '');
            if (needsChoice) {
                if (!backend.WorkspaceChooseDataMove) throw new Error('当前版本不支持确认保留哪一侧数据');
                await backend.WorkspaceChooseDataMove(preview.ticket, result.choice);
            }
            const moved: unknown = await backend.WorkspaceSaveProfileWithDataMove(effective, preview.ticket);
            if (!isProfile(moved)) throw new Error('未收到保存回执，请重新读取配置');
            return moved;
        }
        if (!existing && target === 'app') {
            const saved = await saveNewExternalProfile(effective);
            if (saved) freshConfirmed.delete(pathKey(majorPath));
            return saved;
        }
        const saved: unknown = await backend.WorkspaceSaveProfile?.(effective);
        if (!isProfile(saved)) throw new Error('未收到保存回执，请重新读取配置');
        freshConfirmed.delete(pathKey(majorPath));
        return saved;
    }

    const canSwitchDataLocation = !!(backend.WorkspacePrepareDataMove && backend.WorkspaceSaveProfileWithDataMove);
    const dialog = createWorkspaceProfileDialog({
        allowMultiple: !!backend.WorkspaceBrowseFolder,
        dataLocation: canSwitchDataLocation ? {save: saveProfileDraft} : undefined,
        pickFolder,
        isDir: backend.ReadDir
            ? path => backend.ReadDir!(path, 1).then(() => true, () => false)
            : undefined,
        // 顶层 save 只在没有存放位置策略时用（那时选不到 app，取消分支不会走到）；
        // 取消创建返回 null 的语义由 dataLocation.save 承担（弹窗保留草稿、不报错、不落盘）。
        save: draft => saveProfileDraft(draft).then(saved => {
            if (!saved) throw new Error('已取消保存');
            return saved;
        }),
        onSaved(profile, context) {
            notify();
            if (!context.foreground) return;
            const promoted = promotePending;
            promotePending = false;
            if (!context.created) return;
            const major = profile.roots.find(r => r.id === profile.major);
            if (!major) return;
            // 「转为工作区」只是补一份配置：根没变，不重新打开也不切视图。
            if (promoted) return;
            // 新建的工作区主目录恰好已是当前窗口打开的目录时，也不必再走一次打开。
            const current = currentRoot?.();
            if (current && pathKey(current) === pathKey(major.path)) return;
            try {
                Promise.resolve(open(major.path)).catch(e => flash('已保存，打开失败。可从工作区重试：' + String(e), true));
            } catch (e) {
                flash('已保存，打开失败。可从工作区重试：' + String(e), true);
            }
        },
    });
    registerDrop?.(paths => dialog.acceptDroppedPaths(paths));
    return {
        createWorkspace: () => { promotePending = false; dialog.open(); },
        // 侧边栏工作区菜单：把尚未配置的普通文件夹升级为工作区（预填为唯一源文件夹）。
        promoteWorkspaceFolder: (path: string) => { promotePending = true; dialog.open(undefined, path); },
        canInspectWorkspaceRepoOwnership: canInspect,
        inspectWorkspaceRepoOwnership: (profile: WorkspaceProfile, anchor?: HTMLElement) => {
            if (!backend.WorkspaceRepoOwnership || !canInspect(profile)) return;
            const request = backend.WorkspaceRepoOwnership.bind(backend);
            openWorkspaceRepoOwnership(profile, request, () => canInspect(profile), anchor);
        },
        editWorkspaceProfile: (profile: WorkspaceProfile) => { promotePending = false; dialog.open(profile); },
        removeWorkspaceProfile: (profile: WorkspaceProfile) => {
            const title = '移除工作区';
            const major = profile.roots.find(root => root.id === profile.major);
            const location = profile.workspaceDataLocation || 'project';
            const body = el('div', 'workspace-profile-migration-copy wd-dialog');
            body.append(el('p', '', `确定移除「${profile.name}」的工作区配置吗？`));
            const list = el('ul', 'wd-remove-list');
            for (const line of ['不再显示该工作区的组合配置。', '不会删除项目源文件。', '已有 AI 会话记录继续保留。', '工作区数据可以稍后重新恢复。']) {
                list.append(el('li', '', line));
            }
            body.append(el('p', '', '移除后：'), list);
            const dataLine = el('p', 'workspace-profile-migration-path',
                `工作区数据：保留（${location === 'app' ? '应用数据目录' : '主目录 .cadt'}）`);
            body.append(dataLine);
            body.append(el('p', 'wd-meta', '可在 设置 → 存储与清理 → 工作区数据 中恢复、导入或删除保留的数据；移除配置与删除数据是两件事。'));
            const cancel = createButton({label: '取消', onClick: () => modal.close()});
            const modal = createModal({id: 'workspace-profile-remove', mask: 'auto', ariaLabel: title, restoreFocus: true, initialFocus: cancel});
            if (backend.WorkspaceDataOverview) {
                void Promise.resolve()
                    .then(() => backend.WorkspaceDataOverview?.())
                    .then((raw: unknown) => {
                        const entries = (raw as {entries?: Array<Record<string, unknown>>} | null)?.entries;
                        const entry = Array.isArray(entries)
                            ? entries.find(item => item.kind === 'active' && item.workspaceId === profile.id) : undefined;
                        if (entry) {
                            dataLine.textContent = `工作区数据：保留（${location === 'app' ? '应用数据目录' : '主目录 .cadt'} · ${Number(entry.files) || 0} 个文件 · ${formatDataBytes(Number(entry.bytes) || 0)}）`;
                        }
                    })
                    .catch(e => console.warn('读取工作区数据统计失败', e));
            }
            const remove = createButton({label: '移除工作区', variant: 'danger', onClick: () => {
                modal.close();
                void (async () => {
                    try {
                        await backend.WorkspaceRemoveProfile?.(profile.id, profile.revision);
                        if (major) freshConfirmed.delete(pathKey(major.path));
                        notify();
                        flash('已移除工作区配置，工作区数据已保留。可在 设置 → 存储与清理 → 工作区数据 中恢复或删除。');
                    } catch (e) {
                        flash('未移除工作区配置：' + String(e), true);
                        void refresh();
                    }
                })();
            }});
            modal.open({title, body, footer: [cancel, remove]});
        },
        workspaceProfiles: () => profiles,
        onWorkspaceProfilesChanged: (callback: () => void) => {
            onChange = callback;
            // 非编辑器窗口（独立设置窗 / 浮窗）：工作区配置绑定只对主窗口开放，
            // 不订阅、不预取，避免构造 AI 面板设置域时误弹「工作区配置不可用，已保留原文件」。
            if (!manageable()) return;
            if (typeof BroadcastChannel !== 'undefined') {
                channel = new BroadcastChannel(WORKSPACE_PROFILE_CHANNEL);
                channel.addEventListener('message', () => { invalidateWorkspaceRepoOwnership(); void refresh(); });
            }
            window.addEventListener('focus', () => void refresh());
            window.addEventListener('pagehide', () => { channel?.close(); invalidateWorkspaceRepoOwnership(); }, {once: true});
            void refresh();
        },
    };
}
