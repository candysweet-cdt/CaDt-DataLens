// settings-ui.js：设置页核心（theme/字体/缩进/只读锁/applySettings/设置搜索/集成状态/字数统计）。
// 操作留痕（docs/unfinished-plans/operation-audit-log.md）——只记状态改变类摘要，正文/剪贴板/密钥永不落盘。
//
// 依赖一律经 deps 延迟求值（调用方传 getter），不在创建期解构。
// 对话框族、行式下拉、设置搜索已拆到同目录兄弟模块，经 Object.create 委托同一 deps。
import {refreshAutoStartOnOpen} from './runtime/autostart-control.ts';
import {createSnapshotWriter, inSettingsWindow, rowTarget, serializeSettingsSnapshot, settleSnapshotForClose} from './runtime/standalone-host.ts';
import {mountSettingsWindowModeSwitch, useSeparateSettingsWindow} from './runtime/settings-window-mode.ts';
import {registerSettingsCloseCheck} from '../core/settings/close-settlement.ts';
import {createActivityLog} from '../core/activity-log.ts';
import {createButton} from '../core/ui/public.ts';
import {iconSvg} from '../core/icons.ts';
import {kvGetJson} from '../core/kv-store.ts';
import {mdPreviewWidthCss} from '../core/md-preview-width.ts';
import {isDocReadOnly} from '../core/readonly.ts';
import {CODE_SHOT_RADII, CODE_SHOT_SCALES} from '../core/code-shot.ts';
import {refreshFileIconElements, setFileIconTheme} from '../core/fileicons.ts';
import {themeRegistry} from '../core/theme/theme-registry.ts';
import {CODE_STYLE_AUTO, currentCodeStyleName, isValidCodeStyleId} from './controls/code-styles.ts';
import {createSettingsDialogs} from './runtime/settings-dialogs.ts';
import {createSettingsSearch} from './runtime/settings-search.ts';
import {createWordCount} from './runtime/settings-wordcount.ts';
import {createSettingsWindow} from './runtime/settings-window.ts';
import {createSettingsTheme} from './controls/settings-theme.ts';
import {createSettingsIntegration} from './runtime/settings-integration.ts';
import {elsDialogs, elsSettings, type SettingsUiEls} from './runtime/settings-els.ts';
import {createSettingsDropdowns} from './controls/settings-dropdowns.ts';
import {createSettingsSelect} from './controls/settings-select.ts';
import {renderShortcutsTable, KEY_STYLES, DEFAULT_KEY_STYLE, isValidKeyStyleId, keyStyleName} from '../core/keybindings.ts';
import {renderEditorShortcutsTable} from '../core/editor-keybindings.ts';
import {SCROLL_STYLES} from '../core/scroll-styles.ts';
import {keymap} from '../core/keymap.ts';
import {createRemoteSettingsSync} from './runtime/settings-sync.ts';
import {createTrackedBackendWrite} from './runtime/settings-mode-sync.ts';
import {requestExternalVoiceConfig} from './panes/settings-pane-external-tools.ts';
import {mountComposerPreferences} from './panes/composer-preferences.ts';
import {createVoiceInputSettings} from './panes/voice-input-settings.ts';
import {createSettingsPaneHotkeys} from './panes/settings-pane-hotkeys.ts';
import {createSettingsPaneCapture} from './panes/settings-pane-capture.ts';
// 插件中心已迁为应用页面：openSettings('plugins', …) 的深链要先把目标段压进页面入口队列。
// 只 import 模块级函数（不碰工厂），不构成循环依赖——该模块不 import settings-ui。
import {requestPluginCenterSegment} from './panes/settings-pane-plugins.ts';
import {afterSettingsOwnerOpen} from './runtime/settings-owner-destination.ts';
import {mountAIPrivacySettingsInDocument} from './runtime/ai-privacy-settings-pane.ts';

// ===== 契约类型（与 main.js 组合根的实际接线一一对应；探针见 docs/finished-plans/frontend-typescript.md）=====

// 字体表项（main.js 的 uiFonts / cjkFonts / editorFonts 共用形状；applySettings 需要 family 拼字体栈）。
type SettingsUiFontFace = {
    id: string;
    name: string;
    family: string;
};
// 编辑器补全开关（settings.completion，归一化语义与 core/completion.js 一致）。
type SettingsUiCompletion = {
    files?: boolean;
    sql?: boolean;
    live?: boolean;
};
// 单格式设置（settings.formatSettings 的值形状）。
type SettingsUiFormatSettings = {
    encoding?: string;
    indent?: string;
    eol?: string;
    view?: string;
};
// 设置对象子集——本文件读写的键（main.js defaultSettings 的形状；真实对象还混存
// AI / 阅读 / 运行等大量键，由各域 deps 自行收窄，这里不穷举）。
type SettingsData = {
    fixedKeys: boolean;
    autoSave: boolean;
    openMode: string;
    closeAction: string;
    keyWidth: number;
    sidebarFont: number;
    treeGuides: boolean;
    treeCounts: boolean;
    treeRefreshInterval: number;
    showCadDir: boolean;
    sidebarWidth: number;
    gitCommitAreaHeight: number;
    codeGuides: boolean;
    alwaysOnTop: boolean;
    editorFont: number;
    editorLineHeight: number;
    codeWrap: boolean;
    completion: SettingsUiCompletion;
    scrollStyle: string;
    codeShotTitle: boolean;
    codeShotLineNumbers: boolean;
    codeShotRadius: number;
    codeShotScale: number;
    mdLineNumbers: boolean;
    mdScrollSync: boolean;
    mdPreviewWidth: string;
    mdImageLocation: string;
    mdImagePath: string;
    mdImageDir: string;
    aiFullscreenWidth: string;
    aiPanelSide: string;
    autoCheckUpdate: boolean;
    treeExpandDefault: string;
    showBanners: boolean;
    readOnlyMode: boolean;
    theme: string;
    codeStyle: string;
    iconTheme: string;
    keyStyle: string;
    uiFont: string;
    uiCjkFont: string;
    editorFontFamily: string;
    editorCjkFont: string;
    writingMode: boolean;
    memoFont: string;
    writingFont: string;
    writingFontSize: number;
    writingPaper: string;
    writingLineNumbers: boolean;
    writingTypewriter: boolean;
    writingFocus: boolean;
    writingDailyGoal: number;
    formatSettings: Record<string, SettingsUiFormatSettings>;
    activityLog: boolean;
    activityRetentionMonths: number;
    tabCloseMode: string;
    dblClickClose: boolean;
    shiftClickClose: boolean;
};
// 设置页静态元素表（index.html 静态节点，65 个 id 按存在即用注解——本文件无守卫直接
// 解引用的键按非空；带 if 守卫的键保留可空。「操作记录」四键已迁应用页面标签页，
// index.html 无对应元素，恒为 null）。
// Wails 运行时子集（main.js 的 rt；窗口形态 / 事件广播）。
type SettingsUiRt = {
    WindowSetAlwaysOnTop: (value: boolean) => void | Promise<void>;
    WindowIsFullscreen: () => Promise<boolean>;
    WindowFullscreen: () => void | Promise<void>;
    WindowUnfullscreen: () => void | Promise<void>;
    EventsEmit: (event: string, data?: unknown) => void;
};
// Ace 编辑器实例子集（本文件触达的方法；调用都在 try/catch 或守卫内）。
type SettingsUiAce = {
    getSession: () => { setUseWrapMode: (value: boolean) => void; };
    setDisplayIndentGuides: (value: boolean) => void;
    setHighlightIndentGuides: (value: boolean) => void;
    renderer: { updateFull: (value: boolean) => void; $textLayer?: { checkForSizeChanges: () => void; }; };
    resize: () => void;
    setReadOnly: (value: boolean) => void;
    getCursorPosition: () => { row: number; column: number; };
    selection: { isEmpty: () => boolean; };
    getSelectedText: () => string;
    getText: () => string;
    setFontSize: (size: number | string) => void;
};
// 标签页文档子集（main.js 的 docs / file / editor；形状兼容 core/readonly.js 的 ReadOnlyDoc）。
type SettingsUiDoc = {
    editor?: { aceEditor?: SettingsUiAce; getText?: () => string; };
    pane?: HTMLElement;
    large?: boolean;
    binary?: boolean;
    readOnlyFixed?: boolean;
    readOnlyLocked?: boolean;
    draft?: boolean;
    splitActive?: boolean;
    format?: { table?: unknown; };
    tableEl?: HTMLElement | null;
};
// 已确认存在编辑器的活动文档（updateWordCount 的 show 判定通过后的收窄形状）。
type SettingsUiActiveDoc = { editor: { aceEditor?: SettingsUiAce; getText: () => string; }; binary?: boolean; large?: boolean; };
// 组合根元素表子集（main.js 的 els；全部可选，本文件都带守卫解引用）。
type SettingsUiElsHost = {
    lock?: HTMLElement | null;
    sidebar?: HTMLElement | null;
    gitCommitArea?: HTMLElement | null;
    stCount?: HTMLElement | null;
};
// AI 面板子集（ai-panel.js 工厂返回值）。
type SettingsUiAIPanelLike = {
    applySettings?: () => void;
    refreshSettings?: () => void;
    closeModelEditor?: (keepOpen: boolean) => void;
};
// 新建菜单管理 pane 子集（settings-pane-new-file-menu.js）。
type SettingsUiNewFileMenuLike = {
    renderNewFileMenuPane?: () => void;
};
// 阅读模式实例子集（reading/reading.js）。
type SettingsUiReadingModeLike = {
    applyReadingSettings: () => void;
};
// createSettingsUI 依赖（main.js 组合根传 getter，全部延迟求值）。
// 必选 = 工厂体内无守卫直接解引用的键；可选 = 带 typeof / 空值守卫的键。
/** 设置页内部各 pane 的渲染器（同域兄弟模块，经组合根汇总注入）。 */
export type SettingsPanesApi = {
    activity(): any;
    appPages(): any;
    envVars(): any;
    fmtTable(): any;
    formatPane(id: string): any;
    langPane(id: string): any;
    // 原 plugins(): 已删——插件中心迁为应用页面，设置侧不再有该 pane
    pluginSettingsPane?: (pane: string) => void;
    run(): any;
    lifecycle(): any;
    usageStats(): any;
    storage(): any;
};

/** 跨域动作与目录数据：不属于设置域，只能由组合根注入。 */
export type SettingsHostExtra = {
    readingMode?: any;
    newFileMenuPane?: any;
    /** 格式定义表（main.ts 传的是 allFormatDefs 函数本体，不是调用结果）。 */
    allFormatDefs(): any[];
    appPages: any[];
    langDefs: any[];
    applyWritingMode?(): void;
    applyEditorKeybindingsToAll?: () => void;
    applyCompletionSettingsToAll?: () => void;
    repaintMemoFont?: () => void;
    renderCsvTableView?(doc: any): void;
    renderMarkdownPreview?(doc: any): void;
    syncAllBrowserTabs?: () => void;
    syncRunButtonState?(): void;
    syncTerminalTheme?: () => void;
    updateAiWidthWidget?(): void;
    /** 活动栏图标自定义顺序（core/activity-bar-order.ts 的应用入口；跨窗同步后也要重排）。 */
    applyActivityBarOrder?: () => void;
    updateStatus?(): void;
    updateWritingStats?(): void;
    openAppPageTab?: (pageId: string) => unknown;
    openOwnerDestination?: (destination: string) => Promise<boolean>;
};

/** AI 域入口。 */
export type SettingsAiApi = {
    /** Refresh settings controls, without requiring a session runtime or a chat panel. */
    refreshPane(pane: string): void;
    applyDisplaySettings?(): void;
};

/**
 * 设置页依赖：从 60 个平权字段收成 9 个入口。
 *
 * 之前每个键都是 main.js 的一个 getter（`get renderLangPane() { return renderLangPane; }`），
 * 消费者无法判断哪些是状态、哪些是行为、哪些是别域的东西。现在按归属分组：
 *   · doc / workspace / settings / notify / ui —— 有主的状态服务（state/，tier 1）
 *   · backend —— 宿主后端桥
 *   · panes —— 设置页自己的兄弟模块
 *   · host —— 跨域动作与目录数据
 *   · ai —— AI 域
 */
type SettingsUiDeps = {
    nativeWindow?: boolean;
    // 宿主实际传入、接口原先漏声明（按调用点对账补齐）
    activity?: any;
    appPages?: any;
    envVars?: any;
    fmtTable?: any;
    formatPane?: any;
    langPane?: any;
    plugins?: any;
    pluginSettingsPane?: any;
    run?: any;
    lifecycle?: any;
    usageStats?: any;
    storage?: any;
    readingMode?: any;
    newFileMenuPane?: any;
    allFormatDefs?: any;
    langDefs?: any;
    applyWritingMode?: any;
    applyEditorKeybindingsToAll?: any;
    applyCompletionSettingsToAll?: any;
    repaintMemoFont?: any;
    renderCsvTableView?: any;
    renderMarkdownPreview?: any;
    syncAllBrowserTabs?: any;
    syncRunButtonState?: any;
    syncTerminalTheme?: any;
    updateAiWidthWidget?: any;
    updateStatus?: any;
    updateWritingStats?: any;
    openAppPageTab?: any;
    panel?: any;
    init?: any;
    // A settings-only window has no editor documents, autosave, sidebar or workspace watcher.
    doc?: Pick<import('../state/doc-service.ts').DocService, 'editor' | 'file' | 'docs' | 'currentMode'
        | 'dirty' | 'scheduleAutoSave' | 'cancelAutoSave'>;
    workspace: Pick<import('../state/workspace-service.ts').WorkspaceService, 'folder' | 'relativePathFrom'>
        & Partial<Pick<import('../state/workspace-service.ts').WorkspaceService, 'treeRoot' | 'applyTreeRefreshInterval' | 'applyTreeCadDir'>>;
    settings: Pick<import('../state/settings-service.ts').SettingsService, 'value' | 'key' | 'defaultFormatSettings'
        | 'listThemes' | 'developerMode' | 'refreshDeveloperMode' | 'refreshLogPath'>
        & Partial<Pick<import('../state/settings-service.ts').SettingsService, 'applySidebarUI'>>;
    notify: Pick<import('../state/notify-service.ts').NotifyService, 'flash'>;
    ui: Pick<import('../state/ui-shell-service.ts').UiShellService, 'fonts' | 'iconSvg' | 'rt'>
        & Partial<Pick<import('../state/ui-shell-service.ts').UiShellService, 'els' | 'lockIcon' | 'unlockIcon'>>;
    backend: import('../types/backend').Backend;
    panes: SettingsPanesApi;
    host: SettingsHostExtra;
    ai: SettingsAiApi;
};

// ===== 设置 UI 入口与变更记录 =====
// AI 助手 / 权限的子导航组：用 createButton 工厂在运行时生成，index.html 只留空分组壳
// （不在静态 HTML 里新增原生 <button>，符合 UI raw-control 守卫；子项结构与 snav-child 一致）。
const SETTINGS_NAV_GROUPS = [
    {id: 'snav-ai-group', label: 'AI 助手', icon: 'sparkles', children: [
        {pane: 'ai', label: '对话与显示'},
        {pane: 'ai-composer', label: '输入框'},
        {pane: 'ai-runtime', label: '工具与运行'},
        {pane: 'ai-notify', label: '通知与语音'},
    ]},
    {id: 'snav-perm-group', label: '权限', icon: 'shield', children: [
        {pane: 'permissions', label: '权限与规则'},
        {pane: 'permissions-classifier', label: '分类器'},
        {pane: 'permissions-advanced', label: '沙箱与审阅'},
    ]},
];
// 平铺的顶层导航项：静态 HTML 里不能再加 <button>（UI raw-control 守卫），所以同样用工厂生成，
// 插到 after 指的那个静态导航项之后。pane 字面量必须留在这个区段里（settings-pane-mount-wiring 对账）。
const SETTINGS_NAV_TOP = [
    {pane: 'capture', label: '截图', icon: 'crop', after: 'integration'},
    {pane: 'privacy', label: '隐私', icon: 'shield', after: 'context'},
];

export function ensureSettingsNavGroups() {
    for (const item of SETTINGS_NAV_TOP) {
        const existing = document.querySelector(`.settings-nav .snav-item[data-pane="${item.pane}"]`);
        const anchor = document.querySelector(`.settings-nav .snav-item[data-pane="${item.after}"]`);
        if (existing || !anchor) continue;
        // createButton 已把 label 写成按钮的文本节点；结构与静态导航项一致（图标 + 文字），
        // 所以整体换掉，而不是追加——追加会得到「截图 ⌾ 截图」两遍文字。
        const btn = createButton({label: item.label, appearance: 'plain', className: 'snav-item'});
        btn.dataset.pane = item.pane;
        const itemIcon = document.createElement('span');
        itemIcon.className = 'snav-ic';
        itemIcon.innerHTML = iconSvg(item.icon, 14);
        const itemText = document.createElement('span');
        itemText.textContent = item.label;
        btn.replaceChildren(itemIcon, itemText);
        anchor.after(btn);
    }
    for (const spec of SETTINGS_NAV_GROUPS) {
        const group = document.getElementById(spec.id);
        if (!group || group.querySelector('.snav-parent')) continue;
        const parentBtn = createButton({label: spec.label, appearance: 'plain', className: 'snav-item snav-parent'});
        parentBtn.textContent = '';
        parentBtn.setAttribute('aria-expanded', String(group.classList.contains('expanded')));
        const chev = document.createElement('span');
        chev.className = 'snav-chev';
        chev.setAttribute('aria-hidden', 'true');
        const ic = document.createElement('span');
        ic.className = 'snav-ic';
        ic.innerHTML = iconSvg(spec.icon, 14);
        const text = document.createElement('span');
        text.textContent = spec.label;
        parentBtn.append(chev, ic, text);
        const childrenWrap = document.createElement('div');
        childrenWrap.className = 'snav-children';
        for (const child of spec.children) {
            const btn = createButton({label: child.label, appearance: 'plain', className: 'snav-item snav-child'});
            btn.dataset.pane = child.pane;
            childrenWrap.appendChild(btn);
        }
        group.append(parentBtn, childrenWrap);
    }
    // 完成通知的真实投递矩阵（core/ai-notify-policy）：后台且开系统通知才弹系统卡片，不写消息中心也不闪任务栏。
    const finishTip = document.getElementById('ai-opt-notify-finish')?.closest('.set-row')?.querySelector('.info-tip') as HTMLElement | null;
    if (finishTip) finishTip.dataset.tip = '只在软件处于后台（窗口未聚焦 / 最小化）且开启「Windows 系统通知」时弹 Windows 系统卡片，点卡片可跳回该会话；不写消息中心，不弹右下角也不闪任务栏（会话列表有「已完成未查看」角标）。人在软件里时不打扰。';
    // 响应空闲超时说明按当前计时语义运行时覆写，避免改静态 HTML 里的原生 <button> 属性产生新增 raw-control 债务。
    const idleTip = document.getElementById('ai-opt-idle-timeout')?.closest('.set-row')?.querySelector('.info-tip') as HTMLElement | null;
    if (idleTip) idleTip.dataset.tip = '正文、思考或工具调用有进展时重新计时，空行和心跳不计。流式输出停滞后，主会话按剩余重试次数自动恢复。等待响应头也受此时限约束，长上下文可适当调大。工具执行和等待用户回答期间会延长计时。';
}

/** @param {SettingsUiDeps} deps */
export function createSettingsUI(deps: SettingsUiDeps) {

const activityLog = createActivityLog({
    backend: deps.backend,
    settings: () => deps.settings.value,
    relativize: (p: string) => actRel(p),
});
ensureSettingsNavGroups();
const refreshComposerPreferences = mountComposerPreferences(document.querySelector<HTMLElement>('.settings-pane[data-pane="ai-composer"]'),
    () => deps.settings.value, applySettings);

// 「使用独立设置窗口」开关（默认开 = 独立设置窗口）：控件工厂挂载，远端同步后随 applySettings 刷新。
const syncSettingsWindowModeSwitch = mountSettingsWindowModeSwitch({
    host: document.getElementById('settings-window-mode-control'),
    getSettings: () => deps.settings.value,
    save: () => persistSettingsLight(),
    flash: msg => deps.notify.flash(msg),
    inSeparateWindow: () => inSettingsWindow(),
});

// actRel 工作区内转相对路径（正斜杠）；工作区外保留用户主动打开的绝对路径。
/** @param {string} path @returns {string} */
function actRel(path: string): string {
    const raw = String(path || '');
    if (!raw) return '';
    try {
        const root = deps.workspace.folder || deps.workspace.treeRoot?.();
        if (root) {
            const rel = deps.workspace.relativePathFrom(raw, root);
            if (rel) return rel;
        }
    } catch (e) {}
    return raw;
}

// 设置变更留痕：与上次 applySettings 的快照对比；逐键记 ≤8 条，超出合并为一条汇总。

let lastSettingsSnapshot: Record<string, unknown> | null = null;

// 跨窗口设置同步：本窗口 applySettings 写完 localStorage 后广播 settings-changed；
// 收到别的窗口的广播时置 applyingRemote=true，原地合并内存 + 重绘，但不再广播（防环）。
// 布局键（PER_WINDOW_LAYOUT_KEYS）每窗口独立：广播仍带全量快照，但接收方合并前剥掉——
// 点侧边栏图标只属于当前窗口，不该镜像到别的窗口。
// 用 payload 携带完整快照而非只靠 localStorage——WebView2 多窗口是否共享 localStorage 未强依赖，
// 双保险：payload 到达后也顺手写回本窗口 localStorage，供方案 C（打开设置重读）兜底。
const snapshotWriter = createSnapshotWriter(saveCurrentSettings, msg => deps.notify.flash(msg, true),
    () => isApplyingRemote());
// 正常退出前验证设置快照：上次拒写只在重试真正成功后放行，成功时补发 settings-changed。
registerSettingsCloseCheck('settings-snapshot', () => settleSnapshotForClose(snapshotWriter, broadcastSettings));
const {applyRemoteSettings, isApplying} = createRemoteSettingsSync(() => deps.settings.value, () => {
    applySettings(); // applySettings saves once; a remote write never re-broadcasts.
});
// 远程合并期间 applySettings 的快照回写是权威保存的镜像，不计入本页新写（见 snapshotWriter）。
let isApplyingRemote = isApplying;

/** @param {Record<string, unknown> | null} prev @param {Record<string, unknown>} next @returns {Array<{key: string, from: unknown, to: unknown}>} */
function diffSettingsForLog(prev: Record<string, unknown> | null, next: Record<string, unknown>): Array<{ key: string; from: unknown; to: unknown; }> {
    const keys = new Set([...Object.keys(prev || {}), ...Object.keys(next || {})]);
    
    const changed: Array<{ key: string; from: unknown; to: unknown; }> = [];
    for (const key of keys) {
        const before = prev ? prev[key] : undefined;
        if (Object.is(before, next[key]) && typeof before === typeof next[key]) continue;
        if (JSON.stringify(before) === JSON.stringify(next[key])) continue;
        changed.push({key, from: before, to: next[key]});
    }
    return changed;
}

/** @param {Record<string, unknown>} snapshot */
function logSettingsChange(snapshot: Record<string, unknown>) {
    if (lastSettingsSnapshot === null) return;
    const changed = diffSettingsForLog(lastSettingsSnapshot, snapshot);
    if (changed.length === 1) {
        activityLog.log('settings.change', changed[0].key, {from: changed[0].from, to: changed[0].to});
    } else if (changed.length > 1 && changed.length <= 8) {
        for (const item of changed) {
            activityLog.log('settings.change', item.key, {from: item.from, to: item.to});
        }
    } else if (changed.length > 8) {
        activityLog.log('settings.change', '', {count: changed.length, keys: changed.map((c) => c.key).join(',')});
    }
}

// ===== 格式设置读取 =====
/** @param {string} id @returns {SettingsUiFormatSettings} */
function getFormatSettings(id: string): SettingsUiFormatSettings {
    return deps.settings.value.formatSettings[id] || deps.settings.defaultFormatSettings()[id] || {encoding: 'auto', indent: '2', eol: 'follow', view: 'tree'};
}







let syncedOpenMode: string | null = null;
// 后端偏好键（config.json）：打开方式 / 关闭行为按值串行写、失败可见并可重试，纳入退出预检。
// 首次只看基线；连续改值追最后一次期望值；旧请求失败不影响新值；空闲预检不写。
const openModeSync = createTrackedBackendWrite<string>({
    name: 'settings-open-mode',
    label: '打开方式设置',
    normalize: (value) => value,
    write: (value) => (deps.backend && deps.backend.SetOpenMode ? deps.backend.SetOpenMode(value) : undefined),
    flash: (message, isError) => deps.notify.flash(message, isError),
});
const closeActionSync = createTrackedBackendWrite<'exit' | 'ask' | 'tray'>({
    name: 'settings-close-action',
    label: '关闭行为设置',
    normalize: (value) => value,
    write: (value) => (deps.backend && deps.backend.SetCloseAction ? deps.backend.SetCloseAction(value) : undefined),
    flash: (message, isError) => deps.notify.flash(message, isError),
});
// ===== 主题与代码样式 =====
/** @param {string | null} value */
function setSyncedOpenMode(value: string | null) {
    syncedOpenMode = value;
    if (value !== null) openModeSync.seed(value);
}

function syncOpenMode() {
    const value = deps.settings.value.openMode;
    syncedOpenMode = value;
    openModeSync.sync(value);
}

// 关闭行为（ask / exit / tray）：判定在后端 beforeClose，所以每次变化都要推过去落盘。
// 首次 applySettings 只记快照不推送——启动时后端已从 config.json 读到同一个值。
function syncCloseAction() {
    const raw = deps.settings.value.closeAction;
    const value = raw === 'tray' || raw === 'ask' ? raw : 'exit';
    closeActionSync.sync(value);
}



// ===== 设置应用 =====
// 关于页横幅随系统时间切换：白天（6–18 点）用 light 版配图，夜间（其余时段）用 dark 版。
// 只影响「关于」页顶部的横幅配图，不改变应用主题；打开设置 / 换肤 / 启动时刷新。
function syncAboutBannerByTime() {
    const hour = new Date().getHours();
    document.documentElement.classList.toggle('about-night', hour >= 18 || hour < 6);
}

function applySettings() {
    refreshComposerPreferences();
    syncSettingsWindowModeSwitch();
    voiceInput.refresh();
    // 便签字体档位非法值收敛（档位表见 bridge/memo-model.js 的 MEMO_FONT_TIERS）
    if (!['default', 'large', 'mono'].includes(deps.settings.value.memoFont)) deps.settings.value.memoFont = 'default';
    // 阅读列宽：auto = min(容器宽度, 1320px)（默认），0 = 不限宽跟随，其余是固定像素
    document.documentElement.style.setProperty('--md-preview-max', mdPreviewWidthCss(deps.settings.value.mdPreviewWidth));
    const aiWidth = String(deps.settings.value.aiFullscreenWidth || 'auto');
    document.documentElement.style.setProperty('--ai-fullscreen-width',
        aiWidth === 'auto' ? 'min(100%, 920px)' : (aiWidth === '0' ? '100%' : aiWidth + 'px'));
    deps.host.updateAiWidthWidget?.();
    // 活动栏图标顺序（用户可拖拽）：启动、设置变更、别的窗口同步过来时都要重排一次
    if (typeof deps.host.applyActivityBarOrder === 'function') {
        try {
            deps.host.applyActivityBarOrder();
        } catch (e) {
            // 忽略原因：活动栏顺序是展示性调整，失败不该阻断整轮设置应用
        }
    }
    document.documentElement.classList.toggle('keycol-natural', !deps.settings.value.fixedKeys);
    document.documentElement.classList.toggle('tree-guides', !!deps.settings.value.treeGuides);
    syncAboutBannerByTime();
    applyTheme();
    applyCodeStyle();
    applyFileIconTheme();
    if (keyStyleSelect) keyStyleSelect.value = String(deps.settings.value.keyStyle || DEFAULT_KEY_STYLE);
    if (typeof deps.host.syncTerminalTheme === 'function') {
        try {
            deps.host.syncTerminalTheme();
        } catch (e) {}
    }
    if (deps.ui.els?.sidebar && deps.settings.value.sidebarWidth) {
        deps.ui.els.sidebar.style.width = deps.settings.value.sidebarWidth + 'px';
    }
    // AI 面板停靠侧（dock 分屏与内容区互换；ai-panel.js 的 applyPanelSide 同步按钮态）
    const topRowEl = document.getElementById('top-row');
    if (topRowEl) topRowEl.classList.toggle('ai-left', deps.settings.value.aiPanelSide === 'left');
    if (deps.ui.els?.gitCommitArea) {
        if (deps.settings.value.gitCommitAreaHeight) {
            deps.ui.els.gitCommitArea.style.height = deps.settings.value.gitCommitAreaHeight + 'px';
            deps.ui.els.gitCommitArea.style.flex = 'none';
        } else {
            deps.ui.els.gitCommitArea.style.height = '';
            deps.ui.els.gitCommitArea.style.flex = '';
        }
    }
    // 侧栏显隐/视图由 applySidebarUI 落到 DOM（组合根注入；这是设置变更后重绘侧栏的唯一入口）。
    // 注意它是 SettingsService 上的方法，不在 settings.value 里——写 value.xxx 会静默跳过。
    try {
        deps.settings.applySidebarUI?.();
    } catch (e) {}
    document.documentElement.style.setProperty('--key-col-w', deps.settings.value.keyWidth + 'px');
    elsSettings.fixed.checked = deps.settings.value.fixedKeys;
    elsSettings.width.value = String(deps.settings.value.keyWidth);
    elsSettings.width.disabled = !deps.settings.value.fixedKeys;
    elsSettings.widthVal.textContent = String(deps.settings.value.keyWidth);
    elsSettings.font.value = String(deps.settings.value.editorFont);
    elsSettings.fontVal.textContent = String(deps.settings.value.editorFont);
    if (elsSettings.editorLineHeight) elsSettings.editorLineHeight.value = String(deps.settings.value.editorLineHeight);
    if (elsSettings.editorLineHeightVal) elsSettings.editorLineHeightVal.textContent = String(deps.settings.value.editorLineHeight);
    elsSettings.sidebarFont.value = String(deps.settings.value.sidebarFont);
    elsSettings.sidebarFontVal.textContent = String(deps.settings.value.sidebarFont);
    elsSettings.treeGuides.checked = !!deps.settings.value.treeGuides;
    elsSettings.treeCounts.checked = !!deps.settings.value.treeCounts;
    elsSettings.treeRefresh.value = String(deps.settings.value.treeRefreshInterval);
    // 文件树能力经服务转交（窄接口）：设置页只关心刷新间隔与 .cadt 显隐，不持有实例。
    if (deps.workspace.applyTreeRefreshInterval) deps.workspace.applyTreeRefreshInterval(deps.settings.value.treeRefreshInterval);
    if (elsSettings.showCadDir) elsSettings.showCadDir.checked = deps.settings.value.showCadDir !== false;
    if (deps.workspace.applyTreeCadDir) deps.workspace.applyTreeCadDir(deps.settings.value.showCadDir !== false);
    elsSettings.autoSave.checked = !!deps.settings.value.autoSave;
    elsSettings.codeGuides.checked = !!deps.settings.value.codeGuides;
    elsSettings.alwaysOnTop.checked = !!deps.settings.value.alwaysOnTop;
    elsSettings.codeWrap.checked = !!deps.settings.value.codeWrap;
    // 补全三开关（settings.completion 归一化语义与 core/completion.js 一致：缺省=开/开/关）
    const comp =  (deps.settings.value.completion && typeof deps.settings.value.completion === 'object' ? deps.settings.value.completion : {}) as (SettingsUiCompletion);
    if (elsSettings.completionFiles) elsSettings.completionFiles.checked = comp.files !== false;
    if (elsSettings.completionSql) elsSettings.completionSql.checked = comp.sql !== false;
    if (elsSettings.completionLive) elsSettings.completionLive.checked = comp.live === true;
    if (elsSettings.scrollStyle) elsSettings.scrollStyle.value = SCROLL_STYLES.some((s) => s.value === deps.settings.value.scrollStyle) ? deps.settings.value.scrollStyle : 'standard';
    elsSettings.codeShotTitle.checked = !!deps.settings.value.codeShotTitle;
    elsSettings.codeShotLineNumbers.checked = deps.settings.value.codeShotLineNumbers !== false;
    elsSettings.codeShotRadius.value = String(CODE_SHOT_RADII.includes(Number(deps.settings.value.codeShotRadius)) ? Number(deps.settings.value.codeShotRadius) : 10);
    elsSettings.codeShotScale.value = String(CODE_SHOT_SCALES.includes(Number(deps.settings.value.codeShotScale)) ? Number(deps.settings.value.codeShotScale) : 2);
    elsSettings.mdLineNumbers.checked = !!deps.settings.value.mdLineNumbers;
    elsSettings.mdScrollSync.checked = deps.settings.value.mdScrollSync !== false;
    elsSettings.mdPreviewWidth.value = String(deps.settings.value.mdPreviewWidth);
    elsSettings.mdImageLocation.value = deps.settings.value.mdImageLocation === 'appdata' ? 'appdata' : 'doc';
    elsSettings.mdImagePath.value = deps.settings.value.mdImagePath === 'absolute' ? 'absolute' : 'relative';
    elsSettings.mdImageDir.value = String(deps.settings.value.mdImageDir ?? 'assets');
    elsSettings.autoCheckUpdate.checked = deps.settings.value.autoCheckUpdate !== false;
    if (elsSettings.treeExpand) elsSettings.treeExpand.value = deps.settings.value.treeExpandDefault;
    elsSettings.showBanners.checked = !!deps.settings.value.showBanners;
    elsSettings.openMode.value = deps.settings.value.openMode;
    if (elsSettings.closeAction) elsSettings.closeAction.value = deps.settings.value.closeAction === 'tray' ? 'tray' : 'exit';
    if (elsSettings.activityLog) elsSettings.activityLog.checked = deps.settings.value.activityLog !== false;
    if (elsSettings.activityRetention) elsSettings.activityRetention.value = String(deps.settings.value.activityRetentionMonths || 12);
    document.documentElement.dataset.tabClose = deps.settings.value.tabCloseMode;
    if (elsSettings.tabClose) elsSettings.tabClose.value = deps.settings.value.tabCloseMode;
    if (elsSettings.dblClickClose) elsSettings.dblClickClose.checked = !!deps.settings.value.dblClickClose;
    if (elsSettings.shiftClickClose) elsSettings.shiftClickClose.checked = deps.settings.value.shiftClickClose !== false;
    syncOpenMode();
    syncCloseAction();
    document.documentElement.style.setProperty('--editor-font', deps.settings.value.editorFont + 'px');
    // 代码编辑器行高：Ace 从字体度量（measureNode.clientHeight）算行高，measureNode 用 font:inherit
    // 继承 .ace_editor 的 line-height；变量须在下方 setFontSize（触发度量重算）之前写入。
    document.documentElement.style.setProperty('--editor-line-height', String(deps.settings.value.editorLineHeight));
    document.documentElement.style.setProperty('--sidebar-font', deps.settings.value.sidebarFont + 'px');
    // 便签字体档位：写全局 CSS 变量，已打开的便签即时生效；档位值与 bridge/memo-model.js 的 MEMO_FONT_TIERS 对齐。
    const memoFont = deps.settings.value.memoFont || 'default';
    const memoFontSpec = memoFont === 'large' ? ['16px', 'inherit']
        : memoFont === 'mono' ? ['13px', 'Consolas, "Cascadia Mono", "Microsoft YaHei", monospace']
        : ['12.5px', 'inherit'];
    document.documentElement.style.setProperty('--memo-font-size', memoFontSpec[0]);
    document.documentElement.style.setProperty('--memo-font-family', memoFontSpec[1]);
    // 便签视图把变量写成 .memo-root 内联样式（就近遮蔽 :root），且折叠判据按档位算——
    // 必须重绘已开面板才能即时生效（字号 + 折叠一起刷新）。
    if (typeof deps.host.repaintMemoFont === 'function') {
        try { deps.host.repaintMemoFont(); } catch (e) {}
    }
    const uiFace = deps.ui.fonts.ui.find((f) => f.id === deps.settings.value.uiFont) || deps.ui.fonts.ui[0];
    const editorFace = deps.ui.fonts.editor.find((f) => f.id === deps.settings.value.editorFontFamily) || deps.ui.fonts.editor[0];
    const uiCjk = deps.ui.fonts.cjk.find((f) => f.id === deps.settings.value.uiCjkFont) || deps.ui.fonts.cjk[0];
    const editorCjk = deps.ui.fonts.cjk.find((f) => f.id === deps.settings.value.editorCjkFont) || deps.ui.fonts.cjk[0];
    document.documentElement.style.setProperty('--ui-font', uiFace.family + ', ' + uiCjk.family + ', sans-serif');
    document.documentElement.style.setProperty('--editor-font-family', editorFace.family + ', ' + editorCjk.family + ', monospace');
    if (deps.ai.applyDisplaySettings) {
        try { deps.ai.applyDisplaySettings(); } catch (e) {}
    }
    if (elsSettings.memoFont) elsSettings.memoFont.value = deps.settings.value.memoFont || 'default';
    elsSettings.uiFont.value = uiFace.id;
    elsSettings.uiCjkFont.value = uiCjk.id;
    elsSettings.editorFontFamily.value = editorFace.id;
    elsSettings.editorCjkFont.value = editorCjk.id;
    elsSettings.writingMode.checked = !!deps.settings.value.writingMode;
    elsSettings.writingFont.value = deps.settings.value.writingFont;
    elsSettings.writingFontSize.value = String(deps.settings.value.writingFontSize);
    elsSettings.writingFontSizeVal.textContent = String(deps.settings.value.writingFontSize);
    elsSettings.writingPaper.value = deps.settings.value.writingPaper;
    elsSettings.writingLineNumbers.checked = !!deps.settings.value.writingLineNumbers;
    elsSettings.writingTypewriter.checked = deps.settings.value.writingTypewriter !== false;
    elsSettings.writingFocus.checked = deps.settings.value.writingFocus !== false;
    elsSettings.writingDailyGoal.value = String(deps.settings.value.writingDailyGoal || 0);
    if (deps.doc?.editor?.aceEditor) {
        try {
            const ace = deps.doc.editor.aceEditor;
            ace.setFontSize(deps.settings.value.editorFont);
            // 行高由 --editor-line-height 驱动；setFontSize 在字号未变时会跳过度量重算，
            // 这里显式触发一次，让 Ace 重新测量 measureNode.clientHeight 并更新每行像素。
            if (ace.renderer && ace.renderer.$textLayer && typeof ace.renderer.$textLayer.checkForSizeChanges === 'function') {
                ace.renderer.$textLayer.checkForSizeChanges();
            }
        } catch (e) {}
    }
    applyCodeWrap();
    applyCodeGuides();
    if (!inSettingsWindow()) applyAlwaysOnTop();
    applyReadOnlyMode();
    // 补全设置热生效：live/总开关变更即时应用到已开编辑器（依赖 main.js 注入的组合根回调）
    if (typeof deps.host.applyCompletionSettingsToAll === 'function') {
        try { deps.host.applyCompletionSettingsToAll(); } catch (e) {}
    }
    deps.host.applyWritingMode?.();
    if (deps.ai.applyDisplaySettings) {
        try { deps.ai.applyDisplaySettings(); } catch (e) {}
    }
    if (deps.host.readingMode) {
        try { deps.host.readingMode.applyReadingSettings(); } catch (e) {}
    }
    const saved = snapshotWriter.write();
    // 设置变更留痕：首次调用（启动恢复）只建快照，不记变更。
    try {
        logSettingsChange(JSON.parse(JSON.stringify(deps.settings.value)));
        lastSettingsSnapshot = JSON.parse(JSON.stringify(deps.settings.value));
    } catch (e) {}
    // 临时草稿（doc.draft）不依赖 autoSave 开关，设置变更后也要把它的防抖保存重新挂上
    if (deps.doc) {
        if ((deps.settings.value.autoSave || deps.doc.file?.draft) && deps.doc.dirty &&
            !isDocReadOnly(deps.doc.file, deps.settings.value)) deps.doc.scheduleAutoSave();
        else deps.doc.cancelAutoSave();
    }
    if (saved) broadcastSettings();
}

// ===== 设置同步与落盘 =====
// broadcastSettings：settings-changed 的唯一广播点（applySettings / persistSettingsLight 共用）。
// 全量快照走 payload（localStorage 是否跨窗口共享不强依赖）；远端触发期间静默，防回声环。
function broadcastSettings() {
    if (isApplying() || !deps.ui.rt || typeof deps.ui.rt.EventsEmit !== 'function') return;
    try {
        deps.ui.rt.EventsEmit('settings-changed', {values: JSON.parse(JSON.stringify(deps.settings.value))});
    } catch (e) {}
}

// persistSettingsLight：轻量落盘出口——只写 localStorage + 广播，不做全量重绘。
// 供拖分割线、草稿扩展名记忆这类高频/局部小改动用：它们同样改了 settings 对象，
// 漏广播会让别的窗口内存副本停在旧值；走 applySettings 的全量重绘对它们又是浪费。
// 布局键进广播无害：接收方 applyRemoteSettings 会剥掉（PER_WINDOW_LAYOUT_KEYS）。
function saveCurrentSettings() {
    const aux = inSettingsWindow();
    localStorage.setItem(deps.settings.key, serializeSettingsSnapshot(deps.settings.value, aux ? localStorage.getItem(deps.settings.key) : null, aux));
}
function persistSettingsLight() {
    if (snapshotWriter.write()) broadcastSettings();
}

// reloadSettingsFromDisk：方案 C 兜底——打开设置页时从 localStorage 重读一次再渲染。
// 处理「广播事件在设置页未打开时到达、但 localStorage 是共享的」这类场景；若本地存储不共享，
// 读到的仍是旧值，此时纯靠事件广播（applyRemoteSettings）保证正确，本函数无副作用。
function reloadSettingsFromDisk() {
    // Don't replace a failed edit with stale disk data when the hidden window is reused.
    if (snapshotWriter.failed()) { if (snapshotWriter.write()) broadcastSettings(); return; }
    // 只读一次本窗口 localStorage 快照；读不到 / 损坏时保持现状（正确性由事件广播兜底）
    const stored = kvGetJson(deps.settings.key, null);
    if (!stored || typeof stored !== 'object') return;
    applyRemoteSettings(stored);
}


// ===== 设置页打开与导航 =====

/** @param {string} pane */
function selectSettingsPane(pane: string) {
    searchMod.resetSettingsSearch();
    // 菜单管理是动态行：进本页时重建一次，保证显隐/顺序/模板改动立刻可见
    if (pane === 'new-file-menu' && deps.host.newFileMenuPane && typeof deps.host.newFileMenuPane.renderNewFileMenuPane === 'function') {
        deps.host.newFileMenuPane.renderNewFileMenuPane();
    }
    // 同 pane 可能有多个入口（主入口 + data-anchor 锚点入口），只亮主入口；
    // 锚点入口的高亮由点击它的 writing-mode.js 单点纠正，避免点主入口时几颗一起亮。
    ( (document.querySelectorAll('.snav-item')) as (NodeListOf<HTMLElement>)).forEach((b) => b.classList.toggle('active', b.dataset.pane === pane && !b.dataset.anchor));
    ( (document.querySelectorAll('.settings-pane')) as (NodeListOf<HTMLElement>)).forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== pane));
    const group = document.getElementById('snav-formats');
    if (group) {
        const inFormats = pane === 'formats' || String(pane).startsWith('fmt-');
        if (inFormats && !group.classList.contains('expanded')) {
            group.classList.add('expanded');
            const parent = group.querySelector('.snav-parent');
            if (parent) parent.setAttribute('aria-expanded', 'true');
        }
    }
    const langGroup = document.getElementById('snav-langs');
    if (langGroup) {
        const inLangs = String(pane).startsWith('lang-');
        if (inLangs && !langGroup.classList.contains('expanded')) {
            langGroup.classList.add('expanded');
            const parent = langGroup.querySelector('.snav-parent');
            if (parent) parent.setAttribute('aria-expanded', 'true');
        }
    }
    // 其余折叠子导航组（如 AI 助手、权限）：跳转到子页时自动展开所属组（不插值选择器，防非法字符）。
    (document.querySelectorAll('.snav-group') as NodeListOf<HTMLElement>).forEach((g) => {
        if (g.id === 'snav-formats' || g.id === 'snav-langs') return;
        const hasChild = Array.from(g.querySelectorAll('.snav-child[data-pane]'))
            .some(el => (el as HTMLElement).dataset.pane === pane);
        if (hasChild && !g.classList.contains('expanded')) {
            g.classList.add('expanded');
            g.querySelector('.snav-parent')?.setAttribute('aria-expanded', 'true');
        }
    });
    // Agent Harness 分组（原「AI」）是平铺的 section，没有 snav-ai 折叠组，无需展开逻辑。
    if (pane === 'formats') deps.panes.fmtTable();
    else if (String(pane).startsWith('fmt-')) deps.panes.formatPane(pane.slice(4));
    else if (String(pane).startsWith('lang-')) deps.panes.langPane(pane.slice(5));
    // 原 `pane === 'plugins'` 分支已删：插件中心是应用页面标签页，设置侧不再有该 pane。
    // `plugin-*` 前缀仍保留——插件设置面板的容器在页面内，仍可能被本函数按 key 触发。
    else if (String(pane).startsWith('plugin-') && deps.panes.pluginSettingsPane) deps.panes.pluginSettingsPane(pane);
    else if (pane === 'run') deps.panes.run();
    else if (pane === 'lifecycle' && typeof deps.panes.lifecycle === 'function') deps.panes.lifecycle();
    else if (pane === 'envvars') deps.panes.envVars();
    else if (pane === 'app-pages' && typeof deps.panes.appPages === 'function') deps.panes.appPages();
    else if (pane === 'storage') deps.panes.storage();
    else if (pane === 'privacy') {
        void mountAIPrivacySettingsInDocument({backend: deps.backend, flash: (m, e) => deps.notify.flash(m, e)});
    }
    else if (pane === 'developer') {
        // 开发者页只剩日志与调试控制台；补丁库已迁为内容区标签页（应用页面 → 补丁库）
        // 外部工具同理已迁（应用页面 → 外部工具），AI 子页不再有它
    }
    if (pane === 'ai' || pane === 'ai-notify') void voiceInput.refreshTools();
    // 权限页也含惰性装配的 AI 审阅与审批设置；冷直达不能要求先打开其他 AI 页。
    if (pane === 'permissions' || pane === 'permissions-classifier' || pane === 'permissions-advanced'
        || pane === 'ai' || pane === 'ai-runtime' || pane === 'ai-notify'
        || pane === 'models' || pane === 'gen-models' || pane === 'persona' || pane === 'context' || pane === 'preferences') {
        deps.ai.refreshPane(pane);
    }
    // 定时任务已迁为内容区标签页（应用页面 → 定时任务），CRUD 后由页面自己刷新列表
    // 动态面板（格式总览 / 格式子页 / 运行 / AI 设置）每次重建都会生成新的 select，
    // 渲染完再增强一次，避免它们退回原生外观。
    selMod.enhanceSetSelects();
    // 全局快捷键卡片：进入快捷键页时重新拉一次（后端 config.json 可能被手动编辑 / 别的窗口改动）。
    if (pane === 'shortcuts') hotkeysPane.refresh();
    // 截图组同理：热键的注册状态与 OCR 后端都可能在这页没开着的时候变过。
    if (pane === 'capture') void capturePane.refresh();
}

/** @param {string} [pane='general'] @param {string} [preset] */
function routeToSettingsWindow(pane: string, row: string, fallback: () => void) {
    // useSeparateSettingsWindow 默认 true（独立设置窗），用户在常规设置里关掉才走主窗口内置弹窗；
    // openSettings 与 openSettingsAtRow 两个应用内入口统一走这里判定。
    if (pane === 'plugins' || inSettingsWindow() || !useSeparateSettingsWindow(deps.settings.value) || !deps.nativeWindow || !deps.backend.OpenSettingsWindow) return false;
    return Promise.resolve(deps.backend.OpenSettingsWindow(pane, row)).catch(() => fallback());
}
function openSettings(pane: string = 'general', preset?: string) {
    const opening = routeToSettingsWindow(pane, '', () => showLocalSettings(pane, preset));
    if (opening) return opening;
    showLocalSettings(pane, preset);
}
function showLocalSettings(pane: string, preset?: string) {
    // 方案 C：打开设置前先从 localStorage 重读一次，兜住事件广播错过的变更。
    reloadSettingsFromDisk();
    // 插件中心已迁为应用页面标签页：设置侧不再有 plugins pane。
    // 这里把原入口转成「开标签页 + 落到市场段」，preset 仍是市场搜索词
    // （语音输入选「离线模型」就是靠它把 offline-voice-input 搜出来）。
    if (pane === 'plugins') {
        if (inSettingsWindow()) {
            const destination = preset === 'offline-voice-input' ? 'plugins-market-offline-voice-input'
                : preset === 'onnx' ? 'plugins-market-onnx'
                : preset === 'dataset' ? 'plugins-market-dataset'
                : !preset ? 'plugins-market' : '';
            if (destination) openOwnerFromSettings(destination);
            else deps.notify.flash('设置窗不支持此插件市场定位。', true);
            return;
        }
        requestPluginCenterSegment('market');
        deps.host.openAppPageTab?.('plugins');
        dlgMod.closeDialogs();
        if (preset) {
            requestAnimationFrame(() => {
                const search = (document.getElementById('plugin-market-search')) as (HTMLInputElement | null);
                if (!search) return;
                search.value = preset;
                search.dispatchEvent(new Event('input', {bubbles: true}));
                search.scrollIntoView({block: 'start'});
            });
        }
        return;
    }
    dlgMod.openDialogEl( (elsDialogs.settings) as (HTMLElement));
    refreshAutoStartOnOpen(document);
    searchMod.resetSettingsSearch();
    selectSettingsPane(pane);
    // 左栏逐项图标：按 data-icon 用 iconSvg 填充（唯一图标来源，只填一次）
    if (deps.ui.iconSvg) {
        ( (document.querySelectorAll('.snav-ic[data-icon]')) as (NodeListOf<HTMLElement>)).forEach((el) => {
            if (!el.dataset.done) {
                // 选择器已保证 data-icon 存在，按 string 取值
                el.innerHTML = deps.ui.iconSvg( (el.dataset.icon) as (string),14);
                el.dataset.done = '1';
            }
        });
    }
    // 横幅配图按打开时刻刷新：设置页可能跨过白天/夜间边界一直开着
    syncAboutBannerByTime();
    deps.settings.refreshDeveloperMode();
    deps.settings.refreshLogPath();
    if (pane === 'about') {
        const status = document.getElementById('about-update-status');
        if (status) {
            status.textContent = '';
            status.className = 'about-update-status';
        }
        fillAboutVersion();
    }
    if (pane === 'integration') syncIntegrationStatus();
}

// 打开设置并定位到某行：pane 切过去后把目标行滚到视口中央并高亮闪烁
// （.settings-hit 模式与 settings-search 的命中高亮同款，1600ms 同步）。
// 传控件元素（如开关 input），向上找 .set-row；行不存在（pane 不对/已改名）静默跳过。
/** @param {string} pane @param {HTMLElement | null} controlEl */
function openSettingsAtRow(pane: string, controlEl: HTMLElement | null) {
    // 行已搬过家时以控件实际所在面板为准（并避免 activityLog 这类误传 general 的旧调用定位落空）。
    const ownerPane = (controlEl?.closest?.('.settings-pane') as HTMLElement | null)?.dataset?.pane;
    const targetPane = ownerPane || pane;
    const local = () => focusLocalRow(targetPane, controlEl);
    if (!routeToSettingsWindow(targetPane, rowTarget(controlEl), local)) local();
}
function focusLocalRow(pane: string, controlEl: HTMLElement | null) {
    showLocalSettings(pane);
    const row = controlEl && controlEl.closest ? controlEl.closest('.set-row') : null;
    if (!row) return;
    requestAnimationFrame(() => {
        if (!row.isConnected) return;
        row.scrollIntoView({block: 'center'});
        row.classList.add('settings-hit');
        setTimeout(() => row.classList.remove('settings-hit'), 1600);
    });
}


// 三个兄弟模块：对话框族 / 行式下拉 / 设置搜索。经 Object.create 委托原 deps（getter 惰性），只补宿主能力
const dlgDeps = Object.create(deps);
dlgDeps.elsDialogs = elsDialogs;
dlgDeps.onClosed = () => { if (inSettingsWindow()) deps.ui.rt?.WindowClose?.(); };
dlgDeps.openSettings = openSettings;
const dlgMod = createSettingsDialogs(dlgDeps);

// settings-select 只用到图标工厂；deps 已按服务分组，这里传收窄后的依赖。
// 必须包一层箭头：iconSvg 是 UiShellService 的方法（内部读 this.host），
// 直接传方法引用会丢 this，调用时抛「Cannot read properties of undefined」。
const selMod = createSettingsSelect();
const voiceInput = createVoiceInputSettings({
    read: () => deps.settings.value.voiceInput,
    write: (prefs) => { deps.settings.value.voiceInput = prefs; persistSettingsLight(); },
    listMcpTools: () => deps.backend.MCPRecordingTools(),
    openSource: openVoiceSource,
    refreshSelect: selMod.enhanceSelect,
});

function configureVoiceSource(source: Parameters<typeof voiceInput.selectSource>[0]) {
    voiceInput.selectSource(source);
    openVoiceSource(source);
}

function openOwnerFromSettings(destination: string) {
    const open = deps.host.openOwnerDestination;
    if (!open) {
        deps.notify.flash('当前设置窗口无法打开编辑窗口页面。', true);
        return;
    }
    void open(destination).then(ok => { if (ok) dlgMod.closeDialogs(); })
        .catch(error => deps.notify.flash(String(error), true));
}

function openVoiceSource(source: Parameters<typeof voiceInput.selectSource>[0]) {
    if (source === 'offline') {
        openSettings('plugins', 'offline-voice-input');
        return;
    }
    if (inSettingsWindow()) {
        openOwnerFromSettings(source === 'mcp' ? 'external-tools-voice-mcp' : 'external-tools-voice-caps');
        return;
    }
    if (!deps.host.openAppPageTab) return;
    requestExternalVoiceConfig(source === 'mcp' ? 'mcp' : 'caps');
    deps.host.openAppPageTab('external-tools');
    dlgMod.closeDialogs();
}

const searchDeps = Object.create(deps);
searchDeps.selectSettingsPane = selectSettingsPane;
searchDeps.elsSettings = elsSettings;
// 三项目录数据在宿主 deps 的 host 分组下（main.ts 的 host.*），工厂按平铺读，
// 必须显式搬平——Object.create 只继承原型，不会把 deps.host.xxx 变成本层的 deps.xxx
// （settings-service-deps-regression 教训：漏搬就是搜索框一输入即 TypeError）。
// 用 defineProperty 建自有属性：委托赋值撞上原型链 getter-only 会在启动链 TypeError，
// 这是本仓既有护栏（test/core/delegate-assign.test.ts）要求的姿势。
Object.defineProperty(searchDeps, 'allFormatDefs', {value: () => deps.host.allFormatDefs()});
Object.defineProperty(searchDeps, 'LANG_DEFS', {get: () => deps.host.langDefs});
Object.defineProperty(searchDeps, 'APP_PAGES', {get: () => deps.host.appPages});
// 应用页面命中项的跳转同理在 host 下：漏搬时 typeof 守卫会把「点了没反应」变成静默降级。
Object.defineProperty(searchDeps, 'openAppPageTab', {get: () => deps.host.openAppPageTab});
// visibleWhen 过滤读的是设置值本体，不是 SettingsService 本身（漏 .value 条件恒假，
// 「认知索引」这类条件页在搜索里永远搜不到）。getter 保证设置对象整体替换后仍然新鲜。
Object.defineProperty(searchDeps, 'settings', {get: () => deps.settings.value});
// 应用页面命中后收掉设置弹层，避免标签页被模态挡住（同 settings-pane-app-pages 的行为）
searchDeps.closeSettings = () => dlgMod.closeDialogs();
const searchMod = createSettingsSearch(searchDeps);
// 主题注册表的订阅在 settings-theme.ts 内部（refreshThemes 是它的 api）

// 通用「跳到应用页面」按钮委托：某些设置项的前置配置在应用页面标签页（如默认桌面控制
// 要先在外部工具页安装），用 data-open-app-page="<pageId>" 给一条按钮通路，避免只靠
// desc 文字指路。委托到设置对话框根容器，动态渲染的按钮也生效。
// openAppPageTab 由组合根在后面定义（getter 延迟求值），typeof 判断必须放在回调里避开 TDZ。
if (elsDialogs.settings) {
    elsDialogs.settings.addEventListener('click', (e: any) => {
        // e.target 可能是非 Element 节点，先收窄再沿用原有 closest 探测
        const target =  (e.target) as (Element | null);
        const appBtn = target && target.closest ? target.closest('[data-open-app-page]') : null;
        if (appBtn) {
            const pageId = appBtn.getAttribute('data-open-app-page');
            if (!pageId || typeof deps.host.openAppPageTab !== 'function') return;
            afterSettingsOwnerOpen(deps.host.openAppPageTab(pageId), () => dlgMod.closeDialogs());
            return;
        }
        // 正交维度互跳（语言↔运行、插件↔权限）：只切 pane，不关设置弹层。
        const paneBtn = target && target.closest ? target.closest('[data-open-pane],[data-open-pane-from]') : null;
        if (paneBtn) {
            let pane = paneBtn.getAttribute('data-open-pane');
            const fromId = paneBtn.getAttribute('data-open-pane-from');
            if (fromId) {
                const src =  (document.getElementById(fromId)) as (HTMLInputElement | null);
                const prefix = paneBtn.getAttribute('data-open-pane-prefix') || '';
                if (src && src.value) pane = prefix + src.value;
            }
            if (!pane) return;
            selectSettingsPane(pane);
            const anchorId = paneBtn.getAttribute('data-open-anchor');
            if (anchorId) {
                requestAnimationFrame(() => {
                    const group = document.getElementById(anchorId);
                    if (!group || !group.isConnected) return;
                    group.scrollIntoView({block: 'center'});
                    group.classList.add('settings-hit');
                    setTimeout(() => group.classList.remove('settings-hit'), 1600);
                });
            }
        }
    });
}

    // 各类下拉（settings-dropdowns.ts）：渲染 + 填选项 + 绑事件，显式 init() 控制时序
    const settingsDropdowns = createSettingsDropdowns({
        settings: () => deps.settings.value,
        scrollStyles: () => SCROLL_STYLES,
        fonts: () => ({ui: deps.ui.fonts.ui, cjk: deps.ui.fonts.cjk, editor: deps.ui.fonts.editor}),
        applySettings: () => applySettings(),
        currentCodeStyle: () => currentCodeStyle(),
        setCodeStyle: (id) => setCodeStyle(id),
        setIconTheme: (id) => setIconTheme(id),
        setKeyStyle: (id) => setKeyStyle(id),
    });
    const {refreshThemeSelects, keyStyleSelect} = {refreshThemeSelects: settingsDropdowns.refreshThemeSelects, keyStyleSelect: settingsDropdowns.keyStyleSelect()};
    // init() 不能在这里调：它会经 refreshThemeSelects → currentCodeStyle 读到下方 settingsTheme
    // 的解构结果，放在这里就是 TDZ。移到 settingsTheme 之后。

    // 系统集成与关于版本（settings-integration.ts）：版本号缓存随实现一起搬走
    const settingsIntegration = createSettingsIntegration({
        backend: () => deps.backend,
        els: () => ({
            fileAssoc: elsSettings.fileAssoc,
            contextMenu: elsSettings.contextMenu,
            agentSkill: elsSettings.agentSkill,
            exePath: elsSettings.exePath,
            skillDirs: elsSettings.skillDirs,
        }),
        flash: (msg, isErr = false) => deps.notify.flash(msg, isErr),
    });
    const {applyIntegration, fillAboutVersion, syncIntegrationStatus} = settingsIntegration;

    // 主题与代码样式（settings-theme.ts）：三个「已应用值」缓存随实现一起搬走。
    // refreshThemes 要重填下拉，所以 refreshThemeSelects / enhanceSelect 经 deps 回指本文件。
    const settingsTheme = createSettingsTheme({
        settings: () => deps.settings.value,
        backend: () => deps.backend,
        flash: (msg, isErr = false) => deps.notify.flash(msg, isErr),
        getFile: () => deps.doc?.file ?? null,
        els: () => ({codeStyle: elsSettings.codeStyle, iconTheme: elsSettings.iconTheme}),
        applySettings: () => applySettings(),
        renderMarkdownPreview: (doc) => deps.host.renderMarkdownPreview?.(doc),
        refreshThemeSelects: () => refreshThemeSelects(),
        enhanceSelect: (el) => { if (typeof selMod.enhanceSelect === 'function') selMod.enhanceSelect(el); },
        keyStyleSelect: () => keyStyleSelect,
        applyEditorKeybindingsToAll: () => deps.host.applyEditorKeybindingsToAll && deps.host.applyEditorKeybindingsToAll(),
    });
    const {
        applyCodeStyle, applyFileIconTheme, applyTheme, currentCodeStyle, currentTheme,
        reconcileThemes, refreshThemes, setCodeStyle, setIconTheme, setKeyStyle, setTheme,
    } = settingsTheme;
    // 下拉初始化（渲染快捷键表 / 填选项 / 绑事件）：必须晚于 settingsTheme ——
    // 它内部 refreshThemeSelects() 要读 currentCodeStyle。
    settingsDropdowns.init();

    // 全局快捷键卡片（设置 → 快捷键）：在这里挂载除了渲染，也让录制键盘监听先于
    // main.ts 末尾的全局 keydown 注册——录制态才能在捕获阶段拦下设置页自己的快捷键。
    const hotkeysPane = createSettingsPaneHotkeys({
        backend: deps.backend,
        flash: (msg, isErr = false) => deps.notify.flash(msg, isErr),
    });
    hotkeysPane.mount();

    // 截图组（设置 → 截图）：真源是 Go 的 config.json，控件在这里挂载（主窗与独立设置窗各装配一次）。
    const capturePane = createSettingsPaneCapture({
        backend: deps.backend,
        flash: (msg, isErr = false) => deps.notify.flash(msg, isErr),
    });
    capturePane.mount();

    // 窗口与只读模式（settings-window.ts）：三个「已应用值」缓存随实现一起搬走。
    // applySettings 仍在本文件（它是跨节的总出口），本节经 deps.applySettings 回指。
    const settingsWindow = createSettingsWindow({
        settings: () => deps.settings.value,
        getDocs: () => deps.doc?.docs ?? [],
        getFile: () => deps.doc?.file ?? null,
        getMode: () => deps.doc?.currentMode ?? '',
        rt: () => deps.ui.rt,
        els: () => ({lock: deps.ui.els?.lock}),
        lockIcon: deps.ui.lockIcon ?? '',
        unlockIcon: deps.ui.unlockIcon ?? '',
        flash: (msg, isErr = false) => deps.notify.flash(msg, isErr),
        applySettings: () => applySettings(),
        cancelAutoSave: () => deps.doc?.cancelAutoSave(),
        scheduleAutoSave: () => deps.doc?.scheduleAutoSave(),
        getDirty: () => deps.doc?.dirty ?? false,
        syncRunButtonState: () => deps.host.syncRunButtonState?.(),
        updateStatus: () => deps.host.updateStatus?.(),
        renderCsvTableView: (doc) => deps.host.renderCsvTableView?.(doc),
    });
    const {
        applyAlwaysOnTop, applyCodeGuides, applyCodeWrap, applyReadOnlyMode, applyReadOnlyToDoc,
        installReadOnlyGuards, rtFullscreen, toggleAlwaysOnTop, toggleCodeWrap, toggleFullscreen, updateLockButton,
    } = settingsWindow;

    // 字数统计（settings-wordcount.ts）：本分节的缓存与计时器随实现一起搬走
    const wordCount = createWordCount({
        getFile: () => deps.doc?.file ?? null,
        getMode: () => deps.doc?.currentMode ?? '',
        els: {stCount: deps.ui.els?.stCount},
        updateWritingStats: () => deps.host.updateWritingStats?.(),
    });
    const {countWords, cursorPositionForDoc, scheduleWordCount, updateWordCount} = wordCount;

    return {
        ...dlgMod, ...selMod, ...searchMod,
        setKeyStyle, configureVoiceSource, showLocalSettings,
        actRel, activityLog, applyCodeStyle, applyIntegration, applyReadOnlyToDoc, applyRemoteSettings, applySettings, countWords, currentCodeStyle, currentTheme, cursorPositionForDoc, elsDialogs, elsSettings, getFormatSettings, installReadOnlyGuards, openSettings, openSettingsAtRow, persistSettingsLight, reconcileThemes, refreshThemes, rtFullscreen, scheduleWordCount, selectSettingsPane, setCodeStyle, setIconTheme, setSyncedOpenMode, setTheme, syncIntegrationStatus, syncedOpenMode, toggleAlwaysOnTop, toggleCodeWrap, toggleFullscreen, updateLockButton, updateWordCount,
    };
}
