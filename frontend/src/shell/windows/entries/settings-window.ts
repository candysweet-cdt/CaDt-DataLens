// settings-window.ts（P5 独立设置候选入口，仅隔离候选，不改正式默认路由）。
// 不 import main.ts / bridge-ui / 设置窗正文（shared-app）/ 会话运行时 / AI 面板。
// 装配真实设置域模块（settings-ui + 各 pane 模块）与极窄宿主服务；未接通的页面明确提示并保留旧入口。
import '../../../styles/base.css';
import '../../../styles/tokens.css';
// 公共组件基础样式（与主窗口同一份）。
import '../../../styles/components/buttons.css';
import '../../../styles/components/inputs.css';
import '../../../styles/components/select.css';
import '../../../styles/components/dialogs.css';
import '../../../styles/components/overlays.css';
import '../../../styles/components/feedback.css';
import '../../../styles/app.css';
import '../../../styles/settings/common.css';
import '../../../styles/settings.css';
import '../../../styles/overlay.css';
import '../../../styles/ai/privacy.css';
import '../../../styles/theme-light.css';
import {loadWailsRuntime, createRuntimeAdapter, createBackendProxy} from '../../../core/wails-runtime.ts';
import {createAppEventBridge, setAppEventBridge} from '../../../core/app-events.ts';
import {createWindowLifetime} from '../window-lifetime.ts';
import {installWindowShutdown} from '../../../core/window/window-shutdown.ts';
import {attachSettingsCloseLedgerReporter, settleSettingsForClose} from '../../../core/settings/close-settlement.ts';
import {kvGetJson} from '../../../core/kv-store.ts';
import {SETTINGS_KEY} from '../../../core/storage-keys.ts';
import {createDefaultSettings, allFormatDefs, defaultFormatSettings} from '../../../core/format-settings.ts';
import {LANG_DEFS, ENCODINGS, INDENTS, EOLS} from '../../../core/lang-defs.ts';
import {viewOptionsFor as coreViewOptionsFor} from '../../../core/view-options.ts';
import {normalizeSettings} from '../../../settings/runtime/settings-normalize.ts';
import {uiFonts, editorFonts, cjkFonts} from '../../../settings/controls/settings-fonts.ts';
import {defaultNewFileMenu, normalizeNewFileMenu} from '../../../explorer/new-file-menu.ts';
import {keymap} from '../../../core/keymap.ts';
import {themeRegistry} from '../../../core/theme/theme-registry.ts';
import {iconSvg} from '../../../core/icons.ts';
import {createButton, installDialogDrag, installModalStack, installTooltip, openModal} from '../../../core/ui/public.ts';
import {APP_PAGES} from '../../../core/app-pages.ts';
import {createSettingsUI} from '../../../settings/settings-ui.ts';
import {startStandaloneSettings} from '../../../settings/runtime/standalone-host.ts';
import {createSettingsOwnerPageOpener} from '../../../settings/runtime/settings-owner-destination.ts';
import {bindSettingsControls} from '../../../settings/runtime/settings-bindings.ts';
import {elsSettings} from '../../../settings/runtime/settings-els.ts';
import {createActivityPane} from '../../../settings/panes/activity-pane.ts';
import {createSettingsPaneAppPages} from '../../../settings/panes/settings-pane-app-pages.ts';
import {createSettingsPaneEnvvars} from '../../../settings/panes/settings-pane-envvars.ts';
import {createSettingsPaneLifecycle} from '../../../settings/panes/settings-pane-lifecycle.ts';
import {createSettingsPaneLang} from '../../../settings/panes/settings-pane-lang.ts';
import {createSettingsPaneNewFileMenu} from '../../../settings/panes/settings-pane-new-file-menu.ts';
import {mountOrchestrationSettings} from '../../../settings/panes/settings-pane-orchestration.ts';
import {createSettingsPaneRun} from '../../../settings/panes/settings-pane-run.ts';
import {createSettingsPaneStorage} from '../../../settings/panes/settings-pane-storage.ts';
import {createSettingsPaneUsageStats} from '../../../settings/panes/settings-pane-usage-stats.ts';
import {propsTimeText} from '../../../shell/properties-ui.ts';
import {createStandaloneAIPageStore, createStandaloneAIPreferencesHost} from '../../../settings/runtime/ai-settings-standalone.ts';
import {createStandaloneAIPagesHost} from '../../../settings/runtime/ai-settings-pages.ts';
import {createSettingsPaneWipeguard} from '../../../settings/panes/settings-pane-wipeguard.ts';
import {createSettingsPanePlanCleanup} from '../../../settings/panes/settings-pane-plan-cleanup.ts';
import * as planCleanupCore from '../../../core/settings/plan-cleanup.ts';

type Route = {pane?: string; row?: string; workspace?: string; generation?: string};
const UNWIRED_PAGES = '独立设置候选尚未接入此页面，请使用原设置窗口入口。';

function showStartupFailure(error: unknown) {
    const status = document.getElementById('settings-start');
    if (!status) return;
    const span = status.querySelector('span');
    if (span) span.textContent = '设置加载失败：' + String(error);
    const link = status.querySelector('a');
    if (link) link.removeAttribute('hidden');
}

async function boot() {
    const native = await loadWailsRuntime();
    let rt: any = createRuntimeAdapter(native);
    let backend: any = createBackendProxy(native?.Call);
    if (!native && (import.meta as any).env?.DEV) {
        const mock = await import('../../../dev/mock-backend.ts');
        rt = mock.mockRt;
        backend = mock.mockBackend;
    }
    if (!rt) throw Error('无法连接窗口运行时');
    if (!backend) throw Error('无法连接后端');
    let windowName: string | null = null;
    if (native) {
        try { windowName = await native.Window.Name(); } catch (e) { console.warn('读取窗口名失败', e); }
    }
    const appEvents = createAppEventBridge({rt, windowName, logf: (msg: string) => console.debug('[app-events]', msg)});
    setAppEventBridge(appEvents);
    const windowLifetime = createWindowLifetime(window, appEvents);
    windowLifetime.add(attachSettingsCloseLedgerReporter(backend));
    // 预检投票之外还必须接最终 ACK：Go 的 app-graceful-quit 等待本独立设置窗按轮次回执。
    installWindowShutdown({
        lifetime: windowLifetime, backend, clock: window,
        flushCsvCellEditor: () => {}, flushMemo: () => {}, panel: () => null,
        settleSettings: () => settleSettingsForClose(),
    });
    installModalStack(window);
    installDialogDrag(window);
    installTooltip();

    const toastEl = document.getElementById('settings-toast');
    let toastTimer = 0;
    const flash = (message: string, isError = false) => {
        if (toastEl) {
            toastEl.textContent = message;
            toastEl.classList.toggle('error', !!isError);
            toastEl.classList.remove('hidden');
            clearTimeout(toastTimer);
            toastTimer = window.setTimeout(() => toastEl.classList.add('hidden'), 4000);
        }
    };

    const defaultSettings = createDefaultSettings({defaultNewFileMenu});
    let stored: any = {};
    try { stored = kvGetJson(SETTINGS_KEY, {}) || {}; } catch (e) { console.warn('读取设置失败', e); }
    const settingsObj: any = normalizeSettings({
        defaults: defaultSettings, stored, uiFonts, editorFonts, cjkFonts,
        normalizeNewFileMenu, setKeyStyle: id => keymap.setStyle(id), viewportWidth: window.innerWidth,
    });

    const workspaceObj: any = {
        folder: null,
        relativePathFrom(path: string, root: string) {
            const norm = (value: string) => String(value || '').replace(/\\/g, '/').replace(/\/+$/, '');
            const p = norm(path), r = norm(root);
            if (!p || !r) return '';
            const lower = (value: string) => /^[A-Za-z]:\//.test(value) ? value.toLowerCase() : value;
            return lower(p).startsWith(lower(r) + '/') ? p.slice(r.length + 1) : '';
        },
        applyTreeRefreshInterval() {},
        applyTreeCadDir() {},
        treeRoot: () => workspaceObj.folder || '',
    };

    let settingsUI: any = null;
    let applySettings = () => {};
    let settingsOwnerGeneration: string | undefined;
    const settingsService: any = {
        get value() { return settingsObj; },
        get key() { return SETTINGS_KEY; },
        apply: () => applySettings(),
        defaultFormatSettings: () => defaultFormatSettings(),
        listThemes: () => themeRegistry.listUiThemes(),
        get developerMode() { return !!settingsObj.developerMode; },
        refreshDeveloperMode: () => {
            if (!backend.GetDeveloperMode) return;
            void Promise.resolve(backend.GetDeveloperMode()).then((value: unknown) => {
                settingsObj.developerMode = !!value;
                if (elsSettings.developerMode) elsSettings.developerMode.checked = !!value;
            }).catch((e: unknown) => console.warn('读取开发者模式失败', e));
        },
        refreshLogPath: () => {
            if (!backend.GetLogPath) return;
            void Promise.resolve(backend.GetLogPath()).then((path: string) => {
                if (elsSettings.logPath) elsSettings.logPath.textContent = path ? '日志文件：' + path : '日志文件：—';
            }).catch((e: unknown) => console.warn('读取日志路径失败', e));
        },
        applySidebarUI: () => {},
    };

    const openOwnerDestination = createSettingsOwnerPageOpener({
        backend,
        flash,
        getGeneration: () => settingsOwnerGeneration,
    });
    const confirmAction: any = (message: string, action: () => unknown, okLabel = '确定', title = '确认') => {
        // 共用 core/ui 模态外壳；不伪造确认结果，仅用户点确认按钮才执行动作。
        const body = document.createElement('div');
        body.className = 'set-desc';
        body.textContent = message;
        let dialog: {close: () => void} | null = null;
        const cancel = createButton({label: '取消', onClick: () => dialog?.close()});
        const ok = createButton({label: okLabel, variant: 'primary', onClick: () => { dialog?.close(); void action(); }});
        dialog = openModal({id: 'p5-settings-standalone-confirm', mask: 'auto', tier: 'modal'}, {title, body, footer: [cancel, ok]});
    };

    const newFileMenu = createSettingsPaneNewFileMenu({
        get settings() { return settingsObj; },
        applySettings: () => settingsUI.applySettings(),
        flash,
    });
    const runPane = createSettingsPaneRun({
        get settings() { return settingsObj; },
        backend,
        applySettings: () => settingsUI.applySettings(),
        flash,
        runController: {currentLang: () => '', selfTest: () => flash(UNWIRED_PAGES, true)},
        requestDiagnostic: (lang: string) => openOwnerDestination('run-selftest-' + lang),
        syncRunConfigWidget: () => {},
    });
    const envPane = createSettingsPaneEnvvars({backend, flash, openConfirmDialog: confirmAction});
    // 格式与语言（P5 Batch 2 接通）：常量与 viewOptionsFor 读 core 唯一来源，不引 writing-ui。
    // 设置窗没有编辑器：file/switchMode 为空，格式「默认视图」只写设置不热切当前文档。
    const langPane = createSettingsPaneLang({
        settings: settingsObj,
        allFormatDefs,
        LANG_DEFS,
        ENCODINGS,
        INDENTS,
        EOLS,
        viewOptionsFor: (fmt: any) => coreViewOptionsFor(fmt, null),
        getFormatSettings: (id: string) => settingsUI.getFormatSettings(id),
        applySettings: () => settingsUI.applySettings(),
        backend,
        flash,
        file: null,
        switchMode: () => {},
        propsTimeText,
        termCwd: () => workspaceObj.folder || '',
    });
    langPane.setupFormatSettings();
    langPane.setupLanguageSettings();
    const appPagesPane = createSettingsPaneAppPages({
        openAppPageTab: (id: string) => openOwnerDestination(id, true),
        closeSettings: () => settingsUI.closeDialogs(),
        get settings(): any { return settingsObj; },
        iconSvg,
    });
    const lifecyclePane = createSettingsPaneLifecycle({
        settings: settingsObj,
        applySettings: () => settingsUI.applySettings(),
        flash,
        confirmAction,
        analyzeDangerousCommand: () => null,
        getWorkspace: () => workspaceObj.folder || '',
        sessionPathKey: (ws: string) => ws,
        runOnce: async () => { flash('工作区预指令需在编辑窗口执行。', true); return false; },
        runOnceEntry: async () => { flash('工作区预指令需在编辑窗口执行。', true); return false; },
    });
    const storagePane = createSettingsPaneStorage({
        settings: settingsObj,
        root: () => workspaceObj.folder || '',
        applySettings: () => settingsUI.applySettings(),
        backend,
        flash,
        enhanceSetSelects: () => settingsUI.enhanceSetSelects?.(),
        openConfirmDialog: confirmAction,
    });
    // 存储页追加区块：工作区防护与计划清理复用既有安全实现（破坏性动作已用 trackDestructiveOperation
    // 等待现有结果、失败可见；配置写入走 settings.wipeGuard + applySettings（settings-snapshot 预检））。
    const wipeguardPane = createSettingsPaneWipeguard({
        get backend(): any { return backend; },
        get root(): string { return workspaceObj.folder || ''; },
        get settings(): any { return settingsObj; },
        applySettings: () => settingsUI.applySettings(),
        confirmAction,
        flash: (message: string, tone?: string | boolean) => flash(message, tone === true || tone === 'error'),
        syncConfig: async () => {
            if (backend.WipeGuardConfigure) await backend.WipeGuardConfigure(settingsObj.wipeGuard || {});
        },
    });
    const planCleanupPane = createSettingsPanePlanCleanup({
        planCleanup: planCleanupCore,
        get backend(): any { return backend; },
        get root(): string { return workspaceObj.folder || ''; },
        aiPanel: null,
        flash,
        confirmAction,
    });
    const usageStatsPane = createSettingsPaneUsageStats({backend, flash});
    // AI 各页共用同一个页级窄配置端口（唯一 AI 配置 CAS writer / 读世代）；
    // 偏好页与通用配置/个性化/上下文/模型/权限页共用同一份配置快照。
    const aiPageStore = createStandaloneAIPageStore({
        backend, flash,
        // 跨窗口 AI 配置同步：本窗写盘成功后全窗广播（只带事件名，不带配置内容）。
        onPersisted: () => {
            try {
                if (rt && typeof rt.EventsEmit === 'function') rt.EventsEmit('ai-config-changed', {origin: windowName || ''});
            } catch (e) { console.warn('AI 配置变更广播失败', e); }
        },
    });
    // 别窗（主窗口 / 旧设置窗）写盘后重读并刷新本窗模型页：对齐页级配置与 CAS 基线，
    // 避免之后保存再基于旧基线触发「AI 配置已在另一窗口修改」合并提示。
    windowLifetime.appEvents.onApp('ai-config-changed', (payload: unknown) => {
        const origin = payload && typeof payload === 'object' ? (payload as {origin?: unknown}).origin : '';
        if (origin && windowName && origin === windowName) return;
        if (!aiPageStore.isLoaded() || aiPageStore.pending()) return;
        void aiPageStore.load();
    });
    const aiPreferencesHost = createStandaloneAIPreferencesHost({backend, flash, store: aiPageStore});
    const aiPagesHost = createStandaloneAIPagesHost({
        backend,
        flash,
        store: aiPageStore,
        getSettings: () => settingsObj,
        applySettings: () => settingsUI.applySettings(),
        getGeneration: () => settingsOwnerGeneration,
        openOwnerDestination: destination => openOwnerDestination(destination),
    });
    let storageNoticeShown = false;
    const appendStorageUnavailableNotice = () => {
        if (storageNoticeShown) return;
        const pane = document.querySelector<HTMLElement>('.settings-pane[data-pane="storage"]');
        if (!pane) return;
        storageNoticeShown = true;
        const card = document.createElement('div');
        card.className = 'set-card';
        card.id = 'storage-standalone-unavailable';
        const desc = document.createElement('div');
        desc.className = 'set-desc';
        desc.textContent = '外部工具配置、插件设置面板与智能体位于应用页面（DOM 不在独立设置候选）：可在来源编辑窗口打开对应页面。';
        const actions = document.createElement('div');
        actions.className = 'set-control';
        const openExternal = createButton({
            label: '打开外部工具页',
            size: 'sm',
            onClick: () => {
                void openOwnerDestination('external-tools').then(ok => { if (ok) settingsUI?.closeDialogs?.(); });
            },
        });
        openExternal.id = 'storage-open-external-tools';
        const openPlugins = createButton({
            label: '打开插件中心',
            size: 'sm',
            onClick: () => {
                void openOwnerDestination('plugins').then(ok => { if (ok) settingsUI?.closeDialogs?.(); });
            },
        });
        openPlugins.id = 'storage-open-plugins';
        const openAgents = createButton({
            label: '打开智能体页',
            size: 'sm',
            onClick: () => {
                void openOwnerDestination('agents').then(ok => { if (ok) settingsUI?.closeDialogs?.(); });
            },
        });
        openAgents.id = 'storage-open-agents';
        actions.append(openExternal, openPlugins, openAgents);
        card.append(desc, actions);
        pane.appendChild(card);
    };
    const activityPane = createActivityPane({
        settings: settingsObj,
        backend,
        elsSettings,
        openActivitySettings: () => settingsUI.openSettingsAtRow('general', elsSettings.activityLog),
        openConfirmDialog: confirmAction,
        applySettings: () => settingsUI.applySettings(),
        flash,
    });

    let orchestrationMounted = false;
    const mountOrchestration = () => {
        if (orchestrationMounted) return;
        orchestrationMounted = true;
        mountOrchestrationSettings(document.getElementById('settings-orchestration-root'), {
            getSettings: () => settingsObj,
            applySettings: () => settingsUI.applySettings(),
        });
    };

    settingsUI = createSettingsUI({
        nativeWindow: false,
        doc: undefined,
        workspace: workspaceObj as any,
        settings: settingsService,
        notify: {flash},
        ui: {
            get els() { return {lock: null}; },
            fonts: {ui: uiFonts, cjk: cjkFonts, editor: editorFonts},
            iconSvg: (icon: string, size?: number) => iconSvg(icon, size),
            get rt() { return rt; },
            lockIcon: iconSvg('lock'),
            unlockIcon: iconSvg('unlock'),
        } as any,
        backend,
        panes: {
            activity: () => activityPane.renderActivityPane(),
            appPages: () => appPagesPane.renderAppPagesPane(),
            envVars: () => envPane.renderEnvVarsPane(),
            fmtTable: () => langPane.renderFmtTable(),
            formatPane: (id: string) => langPane.renderFormatPane(id),
            langPane: (id: string) => langPane.renderLangPane(id),
            pluginSettingsPane: (pane: string) => {
                flash('插件设置面板在来源编辑窗口的插件中心打开。');
                void openOwnerDestination('plugins').then(ok => { if (ok) settingsUI?.closeDialogs?.(); });
                return pane;
            },
            run: () => runPane.renderRunPane(),
            lifecycle: () => lifecyclePane.renderLifecyclePane(),
            usageStats: () => usageStatsPane.renderUsageStatsPane(),
            storage: () => {
                void Promise.resolve(storagePane.renderStoragePane())
                    .then(() => wipeguardPane.renderSection())
                    .then(() => planCleanupPane.renderSection())
                    .catch(error => console.warn('设置候选存储页追加区块渲染失败', error))
                    .finally(appendStorageUnavailableNotice);
            },
        },
        host: {
            allFormatDefs,
            appPages: APP_PAGES as unknown as any[],
            langDefs: LANG_DEFS,
            newFileMenuPane: newFileMenu,
            openAppPageTab: (pageId: string) => openOwnerDestination(pageId),
            openOwnerDestination: (destination: string) => openOwnerDestination(destination),
            updateStatus: () => {},
        },
        ai: {
            refreshPane: (pane: string) => {
                if (pane === 'orchestration') mountOrchestration();
                else if (pane === 'preferences') void aiPreferencesHost.open();
                else if (pane === 'ai' || pane === 'persona' || pane === 'context' || pane === 'models' || pane === 'permissions'
                    || pane === 'ai-runtime' || pane === 'ai-notify' || pane === 'permissions-classifier' || pane === 'permissions-advanced' || pane === 'privacy') {
                    void aiPagesHost.open(pane);
                } else if (pane === 'gen-models') {
                    flash('生图/视频配置已迁至外部工具页，正在请求在来源编辑窗口打开。');
                    void openOwnerDestination('external-tools-gen-models').then(ok => { if (ok) settingsUI?.closeDialogs?.(); });
                } else flash(UNWIRED_PAGES, true);
            },
            applyDisplaySettings: () => {},
        },
    });
    applySettings = settingsUI.applySettings;
    void settingsUI.setConfirmAction?.(confirmAction);
    // 导航与关闭按钮：正式窗由 writing-mode 绑定；独立候选自己接，不引入编辑域。
    const nav = document.querySelector<HTMLElement>('.settings-nav');
    if (nav) {
        nav.addEventListener('click', event => {
            const target = event.target as Element | null;
            const parent = target?.closest('.snav-parent');
            if (parent) {
                const group = parent.closest('.snav-group');
                if (group) {
                    const expanded = group.classList.toggle('expanded');
                    parent.setAttribute('aria-expanded', String(expanded));
                }
                return;
            }
            const item = target?.closest('.snav-item[data-pane]') as HTMLElement | null;
            if (!item?.dataset.pane) return;
            settingsUI.selectSettingsPane(item.dataset.pane);
            if (item.dataset.pane === 'integration') settingsUI.syncIntegrationStatus();
        });
    }
    document.querySelectorAll('#dlg-settings .dialog-close').forEach(button => {
        button.addEventListener('click', () => settingsUI.closeTopDialog());
    });
    // 跨窗设置同步与正式设置窗共用同一合并入口（剥每窗布局键）；本窗只重绘自己。
    windowLifetime.appEvents.onApp('settings-changed', (payload: {values?: unknown}) => {
        if (payload && payload.values !== undefined) settingsUI.applyRemoteSettings(payload.values);
    });

    bindSettingsControls({
        els: elsSettings,
        getSettings: () => settingsObj,
        applySettings: () => settingsUI.applySettings(),
        renderMarkdownPreview: () => {},
        mdSyncScrollFromAce: () => {},
        updateStatus: () => {},
        showBanner: () => {},
        hideBanner: () => {},
        humanizeCounts: () => {},
        renderTabs: () => {},
        flash,
        syncDevConsoleVisibility: () => {},
        logFrontend: () => {},
        setDeveloperMode: (value: boolean) => { settingsObj.developerMode = value; },
        backend,
        getExplorer: () => null,
        getFile: () => null,
        getCurrentMode: () => 'tree',
    } as any);

    await startStandaloneSettings({
        getRoute: () => backend.GetSettingsWindowRoute(),
        closeReview: backend.SettingsSaveVote ? {
            events: windowLifetime.appEvents,
            vote: (id: string, status: string) => backend.SettingsSaveVote(id, status),
        } : undefined,
        ownerGeneration: generation => { settingsOwnerGeneration = generation; },
        workspace: path => { workspaceObj.folder = path || null; },
        onNavigate: fn => {
            windowLifetime.appEvents.onWindow('settings-window-navigate', needsPaint => fn(needsPaint === true));
        },
        apply: () => settingsUI.applySettings(),
        open: (pane: string) => settingsUI.openSettings(pane),
        locate: (pane: string, row: HTMLElement) => settingsUI.openSettingsAtRow(pane, row),
        reveal: () => backend.SettingsWindowFirstPaint(),
        minimize: () => rt?.WindowMinimise?.(),
        maximize: () => rt?.WindowToggleMaximise?.(),
        isMaximised: () => rt?.WindowIsMaximised?.() ?? Promise.resolve(false),
        toast: flash,
    });
}

void boot().catch(error => {
    console.warn('独立设置候选启动失败', error);
    showStartupFailure(error);
});
