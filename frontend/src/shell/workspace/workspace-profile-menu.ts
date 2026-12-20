import {el} from '../../core/dom.ts';
import {WORKSPACE_PROFILE_CHANNEL} from '../../core/storage-keys.ts';
import {openWorkspaceRepoOwnership, invalidateWorkspaceRepoOwnership} from './workspace-repo-ownership.ts';
import {toPosixPath, stripTrailingSlashes} from '../../core/path-key.ts';
import {publishWorkspaceProfiles} from './workspace-profile-view.ts';
import {createButton, createModal} from '../../core/ui/public.ts';
import type {WorkspaceProfile, WorkspaceProfileDraft} from '../../core/workspace/workspace-profile-path.ts';
import {createWorkspaceProfileDialog} from './workspace-profile-dialog.ts';

type Port = {
    WorkspaceProfiles?: () => Promise<unknown>;
    WorkspaceRepoOwnership?: (id: string, revision: number) => Promise<unknown>;
    WorkspaceBrowseFolder?: (...args: never[]) => Promise<unknown>;
    WorkspaceSaveProfile?: (draft: WorkspaceProfileDraft) => Promise<unknown>;
    WorkspaceRemoveProfile?: (id: string, revision: number) => Promise<void>;
};
type Dependencies = {
    backend: Port;
    pickFolder: () => Promise<string>;
    currentRoot?: () => string;
    boundRoot?: () => string | null;
    open: (path: string) => void | Promise<unknown>;
    flash: (message: string, error?: boolean) => void;
};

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
export function buildWorkspaceProfileMenu({backend, pickFolder, open, flash, currentRoot, boundRoot}: Dependencies) {
    if (!backend?.WorkspaceProfiles || !backend.WorkspaceSaveProfile || !backend.WorkspaceRemoveProfile ||
        typeof document === 'undefined') return {};
    let profiles: WorkspaceProfile[] = [];
    let generation = 0;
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
            profiles = next;
            publishWorkspaceProfiles(profiles);
            onChange?.();
        }
        return true;
    }

    function notify() {
        invalidateWorkspaceRepoOwnership();
        channel?.postMessage('changed');
        void refresh();
    }

    const dialog = createWorkspaceProfileDialog({
        allowMultiple: !!backend.WorkspaceBrowseFolder,
        pickFolder,
        async save(draft) {
            const saved: unknown = await backend.WorkspaceSaveProfile?.(draft);
            if (!isProfile(saved)) throw new Error('未收到保存回执，请重新读取配置');
            return saved;
        },
        onSaved(profile, context) {
            notify();
            if (!context.foreground || !context.created) return;
            const major = profile.roots.find(r => r.id === profile.major);
            if (!major) return;
            try {
                Promise.resolve(open(major.path)).catch(e => flash('已保存，打开失败。可从工作区重试：' + String(e), true));
            } catch (e) {
                flash('已保存，打开失败。可从工作区重试：' + String(e), true);
            }
        },
    });
    return {
        createWorkspace: () => dialog.open(),
        canInspectWorkspaceRepoOwnership: canInspect,
        inspectWorkspaceRepoOwnership: (profile: WorkspaceProfile, anchor?: HTMLElement) => {
            if (!backend.WorkspaceRepoOwnership || !canInspect(profile)) return;
            const request = backend.WorkspaceRepoOwnership.bind(backend);
            openWorkspaceRepoOwnership(profile, request, () => canInspect(profile), anchor);
        },
        editWorkspaceProfile: (profile: WorkspaceProfile) => dialog.open(profile),
        removeWorkspaceProfile: (profile: WorkspaceProfile) => {
            const title = '移除工作区配置';
            const cancel = createButton({label: '取消', onClick: () => modal.close()});
            const modal = createModal({id: 'workspace-profile-remove', mask: 'auto', ariaLabel: title, restoreFocus: true, initialFocus: cancel});
            const remove = createButton({label: '移除配置', variant: 'danger', onClick: () => {
                modal.close();
                void (async () => {
                    try {
                        await backend.WorkspaceRemoveProfile?.(profile.id, profile.revision);
                        notify();
                    } catch (e) {
                        flash('未移除工作区配置：' + String(e), true);
                        void refresh();
                    }
                })();
            }});
            modal.open({title, body: el('p', '', '仅移除组合配置，磁盘文件、会话和最近记录不受影响。'), footer: [cancel, remove]});
        },
        workspaceProfiles: () => profiles,
        onWorkspaceProfilesChanged: (callback: () => void) => {
            onChange = callback;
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
