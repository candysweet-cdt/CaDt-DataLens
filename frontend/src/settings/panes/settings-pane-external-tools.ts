// settings-pane-external-tools.ts：「外部工具」应用页面（原 设置 → AI → 外部工具，已迁为
// 内容区标签页，见 core/app-pages.js）。v2 模型：单一「工具来源」表（MCP 端点，本地/远程）
// + 五个能力槽各自绑「内置 / 某来源的某工具 / 关闭」+ 内置 DeepSeek 账号列表（配 Key）。
// 「服务提供商」不再是来源类型：DeepSeek 只是内置提供方，账号管理收在本页「内置 DeepSeek」段。
// 工具来源（stdio）的列表与编辑器归 ai-mcp-settings.ts（DOM 常驻 #extcap-park 停靠区）。
// 配置读写走 v2（ToolsConfigGetV2 / ToolsConfigPatchV2 增量补丁 / SetProviderKey / ClearProviderKey）。
import {createInput, createSelect, createSwitch} from '../../core/ui/form-controls.ts';
import {createProgressBar} from '../../core/ui/progress.ts';
import {copyTextToClipboard} from '../../core/clipboard.ts';
import {pageHeader, statusBadge, statusBadgeClass, stateBlock} from '../../core/ui-kit.ts';
import {createModal} from '../../core/ui/modal-shell.ts';
import {iconSvg} from '../../core/icons.ts';
import {
    DEFAULT_PROVIDER_BASE_URL,
    EXTERNAL_CAPABILITIES,
    MAX_BUILTIN_PROVIDERS,
    buildExternalToolsPatch,
    defaultExternalToolsConfig,
    externalProviderById,
    externalProviderReady,
    normalizeExternalToolsConfig,
} from '../../ai/tools/ai-external-tools.ts';
// 桌面控制（Computer Use）的配置行构造（desktop-mcp.md §5.3/§13.5 P2 降级：
// 复制安装命令 + 一键写入 mcp.json 行 + doctor 只读诊断；不做自动安装依赖）
import {DESKTOP_MCP_SERVER, DESKTOP_ALL_TOOLS, DESKTOP_HIGH_RISK_TOOLS, desktopServerConfigRow, desktopConfigNeedsUpgrade, isDesktopToolDef, mergeDesktopConfigRow} from '../../ai/tools/ai-desktop-control.ts';
import {onAppEvent} from '../../core/app-events.ts';
// 确认框契约（跨域真源）：implementation 是 writing-mode 的 openConfirmDialog（6 参）
import type {ConfirmDialogFn} from '../../types/dialogs.d';

type ExternalToolsBackend = { [key: string]: (...args: any[]) => Promise<any> };
type ExternalToolsPanel = {
    refreshExternalTools?: () => unknown;
    refreshMcpConfig?: () => unknown;
    renderMcpSettings?: () => void;
};
type ExternalToolsDeps = {
    backend?: ExternalToolsBackend;
    flash?: (msg: string, error?: boolean) => void;
    getMcpToolDefs?: () => unknown[];
    getAiPanel?: () => ExternalToolsPanel | null;
    ensureAiPanel?: () => ExternalToolsPanel | null;
    openExternalUrl?: (url: string) => void;
    enhanceSetSelects?: () => void;
    confirmAction?: ConfirmDialogFn;
};
export function createSettingsPaneExternalTools(deps: ExternalToolsDeps) {
    const backend = (deps && deps.backend) || {};
    const flash = (deps && deps.flash) || (() => {});
    const getMcpToolDefs = (deps && deps.getMcpToolDefs) || (() => []);
    const getAiPanel = (deps && deps.getAiPanel) || (() => null);
    // ensureAiPanel：取 AI 面板并在未建时初始化（宿主注入；缺省退回纯读）
    const ensureAiPanel = (deps && deps.ensureAiPanel) || getAiPanel;
    const openExternalUrl = (deps && deps.openExternalUrl) || (() => {});
    const enhanceSetSelects = (deps && deps.enhanceSetSelects) || null;
    // 兜底实现也按 ConfirmDialogFn 标注：否则 `deps.confirmAction || 兜底` 的联合类型只剩兜底那 2 参签名，
    // 下面带 okLabel / title 的调用就判「Expected 2 arguments, but got 4」。
    const confirmAction: ConfirmDialogFn = (deps && deps.confirmAction) || ((message, action) => {
        if (window.confirm(message || '')) action?.();
    });

    const els = {
        list: document.getElementById('extcap-list'),
        provider: document.getElementById('extcap-provider'),
        desktop: document.getElementById('extcap-desktop'),
        samples: document.getElementById('ai-opt-mcp-samples'),
        samplesList: document.getElementById('ai-opt-mcp-samples-list'),
    };
    let config: any = defaultExternalToolsConfig();
    let loading = false;
    let errorText = '';
    let samples: any[] = [];
    let samplesError = '';
    let samplesOpen = false;
    let sampleInstalling = '';
    let desktopMcpConfig: any = null;  // MCPConfig（懒加载，仅桌面卡片用）
    let desktopBusy = '';         // 'toggle' | 'install' 进行中标记
    let saveState = {text: '', tone: 'neutral'}; // 保存反馈（页头徽标）
    let saveStamp = 0;            // 最近一次成功保存时间（页头「已保存」副文案）
    let saveSeq = 0;              // 保存竞态序号：只让最后一次结果更新徽标
    let headBadge: any = null;         // 页头保存状态徽标节点

    function fieldRow(title: any, desc: any, ...controls: any) {
        const row = document.createElement('div');
        row.className = 'set-row';
        const main = document.createElement('div');
        main.className = 'set-main';
        const t = document.createElement('div');
        t.className = 'set-title';
        t.textContent = title;
        main.appendChild(t);
        if (desc) {
            const d = document.createElement('div');
            d.className = 'set-desc';
            d.textContent = desc;
            main.appendChild(d);
        }
        const box = document.createElement('div');
        box.className = 'set-control';
        for (const control of controls) if (control) box.appendChild(control);
        row.append(main, box);
        return row;
    }

    function button(label: any, className: any, onClick: any) {
        const el = document.createElement('button');
        el.type = 'button';
        el.className = className || 'dlg-btn';
        el.textContent = label;
        if (onClick) el.addEventListener('click', onClick);
        return el;
    }

    function infoTip(label: any, text: any) {
        const tip = document.createElement('button');
        tip.type = 'button';
        tip.className = 'info-tip';
        tip.dataset.tip = text;
        tip.setAttribute('aria-label', label + '说明');
        return tip;
    }

    function fieldRowWithTip(title: any, desc: any, tipText: any, ...controls: any) {
        const row = fieldRow(title, desc, ...controls);
        const titleEl = row.querySelector('.set-title');
        if (titleEl) titleEl.appendChild(infoTip(title, tipText));
        return row;
    }

    async function load() {
        if (loading) return;
        loading = true;
        try {
            if (typeof backend.ToolsConfigGetV2 !== 'function') {
                errorText = '当前后端版本不支持外部工具配置（请重新构建或更新应用）';
                return;
            }
            const raw = await backend.ToolsConfigGetV2();
            config = normalizeExternalToolsConfig(raw);
            // tools.json 尚未生成（migrated=false）：提示用户跑一次迁移（不自动做，避免误判）。
            if (raw && raw.migrated === false) {
                errorText = '外部工具配置尚未初始化（未找到 tools.json）。请重启应用完成一次自动迁移，或点击页面刷新重试。';
                return;
            }
            errorText = '';
        } catch (e) {
            errorText = '配置读取失败：' + ((e as Error)?.message || e);
        } finally {
            loading = false;
        }
    }

    function setSaveState(text: any, tone: any) {
        saveState = {text, tone};
        if (headBadge) {
            headBadge.className = statusBadgeClass(tone);
            headBadge.textContent = text;
        }
    }

    // save 串行队列 + 意图闭包：调用方传的不是算好的 patch 而是「基于当前 config
    // 生成意图 patch」的函数，执行时才求值。第一次保存未返回前用户在旧 DOM 上改
    // 第二项时，第二次执行以最新 config 为基准重新求值，不会把第一次的改动冲掉。
    // 返回布尔供调用方（如复制、编辑弹窗）判断成败。
    let saveChain: Promise<unknown> = Promise.resolve();
    function save(intent: any): Promise<boolean> {
        const run = saveChain.then(() => saveOnce(intent));
        saveChain = run.catch(() => {});
        return run;
    }

    async function saveOnce(intent: any): Promise<boolean> {
        if (typeof backend.ToolsConfigPatchV2 !== 'function') {
            flash('当前后端版本不支持外部工具配置（请重新构建或更新应用）', true);
            return false;
        }
        // 意图在执行时求值：基于此刻最新的 config 生成 patch（防旧 DOM 连续编辑）。
        const patch = typeof intent === 'function' ? intent(config) : intent;
        const seq = ++saveSeq;
        setSaveState('保存中…', 'warn');
        try {
            const next = Object.assign({}, config, patch || {});
            const wire = buildExternalToolsPatch(config, next);
            if (Object.keys(wire).length === 0) {
                // 无改动：不调后端（空补丁会重写整份文件，文件损坏时还会触发默认覆盖）。
                if (seq === saveSeq) setSaveState('已保存', 'success');
                return true;
            }
            // v2 增量补丁：只发本次改动项，双窗口各改各的条目互不覆盖。
            // 注意 TsConfigPatchV2 收字符串（Go 侧 ParsePatch 解析）。
            await backend.ToolsConfigPatchV2(JSON.stringify(wire));
        } catch (e) {
            if (seq === saveSeq) setSaveState('保存失败', 'danger');
            flash('外部工具配置保存失败：' + ((e as Error)?.message || e), true);
            return false;
        }
        // 保存成功但回读失败：用本地 patch 乐观更新 config 并提示，不谎报保存失败——
        // 否则界面停在旧值，下一次保存会把刚落盘的改动（改名/改地址等）覆盖回去。
        let fresh: any = null;
        try {
            fresh = normalizeExternalToolsConfig(await backend.ToolsConfigGetV2());
        } catch (e) {
            fresh = null;
        }
        const panel = getAiPanel();
        if (panel && typeof panel.refreshExternalTools === 'function') {
            Promise.resolve(panel.refreshExternalTools()).catch(() => {});
        }
        if (seq !== saveSeq) return true; // 已有更新一次排队在跑，本次结果不回写界面
        if (fresh) {
            config = fresh;
            saveStamp = Date.now();
            setSaveState('已保存 ' + new Date(saveStamp).toLocaleTimeString(), 'success');
        } else {
            config = normalizeExternalToolsConfig(Object.assign({}, config, patch || {}));
            setSaveState('已保存（回读失败，界面可能过期）', 'warn');
            flash('配置已保存，但回读失败，界面可能不是最新值；重开本页即可刷新', true);
        }
        paint();
        return true;
    }

    function mcpToolOptions() {
        return (getMcpToolDefs() || []).map((def: any) => ({value: def.name, label: def.name}));
    }

    // capabilityState：把提示升级为「有效性徽标 + 说明」，让矩阵一眼可扫。
    // tone ∈ success | warn | danger | neutral；text 是徽标短文案；hint 是详细说明。
    // v2：builtin（内置，搜索/抓取是 Bing/自写，其余是 DeepSeek）/ source（某工具来源）/ off。
    function capabilityState(cap: any, liveNames: any) {
        const b = config.capabilities[cap.key] || {mode: 'off'};
        if (b.mode === 'off') return {tone: 'neutral', text: '关闭', hint: '不向 AI 注册该工具。'};
        if (b.mode === 'builtin') {
            if (b.builtin !== 'deepseek') {
                return {tone: 'success', text: '可用', hint: '使用应用内置实现，失败后可自动回退。'};
            }
            const bound = externalProviderById(config, b.providerId);
            if (!bound) {
                return {tone: 'warn', text: '待配置', hint: '尚未选择 DeepSeek 账号，当前不可用（先在下方「内置 DeepSeek」添加账号，再在这里选择）。'};
            }
            return externalProviderReady(bound)
                ? {tone: 'success', text: '可用', hint: '上传到内置 DeepSeek 账号「' + bound.name + '」，按量计费；审批卡会显示文件与预估费用。'}
                : {tone: 'warn', text: '待配置', hint: 'DeepSeek 账号「' + bound.name + '」未启用或缺少 API Key，当前不可用（见下方配置）。'};
        }
        if (b.mode === 'source') {
            if (!b.sourceId || !b.tool) return {tone: 'warn', text: '待绑定', hint: '尚未选择工具来源的工具，当前不可用。'};
            const pub = config.mcpBindings[cap.key] || '';
            if (!liveNames.includes(pub)) return {tone: 'danger', text: '已失效', hint: '绑定的工具当前不可用（来源被禁用/删除或工具未勾选），请重选。'};
            return {tone: 'success', text: '可用', hint: '交工具来源「' + b.sourceId + '」处理；仅写权限档（非计划模式）向 AI 开放，调用按写工具审批。'};
        }
        return {tone: 'neutral', text: '', hint: ''};
    }

    // builtinImplOptions：某能力可选的「内置实现」。搜索：Bing / DeepSeek；抓取：自写 / DeepSeek；
    // 其余：只有 DeepSeek。与 Go validateBinding 的合法组合一致。
    function builtinImplOptions(capKey: any) {
        if (capKey === 'search') return [{value: 'bing', label: 'Bing 搜索'}, {value: 'deepseek', label: 'DeepSeek'}];
        if (capKey === 'fetch') return [{value: 'fetcher', label: '自写抓取'}, {value: 'deepseek', label: 'DeepSeek'}];
        return [{value: 'deepseek', label: 'DeepSeek'}];
    }

    function paintCapabilities() {
        if (!els.list) return;
        els.list.textContent = '';
        const liveNames = mcpToolOptions().map((item: any) => item.value);
        const toolDefs = (getMcpToolDefs() || []) as any[];
        for (const cap of EXTERNAL_CAPABILITIES) {
            const b = config.capabilities[cap.key] || {mode: 'off'};
            const modeSelect = createSelect({
                className: 'opt-select',
                options: [
                    {value: 'builtin', label: '内置', selected: b.mode === 'builtin'},
                    {value: 'source', label: '工具来源', selected: b.mode === 'source'},
                    {value: 'off', label: '关闭', selected: b.mode === 'off'},
                ],
                onChange: (event: any) => {
                    const nextMode = event.target.value;
                    void save((cfg: any) => {
                        const prev = cfg.capabilities[cap.key] || {};
                        if (nextMode === 'builtin') {
                            const impl = prev.builtin && builtinImplOptions(cap.key).some((o: any) => o.value === prev.builtin)
                                ? prev.builtin : builtinImplOptions(cap.key)[0].value;
                            return {capabilities: Object.assign({}, cfg.capabilities, {
                                [cap.key]: {mode: 'builtin', builtin: impl, providerId: impl === 'deepseek' ? (prev.providerId || '') : ''},
                            })};
                        }
                        if (nextMode === 'source') {
                            return {capabilities: Object.assign({}, cfg.capabilities, {
                                [cap.key]: {mode: 'source', sourceId: prev.mode === 'source' ? (prev.sourceId || '') : '', tool: prev.mode === 'source' ? (prev.tool || '') : ''},
                            })};
                        }
                        return {capabilities: Object.assign({}, cfg.capabilities, {[cap.key]: {mode: 'off'}})};
                    });
                },
            });
            const controls = [modeSelect.element];

            if (b.mode === 'builtin') {
                // 内置实现（搜索/抓取可切 Bing/自写/DeepSeek；其余固定 DeepSeek 仍给下拉以便回显）
                const impls = builtinImplOptions(cap.key);
                if (impls.length > 1) {
                    const implSelect = createSelect({
                        className: 'opt-select',
                        options: impls.map((o: any) => Object.assign({selected: (b.builtin || impls[0].value) === o.value}, o)),
                        onChange: (event: any) => {
                            const builtin = event.target.value;
                            void save((cfg: any) => {
                                const prev = cfg.capabilities[cap.key] || {};
                                return {capabilities: Object.assign({}, cfg.capabilities, {
                                    [cap.key]: {mode: 'builtin', builtin, providerId: builtin === 'deepseek' ? (prev.providerId || '') : ''},
                                })};
                            });
                        },
                    });
                    controls.push(implSelect.element);
                }
                // DeepSeek 实现 → 账号下拉
                if ((b.builtin || 'deepseek') === 'deepseek') {
                    const bound = b.providerId || '';
                    const accounts = config.providers || [];
                    const acctOptions = accounts.map((p: any) => ({
                        value: p.id,
                        label: p.name + (externalProviderReady(p) ? '' : '（待配置）'),
                        selected: p.id === bound,
                    }));
                    if (bound && !acctOptions.some((o: any) => o.value === bound)) {
                        acctOptions.unshift({value: '', label: '（未绑定，请重新选择）', selected: true});
                    }
                    if (!acctOptions.length) acctOptions.push({value: '', label: '（先在下方添加 DeepSeek 账号）', selected: true});
                    const acctSelect = createSelect({
                        className: 'opt-select',
                        options: acctOptions,
                        onChange: (event: any) => {
                            const providerId = event.target.value;
                            void save((cfg: any) => ({
                                capabilities: Object.assign({}, cfg.capabilities, {
                                    [cap.key]: {mode: 'builtin', builtin: 'deepseek', providerId},
                                }),
                            }));
                        },
                    });
                    controls.push(acctSelect.element);
                }
            }

            if (b.mode === 'source') {
                // 工具来源：下拉列出的工具公开名（def.mcpServer + def.mcpRawName → v2 {sourceId, tool}）
                const pub = b.sourceId && b.tool ? 'mcp__' + b.sourceId + '__' + b.tool : '';
                const toolOptions = toolDefs.map((def: any) => ({value: def.name, label: def.name, selected: def.name === pub}));
                if (pub && !toolOptions.some((o: any) => o.value === pub)) {
                    toolOptions.unshift({value: '', label: '（绑定的工具已失效，请重选）', selected: true});
                }
                if (!toolOptions.length) toolOptions.push({value: '', label: '（未检测到已启用的工具来源工具）', selected: true});
                const toolSelect = createSelect({
                    className: 'opt-select',
                    options: toolOptions,
                    onChange: (event: any) => {
                        const chosen = event.target.value;
                        const def = toolDefs.find((d: any) => d.name === chosen);
                        void save((cfg: any) => ({
                            capabilities: Object.assign({}, cfg.capabilities, {
                                [cap.key]: {
                                    mode: 'source',
                                    sourceId: def ? String(def.mcpServer || '') : '',
                                    tool: def ? String(def.mcpRawName || '') : '',
                                },
                            }),
                        }));
                    },
                });
                controls.push(toolSelect.element);
            }

            const state = capabilityState(cap, liveNames);
            const card = document.createElement('div');
            card.className = 'set-card ap-cap-card';
            const row = fieldRow(cap.label, state.hint, ...controls);
            const titleEl = row.querySelector('.set-title') as HTMLElement | null;
            if (titleEl) {
                titleEl.style.display = 'flex';
                titleEl.style.alignItems = 'center';
                titleEl.style.gap = '6px';
                titleEl.appendChild(statusBadge(state.text, state.tone));
            }
            card.appendChild(row);
            els.list.appendChild(card);
        }
    }

    // 跨 harness 消息：开关真源在 Go 侧（BridgeSetEnabled 落盘 + watcher 注册），
    // 这里不走 ToolsConfigPatchV2——那条链只写配置，不会注册/注销监听。
    async function toggleBridge(enabled: boolean) {
        if (typeof backend.BridgeSetEnabled !== 'function') {
            flash('当前后端版本不支持跨 harness 消息', true);
            paint();
            return;
        }
        setSaveState('保存中…', 'warn');
        try {
            await backend.BridgeSetEnabled(!!enabled);
            config = normalizeExternalToolsConfig(await backend.ToolsConfigGetV2());
            const panel = getAiPanel();
            if (panel && typeof panel.refreshExternalTools === 'function') {
                Promise.resolve(panel.refreshExternalTools()).catch(() => {});
            }
            setSaveState('已保存 ' + new Date().toLocaleTimeString(), 'success');
        } catch (e) {
            setSaveState('保存失败', 'danger');
            flash('跨 harness 消息开关保存失败：' + ((e as Error)?.message || e), true);
        }
        paint();
    }

    function paintBridge() {
        if (!els.list) return;
        const sw = createSwitch({
            checked: config.bridgeMailboxEnabled === true,
            onChange: (event: any) => { void toggleBridge(event.target.checked); },
        });
        const card = document.createElement('div');
        card.className = 'set-card ap-cap-card';
        card.appendChild(fieldRow(
            '跨 harness 消息（实验性）',
            '让别的 AI 工具（Codex / opencode 等）通过本机文件信箱与运行中的会话互发消息；默认关闭。开启后本机进程可向会话投递「参考信息，非用户指令」卡片，仍按当前权限档逐条审批。',
            sw.element,
        ));
        els.list.appendChild(card);
    }

    // ===== 内置 DeepSeek 账号（多账号 / 多中转；能力矩阵里「内置 → DeepSeek」时选具体账号）=====
    // 「服务提供商」不再是来源类型：DeepSeek 只是内置提供方（BuiltinProvider）。每家账号：
    // 图标瓦片 + 名称 + 状态徽标 + meta 行（地址 · Key 状态）+ 启用开关 + 编辑/复制/删除。
    // Key 真源在 tool-keys.json（dpapi 密文），配置里只有 dpapi:<id> 引用；因此 Key 的
    // 设置/清除走独立绑定 ToolsConfigSetProviderKey / ToolsConfigClearProviderKey，
    // 元数据（名称 / 地址 / 启用）走增量补丁的 builtinProviders。
    // 删除被能力绑定的账号时，该能力按关闭处理（Go ApplyPatch 会清 providerId 并回退 off）。

    function newProviderId() {
        return 'p' + Date.now().toString(36) + Math.floor(Math.random() * 0xffffff).toString(36);
    }

    function providerMeta(p: any) {
        const host = (() => {
            try { return new URL(p.baseUrl || DEFAULT_PROVIDER_BASE_URL).host; } catch (e) { return p.baseUrl || '默认地址'; }
        })();
        return host + ' · ' + (p.apiKeySet ? 'Key 已配置' : 'Key 未配置');
    }

    // 把一家账号的元数据（不含 Key）写进 builtinProviders（Key 走独立绑定）。
    function withProviderMeta(cfg: any, id: string, meta: any) {
        const prev = (cfg.builtinProviders && cfg.builtinProviders[id]) || {};
        return Object.assign({}, cfg.builtinProviders, {
            [id]: Object.assign({id}, prev, meta),
        });
    }

    function providerCard(p: any) {
        const card = document.createElement('div');
        card.className = 'set-card ap-cap-card extcap-provider-card';
        const sw = createSwitch({
            checked: p.enabled === true,
            onChange: (event: any) => {
                const enabled = event.target.checked === true;
                void save((cfg: any) => ({builtinProviders: withProviderMeta(cfg, p.id, {enabled})}));
            },
        });
        const titleText = p.name || '未命名 DeepSeek 账号';
        const ready = externalProviderReady(p);
        const badge = statusBadge(ready ? '可用' : '待配置', ready ? 'success' : 'warn');
        const row = fieldRow(titleText, providerMeta(p), badge, sw.element);
        const titleEl = row.querySelector('.set-title') as HTMLElement | null;
        if (titleEl) {
            titleEl.style.display = 'flex';
            titleEl.style.alignItems = 'center';
            titleEl.style.gap = '6px';
            const tile = document.createElement('span');
            tile.className = 'ai-picon-slot';
            tile.innerHTML = iconSvg('globe', 14);
            titleEl.prepend(tile);
        }
        const actions = document.createElement('div');
        actions.className = 'extcap-provider-actions';
        actions.append(
            button('编辑', 'dlg-btn', () => openProviderEditor(p.id)),
            button('复制', 'dlg-btn', () => duplicateProvider(p.id)),
            button('删除', 'dlg-btn', () => confirmDeleteProvider(p)),
        );
        card.append(row, actions);
        return card;
    }

    function duplicateProvider(id: string) {
        const src = externalProviderById(config, id);
        if (!src) return;
        if ((config.providers || []).length >= MAX_BUILTIN_PROVIDERS) {
            flash('DeepSeek 账号已达上限（' + MAX_BUILTIN_PROVIDERS + ' 家），请先删除一家再复制', true);
            return;
        }
        const copyId = newProviderId();
        const copyName = (src.name || 'DeepSeek 账号') + ' 副本';
        // 复制不带 Key（keyRef 留空 = 未配置），用户需在新账号里重新填写。
        void save((cfg: any) => ({
            builtinProviders: Object.assign({}, cfg.builtinProviders, {
                [copyId]: {id: copyId, name: copyName, enabled: src.enabled === true, baseUrl: src.baseUrl || ''},
            }),
        })).then((ok: boolean) => {
            if (ok) flash('已复制为「' + copyName + '」（Key 未复制，请重新填写）');
        });
    }

    function confirmDeleteProvider(p: any) {
        const boundCaps = EXTERNAL_CAPABILITIES
            .filter((cap: any) => {
                const b = config.capabilities[cap.key] || {};
                return b.mode === 'builtin' && b.builtin === 'deepseek' && b.providerId === p.id;
            })
            .map((cap: any) => cap.label);
        const extra = boundCaps.length
            ? '\n以下能力正绑定它，删除后将按关闭处理（不会自动换到别的账号）：' + boundCaps.join('、')
            : '';
        confirmAction('删除 DeepSeek 账号「' + (p.name || p.id) + '」？' + extra, () => {
            void save((cfg: any) => {
                const builtinProviders = Object.assign({}, cfg.builtinProviders);
                delete builtinProviders[p.id];
                const caps = Object.assign({}, cfg.capabilities);
                for (const key of Object.keys(caps)) {
                    if (caps[key].mode === 'builtin' && caps[key].builtin === 'deepseek' && caps[key].providerId === p.id) {
                        caps[key] = {mode: 'off'};
                    }
                }
                return {builtinProviders, capabilities: caps};
            });
        }, '删除', '删除 DeepSeek 账号', 'danger');
    }

    // 编辑弹窗（createModal 动态外壳）：名称必填、基础地址留空用默认、Key 留空保持、清除 Key 独立按钮。
    // 新建 / 编辑只写 builtinProviders 元数据；填了新 Key 时保存成功后再调 ToolsConfigSetProviderKey。
    let providerEditorShell: any = null;
    let providerEditorState: {id: string; isCreate: boolean; closing: boolean} | null = null;

    function openProviderEditor(id?: string) {
        const existing = id ? externalProviderById(config, id) : null;
        const draft = existing
            ? {id: existing.id, name: existing.name || '', baseUrl: existing.baseUrl || '', enabled: existing.enabled === true, apiKeySet: existing.apiKeySet === true}
            : {id: newProviderId(), name: 'DeepSeek ' + ((config.providers || []).length + 1), baseUrl: '', enabled: true, apiKeySet: false};
        providerEditorState = {id: draft.id, isCreate: !existing, closing: false};

        const nameInput = createInput({
            className: 'ai-settings-input', value: draft.name, spellcheck: false, autocomplete: 'off',
            placeholder: '如 DeepSeek 主账号',
        });
        const baseInput = createInput({
            className: 'ai-settings-input extcap-base-url', value: draft.baseUrl, spellcheck: false,
            placeholder: DEFAULT_PROVIDER_BASE_URL,
        });
        const keyInput = createInput({
            type: 'password', className: 'ai-settings-input extcap-key-input', autocomplete: 'new-password',
            placeholder: draft.apiKeySet ? '已保存；留空保持不变' : 'sk-...（只保存在本机）',
        });
        const enabledSwitch = createSwitch({checked: draft.enabled});
        const errorEl = document.createElement('div');
        errorEl.className = 'fmt-hint';
        errorEl.style.display = 'none';

        const keyRowControls: any[] = [keyInput.element];
        if (draft.apiKeySet) {
            keyRowControls.push(button('清除 Key', 'dlg-btn', async () => {
                // 弹窗里已输入新 Key 时先确认：清除只清已保存的旧 Key，输入中的新值不会被保存。
                if (String(keyInput.control.value || '').trim()) {
                    const proceed = await new Promise<boolean>((resolve) => {
                        confirmAction('输入框里有尚未保存的新 Key。清除已保存的 Key 后它不会被保存，确定继续？', () => resolve(true), '继续清除', '清除 Key');
                    });
                    if (!proceed) return;
                }
                try {
                    if (typeof backend.ToolsConfigClearProviderKey !== 'function') throw new Error('当前版本不支持清除 Key');
                    await backend.ToolsConfigClearProviderKey(draft.id);
                    await load();
                    paint();
                    refreshPanelExternalTools();
                    flash('已清除该 DeepSeek 账号的 API Key');
                    if (providerEditorState && providerEditorState.id === draft.id) {
                        providerEditorShell && providerEditorShell.close();
                    }
                } catch (e) {
                    flash('清除 API Key 失败：' + ((e as Error)?.message || e), true);
                }
            }));
        }

        const body = document.createElement('div');
        body.append(
            fieldRowWithTip('名称', '', '在能力矩阵的账号下拉里显示的名字。', nameInput.element),
            fieldRowWithTip('基础地址', '留空用 DeepSeek 默认地址', '留空 = ' + DEFAULT_PROVIDER_BASE_URL + '（程序自动追加 /search、/fetch、/ocr、/tts、/asr）。', baseInput.element),
            fieldRowWithTip('API Key', '仅保存在本机（加密）', '用 Windows DPAPI 加密后存于应用数据目录（0600）；配置里只有引用、不会回显明文、不写入日志。留空保持不变，清空走清除按钮。', ...keyRowControls),
            fieldRow('启用', '关闭后绑定它的能力不可用', enabledSwitch.element),
            fieldRow(
                '相关链接', '',
                button('API 文档', 'dlg-btn', () => openExternalUrl('https://api-docs.deepseek.com/zh-cn/api/search')),
                button('价格', 'dlg-btn', () => openExternalUrl('https://api-docs.deepseek.com/zh-cn/quick_start/pricing')),
                button('获取 Key', 'dlg-btn', () => openExternalUrl('https://platform.deepseek.com')),
            ),
            errorEl,
        );

        const cancelBtn = button('取消', 'dlg-btn', () => {
            providerEditorState = null;
            providerEditorShell && providerEditorShell.close();
        });
        const saveBtn = button('保存', 'dlg-btn primary', () => { void saveProviderEditor(nameInput, baseInput, keyInput, enabledSwitch, errorEl); });

        if (!providerEditorShell) {
            providerEditorShell = createModal({
                id: 'extcap-provider-editor', mask: 'auto',
                onClose: () => { providerEditorState = null; return true; },
            });
        }
        providerEditorShell.open({
            title: existing ? '编辑 DeepSeek 账号' : '添加 DeepSeek 账号',
            body: [body],
            footer: [cancelBtn, saveBtn],
        });
        setTimeout(() => { nameInput.control.focus(); nameInput.control.select(); }, 50);
    }

    // refreshPanelExternalTools：通知 AI 面板重读外部工具配置（账号 / Key 变更后立即生效）。
    function refreshPanelExternalTools() {
        const panel = getAiPanel();
        if (panel && typeof panel.refreshExternalTools === 'function') {
            Promise.resolve(panel.refreshExternalTools()).catch(() => {});
        }
    }

    async function saveProviderEditor(nameInput: any, baseInput: any, keyInput: any, enabledSwitch: any, errorEl: HTMLElement) {
        const state = providerEditorState;
        if (!state) return;
        const name = String(nameInput.control.value || '').trim();
        const baseUrl = String(baseInput.control.value || '').trim();
        const fail = (msg: string) => {
            errorEl.textContent = msg;
            errorEl.style.display = '';
        };
        if (!name) { fail('名称不能为空'); nameInput.control.focus(); return; }
        if (baseUrl) {
            try {
                const u = new URL(baseUrl);
                if (!['http:', 'https:'].includes(u.protocol) || !u.hostname || u.username || u.password) throw new Error('bad');
            } catch (e) {
                fail('基础地址无效（只支持 http/https、不能带账号密码）');
                baseInput.control.focus();
                return;
            }
        }
        const enabled = enabledSwitch.control.checked === true;
        const typedKey = String(keyInput.control.value || '').trim();
        // 1) 先落元数据（名称 / 地址 / 启用）：新建即建条目，编辑即改条目。
        const ok = await save((cfg: any) => ({
            builtinProviders: Object.assign({}, cfg.builtinProviders, {
                [state.id]: Object.assign({id: state.id}, cfg.builtinProviders[state.id] || {}, {name, enabled, baseUrl}),
            }),
        }));
        if (!ok) {
            fail('保存失败，请检查上方提示后重试（已输入的内容不会丢失）');
            return;
        }
        // 2) 填了新 Key → 独立绑定加密落盘（Patch 不搬运明文，只搬运引用）。
        if (typedKey) {
            if (typeof backend.ToolsConfigSetProviderKey !== 'function') {
                fail('当前版本不支持保存 API Key（请重新构建或更新应用）');
                return;
            }
            try {
                await backend.ToolsConfigSetProviderKey(state.id, typedKey);
            } catch (e) {
                fail('API Key 保存失败：' + ((e as Error)?.message || e));
                return;
            }
        }
        // 3) 回读并以落盘结果为准。
        try {
            config = normalizeExternalToolsConfig(await backend.ToolsConfigGetV2());
        } catch (e) {
            // 回读失败：保留本地乐观结果，下次保存再对齐
        }
        refreshPanelExternalTools();
        paint();
        if (providerEditorState && providerEditorState.id === state.id) {
            providerEditorState = null;
            providerEditorShell && providerEditorShell.close();
        }
    }

    function paintProvider() {
        if (!els.provider) return;
        els.provider.textContent = '';
        const providers = Array.isArray(config.providers) ? config.providers : [];
        const addBtn = button('＋ 添加 DeepSeek 账号', 'dlg-btn', () => {
            if (providers.length >= MAX_BUILTIN_PROVIDERS) {
                flash('DeepSeek 账号已达上限（' + MAX_BUILTIN_PROVIDERS + ' 家），请先删除一家再添加', true);
                return;
            }
            openProviderEditor();
        });
        if (providers.length >= MAX_BUILTIN_PROVIDERS) addBtn.disabled = true;
        const head = fieldRowWithTip(
            '内置 DeepSeek 账号（' + providers.length + ' 家）', '',
            'DeepSeek 工具 API 提供搜索 / 抓取 / OCR / 语音合成 / 语音识别；能力矩阵里选「内置 → DeepSeek」时再选具体账号。可配置多家（多账号 / 多中转），最多 ' + MAX_BUILTIN_PROVIDERS + ' 家。',
            addBtn,
        );
        els.provider.appendChild(head);
        if (!providers.length) {
            const empty = document.createElement('div');
            empty.className = 'set-desc';
            empty.textContent = '还没有 DeepSeek 账号。点「添加 DeepSeek 账号」新建一家（填写 API Key），再到上方能力矩阵里选「内置 → DeepSeek」使用。';
            els.provider.appendChild(empty);
        }
        for (const p of providers) els.provider.appendChild(providerCard(p));
        const countInput = createInput({
            type: 'number',
            className: 'ai-settings-input ai-font-size-num',
            value: config.searchCount,
            min: 1,
            max: 50,
            step: 1,
            onChange: (event: any) => {
                const n = Math.max(1, Math.min(50, Math.round(Number(event.target.value) || 10)));
                event.target.value = String(n);
                void save(() => ({searchCount: n}));
            },
        });
        els.provider.appendChild(fieldRowWithTip('每次搜索结果数', '实际最多返回 10 条', '可设置 1–50；实际返回还受工具单次上限 10 约束。', countInput.element));
    }

    async function loadSamples() {
        samplesError = '';
        if (typeof backend.MCPSamplesList !== 'function') {
            samples = [];
            return;
        }
        try {
            const list = await backend.MCPSamplesList();
            samples = Array.isArray(list) ? list : [];
        } catch (e) {
            samples = [];
            samplesError = '内置示例读取失败：' + ((e as Error)?.message || e);
        }
    }

    function paintSamples() {
        if (!els.samples || !els.samplesList) return;
        els.samples.classList.toggle('hidden', !samples.length && !samplesError);
        els.samplesList.classList.toggle('hidden', !samplesOpen);
        const btn = els.samples;
        if (btn) btn.textContent = samplesOpen ? '收起示例' : '查看示例';
        if (!samplesOpen) return;
        els.samplesList.textContent = '';
        if (samplesError) {
            const hint = document.createElement('div');
            hint.className = 'fmt-hint hint-indent';
            hint.textContent = samplesError;
            els.samplesList.appendChild(hint);
            return;
        }
        if (!samples.length) {
            const hint = document.createElement('div');
            hint.className = 'fmt-hint hint-indent';
            hint.textContent = '当前版本没有可用示例。';
            els.samplesList.appendChild(hint);
            return;
        }
        for (const sample of samples) {
            const envText = (sample.envKeys || []).length ? '；安装后需填写环境变量：' + sample.envKeys.join('、') : '';
            const preText = (sample.prerequisites || []).length ? '前置：' + sample.prerequisites.join('、') + '。' : '';
            const desc = String(sample.description || '') + ' ' + preText +
                '安装后公开工具名：' + sample.publicToolName + envText + '。';
            const card = document.createElement('div');
            card.className = 'set-card';
            const control = document.createElement('div');
            if (sample.installed) {
                const done = document.createElement('span');
                done.className = 'set-desc';
                done.textContent = '已安装';
                control.appendChild(done);
            } else {
                const installBtn = button('安装', 'dlg-btn primary', () => {
                    if (sampleInstalling) return;
                    confirmAction(
                        '将释放内置脚本并在本机注册 MCP 服务器「' + sample.serverName + '」：\n' +
                        sample.commandPreview + '\n该命令会在本机执行，安装后 AI 可按工具「' + sample.toolName + '」调用它。确认安装？',
                        () => { void installSample(sample); },
                        '确认安装',
                        '安装内置 MCP 示例',
                    );
                });
                installBtn.disabled = !!sampleInstalling;
                control.appendChild(installBtn);
            }
            const row = fieldRow(sample.name, desc, control);
            card.appendChild(row);
            els.samplesList.appendChild(card);
        }
    }

    async function installSample(sample: any) {
        if (typeof backend.MCPInstallSample !== 'function') {
            flash('当前后端版本不支持安装内置示例', true);
            return;
        }
        sampleInstalling = sample.id;
        paintSamples();
        try {
            const result = await backend.MCPInstallSample(sample.id);
            flash('已安装内置 MCP 示例「' + (result.name || sample.name) + '」');
            await loadSamples();
            const panel = getAiPanel();
            if (panel && typeof panel.refreshMcpConfig === 'function') {
                // 忽略原因：刷新 MCP 配置是安装成功后的尽力而为同步，失败不影响安装结果（已 flash 提示成功）
                Promise.resolve(panel.refreshMcpConfig()).catch(() => {});
            }
        } catch (e) {
            flash('安装示例失败：' + ((e as Error)?.message || e), true);
        } finally {
            sampleInstalling = '';
            paintSamples();
        }
    }

    function bindSamples() {
        if (!els.samples) return;
        els.samples.addEventListener('click', () => {
            samplesOpen = !samplesOpen;
            paintSamples();
        });
    }

    // ===== 桌面控制（Computer Use）卡片 =====
    // 形态（用户二次裁决，取代「开关 + 安装按钮」两件套）：
    //   ① 开关即安装——打开开关就装依赖，首次在开关下面显示进度条 + 上游日志；
    //   ② 装好后在开关下面列出上游**全部工具**（Go 侧 internal/desktopmcp.AllTools），
    //      默认全选，用户可逐项取消。
    // mcp.json 的 enabledTools 是唯一的工具可见性闸（空数组 = 一个都不给，server 也不启动）；
    // 会话授权与控制模式是另外两道闸，不在这张卡片上。

    let desktopPlan: any = null;   // MCPDesktopPlan() 快照（wheel 路径、上游工具清单、notes）
    let desktopInstall = {running: false, percent: 0, stage: '', detail: '', line: '', error: '', done: false};
    // 进度条句柄：安装中的进度事件只就地更新这一小块（重建节点会打断 width 过渡、让同值跳过失效）。
    // 与 desktopInstall 一起声明在 paintDesktop 的首次调用点之前，避免声明晚于使用的时序陷阱。
    // desktopDescEl 是卡片说明行：它由 detail 派生，就地更新时必须一起改，否则上下两行会显示不同阶段。
    let desktopProgressUi: {bar: ReturnType<typeof createProgressBar>; text: HTMLElement} | null = null;
    let desktopDescEl: HTMLElement | null = null;
    let installStarting = false; // 安装作业启动中（await 链期间也要挡住重复点击）

    function desktopRow() {
        return (desktopMcpConfig && desktopMcpConfig.mcpServers && desktopMcpConfig.mcpServers[DESKTOP_MCP_SERVER]) || null;
    }

    // 桌面工具计数：MCP 快照里 windows server 已注册的工具数（0 = 未就绪 / 未启动 / 未勾选）
    function desktopToolCount() {
        return getMcpToolDefs().filter(isDesktopToolDef).length;
    }

    // 工具清单优先用后端 plan（真相在上游 wheel），拿不到时退到前端常量（浏览器 mock）
    function desktopToolList() {
        if (desktopPlan && Array.isArray(desktopPlan.tools) && desktopPlan.tools.length) return desktopPlan.tools;
        return DESKTOP_ALL_TOOLS.map((name: any) => ({name}));
    }

    function refreshPanelSnapshot() {
        const panel = getAiPanel();
        if (panel && typeof panel.refreshMcpConfig === 'function') {
            // 忽略原因：刷新 MCP 快照是尽力而为，失败不影响本页其余设置项的展示与保存。
            Promise.resolve(panel.refreshMcpConfig()).catch(() => {}); // 尽力而为：拉新快照
        }
    }

    async function loadDesktopPlan() {
        if (typeof backend.MCPDesktopPlan !== 'function') {
            desktopPlan = null;
            return;
        }
        try {
            const plan = await backend.MCPDesktopPlan();
            desktopPlan = (plan && typeof plan === 'object') ? plan : null;
        } catch (e) {
            desktopPlan = null; // plan 只用于预览与清单：拿不到就降级，不阻塞卡片
        }
    }

    // 页面重建时把正在跑的安装进度接回来（事件只在推送时刻有效）
    async function loadDesktopInstallStatus() {
        if (typeof backend.MCPDesktopInstallStatus !== 'function') return;
        try {
            const st = await backend.MCPDesktopInstallStatus();
            if (!st || typeof st !== 'object') return;
            desktopInstall.running = !!st.running;
            if (st.error) desktopInstall.error = String(st.error);
            if (st.done) {
                desktopInstall.done = true;
                desktopInstall.percent = 100;
                desktopInstall.detail = '安装完成';
            } else if (st.progress && typeof st.progress === 'object') {
                desktopInstall.percent = Number(st.progress.percent) || 0;
                desktopInstall.stage = String(st.progress.stage || '');
                desktopInstall.detail = String(st.progress.detail || '');
            }
        } catch (e) {
            // 状态查询是尽力而为：拿不到就当没有作业，卡片照常显示
        }
    }

    async function loadDesktop() {
        if (typeof backend.MCPGetConfig !== 'function') return;
        try {
            desktopMcpConfig = await backend.MCPGetConfig();
            if (!desktopMcpConfig || typeof desktopMcpConfig !== 'object') desktopMcpConfig = {mcpServers: {}};
            if (!desktopMcpConfig.mcpServers) desktopMcpConfig.mcpServers = {};
        } catch (e) {
            desktopMcpConfig = null; // 读取失败不阻塞整页：卡片显示为不可用
        }
        await loadDesktopPlan();
        await loadDesktopInstallStatus();
    }

    function copyText(text: any) {
        // 先 Go 绑定再 Web API（core/clipboard.js）；两者都失败才提示
        copyTextToClipboard(String(text), {goCopy: typeof backend.CopyText === 'function' ? (async (value: string) => { await backend.CopyText!(value); }) : undefined})
            .then((ok: any) => flash(ok ? '已复制到剪贴板' : '复制失败：剪贴板不可用', !ok));
    }

    // 写 mcp.json 前**重读一次**：桌面卡片与 ai-mcp-settings 管理同一份
    // 文件的不同 server 行，各自持有快照。用户在本页停留期间若从 MCP 列表增/删了别的 server，
    // 用陈旧快照整文件覆盖会丢掉那些改动。这里以最新磁盘内容为准，只替换 windows 行。
    // 读失败时退回内存快照（不阻塞用户操作），至少不比改动前更差。
    async function freshConfig() {
        if (typeof backend.MCPGetConfig === 'function') {
            try {
                const latest = await backend.MCPGetConfig();
                if (latest && typeof latest === 'object' && latest.mcpServers) {
                    desktopMcpConfig = latest;
                    return latest;
                }
            } catch (e) {
                // 尽力而为：读失败继续用内存快照
            }
        }
        return desktopMcpConfig;
    }

    // 把 windows 行写回最新配置：freshConfig + 只替换该 server 行。
    async function writeDesktopRow(row: any) {
        const base = await freshConfig();
        if (!base) return null;
        const next = Object.assign({}, base, {version: 1});
        next.mcpServers = Object.assign({}, base.mcpServers);
        next.mcpServers[DESKTOP_MCP_SERVER] = row;
        await backend.MCPWriteConfig(next);
        desktopMcpConfig = next;
        return next;
    }

    // 安装进度事件：Go 侧 desktopmcp.Install 逐阶段推送（release → uv → warm → done/error）
    let desktopEventBound = false;
    function bindDesktopInstallEvent() {
        if (desktopEventBound) return;
        desktopEventBound = true;
        onAppEvent('mcp-desktop-install', (payload: any) => {
            if (!payload || typeof payload !== 'object') return;
            const phase = String(payload.phase || 'running');
            if (payload.stage) desktopInstall.stage = String(payload.stage);
            if (typeof payload.detail === 'string') desktopInstall.detail = payload.detail;
            if (typeof payload.line === 'string') desktopInstall.line = payload.line;
            if (typeof payload.percent === 'number') desktopInstall.percent = payload.percent;
            if (phase === 'error') {
                desktopInstall.running = false;
                desktopInstall.error = String(payload.error || '安装失败');
            } else if (phase === 'done') {
                desktopInstall.running = false;
                desktopInstall.done = true;
                desktopInstall.error = '';
                desktopInstall.percent = 100;
                desktopInstall.detail = '安装完成';
                // 装完刷新两处：plan（wheel 就绪）与 MCP 快照（工具出现）
                void loadDesktopPlan().then(() => {
                    refreshPanelSnapshot();
                    paintDesktop();
                });
            } else {
                desktopInstall.running = true;
                desktopInstall.error = '';
            }
            // 安装中：进度块已在屏上时就地更新，别整块重绘（重绘会打断 width 过渡、让同值跳过失效）
            if (phase !== 'done' && phase !== 'error' && desktopProgressUi && desktopProgressUi.bar.element.isConnected) {
                desktopProgressUi.bar.setPercent(Math.max(2, Math.min(100, desktopInstall.percent || 0)));
                desktopProgressUi.text.textContent = desktopProgressText();
                // 卡片说明行由 detail 派生（见 paintDesktop 的 desc），不跟着改会与下方进度文案显示不同阶段
                if (desktopDescEl) desktopDescEl.textContent = desktopInstall.detail || '正在安装依赖…';
                return;
            }
            paintDesktop();
        });
    }

    // 开关「启用」：已安装时只切 enabled；未安装时先写入配置行再启动异步安装。
    async function setDesktopEnabled(on: any) {
        if (typeof backend.MCPWriteConfig !== 'function' || !desktopMcpConfig) {
            flash('当前后端版本不支持写入 MCP 配置', true);
            return;
        }
        desktopBusy = 'toggle';
        try {
            const base = await freshConfig();
            if (!base) {
                flash('读取 MCP 配置失败', true);
                return;
            }
            await writeDesktopRow(Object.assign({}, desktopRow(), {enabled: !!on}));
            refreshPanelSnapshot();
            flash(on ? '桌面控制已启用' : '桌面控制已停用（各会话的授权保留，重新启用后恢复）');
        } catch (e) {
            flash('保存失败：' + ((e as Error)?.message || e), true);
        } finally {
            desktopBusy = '';
            paintDesktop();
        }
    }

    // 安装：写配置行（含内置 wheel 路径与全量工具勾选）→ 起后端异步作业 → 进度走事件。
    // 已存在时是「更新配置」而不是重装：只覆盖我们管理的字段，保留用户别的自定义项、
    // 已取消的工具勾选（enabledTools 只在「空」时才补成全量）与自己写的 notes
    // （notes 仍是内置默认文案时才换成当前默认）。合并规则在 mergeDesktopConfigRow。
    async function startDesktopInstall() {
        if (desktopInstall.running || installStarting) {
            flash('安装正在进行中，请稍候');
            return;
        }
        if (typeof backend.MCPDesktopInstallStart !== 'function') {
            flash('当前后端版本不支持异步安装（需要重新构建应用）', true);
            return;
        }
        // 竞态守卫：第一次 await 之前就置位（M1）——双击时第二次调用在此处就被挡住，
        // 不会重复写配置 / 重复 flash。失败或成功启动后再释放。
        installStarting = true;
        desktopBusy = 'install';
        paintDesktop();
        try {
            const base = await freshConfig();
            if (!base) {
                flash('读取 MCP 配置失败', true);
                return;
            }
            await loadDesktopPlan(); // 拿 wheel 绝对路径、上游工具清单与内置约定历史
            await writeDesktopRow(mergeDesktopConfigRow(desktopRow(), desktopPlan));

            desktopInstall = {running: true, percent: 1, stage: 'release', detail: '准备安装', line: '', error: '', done: false};
            installStarting = false; // 后端作业已接手，后续防重交给 desktopInstall.running
            const res = await backend.MCPDesktopInstallStart();
            if (res && res.busy) {
                flash('已有一个安装作业在跑，进度见下方');
            } else {
                flash('开始安装：内置组件已就绪，首次会下载 Python 3.14 与依赖（约 100–190 MB）');
            }
            refreshPanelSnapshot();
        } catch (e) {
            installStarting = false;
            desktopInstall.running = false;
            flash('安装失败：' + ((e as Error)?.message || e), true);
        } finally {
            desktopBusy = '';
            paintDesktop();
        }
    }

    // 单个工具开关：直接改 mcp.json 的 enabledTools（唯一的可见性闸）。
    // 不允许清空——空数组语义是「一个都不给」，server 连进程都不会起。
    async function setDesktopToolEnabled(name: any, on: any) {
        try {
            const base = await freshConfig();
            if (!base) return;
            const row = base.mcpServers[DESKTOP_MCP_SERVER];
            const current = Array.isArray(row && row.enabledTools) ? row.enabledTools.slice() : [];
            const next = on
                ? (current.includes(name) ? current : current.concat([name]))
                : current.filter((tool: any) => tool !== name);
            if (!next.length) {
                flash('至少要保留一个工具：勾选为空时这个服务器不会启动', true);
                paintDesktop();
                return;
            }
            await writeDesktopRow(Object.assign({}, row, {enabledTools: next}));
            refreshPanelSnapshot();
        } catch (e) {
            flash('保存失败：' + ((e as Error)?.message || e), true);
        }
        paintDesktop();
    }

    // 进度区：stage/detail 文本 + 细进度条（百分比是阶段估算，不是字节进度）
    // 条体只建一次挂进 wrap，句柄见上方 desktopProgressUi；进度事件不再整块重绘，
    // 只有 done / error 换阶段时才回到 paintDesktop 全量刷新。

    function desktopProgressText(): string {
        if (desktopInstall.error) return '安装失败：' + desktopInstall.error;
        const pct = desktopInstall.percent ? desktopInstall.percent + '% · ' : '';
        const detail = desktopInstall.detail || '安装中…';
        return pct + detail + (desktopInstall.line ? '（' + desktopInstall.line + '）' : '');
    }

    function desktopProgressNode() {
        const wrap = document.createElement('div');
        wrap.className = 'extcap-desktop-progress';
        // 阶段估算拿不到字节进度，最低也留 2% 让用户看见「开始了」
        const bar = createProgressBar({className: 'extcap-desktop-progress-bar',
            percent: Math.max(2, Math.min(100, desktopInstall.percent || 0))});
        const text = document.createElement('div');
        text.className = 'extcap-desktop-progress-text' + (desktopInstall.error ? ' is-error' : '');
        text.textContent = desktopProgressText();
        wrap.append(bar.element, text);
        desktopProgressUi = {bar, text};
        return wrap;
    }

    // 工具开关列表：上游全部工具，一工具一行（名字 + 风险标注 + 说明 + 开关）
    function desktopToolsNode(row: any) {
        const list = document.createElement('div');
        list.className = 'extcap-desktop-tools';
        const enabledTools = Array.isArray(row.enabledTools) ? row.enabledTools : [];
        for (const tool of desktopToolList()) {
            const name = String((tool && tool.name) || (typeof tool === 'string' ? tool : '') || '');
            if (!name) continue;
            const line = document.createElement('div');
            line.className = 'extcap-desktop-tool';
            const label = document.createElement('div');
            label.className = 'extcap-desktop-tool-name';
            const strong = document.createElement('span');
            strong.textContent = name;
            label.appendChild(strong);
            if (DESKTOP_HIGH_RISK_TOOLS.includes(name)) {
                const risk = document.createElement('span');
                risk.className = 'extcap-desktop-tool-risk';
                risk.textContent = '可改系统';
                label.appendChild(risk);
            }
            if (tool && tool.note) {
                const note = document.createElement('span');
                note.className = 'extcap-desktop-tool-note';
                note.textContent = tool.note;
                label.appendChild(note);
            }
            const sw = createSwitch({
                checked: enabledTools.includes(name),
                onChange: (event: any) => void setDesktopToolEnabled(name, event.target.checked),
            });
            line.append(label, sw.element);
            list.appendChild(line);
        }
        return list;
    }

    function paintDesktop() {
        if (!els.desktop) return;
        bindDesktopInstallEvent();
        els.desktop.textContent = '';
        const row = desktopRow();
        const installed = !!row;
        const enabled = installed && row.enabled !== false;
        const count = desktopToolCount();
        const installing = desktopInstall.running;
        const needsUpgrade = installed && desktopConfigNeedsUpgrade(row, desktopPlan);
        const plan = desktopPlan || {};
        const preview = desktopServerConfigRow(desktopPlan);
        const desc = installing
            ? (desktopInstall.detail || '正在安装依赖…')
            : (needsUpgrade
                ? '当前是本应用的旧版配置（缺 --no-control 或仍从 PyPI 拉取）。点「更新配置」升级，不需要重装'
                : (installed
                    ? (count
                        ? 'AI 可操作第三方原生窗口（读取界面 / 点击 / 输入 / 滚动 / 剪贴板）。真正动手前还要进入控制模式，面板顶部会显示提示'
                        : '已安装；server 启动后工具会出现在下面（首次启动会下载依赖）')
                    : '打开开关即安装：内置组件随应用分发，首次会下载 Python 3.14 与依赖（约 100–190 MB，需几分钟）'));
        const sw = createSwitch({
            checked: enabled || installing,
            disabled: desktopBusy === 'toggle',
            onChange: (event: any) => {
                const on = event.target.checked;
                if (on && !installed) {
                    void startDesktopInstall();
                    return;
                }
                void setDesktopEnabled(on);
            },
        });
        const actions: any[] = [];
        if (needsUpgrade) {
            actions.push(button(installing ? '更新中…' : '更新配置', 'dlg-btn', () => void startDesktopInstall()));
        }
        if (installed) {
            actions.push(button('复制启动命令', 'dlg-btn', () => copyText(preview.command + ' ' + preview.args.join(' '))));
        }
        if (installing && typeof backend.MCPDesktopInstallStart === 'function') {
            const busy = button('安装中…', 'dlg-btn', () => {});
            busy.disabled = true;
            actions.push(busy);
        }
        const enabledRow = fieldRow('启用桌面控制', desc, ...actions, sw.element);
        els.desktop.appendChild(enabledRow);
        desktopDescEl = enabledRow.querySelector('.set-desc');
        if (installing || desktopInstall.error) {
            els.desktop.appendChild(desktopProgressNode());
        }
        if (installed && !installing) {
            // 工具清单的光靠 plan：plan 没拿到（旧后端 / mock）时用前端常量降级
            if (!plan.tools) {
                const hint = document.createElement('div');
                hint.className = 'extcap-desktop-progress-text';
                hint.textContent = '工具清单待后端就绪后显示；当前按已知的 ' + DESKTOP_ALL_TOOLS.length + ' 个工具列出。';
                els.desktop.appendChild(hint);
            }
            els.desktop.appendChild(desktopToolsNode(row));
        }
    }

    // 页头：统一标题 + 保存状态徽标。页头节点在 mount 时 prepend 到 root，
    // 不进 #extcap-park（否则会被 unmount 一起搬回停靠区）。
    function ensureHead(root: any) {
        if (!root) return;
        if (headEl && headEl.parentElement === root) return;
        headBadge = statusBadge(saveState.text || '就绪', saveState.tone);
        headEl = pageHeader({
            title: '外部工具',
            desc: '配置 AI 的联网能力来源、服务提供商与本机 MCP 服务器。所有改动即时保存到本机。',
            actions: [headBadge],
        });
        headEl.classList.add('ap-extcap-head');
        root.insertBefore(headEl, root.firstChild);
    }

    let headEl: HTMLElement | null = null;

    // 页内滚动容器（应用页面标签页的 .apppage-scroll）：paint() 整段清空重建时内容高度
    // 会瞬间塌陷，浏览器把 scrollTop 钳到新上限（内容短一屏时直接钳成 0），重建完高度
    // 恢复也不会自动弹回——表现为「滑到中间、过一会莫名置顶」（MCP 状态事件触发重绘）。
    // 重绘前后保存/恢复一次；容器不在标签页里（停靠区）时返回 null 跳过。
    function pageScroller(): HTMLElement | null {
        const list = els.list as HTMLElement | null;
        if (!list) return null;
        return list.closest('.apppage-scroll') as HTMLElement | null;
    }

    function paint() {
        const scroller = pageScroller();
        const prevTop = scroller ? scroller.scrollTop : 0;
        if (els.list) els.list.textContent = '';
        if (els.provider) els.provider.textContent = '';
        if (errorText) {
            if (els.list) els.list.appendChild(stateBlock('error', errorText));
            if (scroller) scroller.scrollTop = prevTop;
            return;
        }
        paintCapabilities();
        paintBridge();
        paintProvider();
        paintDesktop();
        paintSamples();
        // 动态创建的行式下拉需要设置页增强器接管（与其它动态 pane 一致）
        if (typeof enhanceSetSelects === 'function') enhanceSetSelects();
        if (scroller) scroller.scrollTop = prevTop;
    }

    async function renderExternalToolsPane() {
        await Promise.all([load(), loadSamples(), loadDesktop()]);
        paint();
    }

    // ---- 应用页面标签页装载（bridge-app-page-view.js 经 main.js 的 appPageMounters 调用）----

    // 把停靠区 DOM 搬进标签页根容器；已在目标容器里时跳过（防重复装载）。
    function moveParkInto(root: any) {
        if (!els.list || els.list.parentElement === root) return;
        const park = document.getElementById('extcap-park');
        if (!park) return;
        root.classList.add('extcap-root'); // 沿用设置 pane 的纵向节奏（flex + gap）
        for (const child of Array.from(park.children)) root.appendChild(child);
    }

    // 挂到宿主容器：搬 DOM → 加载配置并渲染 → 返回卸载函数（把 DOM 搬回停靠区）。
    // 根容器内容全部来自停靠区（bridge 每次开标签新建 root），卸载时整体搬回即可。
    function mount(root: any) {
        if (!root) return null;
        moveParkInto(root);
        ensureHead(root);
        renderExternalToolsPane().catch((e: any) => console.error('外部工具页面渲染失败', e));
        // MCP 服务器组（总开关 + 服务器列表）的渲染归 ai-panel 的 ai-mcp-settings。
        // 该组已迁出设置弹层，refreshSettings 不再覆盖本页：不在这里补一次按配置渲染，
        // 开关就停在 index.html 的静态未勾、列表空（用户侧表现＝看不到工具、开关刷新又弹回）。
        const panel = ensureAiPanel();
        if (panel && typeof panel.renderMcpSettings === 'function') {
            try {
                panel.renderMcpSettings();
            } catch (e) {
                console.error('MCP 服务器组渲染失败', e);
            }
        }
        return () => {
            // 页头是 mount 时新建的、不属于停靠区：单独移除，避免残留到下次挂载。
            if (headEl) {
                if (headEl.parentNode) headEl.parentNode.removeChild(headEl);
                headEl = null;
                headBadge = null;
            }
            const park = document.getElementById('extcap-park');
            if (!park || !els.list) return;
            for (const child of Array.from((root as HTMLElement).children)) park.appendChild(child);
        };
    }

    bindSamples();

    return {mount, renderExternalToolsPane};
}
