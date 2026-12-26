// 主窗口控制请求和资源变更分别接线。onWindow 只收发给本窗的命令；
// onWorkspace 只驱动聚焦目录；保护监听不能随聚焦根切走而失效。
import type {WindowEvents} from './window-lifetime.ts';
import {acceptWorkspace} from '../../core/event-scope.ts';

type WindowCommandDeps = {
    appEvents: Pick<WindowEvents, 'onWindow'>;
    openSettingsDirectoryPage: (payload: unknown) => void;
    openSettingsOwnerPage: (page: unknown) => void;
    settingsOwnerAction?: (payload: unknown) => void;
    settingsOwnerActionInvalidated?: (payload: unknown) => void;
    settingsOwnerActionBlocked?: (payload: unknown) => void;
    openTargets: (targets: any) => void;
    handleNotifyActivation: (payload: unknown) => void;
    openMemo: (locator: unknown) => void;
    /** 屏幕截图「发给 AI」「在应用内打开」：Go 投给主窗口的图（见 shell/windows/capture-share.ts）。 */
    receiveCaptureToAI?: (payload: unknown) => void;
    receiveCaptureImage?: (payload: unknown) => void;
    openTerminal: () => void;
    handleReuseSessionRequest: (req: any) => Promise<string>;
    reply: (id: string, status: 'ok' | 'mismatch') => unknown;
};

export function installWindowCommands(deps: WindowCommandDeps) {
    const {appEvents} = deps;
    appEvents.onWindow('settings-directory-open', payload => deps.openSettingsDirectoryPage(payload));
    appEvents.onWindow('settings-owner-page', page => deps.openSettingsOwnerPage(page));
    appEvents.onWindow('settings-owner-action', payload => deps.settingsOwnerAction?.(payload));
    appEvents.onWindow('settings-owner-action-invalidated', payload => deps.settingsOwnerActionInvalidated?.(payload));
    appEvents.onWindow('settings-owner-action-blocked', payload => deps.settingsOwnerActionBlocked?.(payload));
    appEvents.onWindow('open-targets', targets => deps.openTargets(targets));
    appEvents.onWindow('ai-notify-activate', payload => deps.handleNotifyActivation(payload));
    appEvents.onWindow('app-open-memo', locator => deps.openMemo(locator));
    // 载荷先在接收端过形状校验（shell/capture-share.ts）：token / URL 对不上的一律丢弃。
    appEvents.onWindow('capture-to-ai', payload => deps.receiveCaptureToAI?.(payload));
    appEvents.onWindow('capture-open-image', payload => deps.receiveCaptureImage?.(payload));
    appEvents.onWindow('app-open-terminal', () => deps.openTerminal());

    // reqId 由 Go 每次投递单独分配。只对有回执的复用请求去重：
    // CLI 启动转发没有 reqId，即使同一会话也要每次都能再次定位。
    const pending = new Set<string>();
    const answered = new Set<string>();
    appEvents.onWindow('app-open-ai-session', async req => {
        const id = req?.reqId;
        if (id && (pending.has(id) || answered.has(id))) return;
        if (id) pending.add(id);
        let status: 'ok' | 'mismatch' = 'mismatch';
        try {
            if (await deps.handleReuseSessionRequest(req) === 'ok') status = 'ok';
        } catch (e) {
            console.error('app-open-ai-session: 切换会话失败', e);
        }
        if (!id) return;
        pending.delete(id);
        // 仅保留最近一小段已完成请求，迟到的重复投递不能再次切走用户的会话。
        answered.add(id);
        if (answered.size > 128) answered.delete(answered.values().next().value!);
        try { await deps.reply(id, status); }
        catch (e) { console.warn('跨窗会话回执失败', e); }
    });
}

type WorkspaceEventsDeps = {
    appEvents: Pick<WindowEvents, 'onApp' | 'onWorkspace'>;
    currentRoot: () => string;
    currentExplorer: () => {handleExternalChanges?: Handler; handleMemberChange?: (payload: unknown) => void} | null;
    memberOwner?: () => string;
    handleExternalDocChanges: Handler;
    attributePluginServiceWrites: Handler;
    onMemoChange: Handler;
    onMemoResource: Handler;
    emitPluginChange: (root: string, payload: unknown) => void;
    panel: () => {handleResourceChange?: Handler; handleBridgeResourceChange?: Handler} | null;
    guard: () => {handleWorkspaceEvent: Handler} | null;
    currentWatchRoot: () => string;
    normalizeWsKey: (root: string) => string;
    hasRoot: (key: string) => boolean;
};
type Handler = (payload: any) => unknown;

export function installWorkspaceEvents(deps: WorkspaceEventsDeps) {
    const {appEvents} = deps;
    appEvents.onWorkspace('workspace-changed', deps.currentRoot, payload => {
        deps.currentExplorer()?.handleExternalChanges?.(payload);
        deps.handleExternalDocChanges(payload);
        // 写盘归因只补提示，不能取代文档重载/冲突判定。
        deps.attributePluginServiceWrites(payload);
        deps.onMemoChange(payload);
        deps.emitPluginChange(deps.currentRoot(), payload);
    });
    // 防破坏监听还需接收切走后仍在保护的旧根，不接其他窗口的陌生根。
    appEvents.onApp('workspace-changed', payload => {
        if (!payload?.root) return;
        // Editor tabs can outlive the focused tree root. The editor independently matches open paths.
        if (!acceptWorkspace(payload, deps.currentRoot())) deps.handleExternalDocChanges(payload);
        const key = deps.normalizeWsKey(payload.root);
        if (!key || (key !== deps.normalizeWsKey(deps.currentWatchRoot()) && !deps.hasRoot(key))) return;
        deps.guard()?.handleWorkspaceEvent(payload);
    });
    appEvents.onApp('resource-changed', payload => {
        if (payload?.kind === 'workspace-member-directory') {
            const owner = deps.memberOwner?.();
            if (owner && payload.owner === owner) deps.currentExplorer()?.handleMemberChange?.(payload);
            return;
        }
        if (payload?.kind === 'editor-documents') {
            deps.handleExternalDocChanges({root: payload.key, paths: payload.paths, overflow: payload.overflow});
            return;
        }
        deps.onMemoResource(payload);
        const panel = deps.panel();
        panel?.handleResourceChange?.(payload);
        panel?.handleBridgeResourceChange?.(payload);
        // 独立 ResourceWatcher 直接提供根和增删分类。不可只转发 paths。
        if (payload?.kind === 'wipeguard' && payload.key) {
            const {key: root, paths, removed, present, overflow} = payload;
            deps.guard()?.handleWorkspaceEvent({root, paths, removed, present, overflow});
        }
    });
}
