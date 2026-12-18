// 一个窗口一份设置页实例。操作读取窗口的实时设置和根，不能把可替换的 settings 拍成快照。
// app-pages-host 只拿可挂载的页面，不知道设置对话框的内部控件。
import {createActivityPane} from './activity-pane.ts';
import {createSettingsPaneAppPages} from './settings-pane-app-pages.ts';
import {createSettingsPaneUsageStats} from './settings-pane-usage-stats.ts';
import {createSettingsPaneExternalTools} from './settings-pane-external-tools.ts';
import {createSettingsPaneNewFileMenu} from './settings-pane-new-file-menu.ts';
import {createSettingsPaneLifecycle} from './settings-pane-lifecycle.ts';
import {createSettingsPaneStorage} from './settings-pane-storage.ts';
import {createSettingsPaneWipeguard} from './settings-pane-wipeguard.ts';
import {createSettingsPanePlanCleanup} from './settings-pane-plan-cleanup.ts';
import {mountOrchestrationSettings} from './settings-pane-orchestration.ts';
import type {ConfirmDialogFn} from '../../types/dialogs.d';

type Lifecycle = Parameters<typeof createSettingsPaneLifecycle>[0];
type External = Parameters<typeof createSettingsPaneExternalTools>[0];
type Storage = Parameters<typeof createSettingsPaneStorage>[0];

interface WindowPanePorts {
    readonly settings: Lifecycle['settings'];
    readonly backend: Storage['backend'];
    currentRoot(): string;
    flash(message: string, tone?: boolean | string): void;
    applySettings(): void;
    confirmAction: ConfirmDialogFn;
    enhanceSetSelects(): void;
    activity: {readonly activityLog: unknown; readonly elsSettings: unknown; openActivitySettings(): void};
    directory: Omit<Parameters<typeof createSettingsPaneAppPages>[0], 'settings'>;
    hooks: Pick<Lifecycle, 'analyzeDangerousCommand' | 'sessionPathKey' | 'runOnce' | 'runOnceEntry'>;
    cleanup: Pick<Parameters<typeof createSettingsPanePlanCleanup>[0], 'planCleanup'>;
    syncConfig(): void;
    tools: Required<Pick<External, 'getMcpToolDefs' | 'getAiPanel' | 'ensureAiPanel' | 'openExternalUrl'>>;
}

export function createWindowPanes(ports: WindowPanePorts) {
    // Object spread 会提前读取 getter。共享接口显式转发，存储页要 root()，两个附加区则要根值。
    const activity = createActivityPane({
        get settings() { return ports.settings; },
        get backend() { return ports.backend; },
        get activityLog() { return ports.activity.activityLog; },
        get elsSettings() { return ports.activity.elsSettings; },
        openActivitySettings: ports.activity.openActivitySettings, openConfirmDialog: ports.confirmAction,
        applySettings: ports.applySettings, flash: ports.flash,
    });
    const usageStats = createSettingsPaneUsageStats({backend: ports.backend, flash: ports.flash});
    const externalTools = createSettingsPaneExternalTools({
        ...ports.tools, backend: ports.backend, flash: ports.flash,
        enhanceSetSelects: ports.enhanceSetSelects, confirmAction: ports.confirmAction,
    });
    const appPages = createSettingsPaneAppPages({
        ...ports.directory, get settings() { return ports.settings; },
    });
    const lifecycle = createSettingsPaneLifecycle({
        ...ports.hooks, get settings() { return ports.settings; }, getWorkspace: ports.currentRoot,
        applySettings: ports.applySettings, flash: ports.flash, confirmAction: ports.confirmAction,
    });
    const newFileMenu = createSettingsPaneNewFileMenu({
        get settings() { return ports.settings; }, applySettings: ports.applySettings, flash: ports.flash,
    });
    const settingsPaneStorage = createSettingsPaneStorage({
        get settings() { return ports.settings; },
        root: ports.currentRoot, applySettings: ports.applySettings, backend: ports.backend,
        flash: ports.flash, enhanceSetSelects: ports.enhanceSetSelects, openConfirmDialog: ports.confirmAction,
    });
    const settingsPaneWipeguard = createSettingsPaneWipeguard({
        get settings() { return ports.settings; },
        get root() { return ports.currentRoot(); },
        backend: ports.backend, applySettings: ports.applySettings, flash: ports.flash,
        confirmAction: ports.confirmAction, syncConfig: ports.syncConfig,
    });
    const settingsPanePlanCleanup = createSettingsPanePlanCleanup({
        ...ports.cleanup, get root() { return ports.currentRoot(); },
        get aiPanel() { return ports.tools.getAiPanel(); },
        backend: ports.backend, flash: ports.flash, confirmAction: ports.confirmAction,
    });

    // 搜索索引读取实时 DOM，故只在窗口启动时挂，不在每次打开设置时重复绑定。
    let unmount: (() => void) | undefined;
    let disposed = false;
    function start() {
        if (disposed || unmount) return;
        newFileMenu.renderNewFileMenuPane();
        unmount = mountOrchestrationSettings(document.getElementById('settings-orchestration-root'), {
            getSettings: () => ports.settings,
            applySettings: () => ports.applySettings(),
        });
    }

    let storageGeneration = 0;
    function dispose() {
        if (disposed) return;
        disposed = true;
        ++storageGeneration;
        settingsPanePlanCleanup.dispose();
        unmount?.();
        unmount = undefined;
    }
    async function renderStorage() {
        if (disposed) return;
        const generation = ++storageGeneration;
        const root = ports.currentRoot();
        const current = () => generation === storageGeneration && root === ports.currentRoot();
        settingsPanePlanCleanup.syncWorkspace();
        await settingsPaneStorage.renderStoragePane();
        if (!current()) return;
        await settingsPaneWipeguard.renderSection();
        if (!current()) return;
        await settingsPanePlanCleanup.renderSection();
    }
    function syncPlanWorkspace() { settingsPanePlanCleanup.resumeWorkspace(); }
    function suspendPlanWorkspace() { settingsPanePlanCleanup.suspendWorkspace(); }
    return {start, dispose, renderStorage, syncPlanWorkspace, suspendPlanWorkspace, lifecycle, appPages, newFileMenu, activity, usageStats, externalTools};
}
