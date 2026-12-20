// 设置 → 插件：插件列表与错误、加载/卸载、插件市场（TTL 缓存与列表）。
// 从 writing-ui.js 拆出；deps.flash / openConfirmDialog / setupFormatSettings / setupLanguageSettings 由宿主注入。
//
// 整页迁为应用页面「插件中心」（core/app-pages.ts 的 plugins）。
// 设置对话框里不再有 data-pane="plugins" 的 pane；DOM 常驻 index.html 的 #plugin-park，
// 由本模块的 mountCenter / unmountCenter 搬进 / 搬出内容区标签页容器。
import {iconSvg} from '../../core/icons.ts';
import {compareVersion, versionAtLeast} from '../../core/version-compare.ts';
// 注意：这一行是 UI 边界守卫里的存量条目（改符号列表会被算作新增 deep-import）。
// detailDrawer / iconButton 已不再使用（详情改走 public.ts 的工厂），但这一行本身保持原样。
import {pageHeader, detailDrawer, iconButton} from '../../core/ui-kit.ts';
import {createButton, createIconButton, createProgressBar, createSegmentedControl, createSwitch, createModal, type SegmentedControl} from '../../core/ui/public.ts';
import {createContextMenu} from '../../core/ui/contextmenu.ts';
import {onAppEvent} from '../../core/app-events.ts';

import {formats} from '../../core/formats.ts';
import {initPluginRuntime, loadPlugins} from '../../plugin/plugins.ts';
import {PLUGIN_CTX_ORIGINS, pluginCtxBase, withCtx} from '../../plugin/context/plugin-ctx.ts';
import {getPluginSettingsPanel, getPluginSettingsPanels, panelsOfPlugin} from '../../plugin/registries/plugin-settings-panels.ts';
import {serviceLogs, servicesOfPlugin, serviceStatus, startService, stopService} from '../../plugin/registries/plugin-services.ts';

// 深链入口：设置页把「打开插件中心并落到某段」压进来（原 openSettings('plugins', preset)）。
// 已挂载 → 立即切段；未挂载 → 先存 pending，由 mountCenter 消费。
// 之所以做成模块级函数而不是工厂方法：调用方是 settings-ui 的 openSettings，那里没有页面实例，
// 而 openAppPageTab 只收 pageId、不收第二参数。
let pendingCenterSegment: string | null = null;
let pendingMarketPreset: '' | 'offline-voice-input' | 'onnx' | 'dataset' | undefined;
let applyCenterSegment: ((seg: string) => boolean) | null = null;

/** 只由已核实的内部深链调用。预设在 owner 的真实市场界面已挂载后消费，不跨窗传文本。 */
export function requestPluginCenterMarket(preset: '' | 'offline-voice-input' | 'onnx' | 'dataset') {
    pendingMarketPreset = preset;
    requestPluginCenterSegment('market');
}

/** 请求打开插件中心并切到某段（segment 为空则落到「已安装」）。模块级，不依赖工厂实例。 */
export function requestPluginCenterSegment(segment?: string) {
    const seg = String(segment || '').trim();
    if (seg !== 'market') pendingMarketPreset = undefined;
    pendingCenterSegment = seg || null;
    // 已挂载 → 立即切段并吃掉排队项；未挂载时 showCenterSegment 因 centerBody 为空返回 false，
    // pending 留给 mountCenter 消费（不清空，否则标签页永远落不到目标段）
    if (applyCenterSegment && applyCenterSegment(seg || 'installed')) {
        pendingCenterSegment = null;
    }
}

export function createSettingsPanePlugins(deps?: any) {
// ===== 应用页面「插件中心」的状态 =====
// 单例页面（core/app-pages.ts 未标 perWorkspace）：同一时刻只有一个标签挂在 centerRoot 上。
// 段 id → section：installed / market 两个来自 #plugin-park，plugin-* 按注册表动态建。
//
// 版式重做后，页内骨架分三层：
//   head（标题/说明）→ topbar（标签页 + 动作条）→ crumb（插件设置二级页的面包屑，平时隐藏）→ body（各段）
// 生命周期仍以「搬节点」为准：两段 DOM 与动作条常驻 #plugin-park，mount 搬进来、unmount 搬回去，
// 节点身份不变，setupPluginsSettings 在模块加载时按 id 绑的事件始终有效。
let centerRoot: HTMLElement | null = null;
let centerHead: HTMLElement | null = null;
let centerTop: HTMLElement | null = null;
let centerTabBar: SegmentedControl | null = null;
let centerDock: HTMLElement | null = null;
let centerCrumb: HTMLElement | null = null;
let centerCrumbCur: HTMLElement | null = null;
let centerBody: HTMLElement | null = null;
let centerSeg = 'installed';
const centerSegs = new Map<string, HTMLElement>();

function pluginPark(): HTMLElement | null {
    return document.getElementById('plugin-park');
}

// 目录行：路径长了会被省略号截断，完整路径挂 data-tip（hover 看全）。
function setPluginDirLine(dir?: any) {
    const line = document.getElementById('plugin-dir-line');
    if (!line) return;
    const text = '插件目录：' + (dir || '—');
    line.textContent = text;
    line.dataset.tip = text;
}

// 模块级深链入口拿到页面实例的切段能力（未挂载时它会因 centerBody 为空而空转）
applyCenterSegment = showCenterSegment;

function refreshPluginUI() {
    // 清掉已失效的插件格式导航与面板（插件被禁用/删除后）
    const children = document.querySelector('#snav-formats .snav-children');
    const content = document.querySelector('.settings-content');
    if (children && content) {
        const valid = new Set(deps.allFormatDefs().map((f?: any) => 'fmt-' + f.id));
        for (const nav of children.querySelectorAll<HTMLElement>('.snav-fmt')) {
            if (!valid.has(nav.dataset.pane || '')) {
                const pane = content.querySelector(`.settings-pane[data-pane="${nav.dataset.pane}"]`);
                if (pane) pane.remove();
                nav.remove();
            }
        }
    }
    deps.setupFormatSettings();
    deps.setupLanguageSettings();
    // 插件设置面板的容器改由插件中心页内重建（设置侧栏不再挂「插件设置」分组）
    rebuildCenterTabs();
    // 插件列表已迁到应用页面标签页：标签开着才重绘，关着时 DOM 在停靠区、不白刷
    if (centerRoot && centerRoot.isConnected) renderPluginsPane();
}

// 标签栏三段：已安装 / 市场 / 插件配置。插件自带的设置面板**不进标签栏**——
// 插件一多，标签栏会被「命令语义分类器」「离线语音输入」这类长名字撑成一排，
// 而它们和「已安装 / 市场」根本不是一个层级。现在走二级页 + 面包屑返回。
const CENTER_TAB_ITEMS = [
    {value: 'installed', label: '已安装', icon: 'puzzle'},
    {value: 'market', label: '市场', icon: 'download'},
    {value: 'config', label: '插件配置', icon: 'gear'},
];

function ensureCenterTabs() {
    if (!centerTabBar || !centerBody) return;
    if (centerTabBar.getButtons().length === CENTER_TAB_ITEMS.length) return;
    centerTabBar.setItems(CENTER_TAB_ITEMS, centerSeg);
}

// 每个插件重载调用：摘掉已消失插件的段，按注册表补齐容器。
// 「已安装」「市场」两段的 DOM 来自 #plugin-park 的 <section>（搬节点不重建——
// setupPluginsSettings() 在模块加载时按 id 绑过事件，重建会让绑定指向脱离文档的旧节点）。
function rebuildCenterTabs() {
    if (!centerTabBar || !centerBody) return;
    const panels = getPluginSettingsPanels();
    const keys = new Set(panels.map((p?: any) => p.key));
    for (const [key, sec] of (Array.from(centerSegs) as [string, HTMLElement][])) {
        if (key.startsWith('plugin-') && !keys.has(key)) {
            sec.remove();
            centerSegs.delete(key);
        }
    }
    // 已安装 / 市场 / 配置：判断按「在不在 body 里」而不是「有没有登记过」——卸载会把
    // section 搬回停靠区，重新挂载时必须再搬回来。
    for (const seg of ['installed', 'market', 'config']) {
        let sec = centerSegs.get(seg);
        if (!sec) {
            const parked = pluginPark()?.querySelector<HTMLElement>('section[data-pl-sec="' + seg + '"]') || null;
            if (!parked) continue;
            sec = parked;
            centerSegs.set(seg, sec);
        }
        if (sec.parentElement !== centerBody) centerBody.appendChild(sec);
    }
    for (const p of panels) {
        if (!centerSegs.has(p.key)) {
            const sec = document.createElement('section');
            sec.className = 'pl-sec hidden';
            sec.dataset.plSec = p.key;
            centerBody.appendChild(sec);
            centerSegs.set(p.key, sec);
        }
    }
    ensureCenterTabs();
    // 用户正停在某个插件设置段、而该插件此刻被禁用/卸载时，上面已经把段删了——
    // 不落回一个存在段的话，所有 section 都是 hidden，正文一片空白。
    if (!centerSegs.has(centerSeg)) showCenterSegment('installed');
}

// 渲染某个插件设置面板；由 settings-ui 的 selectSettingsPane 分支调用。
// 渲染某个插件设置面板。容器优先取插件中心页内的段（迁移后的唯一入口）；
// 回落到 .settings-pane[data-pane] 只为兼容「设置对话框里还有该 pane」的旧形态——
// 设置页已无 plugin-* pane，这条回落正常走不到，但保留它让本函数不依赖页内状态。
function renderPluginSettingsPane(key?: any) {
    const pane = centerSegs.get(String(key || ''))
        || document.querySelector(`.settings-pane[data-pane="${key}"]`);
    const spec = getPluginSettingsPanel(key);
    if (!pane || !spec) return;
    pane.textContent = '';
    // 身份与位置走 plugin/plugin-ctx.js 的基座（ctx.plugin / ctx.workspace / ctx.origin）；
    // 设置面板是全局 UI，工作区可能为空——插件要判「有没有工作区」就读空串。
    const ctx = withCtx(pluginCtxBase({
        pluginId: spec.pluginId,
        pluginName: spec.pluginName,
        workspace: deps.workspaceFolder || '',
        sessionId: '',
        origin: PLUGIN_CTX_ORIGINS.settings,
    }), {
        flash: (msg?: any, isErr?: any) => deps.flash(String(msg), !!isErr),
        startService: (id?: any) => startService(spec.pluginId, id),
        stopService: (id?: any) => stopService(spec.pluginId, id),
        getServiceStatus: (id?: any) => serviceStatus(spec.pluginId, id),
        getServiceLogs: (id?: any) => serviceLogs(spec.pluginId, id),
        openExternal: (url?: any) => {
            if (deps.rt && deps.rt.BrowserOpenURL) deps.rt.BrowserOpenURL(url);
            else window.open(url, '_blank', 'noopener');
        },
    });
    try {
        spec.render(pane as HTMLElement, ctx as Parameters<typeof spec.render>[1]);
    } catch (e: any) {
        const err = document.createElement('div');
        err.className = 'plugin-warn';
        err.textContent = '插件面板渲染失败：' + ((e && e.message) || e);
        pane.appendChild(err);
    }
}

initPluginRuntime({
    flash: deps.flash,
    getActiveFile: () => deps.file ? {path: deps.file.path || '', name: deps.file.name || '', size: deps.file.size || 0, formatId: deps.file.format ? deps.file.format.id : null} : null,
    getActiveText: () => {
        if (!deps.file) return null;
        if (deps.currentMode === 'code' && deps.editor && deps.editor.aceEditor) return deps.editor.aceEditor.getValue();
        if (deps.currentMode === 'tree' && deps.editor && deps.file.format && typeof deps.file.format.stringify === 'function') {
            try {
                return deps.file.format.stringify(deps.editor.get());
            } catch (e: any) {
                return null;
            }
        }
        const ta = deps.textArea();
        if (ta) return ta.value;
        return deps.file.binary ? null : deps.file.content;
    },
    openPath: (p?: any) => {
        if (p) deps.openPaths([p]);
    },
    runCommandSync: (opts?: any) => deps.backend.RunCommandSync(opts.exe, opts.args, opts.cwd || '', opts.timeoutMs || 20000),
    runCommand: (opts?: any) => {
        const id = 'cmd-' + deps.nextCmdSeq();
        deps.cmdOutHandlers.set(id, (stream?: any, data?: any) => {
            if (stream === 'out' && opts.onOut) opts.onOut(data);
            if (stream === 'err' && opts.onErr) opts.onErr(data);
        });
        deps.cmdExitHandlers.set(id, (code?: any) => {
            deps.cmdOutHandlers.delete(id);
            if (opts.onExit) opts.onExit(code);
        });
        Promise.resolve(deps.backend.StartCommand(id, opts.exe, opts.args, opts.cwd || '')).catch((e?: any) => {
            deps.flash('启动命令失败：' + e, true);
            deps.cmdExitHandlers.delete(id);
            if (opts.onExit) opts.onExit(-1);
        });
        return {stop: () => deps.backend.StopCommand(id).catch(() => {})};
    },
    openVirtualDoc: (name?: any, content?: any) => deps.openVirtualDoc(name, content),
    readPluginAsset: (pluginId?: any, relPath?: any) => deps.backend.ReadPluginAsset(pluginId, relPath),
    // Agent preset 注册（能力快照方案 §4 / §10.4）：注册函数经 main.js 的 deps 注入
    //（shell 不直接 import ai/ 域），禁用 / 加载失败 / 全量重放时按 owner 撤销
    registerAgentPreset: (owner?: any, spec?: any) => deps.agentPresetRegister(owner, spec),
    revokeAgentPresetsOwner: (owner?: any) => deps.agentPresetRevokeOwner(owner),
    revokeAllAgentPresets: () => deps.agentPresetRevokeAll(),
    onPluginsChanged: () => refreshPluginUI(),
    onThemesChanged: () => {
        if (deps.reconcileThemes()) deps.applySettings();
        else deps.refreshThemes();
    },
});

async function reloadPluginErrors(prefix?: any) {
    const errors = await loadPlugins(deps.backend);
    for (const err of errors) deps.flash(prefix + err, true);
}

if (deps.elsSettings.fileAssoc) {
    deps.elsSettings.fileAssoc.addEventListener('change', () => deps.applyIntegration('SetFileAssociation', deps.elsSettings.fileAssoc, '文件关联'));
    deps.elsSettings.contextMenu.addEventListener('change', () => deps.applyIntegration('SetContextMenu', deps.elsSettings.contextMenu, '右键菜单'));
    deps.elsSettings.agentSkill.addEventListener('change', () => deps.applyIntegration('SetAgentSkill', deps.elsSettings.agentSkill, 'Agent Skill '));
    deps.elsSettings.refreshIntegration.addEventListener('click', deps.syncIntegrationStatus);
}

let pathModeControl: SegmentedControl | null = null;
let marketSourceControl: SegmentedControl | null = null;

function setupPluginsSettings() {
    const addBtn = document.getElementById('plugin-add');
    const importBtn: any = document.getElementById('plugin-import');
    const cloneBtn: any = document.getElementById('plugin-clone');
    const openDirBtn: any = document.getElementById('plugin-open-dir');
    const modeSeg: any = document.getElementById('plugin-path-mode');
    if (!addBtn) return;
    // 动作条 / 目录条上的图标（静态 DOM 里留空位，图标库在这里注水）
    // 三个安装入口都带图标：只有主按钮有图标时，并排的另两个会显得「不是同一组控件」。
    const addIcon = document.querySelector('#plugin-add .plc-btn-ic');
    if (addIcon) addIcon.innerHTML = iconSvg('plus', 12);
    const importIcon = document.querySelector('#plugin-import .plc-btn-ic');
    if (importIcon) importIcon.innerHTML = iconSvg('upload', 12);
    const cloneIcon = document.querySelector('#plugin-clone .plc-btn-ic');
    if (cloneIcon) cloneIcon.innerHTML = iconSvg('git', 12);
    // 打开目录做成路径条右端的图标按钮：整行要留给「位置 picker + 路径」，
    // 文案按钮太宽会把路径挤成一条窄缝。
    if (openDirBtn) openDirBtn.innerHTML = iconSvg('folder', 14);
    const searchIcon = document.querySelector('.plc-search-ic');
    if (searchIcon) searchIcon.innerHTML = iconSvg('search', 12);
    const refreshBtn: any = document.getElementById('plugin-market-refresh');
    if (refreshBtn) refreshBtn.innerHTML = iconSvg('refresh', 14);
    addBtn.addEventListener('click', async () => {
        if (!deps.backend.AddPluginFromFolder) return deps.flash('当前版本不支持插件', true);
        try {
            const installed = await deps.backend.AddPluginFromFolder();
            if (installed) {
                await reloadPluginErrors('');
                deps.flash('已添加插件：' + installed.name);
                deps.activityLog.log('plugin.change', installed.id || installed.name, {op: 'install-folder'});
            }
        } catch (e: any) {
            deps.flash('添加插件失败：' + e, true);
        }
        renderPluginsPane();
    });
    importBtn.addEventListener('click', async () => {
        if (!deps.backend.ImportPluginFromZip) return deps.flash('当前版本不支持插件', true);
        try {
            const installed = await deps.backend.ImportPluginFromZip();
            if (installed) {
                await reloadPluginErrors('');
                deps.flash('已导入插件：' + installed.name);
                deps.activityLog.log('plugin.change', installed.id || installed.name, {op: 'install-zip'});
            }
        } catch (e: any) {
            deps.flash('导入插件失败：' + e, true);
        }
        renderPluginsPane();
    });
    cloneBtn.addEventListener('click', () => {
        if (!deps.backend.InstallPluginFromUrl) {
            deps.flash('当前版本不支持从仓库地址安装', true);
            return;
        }
        deps.openNameDialog({
            title: '从仓库地址安装插件',
            label: '仓库地址',
            placeholder: marketSourcePref === 'github'
                ? 'https://github.com/cadt-datalens-plugins/git-flow'
                : 'https://gitee.com/cadt-datalens-plugins/git-flow',
            okLabel: '安装',
            onSubmit: async (url?: any) => {
                if (!url || !url.trim()) throw new Error('仓库地址为空');
                // 安装插件 = 执行第三方代码：先明示权限范围，确认后再装
                deps.openConfirmDialog('插件代码以与应用相同的权限运行，可读写本机文件、执行命令。仅安装你信任的来源：' + url, () => {
                    (async () => {
                        try {
                            const installed = await deps.backend.InstallPluginFromUrl(url);
                            await reloadPluginErrors('');
                            renderPluginsPane();
                            deps.flash('已安装插件：' + installed.name);
                            deps.activityLog.log('plugin.change', (installed && (installed.id || installed.name)) || url, {op: 'install-url'});
                        } catch (e: any) {
                            deps.flash('安装失败：' + e, true);
                        }
                    })();
                }, '继续安装', '安装第三方插件');
            },
        });
    });
    openDirBtn.addEventListener('click', async () => {
        try {
            await deps.backend.OpenPluginsDir();
        } catch (e: any) {
            deps.flash('打开插件目录失败：' + e, true);
        }
    });
    // 目录位置是二选一：点一下即切（原来的 select 要「展开 → 再点」两步）
    if (modeSeg && !pathModeControl) {
        pathModeControl = createSegmentedControl([
            {value: 'appdata', label: '应用数据', dataset: {mode: 'appdata'}},
            {value: 'portable', label: '程序目录', dataset: {mode: 'portable'}},
        ], {
            value: 'appdata',
            ariaLabel: '插件目录位置',
            semantics: 'radio',
            onChange: async (next) => {
                try {
                    await deps.backend.SetPluginsPathMode(next);
                    await reloadPluginErrors('');
                    deps.flash('插件目录已切换，重新打开文件生效');
                } catch (err: any) {
                    pathModeControl?.setValue(next === 'portable' ? 'appdata' : 'portable');
                    deps.flash('切换插件目录失败：' + err, true);
                }
                renderPluginsPane();
            },
        });
        modeSeg.appendChild(pathModeControl.element);
    }
    const marketRefresh = document.getElementById('plugin-market-refresh');
    const sourceSeg: any = document.getElementById('plugin-market-source-mode');
    if (sourceSeg && !marketSourceControl) {
        marketSourceControl = createSegmentedControl([
            {value: 'gitee', label: 'Gitee', dataset: {source: 'gitee'}},
            {value: 'github', label: 'GitHub', dataset: {source: 'github'}},
        ], {
            value: marketSourcePref,
            ariaLabel: '插件市场数据源',
            semantics: 'radio',
            onChange: async (next) => {
                try {
                    await deps.backend.SetDataSource(next);
                    marketSourcePref = next;
                    applyMarketSourceUi();
                    pluginMarketCache = null;
                    await renderPluginMarket(true);
                    deps.flash('数据源已切换：' + marketSourceLabel(marketSourcePref));
                } catch (err: any) {
                    marketSourceControl?.setValue(marketSourcePref);
                    applyMarketSourceUi();
                    deps.flash('切换数据源失败：' + err, true);
                    if (deps.addMessage) deps.addMessage({kind: 'error', title: '切换数据源失败', body: String(err)}, {});
                }
            },
        });
        sourceSeg.appendChild(marketSourceControl.element);
    }
    const marketSearch: any = document.getElementById('plugin-market-search');
    if (marketSearch && !marketSearch.dataset.bound) {
        marketSearch.dataset.bound = '1';
        marketSearch.addEventListener('input', () => {
            const listEl: any = document.getElementById('plugin-market-list');
            if (listEl && pluginMarketCache) renderPluginMarketList(listEl, pluginMarketCache.items);
        });
    }
    if (marketRefresh) {
        marketRefresh.addEventListener('click', () => renderPluginMarket(true));
    }
    const marketSource = document.getElementById('plugin-market-source');
    if (marketSource) {
        marketSource.addEventListener('click', (e?: any) => {
            e.preventDefault();
            const url = marketSource.dataset.url;
            if (deps.rt && deps.rt.BrowserOpenURL) deps.rt.BrowserOpenURL(url);
            else window.open(url, '_blank', 'noopener');
        });
    }
}

let cachedAppVersion = '';
function appVersionValue() {
    return cachedAppVersion;
}

// ===== 市场卡片骨架（已安装列表已改成摘要行，见下面的 installedRow）===== 
// 二次重做：四层信息（名称 / 描述 / 元信息 / 关键词）靠字号、颜色与分组间距
// 拉开层级——改版前 13 / 12 / 11 / 11 四级只差 1px、颜色又落在相邻灰阶上，整卡读起来
// 是一坨。版本号改成名字右侧的等宽小字（不再是实心 chip），许可证移进元信息行。
type PluginCardSpec = {
    icon?: string;
    letter?: string;
    title: string;
    version?: string;
    chip?: { text: string; tone: 'ok' | 'line' };
    subtitle?: string;
    desc?: string;
    tags?: string[];
    warn?: string;
    meta?: HTMLElement[];
    actions: HTMLElement[];
    id?: string;
};

function pluginChip(text: string, tone?: 'ok' | 'line') {
    const chip = document.createElement('span');
    chip.className = 'plugin-chip' + (tone ? ' ' + tone : '');
    chip.textContent = text;
    return chip;
}

// 没有 iconData 的插件用名称首字做头像块：比清一色的空方块好认，也不必等美术资源
function pluginLetter(name?: any) {
    const s = String(name || '').trim();
    if (!s) return '·';
    const first = Array.from(s)[0];
    return /[a-z]/.test(first) ? first.toUpperCase() : first;
}

// 头像块：插件自带图标优先，否则用名称首字。列表行与详情抽屉共用同一份。
function pluginAvatar(icon?: string, letter?: string, title?: string) {
    const avatar = document.createElement('div');
    avatar.className = 'plugin-avatar';
    if (icon) {
        const img = document.createElement('img');
        img.src = icon;
        img.alt = '';
        img.draggable = false;
        avatar.appendChild(img);
    } else {
        avatar.textContent = letter || pluginLetter(title);
    }
    return avatar;
}

function pluginCard(o: PluginCardSpec): HTMLElement {
    const card = document.createElement('div');
    card.className = 'plugin-card';
    if (o.id) card.dataset.pluginId = o.id;

    const avatar = pluginAvatar(o.icon, o.letter, o.title);

    const main = document.createElement('div');
    main.className = 'plugin-main';

    // L1：名称 + 版本号 + 状态章。作者 / 许可证 / 关键词一律不进这一行——
    // 改版前它们和名字挤在同一排、字号只差 1px，读起来没有主次。
    const titleLine = document.createElement('div');
    titleLine.className = 'plugin-title';
    const name = document.createElement('span');
    name.className = 'plugin-name';
    name.textContent = o.title;
    titleLine.appendChild(name);
    if (o.version) {
        const ver = document.createElement('span');
        ver.className = 'plugin-ver';
        ver.textContent = 'v' + o.version;
        titleLine.appendChild(ver);
    }
    if (o.chip) titleLine.appendChild(pluginChip(o.chip.text, o.chip.tone));
    main.appendChild(titleLine);

    // L2：描述（两行封顶，全文进 title）
    if (o.desc) {
        const desc = document.createElement('div');
        desc.className = 'plugin-desc';
        desc.textContent = o.desc;
        // 全文进 title：悬停由系统提示补全，不做就地展开（整行会跳）
        desc.title = o.desc;
        main.appendChild(desc);
    }
    if (o.warn) {
        const warn = document.createElement('div');
        warn.className = 'plugin-warn';
        warn.textContent = o.warn;
        main.appendChild(warn);
    }
    // L3：元信息行（作者 + 许可证 / 扩展 / 主页 / 源码）。分隔点由 CSS 的 ::before 画，
    // 调用方只管按顺序塞元素，不必自己拼「·」。
    const metaBits: HTMLElement[] = [];
    if (o.subtitle) {
        const by = document.createElement('span');
        by.className = 'plugin-by';
        by.textContent = o.subtitle;
        metaBits.push(by);
    }
    for (const m of o.meta || []) metaBits.push(m);
    if (metaBits.length) {
        const meta = document.createElement('div');
        meta.className = 'plugin-meta';
        meta.append(...metaBits);
        main.appendChild(meta);
    }
    // L4：关键词（整卡唯一带底色的文本层，与元信息行靠间距分组）
    if (o.tags && o.tags.length) {
        const tags = document.createElement('div');
        tags.className = 'plugin-tags';
        for (const kw of o.tags) {
            const tag = document.createElement('span');
            tag.className = 'plugin-tag';
            tag.textContent = kw;
            tags.appendChild(tag);
        }
        main.appendChild(tags);
    }
    const side = document.createElement('div');
    side.className = 'plugin-side';
    side.append(...o.actions);

    card.append(avatar, main, side);
    return card;
}

// 页内小按钮：不继承 .dlg-btn 的 84px 最小宽度（列表右侧要收得紧）
function plcBtn(label: string, onClick?: (() => void) | null, opts?: { primary?: boolean; icon?: string; tip?: string }) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'plc-btn' + (opts && opts.primary ? ' primary' : '') + (opts && opts.icon ? ' icon' : '');
    if (opts && opts.icon) btn.innerHTML = iconSvg(opts.icon, 14);
    else btn.textContent = label;
    if (opts && opts.tip) {
        btn.dataset.tip = opts.tip;
        // 纯图标按钮没有可读文字，提示语兼作无障碍名
        if (!label) btn.setAttribute('aria-label', opts.tip);
    } else if (label) btn.setAttribute('aria-label', label);
    if (onClick) btn.addEventListener('click', onClick);
    return btn;
}

function pluginEmpty(text: string) {
    const box = document.createElement('div');
    box.className = 'plugin-empty';
    box.textContent = text;
    return box;
}

function pluginMetaLink(label: string, url: string) {
    const link = document.createElement('a');
    link.className = 'plugin-meta-link';
    link.textContent = label;
    link.href = url;
    link.dataset.url = url;
    link.title = url;
    link.addEventListener('click', (e?: any) => {
        e.preventDefault();
        if (deps.rt && deps.rt.BrowserOpenURL) deps.rt.BrowserOpenURL(url);
        else window.open(url, '_blank', 'noopener');
    });
    return link;
}

// 卡片右下角的「更多」菜单：删除这类破坏性操作不该和常用操作一样重。
// 菜单实例懒建一份（createContextMenu 会往 body 挂节点，每次重绘都建会攒一堆）。
// 图标用横向三点（'more'）：它挨着「设置」排在一行动作里，竖三点会被读成竖排列表。
let cardMenu: any = null;
function moreMenuButton(items: any[], tip: string = '更多操作') {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'plugin-more';
    btn.innerHTML = iconSvg('more', 14);
    btn.dataset.tip = tip;
    btn.setAttribute('aria-label', tip);
    btn.addEventListener('click', () => {
        if (!cardMenu) cardMenu = createContextMenu();
        const rect = btn.getBoundingClientRect();
        cardMenu.open(items, rect.left, rect.bottom + 4, { anchor: btn });
    });
    return btn;
}

function setInstalledTabCount(n: number) {
    centerTabBar?.updateItem('installed', {badge: n > 0 ? String(n) : ''});
}

// 打开插件的设置面板（二级页）：按钮画在页内列表上，页面必然已挂载
function openCenterPanel(key: string) {
    if (centerSegs.has(key)) showCenterSegment(key);
    else deps.flash('插件设置面板尚未就绪，请稍后重试', true);
}

// 删除插件：与设置页其他破坏性操作一致，走统一确认弹窗（不做「再点一次」的就地确认）
function deletePluginCard(p: any) {
    deps.openConfirmDialog(
        '删除插件「' + p.name + '」？插件代码会立即从本机移除。',
        async () => {
            try {
                await deps.backend.DeletePlugin(p.id);
                await reloadPluginErrors('');
                deps.flash('插件已删除：' + p.name);
                deps.activityLog.log('plugin.change', p.id, {op: 'uninstall'});
            } catch (e: any) {
                deps.flash('删除失败：' + e, true);
            }
            renderPluginsPane();
        },
        '删除',
        '删除插件',
        'danger'
    );
}

// 打开「工具权限」：授权与下发已并入「插件配置」段，页内直接切段并高亮，
// 不再开设置弹层（那份 pane 已删）。菜单挂在 body 下，收不到设置对话框的点击委托，
// 所以这里直接切段，再自己做一次锚点高亮（与原来那个按钮同一套视觉）。
function openToolPermissions() {
    showCenterSegment('config');
    requestAnimationFrame(() => {
        const group = document.getElementById('setgrp-plugin-tools');
        if (!group || !group.isConnected) return;
        group.scrollIntoView({block: 'center'});
        group.classList.add('settings-hit');
        setTimeout(() => group.classList.remove('settings-hit'), 1600);
    });
}

// ===== 已安装列表：一行摘要 + 详情弹层（三次改版，原为右侧抽屉）=====
// 卡片式四层信息（描述 / 元信息 / 关键词 / 动作行）在列表里至少占四行，一屏放不下三个插件，
// 而「挑插件 / 开关一下」根本不需要全量信息。现在：
//   行内：头像 + 名称 / 版本 / 状态 + 一行描述 + 开关 + ⋯；
//   点行：居中弹层（modal-shell；头部头像 / 名称 / 状态章，正文描述全文 + 信息格 + 链接关键词，
//         吸底动作条：启用开关 + 删除 / 工具权限 / 设置）。
// 市场列表仍是卡片（那里要横向比较描述与版本，且没有开关），只改「已安装」。

// 停用 / 缺入口 / 版本不满足：行与抽屉共用一处判定
function pluginWarns(p: any): string[] {
    const warns: string[] = [];
    if (!p.entryOk) warns.push('入口文件缺失或过大');
    if (p.minAppVersion && !versionAtLeast(appVersionValue(), p.minAppVersion)) warns.push('需要应用 ≥ ' + p.minAppVersion);
    return warns;
}

// 启用 / 停用开关：行与抽屉共用。切换后整列表重绘（计数、停用态、市场「已安装」章同源）。
function pluginEnableSwitch(p: any) {
    const sw = createSwitch({
        checked: !!p.enabled,
        title: p.enabled ? '已启用，点击停用' : '已停用，点击启用',
        onChange: async () => {
            try {
                await deps.backend.SetPluginEnabled(p.id, sw.control.checked);
                await reloadPluginErrors('');
                deps.activityLog.log('plugin.change', p.id, {op: sw.control.checked ? 'enable' : 'disable'});
            } catch (e: any) {
                deps.flash('切换失败：' + e, true);
            }
            renderPluginsPane();
        },
    });
    return sw;
}

// ⋯ 菜单：设置（每个插件设置面板一条）/ 工具权限 / 撤销写入确认 / 删除插件。
// 行内不再单挂「设置」文字链——摘要行要收得紧，动作要么点开关、要么进抽屉、要么进这里。
function installedMenuItems(p: any): any[] {
    const myPanels = panelsOfPlugin(p.id);
    const grantCount = typeof deps.agentPresetGrantCount === 'function' ? deps.agentPresetGrantCount(p.id) : 0;
    const items: any[] = [];
    for (const panel of myPanels) {
        items.push({
            label: myPanels.length > 1 ? '设置：' + panel.label : '设置',
            icon: 'gear',
            action: () => openCenterPanel(panel.key),
        });
    }
    items.push({label: '工具权限', icon: 'shield', action: openToolPermissions});
    if (grantCount > 0) {
        items.push({
            label: '撤销写入确认（' + grantCount + '）',
            icon: 'undo',
            action: () => {
                const n = typeof deps.agentPresetRevokeGrants === 'function' ? deps.agentPresetRevokeGrants(p.id) : 0;
                try {
                    deps.activityLog.log('plugin.change', p.id, {op: 'revoke-agent-preset-grants', count: n});
                } catch (e: any) {}
                deps.flash('已撤销插件「' + p.name + '」的 ' + n + ' 条子代理写入确认');
                renderPluginsPane();
            },
        });
    }
    if (items.length) items.push({sep: true});
    items.push({label: '删除插件', icon: 'trash', danger: true, action: () => deletePluginCard(p)});
    return items;
}

// 同一时刻只留一个详情弹层（换插件看详情时先关旧的，不叠层）
let openPluginModal: any = null;

function closePluginDetail() {
    if (!openPluginModal) return;
    const modal = openPluginModal;
    openPluginModal = null;
    modal.close();
}

// 弹层动作按钮：图标 + 文字，视觉沿用页面动作条的 .plc-btn（danger 供底部危险操作用）
function pluginDetailBtn(label: string, icon: string, opts: { primary?: boolean; danger?: boolean }, onClick: () => void) {
    return createButton({
        label,
        icon,
        iconSize: 14,
        appearance: 'plain',
        className: 'plc-btn plugin-detail-btn' + (opts.primary ? ' primary' : (opts.danger ? ' danger' : '')),
        onClick,
    });
}

// 详情弹层（三次改版，原为右侧抽屉）：遮罩 / Esc 栈序 / 关闭 / 焦点恢复归
// core/ui/modal-shell；外壳自带标题栏不用（头部自己画，CSS 隐藏 .dialog-head）。
// 卡片内三段式：头（头像 + 名称 / 版本 / 状态章 + 关闭）、可滚正文、吸底动作条。
function openPluginDetail(p: any) {
    closePluginDetail();
    const myPanels = panelsOfPlugin(p.id);
    const warns = pluginWarns(p);
    const root = document.createElement('div');
    root.className = 'plugin-detail';

    // ---- 头部：头像 + 名称 / 版本 / 状态章 + 作者 · 许可证 + 关闭 ----
    const head = document.createElement('div');
    head.className = 'plugin-detail-head';
    const avatar = pluginAvatar(p.iconData, pluginLetter(p.name), p.name);
    avatar.classList.add('plugin-detail-avatar');
    const info = document.createElement('div');
    info.className = 'plugin-detail-info';
    const titleLine = document.createElement('div');
    titleLine.className = 'plugin-title';
    const name = document.createElement('span');
    name.className = 'plugin-name';
    name.textContent = p.name;
    titleLine.appendChild(name);
    if (p.version) {
        const ver = document.createElement('span');
        ver.className = 'plugin-ver';
        ver.textContent = 'v' + p.version;
        titleLine.appendChild(ver);
    }
    const stateChip = document.createElement('span');
    titleLine.appendChild(stateChip);
    info.appendChild(titleLine);
    const byBits: string[] = [];
    if (p.author) byBits.push(p.author);
    if (p.license) byBits.push(p.license + ' 许可证');
    if (byBits.length) {
        const by = document.createElement('div');
        by.className = 'plugin-detail-by';
        by.textContent = byBits.join(' · ');
        info.appendChild(by);
    }
    const closeBtn = createIconButton({
        icon: 'close',
        accessibleName: '关闭',
        tip: '关闭（Esc）',
        variant: 'ghost',
        iconSize: 14,
        className: 'plugin-detail-close',
        onClick: () => closePluginDetail(),
    });
    head.append(avatar, info, closeBtn);
    root.appendChild(head);

    // ---- 正文（可滚）：描述 / 警告 / 信息格 / 链接与关键词 ----
    const scroll = document.createElement('div');
    scroll.className = 'plugin-detail-scroll';

    // 描述全文：列表里被截成一行，这里给完整版
    const desc = document.createElement('div');
    desc.className = 'plugin-detail-desc';
    desc.textContent = p.description || '无描述';
    scroll.appendChild(desc);

    if (warns.length) {
        const warn = document.createElement('div');
        warn.className = 'plugin-detail-warn';
        warn.textContent = warns.join(' · ');
        scroll.appendChild(warn);
    }

    // 信息格：两列（插件 ID 独占一行并带复制，便于对照日志与配置文件）
    const grid = document.createElement('div');
    grid.className = 'plugin-detail-grid';
    const kv = (key: string, value: string, opts: { mono?: boolean; span?: boolean } = {}) => {
        const box = document.createElement('div');
        box.className = 'plugin-detail-kv' + (opts.span ? ' span2' : '');
        const k = document.createElement('div');
        k.className = 'plugin-detail-k';
        k.textContent = key;
        const row = document.createElement('div');
        row.className = 'plugin-detail-vrow';
        const v = document.createElement('span');
        v.className = 'plugin-detail-v' + (opts.mono ? ' mono' : '');
        v.textContent = value;
        v.dataset.tip = value;
        row.appendChild(v);
        box.append(k, row);
        return box;
    };
    grid.appendChild(kv('插件 ID', String(p.id || '—'), {mono: true, span: true}));
    grid.appendChild(kv('版本', p.version ? 'v' + p.version : '—', {mono: true}));
    grid.appendChild(kv('作者', p.author || '—'));
    grid.appendChild(kv('许可证', p.license || '—'));
    if (p.extensions && p.extensions.length) grid.appendChild(kv('扩展', p.extensions.join(' / '), {mono: true}));
    scroll.appendChild(grid);

    // 链接与关键词同一行
    const links: HTMLElement[] = [];
    for (const [label, url] of [['主页', p.homepage], ['源码', p.repository]] as [string, string][]) {
        if (url) links.push(pluginMetaLink(label, url));
    }
    const tags = document.createElement('div');
    tags.className = 'plugin-tags';
    for (const kw of (p.keywords || [])) {
        const tag = document.createElement('span');
        tag.className = 'plugin-tag';
        tag.textContent = kw;
        tags.appendChild(tag);
    }
    if (links.length || tags.childElementCount) {
        const metarow = document.createElement('div');
        metarow.className = 'plugin-detail-meta';
        if (links.length) {
            const linkLine = document.createElement('div');
            linkLine.className = 'plugin-meta plugin-detail-links';
            linkLine.append(...links);
            metarow.appendChild(linkLine);
        }
        if (tags.childElementCount) metarow.appendChild(tags);
        scroll.appendChild(metarow);
    }

    // ---- 吸底动作条：左侧启用开关（与列表同源），右侧 删除 / 工具权限 / 设置 ----
    const foot = document.createElement('div');
    foot.className = 'plugin-detail-foot';
    const sw = pluginEnableSwitch(p);
    const swLabel = document.createElement('span');
    const syncState = () => {
        const on = !!sw.control.checked;
        stateChip.className = on ? 'plugin-chip ok' : 'plugin-state';
        stateChip.textContent = on ? '已启用' : '已停用';
        swLabel.textContent = on ? '已启用' : '已停用';
    };
    sw.control.addEventListener('change', syncState);
    const en = document.createElement('div');
    en.className = 'plugin-detail-en';
    en.append(sw.element, swLabel);

    const acts = document.createElement('div');
    acts.className = 'plugin-detail-acts';
    acts.appendChild(pluginDetailBtn('删除', 'trash', {danger: true}, () => {
        closePluginDetail();
        deletePluginCard(p);
    }));
    acts.appendChild(pluginDetailBtn('工具权限', 'shield', {}, () => {
        closePluginDetail();
        openToolPermissions();
    }));
    myPanels.forEach((panel, i: number) => {
        acts.appendChild(pluginDetailBtn(myPanels.length > 1 ? panel.label : '设置', 'gear', {primary: i === 0}, () => {
            closePluginDetail();
            openCenterPanel(panel.key);
        }));
    });
    foot.append(en, acts);
    root.append(scroll, foot);

    const shell = createModal({
        id: 'plugin-detail',
        mask: 'auto',
        cardClass: ['plugin-detail-modal'],
        closeOnMaskClick: true,
        restoreFocus: true,
        onClose() { if (openPluginModal === shell) openPluginModal = null; },
    });
    openPluginModal = shell;
    syncState();
    shell.open({showClose: false, body: root});
}

// 一行摘要：整行可点开详情；开关与 ⋯ 各自拦掉冒泡，点它们不会顺手把抽屉打开。
function installedRow(p: any): HTMLElement {
    const warns = pluginWarns(p);
    const row = document.createElement('div');
    row.className = 'plugin-row' + (p.enabled ? '' : ' off');
    if (p.id) row.dataset.pluginId = p.id;
    row.setAttribute('role', 'button');
    row.tabIndex = 0;
    row.dataset.tip = '点击查看插件详情';

    const avatar = pluginAvatar(p.iconData, pluginLetter(p.name), p.name);

    const main = document.createElement('div');
    main.className = 'plugin-row-main';
    const titleLine = document.createElement('div');
    titleLine.className = 'plugin-title';
    const name = document.createElement('span');
    name.className = 'plugin-name';
    name.textContent = p.name;
    titleLine.appendChild(name);
    if (p.version) {
        const ver = document.createElement('span');
        ver.className = 'plugin-ver';
        ver.textContent = 'v' + p.version;
        titleLine.appendChild(ver);
    }
    if (!p.enabled) {
        const state = document.createElement('span');
        state.className = 'plugin-state';
        state.textContent = '已停用';
        titleLine.appendChild(state);
    }
    main.appendChild(titleLine);
    // 第二行：有警告就先说警告（那是要人处理的事），否则一行描述
    const sub = document.createElement('div');
    sub.className = 'plugin-row-desc' + (warns.length ? ' warn' : '');
    sub.textContent = warns.length ? warns.join(' · ') : (p.description || '无描述');
    sub.dataset.tip = sub.textContent;
    main.appendChild(sub);

    const sw = pluginEnableSwitch(p);
    const menuBtn = moreMenuButton(installedMenuItems(p));
    // 开关与 ⋯ 是行内动作，别把点击冒泡成「打开详情」
    for (const el of [sw.element, menuBtn]) {
        el.addEventListener('click', (e: any) => { e.stopPropagation(); });
    }
    const side = document.createElement('div');
    side.className = 'plugin-row-side';
    side.append(sw.element, menuBtn);

    row.append(avatar, main, side);
    row.addEventListener('click', () => openPluginDetail(p));
    row.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter' && e.key !== ' ') return;
        e.preventDefault();
        openPluginDetail(p);
    });
    return row;
}

async function renderPluginsPane() {
    const listEl = document.getElementById('plugin-list');
    if (!listEl) return;
    try {
        if (deps.backend.GetAppVersion) cachedAppVersion = await deps.backend.GetAppVersion();
        const plugins = deps.backend.GetPlugins ? await deps.backend.GetPlugins() : [];
        const dir = deps.backend.GetPluginsDir ? await deps.backend.GetPluginsDir() : '—';
        if (deps.backend.GetPluginsPathMode) syncPathModeSeg(await deps.backend.GetPluginsPathMode());
        setPluginDirLine(dir);
        // 市场列表顺手预取：插件更新角标与「已安装」章都吃同一份数据，进页面时同步一次比
        // 等用户切到市场段再查更快；两边共用 TTL 缓存，不会重复打网络。
        await refreshMarketSource();
        renderPluginMarket(false);
        listEl.textContent = '';
        setInstalledTabCount(plugins ? plugins.length : 0);
        if (!plugins || !plugins.length) {
            listEl.appendChild(pluginEmpty('还没有安装插件。点「添加插件」选文件夹，或到「市场」里挑一个。'));
            return;
        }
        for (const p of plugins) listEl.appendChild(installedRow(p));
    } catch (e: any) {
        deps.flash('读取插件失败：' + e, true);
    }
}

// 「插件配置」段：目录路径 + 位置档位 + 授权卡片。进段时刷一次——
// 停靠区里的值是上次打开时写的，用户可能在别处改过目录位置；
// 授权列表来自运行时插件注册表 + AI 配置，页面自己开局也要按配置画一次（见下）。
async function renderPluginConfig() {
    try {
        if (deps.backend.GetPluginsDir) setPluginDirLine(await deps.backend.GetPluginsDir());
        if (deps.backend.GetPluginsPathMode) syncPathModeSeg(await deps.backend.GetPluginsPathMode());
    } catch (e: any) {
        deps.logFrontend('warn', '读取插件目录失败：' + e);
    }
    // 「授权与下发」卡片的渲染住在 ai/security/ai-permission-settings.ts，原先只挂在
    // ai-panel.refreshSettings()（设置弹层切页时才触发）上——卡片迁到这里以后没人触发，
    // 开关会停在 index.html 的静态未勾、列表空白。与外部工具页的 renderMcpSettings 同一修法：
    // 面板惰性初始化 + 按配置重绘一次（initAIPanel 自带幂等，重复调用不重建）。
    const panel = typeof deps.ensureAiPanel === 'function' ? (() => {
        try {
            return deps.ensureAiPanel();
        } catch (e: any) {
            deps.logFrontend('warn', 'AI 面板初始化失败：' + e);
            return null;
        }
    })() : deps.aiPanel;
    if (panel && typeof panel.renderPluginToolAuth === 'function') {
        try {
            panel.renderPluginToolAuth();
        } catch (e: any) {
            deps.logFrontend('warn', '插件授权列表渲染失败：' + e);
        }
    }
}
let pluginMarketCache: any = null;
const PLUGIN_MARKET_TTL = 5 * 60 * 1000;
// 数据源（gitee/github）：插件市场与模型配置表的远端来源，默认 Gitee。
// 模块内另有 const marketSource（DOM 链接元素），本状态用 marketSourcePref 命名避免遮蔽。
let marketSourcePref = 'gitee';

function marketSourceLabel(source?: any) {
    return source === 'github' ? 'GitHub' : 'Gitee';
}

function applyMarketSourceUi() {
    marketSourceControl?.setValue(marketSourcePref);
    const org = 'cadt-datalens-plugins';
    const url = marketSourcePref === 'github'
        ? 'https://github.com/organizations/' + org + '/repositories'
        : 'https://gitee.com/organizations/' + org + '/projects';
    const link: any = document.getElementById('plugin-market-source');
    if (link) {
        link.href = url;
        link.dataset.url = url;
        const text = link.querySelector('.plc-link-text');
        if (text) text.textContent = marketSourceLabel(marketSourcePref) + ' · 插件市场';
    }
}

// 目录位置档位与后端同步（两段按钮，不是 select）
function syncPathModeSeg(mode?: any) {
    pathModeControl?.setValue(mode === 'portable' ? 'portable' : 'appdata');
}

async function refreshMarketSource() {
    if (deps.backend.GetDataSource) {
        try {
            marketSourcePref = (await deps.backend.GetDataSource()) === 'github' ? 'github' : 'gitee';
        } catch (e: any) {
            marketSourcePref = 'gitee';
        }
    }
    applyMarketSourceUi();
}

// 市场列表同步给插件更新检查（角标 + 已提示记录）：面板拿到的列表与启动检查同源，
// 这里同步一次能让用户更新完插件后角标立即熄灭，也避免启动时再发一次网络请求。
function notifyMarketItems(items?: any) {
    if (typeof deps.onPluginMarket !== 'function') return;
    try {
        deps.onPluginMarket(items);
    } catch (e: any) {
        deps.logFrontend('warn', '插件更新状态同步失败：' + e);
    }
}

// ===== 安装 / 更新进度条 =====
// Go 侧插件安装改走 zip 归档下载后能给出字节级进度，事件体形状与桌面端安装一致
// （phase / stage / percent）。这里按 target（仓库地址或插件 id）把事件路由到对应条目，
// 就地更新进度条——不整块重绘列表：重绘会打断 width 过渡，也让同值跳过失效。

type PluginProgressUi = {
    update: (payload: any) => void;
    fail: (message: string) => void;
    canceled: () => void;
    done: () => void;
};

const installProgressUi = new Map<string, PluginProgressUi>();
let installProgressBound = false;

function formatBytes(n?: any) {
    const v = Number(n);
    if (!Number.isFinite(v) || v <= 0) return '';
    if (v >= 1 << 20) return (v / (1 << 20)).toFixed(1) + ' MB';
    if (v >= 1 << 10) return Math.round(v / (1 << 10)) + ' KB';
    return Math.round(v) + ' B';
}

// 阶段文案：下载段带字节与百分比，其余段只有一句（总量未知时不编百分比）
function progressText(payload: any) {
    const stage = String(payload.stage || '');
    const received = formatBytes(payload.received);
    const total = formatBytes(payload.total);
    const percent = typeof payload.percent === 'number' ? payload.percent : -1;
    if (stage === 'clone') return '克隆仓库…（该仓库未提供归档，改走 git）';
    if (stage === 'extract') return '解压归档…';
    if (stage === 'install') return '安装到插件目录…';
    if (stage === 'download') {
        const size = total ? received + ' / ' + total : (received || '0 B');
        return percent >= 0 ? '下载 ' + size + ' · ' + percent + '%' : '下载 ' + size + '（大小未知）';
    }
    return '处理中…';
}

// 在条目尾部挂一条进度行；句柄登记进 installProgressUi 后由事件驱动。
// 在卡片里挂一条进度行；句柄登记进 installProgressUi 后由事件驱动。
// 落点是卡片的 .plugin-main（描述下方），不是卡片本身——卡片是「头像 | 内容 | 动作」三段横排，
// 直接往卡片里 append 会变成第四个 flex 子项，整行被挤歪。
function attachInstallProgress(item: HTMLElement, target: string): PluginProgressUi {
    // 同一条目重复点（先失败再试）只留一条进度行
    const old = item.querySelector('.plugin-progress');
    if (old) old.remove();
    const row = document.createElement('div');
    row.className = 'plugin-progress';
    const bar = createProgressBar({percent: 0});
    const text = document.createElement('span');
    text.className = 'plugin-progress-text';
    text.textContent = '准备下载…';
    // 取消：安装最长几分钟，只给一个禁用按钮让人干等不合理。
    // target 与进度事件的 target 同值，原样传回 Go 的 CancelPluginInstall。
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'plugin-progress-cancel';
    cancel.textContent = '取消';
    row.append(bar.element, text, cancel);
    const slot = item.querySelector('.plugin-main') || item;
    slot.appendChild(row);

    const ui: PluginProgressUi = {
        update(payload: any) {
            text.textContent = progressText(payload);
            const percent = typeof payload.percent === 'number' ? payload.percent : -1;
            if (percent < 0) {
                // 总量未知（Gitee 归档不给 Content-Length）：切成不确定态——填充压成一段光带
                // 靠 CSS 动画平移。别再 setPercent(2) 了：那条子从头到尾停在 2%，正是
                // 「条不动 = 卡死」的观感，而这次改动就是要消灭它。
                // 宽度用 important 压过 createProgressBar 写的内联 width（它只服务确定性百分比）。
                row.classList.add('unknown');
                bar.fill.style.setProperty('width', '34%', 'important');
                return;
            }
            row.classList.remove('unknown');
            bar.fill.style.removeProperty('width');
            bar.setPercent(percent);
        },
        fail(message: string) {
            row.classList.add('error');
            row.classList.remove('unknown');
            text.textContent = message;
            cancel.remove();
            setTimeout(() => { if (row.isConnected) row.remove(); }, 2500);
        },
        canceled() {
            row.classList.remove('unknown');
            bar.fill.style.removeProperty('width');
            bar.setPercent(0);
            text.textContent = '已取消';
            cancel.remove();
            setTimeout(() => { if (row.isConnected) row.remove(); }, 1200);
        },
        done() {
            row.classList.remove('unknown');
            bar.fill.style.removeProperty('width');
            text.textContent = '完成';
            bar.setPercent(100);
            cancel.remove();
            // 完成态由列表重绘接管（安装成功会刷已安装列表 + 市场列表），这里稍后自清
            setTimeout(() => { if (row.isConnected) row.remove(); }, 1200);
        },
    };
    cancel.addEventListener('click', () => {
        if (cancel.disabled) return;
        cancel.disabled = true;
        cancel.textContent = '取消中…';
        text.textContent = '正在取消…';
        try {
            const req = deps.backend && deps.backend.CancelPluginInstall
                ? deps.backend.CancelPluginInstall(target)
                : Promise.resolve(false);
            // Go 返回 false = 已经结束（事件可能已在路上），这里不额外处理，交给事件收尾
            Promise.resolve(req).catch(() => {});
        } catch (e: any) {
            // 旧版本后端没有这个方法：恢复按钮，让用户至少能等着
            cancel.disabled = false;
            cancel.textContent = '取消';
            text.textContent = '当前版本不支持取消';
        }
        // 兜底：若 Go 侧已结束且不再发相位（比如正好在收尾），别让按钮永远停在「取消中…」
        setTimeout(() => {
            if (!row.isConnected) return;
            if (installProgressUi.get(target) !== ui) return;
            installProgressUi.delete(target);
            row.remove();
        }, 4000);
    });
    installProgressUi.set(target, ui);
    return ui;
}

// 事件订阅只装一次：页面会被反复 mount / unmount，事件在 event-scope 里登记为 app 级，
// 订阅常驻比逐次 add/remove 更稳（未挂载时 map 为空，回调空转）
function bindInstallProgressEvent() {
    if (installProgressBound) return;
    installProgressBound = true;
    onAppEvent('plugin-install-progress', (payload: any) => {
        if (!payload || typeof payload !== 'object') return;
        const target = String(payload.target || '');
        if (!target) return;
        const ui = installProgressUi.get(target);
        if (!ui) return;
        const phase = String(payload.phase || 'running');
        if (phase === 'error') {
            installProgressUi.delete(target);
            // 文案不带「安装」二字：更新失败也走这条（install / update 共用一套进度行）
            ui.fail('失败：' + String(payload.error || '未知错误'));
            return;
        }
        if (phase === 'canceled') {
            installProgressUi.delete(target);
            ui.canceled();
            return;
        }
        if (phase === 'done') {
            installProgressUi.delete(target);
            ui.done();
            return;
        }
        ui.update(payload);
    });
}

async function renderPluginMarket(force?: any) {
    const listEl = document.getElementById('plugin-market-list');
    if (!listEl) return;
    if (!deps.backend.GetPluginMarket) {
        listEl.textContent = '';
        listEl.appendChild(pluginEmpty('当前版本不支持插件市场。'));
        return;
    }
    if (!force && pluginMarketCache && Date.now() - pluginMarketCache.at < PLUGIN_MARKET_TTL) {
        renderPluginMarketList(listEl, pluginMarketCache.items);
        notifyMarketItems(pluginMarketCache.items);
        return;
    }
    listEl.textContent = '';
    listEl.appendChild(pluginEmpty(force ? '正在刷新插件市场…' : '正在读取插件市场…'));
    try {
        const items = (await deps.backend.GetPluginMarket()) || [];
        pluginMarketCache = {at: Date.now(), items};
        renderPluginMarketList(listEl, items);
        notifyMarketItems(items);
    } catch (e: any) {
        listEl.textContent = '';
        const err = pluginEmpty('插件市场加载失败：' + e + '（点刷新重试）');
        err.classList.add('plugin-market-error');
        listEl.appendChild(err);
        deps.logFrontend('error', '插件市场加载失败：' + e);
        if (deps.addMessage) deps.addMessage({kind: 'error', title: '插件市场加载失败', body: String(e)}, {});
    }
}

function renderPluginMarketList(listEl?: any, items?: any) {
    const searchEl: any = document.getElementById('plugin-market-search');
    const keyword = searchEl ? (searchEl.value || '').trim().toLowerCase() : '';
    if (keyword) {
        items = items.filter((m?: any) => [m.name, m.id, m.description, m.author, m.repo]
            .some((v?: any) => String(v || '').toLowerCase().includes(keyword)));
    }
    listEl.textContent = '';
    if (!items.length) {
        listEl.appendChild(pluginEmpty(keyword ? '没有匹配「' + keyword + '」的插件。' : '插件市场暂无公开插件。'));
        return;
    }
    for (const m of items) listEl.appendChild(marketCard(m));
}

// 市场条目：右侧只放一个主动作，由状态决定（安装 / 更新 / 已安装章）。
// 安装中把描述位换成进度行——重绘不整块发生，progress 句柄按 target 就地更新。
function marketCard(m: any): HTMLElement {
    const installedVersion = m.installedVersion || '';
    const updateAvailable = m.installed && installedVersion && m.version && compareVersion(m.version, installedVersion) > 0;
    const tooOld = m.minAppVersion && !versionAtLeast(appVersionValue(), m.minAppVersion);

    let card: HTMLElement | null = null;
    const actions: HTMLElement[] = [];

    if (updateAvailable) {
        const btn = plcBtn('更新', async () => {
            if (!card) return;
            btn.disabled = true;
            btn.textContent = '更新中…';
            const pluginId = m.id || (m.repo || '').split('/').pop();
            // 进度按插件 id 路由（Go 侧 UpdatePluginFromUrl 的 target 就是 id）
            attachInstallProgress(card, pluginId);
            try {
                // Windows 会锁定运行中的插件引擎，先停服务再替换安装目录。
                await Promise.all(servicesOfPlugin(pluginId).map(({shortId}) => stopService(pluginId, shortId)));
                // 有归档直链就传它（服务端已按真实 default_branch 拼好），没有则传仓库地址。
                const updated = await deps.backend.UpdatePluginFromUrl(pluginId, m.zipUrl || m.url);
                if (!updated) throw new Error('更新失败');
                m.installed = true;
                m.installedVersion = m.version;
                await reloadPluginErrors('');
                renderPluginsPane();
                // 市场列表同步重绘：否则按钮停在「更新中…」、版本章也不跟着变
                const marketList: any = document.getElementById('plugin-market-list');
                if (marketList && pluginMarketCache) renderPluginMarketList(marketList, pluginMarketCache.items);
                deps.flash('已更新插件：' + (updated.name || m.name) + (m.version ? ' v' + m.version : ''));
            } catch (e: any) {
                btn.disabled = false;
                btn.textContent = '更新';
                deps.flash('更新失败：' + e, true);
            }
        });
        btn.dataset.tip = '当前 v' + installedVersion + ' → v' + m.version;
        actions.push(btn);
    } else if (!m.installed && !tooOld) {
        const btn = plcBtn('安装', () => {
            deps.openConfirmDialog('插件代码以与应用相同的权限运行，可读写本机文件、执行命令。仅安装你信任的来源：' + (m.name || m.url), async () => {
                if (!card) return;
                btn.disabled = true;
                btn.textContent = '安装中…';
                // 优先用市场给的归档直链（服务端按真实 default_branch 拼好，比客户端猜 HEAD 稳）；
                // 没有就退回仓库地址，由 Go 侧换算。进度按同一个入参路由，两边必须同源。
                const src = m.zipUrl || m.url;
                attachInstallProgress(card, src);
                try {
                    const installed = await deps.backend.InstallPluginFromUrl(src);
                    if (!installed) throw new Error('仓库地址为空');
                    m.installed = true;
                    await reloadPluginErrors('');
                    renderPluginsPane();
                    // 市场列表同步重绘：按钮要变成「已安装」章，不能停在「安装中…」
                    const marketList: any = document.getElementById('plugin-market-list');
                    if (marketList && pluginMarketCache) renderPluginMarketList(marketList, pluginMarketCache.items);
                    deps.flash('已安装插件：' + (installed.name || m.name));
                    deps.activityLog.log('plugin.change', (installed.id || installed.name || m.url), {op: 'install-url'});
                } catch (e: any) {
                    btn.disabled = false;
                    btn.textContent = '安装';
                    deps.flash('安装失败：' + e, true);
                }
            }, '继续安装', '安装第三方插件');
        }, {primary: true});
        actions.push(btn);
    }

    const meta: HTMLElement[] = [];
    const repo = document.createElement('span');
    repo.className = 'plugin-meta-repo';
    repo.textContent = m.repo;
    meta.push(repo);
    const date = marketDate(m.updatedAt);
    if (date) {
        const updated = document.createElement('span');
        updated.textContent = '更新于 ' + date;
        meta.push(updated);
    }
    if (m.stars > 0) {
        const stars = document.createElement('span');
        stars.className = 'market-stars';
        stars.innerHTML = iconSvg('star', 12) + '<span>' + m.stars + '</span>';
        meta.push(stars);
    }
    if (!m.manifestOk) {
        const warn = document.createElement('span');
        warn.className = 'plugin-warn';
        warn.textContent = '未读取到插件清单';
        meta.push(warn);
    }
    meta.push(pluginMetaLink('主页', m.url));

    card = pluginCard({
        letter: pluginLetter(m.name || m.repo),
        title: m.name || m.repo,
        version: m.version,
        chip: m.installed && !updateAvailable
            ? {text: '已安装' + (installedVersion ? ' v' + installedVersion : ''), tone: 'ok'}
            : undefined,
        subtitle: m.author ? '作者 ' + m.author : '',
        desc: m.description || '无描述',
        warn: tooOld ? '需要应用 ≥ ' + m.minAppVersion : '',
        meta,
        actions,
        id: m.id || undefined,
    });
    return card;
}


function marketDate(iso?: any) {
    const match = /^(\d{4}-\d{2}-\d{2})/.exec(String(iso || ''));
    return match ? match[1] : '';
}

// ===== 应用页面「插件中心」：装载 =====

// 切段：hidden 切换 + tab 高亮 + 动作条换组 + 面包屑 + 按需渲染。
// 市场数据的拉取有两条路：切进市场段（这里），以及 renderPluginsPane 里的预取——后者沿用
// 设置页既有行为（打开即拉，进「已安装」段时市场数据也已在缓存里）。两条共用 TTL 缓存，
// 所以不会重复请求网络。
// 返回是否真的切了（未挂载时 false）：深链排队靠它决定「立即生效」还是「留给 mount 消费」。
function showCenterSegment(id?: any): boolean {
    if (!centerBody) return false;
    let key = String(id || '');
    if (!centerSegs.has(key)) key = 'installed';
    centerSeg = key;
    for (const [seg, sec] of (Array.from(centerSegs) as [string, HTMLElement][])) {
        sec.classList.toggle('hidden', seg !== key);
    }
    if (centerTabBar && centerTabBar.getValue() !== key) centerTabBar.setValue(key);
    syncCenterActions(key);
    syncCenterCrumb(key);
    if (key === 'installed') renderPluginsPane();
    else if (key === 'market') {
        const preset = pendingMarketPreset;
        pendingMarketPreset = undefined;
        const search = centerDock?.querySelector<HTMLInputElement>('#plugin-market-search');
        if (search && preset !== undefined) search.value = preset;
        renderPluginMarket(false);
    }
    else if (key === 'config') renderPluginConfig();
    else renderPluginSettingsPane(key);
    return true;
}

// 动作条跟着段走：已安装给三个安装入口，市场给搜索 / 数据源 / 刷新，
// 插件配置与插件设置二级页都不给（前者的控件在段内，后者是插件自己的内容）。
function syncCenterActions(key: string) {
    if (!centerDock) return;
    const want = key === 'installed' ? 'installed' : (key === 'market' ? 'market' : '');
    for (const group of Array.from(centerDock.querySelectorAll<HTMLElement>('[data-act-for]'))) {
        group.classList.toggle('hidden', group.dataset.actFor !== want);
    }
}

// 插件设置面板从标签栏挪出来后，靠这条面包屑表明「现在在哪、怎么回去」
function syncCenterCrumb(key: string) {
    if (!centerCrumb) return;
    const spec = key.startsWith('plugin-') ? getPluginSettingsPanel(key) : null;
    centerCrumb.classList.toggle('hidden', !spec);
    if (spec && centerCrumbCur) centerCrumbCur.textContent = spec.label;
}

// 挂到宿主容器（bridge-app-page-view 经 main.ts 的 appPageMounters 调用）。
// opts.segment：深链入口指定初始段（如语音输入选「离线模型」直接落到该插件的设置段）。
function mountCenter(root: HTMLElement, opts?: { segment?: string }) {
    if (!root) return null;
    if (centerRoot && centerRoot !== root) unmountCenter();
    centerRoot = root;
    root.classList.add('plc-root');
    // 首次进页面时装进度事件订阅（只装一次；卸载不解绑，见 bindInstallProgressEvent 注释）
    bindInstallProgressEvent();

    // 页面骨架每次挂载重建：head / topbar / crumb / body 都是轻量容器，
    // 真正要保身份的只有两段 section 与动作条（搬节点，见下）。
    centerHead = pageHeader({
        title: '插件中心',
        desc: '安装、启停与授权插件，或从市场挑一个。',
        // 信任警示从「插件配置」段底部的整块提示条收进标题旁：常驻大段提示占地方，
        // 而它只需要在动手装插件前被看到一次。正文同时指向同页的授权卡。
        tip: {
            tone: 'warn',
            label: '插件信任提示',
            text: '插件代码可读写本机文件、执行命令，仅安装你信任的来源；'
                + 'AI 能否调用插件的工具，可在「插件配置 → 授权与下发」里逐项收紧。',
        },
    });
    centerHead.classList.add('plc-head');

    centerTop = document.createElement('div');
    centerTop.className = 'plc-topbar';
    centerTabBar = createSegmentedControl(CENTER_TAB_ITEMS, {
        value: centerSeg,
        ariaLabel: '插件中心视图',
        className: 'plc-tabs',
        onChange: (value) => showCenterSegment(value),
    });
    centerTop.appendChild(centerTabBar.element);
    // 动作条从停靠区搬来（节点身份不变 → setupPluginsSettings 按 id 绑的监听器跟着走）
    const parkedDock = pluginPark()?.querySelector<HTMLElement>('#plugin-action-dock') || null;
    centerDock = parkedDock;
    if (parkedDock) centerTop.appendChild(parkedDock);

    centerCrumb = document.createElement('div');
    centerCrumb.className = 'plc-crumb hidden';
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'plc-crumb-back';
    back.innerHTML = iconSvg('chevron-left', 12);
    back.appendChild(document.createTextNode('已安装'));
    back.addEventListener('click', () => showCenterSegment('installed'));
    const sep = document.createElement('span');
    sep.className = 'plc-crumb-sep';
    sep.textContent = '/';
    centerCrumbCur = document.createElement('span');
    centerCrumbCur.className = 'plc-crumb-cur';
    centerCrumb.append(back, sep, centerCrumbCur);

    centerBody = document.createElement('div');
    centerBody.className = 'plc-body';

    root.append(centerHead, centerTop, centerCrumb, centerBody);
    rebuildCenterTabs();
    // 初始段：显式参数 > 深链排队 > 上次停留的段
    const want = (opts && opts.segment) || pendingCenterSegment || centerSeg;
    pendingCenterSegment = null;
    showCenterSegment(want);
    return unmountCenter;
}

// 卸载：停靠区来的三段与动作条搬回 #plugin-park（保持节点身份），
// 插件设置段与页骨架一并拆掉（下次 mount 重建）。
function unmountCenter() {
    const park = pluginPark();
    for (const seg of ['installed', 'market', 'config']) {
        const sec = centerSegs.get(seg);
        if (sec && park && sec.parentElement !== park) park.appendChild(sec);
    }
    for (const [key, sec] of (Array.from(centerSegs) as [string, HTMLElement][])) {
        if (key === 'installed' || key === 'market' || key === 'config') continue;
        sec.remove();
        centerSegs.delete(key);
    }
    // 先搬动作条再拆 topbar：topbar 是它的父节点，顺序反了会连按钮一起拆掉
    if (centerDock && park && centerDock.parentElement !== park) park.appendChild(centerDock);
    if (centerHead) { centerHead.remove(); centerHead = null; }
    if (centerTop) { centerTop.remove(); centerTop = null; }
    if (centerCrumb) { centerCrumb.remove(); centerCrumb = null; }
    if (centerBody) { centerBody.remove(); centerBody = null; }
    centerTabBar?.destroy();
    centerTabBar = null;
    centerDock = null;
    centerCrumbCur = null;
    centerRoot = null;
    // 进度句柄一起丢：它们指向的条目 DOM 已随标签页销毁，留着只会在 done/error 事件里
    // 对脱离节点做无效更新；事件万一丢失（进程被杀）也是靠这里兜底，不会永久攒着。
    installProgressUi.clear();
}

setupPluginsSettings();

// ---- 设置：环境变量（私密值注入终端/命令桥；AI 只见名称与描述） ----


return {
    pluginMarketCache, refreshPluginUI, renderPluginMarket, renderPluginMarketList,
    renderPluginsPane, renderPluginSettingsPane, setupPluginsSettings,
    // 应用页面「插件中心」的挂载面（main.ts 的 appPageMounters 调 mountCenter）
    mountCenter, unmountCenter, showCenterSegment,
};
}
