// settings-pane-external-tools.ts：「外部工具」应用页面（原 设置 → AI → 外部工具，已迁为
// 内容区标签页，见 core/app-pages.js）。v3 模型：单一「工具来源」表（MCP 端点，本地/远程）
// + 8 个能力槽，每槽 = 有序后端列表（内置实现或某来源的某工具）+ autoFallback。
// 桥配置编辑器与预设一键添加都在本页；工具来源（stdio）的列表与编辑器归 ai-mcp-settings.ts
//（DOM 常驻 #extcap-park 停靠区）。
// 配置读写走 v3（ToolsConfigGetV2 / ToolsConfigPatchV2 增量补丁 / AddPreset / SaveBridge /
// Set/ClearSourceEnvSecret；明文密钥只经 dpapi 加密）。
import {
    createBadge, createInput, createNumber, createSegmentedControl, createSelect, createSwitch,
    createTextarea, openModal, renderEmptyState, type SegmentedControl,
} from '../../core/ui/public.ts';
import {createDragReorder} from '../../core/ui/drag-reorder.ts';
import {iconButton, pageHeader, statusBadge, statusBadgeClass, stateBlock} from '../../core/ui-kit.ts';
import {iconSvg} from '../../core/icons.ts';
import {
    EXTERNAL_BUILTIN_IMPLS,
    EXTERNAL_CAPABILITIES,
    EXTERNAL_TIMEOUT_MAX_MS,
    EXTERNAL_TIMEOUT_MIN_MS,
    EXTERNAL_WRITE_CAPABILITIES,
    PRESET_CATALOG_URL_DEFAULT,
    buildExternalToolsPatch,
    defaultExternalToolsConfig,
    externalSlotTimeoutMs,
    normalizeExternalToolsConfig,
} from '../../ai/tools/ai-external-tools.ts';

// 桌面控制（Computer Use）：来源名与执行器状态文案。
import {DESKTOP_MCP_SERVER, desktopWorkerBadge, desktopWorkerStatus} from '../../ai/tools/ai-desktop-control.ts';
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
// 预设目录的远端地址复用于 ai-external-tools.ts（设置页与 app_control 动作同一份默认值）。

// 与插件中心的深链一致：首次打开由 mount 消费；已打开时直接定位。
// 能力卡片随配置异步绘制，不依赖下一帧就能找到按钮。
let pendingVoiceSection: 'caps' | 'mcp' | null = null;
let pendingCapFocus: string | null = null;
let locateVoiceSection: (() => void) | null = null;
export function requestExternalVoiceConfig(section: 'caps' | 'mcp') {
    pendingVoiceSection = section;
    locateVoiceSection?.();
}
export function requestExternalGenConfig() {
    pendingVoiceSection = 'caps';
    pendingCapFocus = 'image';
    locateVoiceSection?.();
}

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
        stats: document.getElementById('extcap-stats'),
        bridges: document.getElementById('extcap-bridges'),
        desktop: document.getElementById('extcap-desktop'),
        samples: document.getElementById('ai-opt-mcp-samples'),
        samplesList: document.getElementById('ai-opt-mcp-samples-list'),
        tabs: document.getElementById('extcap-tabs'),
        sections: Array.from(document.querySelectorAll<HTMLElement>('[data-extcap-sec]')),
    };
    let config: any = defaultExternalToolsConfig();
    let loading = false;
    let errorText = '';
    let samples: any[] = [];
    let samplesError = '';
    let samplesOpen = false;
    let sampleInstalling = '';
    let desktopMcpConfig: any = null;  // MCPConfig（懒加载，仅桌面卡片用）
    let desktopBusy = '';         // 'toggle' | 'tool' | 'restart' | 'overlay' 进行中标记
    let saveState = {text: '', tone: 'neutral'}; // 保存反馈（页头徽标）
    let saveStamp = 0;            // 最近一次成功保存时间（页头「已保存」副文案）
    let saveSeq = 0;              // 保存竞态序号：只让最后一次结果更新徽标
    let headBadge: any = null;         // 页头保存状态徽标节点

    // ---- 分段（能力来源 / HTTP 工具桥 / MCP 服务器 / 桌面控制）----
    // 选中段跨 mount 保留（同一会话里切过段，重开标签还在原段）；切换只翻 hidden，不重绘内容。
    let activeSec = 'caps';
    let tabsControl: SegmentedControl | null = null;
    function applySec() {
        tabsControl?.setValue(activeSec);
        if (els.stats) els.stats.hidden = activeSec !== 'caps';
        for (const sec of els.sections) sec.hidden = sec.dataset.extcapSec !== activeSec;
    }
    function revealVoiceConfig() {
        if (!pendingVoiceSection || !pageScroller()) return;
        activeSec = pendingVoiceSection;
        applySec();
        const target = activeSec === 'mcp' ? document.getElementById('ai-opt-mcp-add')
            : pendingCapFocus
                ? els.list?.querySelector(`[data-cap="${pendingCapFocus}"]`)?.closest<HTMLElement>('.ap-cap-card, .extcap-tile')
                    || els.list?.querySelector('[data-cap="video"]')?.closest<HTMLElement>('.ap-cap-card, .extcap-tile')
                : els.list?.querySelector('[data-cap="asr"]')?.closest<HTMLElement>('.ap-cap-card, .extcap-tile');
        if (!target && !errorText) return;
        pendingVoiceSection = null;
        pendingCapFocus = null;
        if (!target) return;
        requestAnimationFrame(() => {
            if (!target.isConnected || !target.getClientRects().length) return;
            target.scrollIntoView({block: 'center'});
            target.classList.add('settings-hit');
            setTimeout(() => target.classList.remove('settings-hit'), 1600);
        });
    }
    function bindTabs() {
        tabsControl?.destroy();
        tabsControl = null;
        const parked = document.getElementById('extcap-tabs') || els.tabs;
        const tabHost = parked || els.tabs;
        if (!tabHost) return;
        tabHost.replaceChildren();
        tabsControl = createSegmentedControl([
            {value: 'caps', label: '能力与服务', dataset: {extcapTab: 'caps'}},
            {value: 'bridges', label: '自有接口', dataset: {extcapTab: 'bridges'}},
            {value: 'mcp', label: '扩展服务', dataset: {extcapTab: 'mcp'}},
            {value: 'desktop', label: '桌面操作', dataset: {extcapTab: 'desktop'}},
        ], {
            value: activeSec,
            ariaLabel: '外部工具分区',
            onChange: (value) => {
                pendingVoiceSection = null;
                pendingCapFocus = null;
                activeSec = value;
                applySec();
            },
        });
        tabHost.appendChild(tabsControl.element);
        if (els.stats) tabHost.appendChild(els.stats);
        applySec();
    }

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
            presets = Array.isArray(raw && raw.presets) ? raw.presets : [];
            presetCatalog = raw && raw.presetCatalog && typeof raw.presetCatalog === 'object' ? raw.presetCatalog : null;
            bridges = raw && raw.bridges && typeof raw.bridges === 'object' ? raw.bridges : {};
            // 旧版本配置会在 Go 侧留档改名并给 diags；这里不阻断渲染（按默认配置显示）。
            if (raw && Array.isArray(raw.diags) && raw.diags.length) {
                flash(String(raw.diags[0]), true);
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

    // ---- 能力矩阵（v3）：每槽 = 有序后端列表 + autoFallback ----

    // 某个槽的归一化后端列表（活引用，来自当前 config）。
    function backendsOf(capKey: string) {
        const slot = config.capabilities && config.capabilities[capKey];
        return slot && Array.isArray(slot.backends) ? slot.backends : [];
    }

    // 后端下拉选项：本槽允许的内置实现 + 各来源已勾选的工具。
    function backendOptions(capKey: string) {
        const out: any[] = [];
        for (const builtin of EXTERNAL_BUILTIN_IMPLS[capKey] || []) {
            out.push({value: 'builtin:' + builtin, label: '内置：' + builtin, builtin});
        }
        const sources = (config.sources || {}) as Record<string, any>;
        for (const [name, src] of Object.entries(sources)) {
            if (!src || src.enabled === false) continue;
            for (const tool of (src.enabledTools || [])) {
                out.push({value: 'mcp:' + name + '::' + tool, label: name + ' · ' + tool, source: name, tool});
            }
        }
        return out;
    }

    function backendValue(backend: any) {
        return backend && backend.builtin
            ? 'builtin:' + backend.builtin
            : 'mcp:' + (backend && backend.source || '') + '::' + (backend && backend.tool || '');
    }

    function backendFromValue(value: string, capKey: string, name: string) {
        if (value.startsWith('builtin:')) {
            return {name, builtin: value.slice('builtin:'.length)};
        }
        const rest = value.slice('mcp:'.length);
        const sep = rest.indexOf('::');
        if (sep < 0) return null;
        return {name, source: rest.slice(0, sep), tool: rest.slice(sep + 2)};
    }

    function slotModeText(slot: any) {
        const count = Array.isArray(slot.backends) ? slot.backends.length : 0;
        if (!count) return '关闭';
        if (count >= 2) return slot.autoFallback ? '自动切换' : count + ' 个服务';
        return '1 个服务';
    }

    let dragHandles: any[] = [];
    function disposeDragHandles() {
        for (const handle of dragHandles) {
            try { handle.destroy(); } catch (e) { /* 忽略：重绘时旧容器已移除 */ }
        }
        dragHandles = [];
    }

    function updateSlot(capKey: string, mutate: (slot: any) => any) {
        return save((cfg: any) => {
            const current = cfg.capabilities && cfg.capabilities[capKey] || {autoFallback: false, backends: []};
            const next = mutate({autoFallback: !!current.autoFallback, backends: (current.backends || []).slice()});
            return {capabilities: Object.assign({}, cfg.capabilities, {[capKey]: next})};
        });
    }

    // 高级区字段：小标签 + 控件（整宽），标签同时承担原 placeholder 里的语义说明。
    function advField(label: string, control: HTMLElement) {
        const field = document.createElement('div');
        field.className = 'extcap-adv-field';
        const caption = document.createElement('span');
        caption.className = 'extcap-adv-label';
        caption.textContent = label;
        field.append(caption, control);
        return field;
    }

    // 后端行：拖拽手柄 + 后端下拉 + 后端名 + 高级/删除图标钮；高级区展开在该行下方、铺满整宽。
    function backendRow(capKey: string, backend: any, index: number, listEl: HTMLElement) {
        const wrap = document.createElement('div');
        wrap.className = 'extcap-backend';
        wrap.dataset.dragId = String(index);

        const row = document.createElement('div');
        row.className = 'extcap-backend-row';
        const handle = document.createElement('button');
        handle.type = 'button';
        handle.className = 'extcap-backend-handle';
        handle.dataset.tip = '拖拽排序';
        handle.setAttribute('aria-label', '拖拽排序');
        handle.innerHTML = iconSvg('grip', 14);

        const options = backendOptions(capKey);
        const current = backendValue(backend);
        if (!options.some((option: any) => option.value === current)) {
            options.unshift({value: current, label: '（不可用）' + (backend.builtin || (backend.source + ' · ' + backend.tool))});
        }
        const select = createSelect({
            className: 'extcap-backend-picker',
            // 服务候选 = 内置实现 + 各来源已勾选工具，条数会随来源增多，固定开搜索框。
            searchable: true,
            searchPlaceholder: '搜索服务或来源',
            options: options.map((option: any) => ({...option, selected: option.value === current})),
            onChange: (event: any) => {
                void updateSlot(capKey, (slot: any) => {
                    const next = backendFromValue(event.target.value, capKey, backend.name);
                    if (next) slot.backends = slot.backends.map((item: any) => item.name === backend.name ? {...next} : item);
                    return slot;
                });
            },
        });
        // 后端名是模型 model 参数的唯一点名依据，放在行内常显；别名/附加字段在高级区编辑。
        // 自动生成的 backend-N 显示成「服务 N」，机器名只在高级区可见可改。
        const nameChip = document.createElement('span');
        nameChip.className = 'extcap-backend-name';
        const rawName = String(backend.name || '');
        nameChip.textContent = /^backend-\d+$/.test(rawName) ? '服务 ' + rawName.slice('backend'.length + 1) : rawName;
        nameChip.dataset.tip = '服务名：模型可用 model 参数点名这个服务';
        const advancedBtn = iconButton({
            icon: 'gear',
            tip: '高级：服务名 / 入参重命名 / 附加字段',
            onClick: () => openBackendAdvancedModal(capKey, backend),
        });
        const removeBtn = iconButton({
            icon: 'trash',
            tip: '删除这个后端',
            danger: true,
            onClick: () => {
                void updateSlot(capKey, (slot: any) => {
                    slot.backends = slot.backends.filter((item: any) => item.name !== backend.name);
                    return slot;
                });
            },
        });
        row.append(handle, select.element, nameChip, advancedBtn, removeBtn);
        wrap.appendChild(row);
        listEl.appendChild(wrap);
    }

    function tierText(cap: any) {
        return EXTERNAL_WRITE_CAPABILITIES.includes(cap.key) ? '需要写权限，计划模式下不可用' : '只读与计划模式都可用';
    }

    // ---- v3.1 视觉：能力图标 / 分区标题 / 概览条（设计稿 .cadt/tmp/extcap-redesign-v1.html）----

    // 能力图标走注册表（core/icons.ts）：本文件不再保留内联 SVG 表（icon-guard 硬规范）。
    // key 同 EXTERNAL_CAPABILITIES；fetch 与 download 同造型（向下箭头 + 底线），直接复用。
    const CAP_ICON_NAMES: Record<string, string> = {
        search: 'search',
        fetch: 'download',
        ocr: 'scan-text',
        asr: 'mic',
        translate: 'translate',
        tts: 'speak',
        image: 'image',
        video: 'video',
    };

    function capIconNode(capKey: string) {
        const wrap = document.createElement('span');
        wrap.className = 'extcap-cap-ico';
        wrap.dataset.cap = capKey;
        wrap.innerHTML = iconSvg(CAP_ICON_NAMES[capKey] || 'circle', 20);
        return wrap;
    }

    function isWriteCap(capKey: string) {
        return EXTERNAL_WRITE_CAPABILITIES.includes(capKey);
    }

    // 卡头摘要：列出提供服务者（内置实现名 / 来源 · 工具），搜索能力附带结果条数。
    function capSummary(capKey: string, backends: any[]) {
        const parts: string[] = [];
        for (const b of backends.slice(0, 3)) {
            parts.push(b && b.builtin ? String(b.builtin) : (b && b.source ? b.source + ' · ' + b.tool : ''));
        }
        if (backends.length > 3) parts.push('等 ' + backends.length + ' 个');
        let text = parts.filter(Boolean).join('，');
        if (capKey === 'search') text += (text ? ' · ' : '') + '每次 ' + (config.searchCount || 10) + ' 条结果';
        return text;
    }

    // 分区标题行（进 #extcap-list 网格，需通栏）。
    function sectionHead(title: string, count: number, hint: string, tipText?: string) {
        const head = document.createElement('div');
        head.className = 'extcap-sec-head extcap-span';
        const label = document.createElement('div');
        label.className = 'extcap-sec-title';
        label.textContent = title;
        label.appendChild(statusBadge(String(count), 'neutral'));
        if (tipText) label.appendChild(infoTip(title, tipText));
        const hintEl = document.createElement('span');
        hintEl.className = 'extcap-sec-hint';
        hintEl.textContent = hint;
        head.append(label, hintEl);
        return head;
    }

    function visiblePresets() {
        return presets.filter((p: any) => !p || p.hidden !== true);
    }

    // 概览条（V2 紧凑条）：环形进度当主角，三项指标弱化为小字，右侧一句「N 项未启用」。
    // enabled=false 的来源不计入「服务来源」。
    function paintStats() {
        if (!els.stats) return;
        els.stats.textContent = '';
        let on = 0;
        let backendCount = 0;
        for (const cap of EXTERNAL_CAPABILITIES) {
            const n = backendsOf(cap.key).length;
            if (n) on++;
            backendCount += n;
        }
        const total = EXTERNAL_CAPABILITIES.length;
        const sources = Object.values(config.sources || {}).filter((s: any) => s && s.enabled !== false).length;

        // 环形进度：r=10.5，dasharray = 周长，dashoffset 由已启用比例决定。
        // 动态图表产物（dasharray/dashoffset 随比例变），走 DOM API 构造而非静态图标 iconSvg()
        //（icon-guard 规则①：业务代码禁止内联 <svg> 字面量）。
        const circumference = 2 * Math.PI * 10.5;
        const ring = document.createElement('span');
        ring.className = 'extcap-ring';
        const svgNS = 'http://www.w3.org/2000/svg';
        const ringSvg = document.createElementNS(svgNS, 'svg');
        ringSvg.setAttribute('viewBox', '0 0 26 26');
        ringSvg.setAttribute('width', '26');
        ringSvg.setAttribute('height', '26');
        ringSvg.setAttribute('aria-hidden', 'true');
        const bg = document.createElementNS(svgNS, 'circle');
        bg.setAttribute('class', 'extcap-ring-bg');
        bg.setAttribute('cx', '13');
        bg.setAttribute('cy', '13');
        bg.setAttribute('r', '10.5');
        const fg = document.createElementNS(svgNS, 'circle');
        fg.setAttribute('class', 'extcap-ring-fg');
        fg.setAttribute('cx', '13');
        fg.setAttribute('cy', '13');
        fg.setAttribute('r', '10.5');
        fg.setAttribute('stroke-dasharray', circumference.toFixed(2));
        fg.setAttribute('stroke-dashoffset', (circumference * (1 - (total ? on / total : 0))).toFixed(2));
        ringSvg.append(bg, fg);
        ring.appendChild(ringSvg);

        const lead = document.createElement('span');
        lead.className = 'extcap-stat-lead';
        const leadNum = document.createElement('b');
        leadNum.textContent = String(on);
        const leadRest = document.createElement('span');
        leadRest.textContent = ' / ' + total + ' 项能力';
        lead.append(leadNum, leadRest);

        els.stats.append(ring, lead);
        const cells: Array<[string, string]> = [
            [String(backendCount), '服务'],
            [String(sources), '来源'],
            [String(visiblePresets().length), '模板'],
        ];
        for (const [num, label] of cells) {
            const cell = document.createElement('span');
            cell.className = 'extcap-stat';
            const n = document.createElement('b');
            n.textContent = num;
            const k = document.createElement('span');
            k.textContent = label;
            cell.append(n, k);
            els.stats.appendChild(cell);
        }
    }

    // 给槽追加一个后端：取第一个可选来源，名字自动避让已有后端名。
    function addBackend(capKey: string) {
        const options = backendOptions(capKey);
        if (!options.length) {
            flash('先在「扩展服务」添加来源并勾选工具，或用下方「一键接入常用平台」', true);
            return;
        }
        void updateSlot(capKey, (next: any) => {
            const used = new Set(next.backends.map((item: any) => item.name));
            let name = 'backend-' + (next.backends.length + 1);
            for (let i = 2; used.has(name); i++) name = 'backend-' + (next.backends.length + i);
            const picked = backendFromValue(options[0].value, capKey, name);
            if (picked) next.backends = next.backends.concat([picked]);
            return next;
        });
    }

    // 能力设置模态：自动切换 / 超时时长 /（仅搜索）每次结果。
    // 全部收进弹层后，卡面只剩「＋」与「⚙」两个动作，卡片高度不再随展开跳动。
    // 超时是硬取消：Go 侧 ctx 到期即断连接（见 internal/webtools 的 webRequest / providerBudget）。
    function openCapabilitySettingsModal(cap: any, slot: any, backends: any[]) {
        const body = document.createElement('div');
        body.className = 'extcap-cfg-body';

        const fallbackRow = cfgRow('自动切换', backends.length < 2
            ? '配置第二个服务后才能自动切换'
            : (slot.autoFallback ? '失败会沿列表切到下一个服务（可能重复计费）' : '失败直接报错，不切换'));
        fallbackRow.append(createSwitch({
            checked: slot.autoFallback === true,
            disabled: backends.length < 2,
            onChange: (event: any) => {
                void updateSlot(cap.key, (next: any) => ({...next, autoFallback: event.target.checked}));
            },
        }).element);
        body.appendChild(fallbackRow);

        const currentMs = externalSlotTimeoutMs(config, cap.key);
        const timeoutRow = cfgRow('超时时长', '到点即中断请求（硬取消）；服务商请求已发出时仍可能计费');
        const timeoutInput = createNumber({
            value: Math.round(currentMs / 1000),
            min: EXTERNAL_TIMEOUT_MIN_MS / 1000,
            max: EXTERNAL_TIMEOUT_MAX_MS / 1000,
            step: 5,
            unit: '秒',
        });
        timeoutInput.control.addEventListener('change', () => {
            const seconds = Math.max(EXTERNAL_TIMEOUT_MIN_MS / 1000,
                Math.min(EXTERNAL_TIMEOUT_MAX_MS / 1000, Math.round(Number(timeoutInput.control.value) || 0)));
            timeoutInput.control.value = String(seconds);
            void updateSlot(cap.key, (next: any) => ({...next, timeoutMs: seconds * 1000}));
        });
        timeoutRow.append(timeoutInput.element);
        body.appendChild(timeoutRow);

        if (cap.key === 'search') {
            const countRow = cfgRow('每次结果', '单次搜索返回的条数上限（1–50）');
            const countInput = createNumber({value: config.searchCount || 10, min: 1, max: 50});
            countInput.control.addEventListener('change', () => {
                const value = Math.max(1, Math.min(50, Math.round(Number(countInput.control.value) || 10)));
                void save({searchCount: value});
            });
            countRow.append(countInput.element);
            body.appendChild(countRow);
        }

        let modal: any = null;
        const done = button('完成', 'dlg-btn primary', () => modal && modal.close());
        modal = openModal(
            {id: 'extcap-cfg-' + cap.key, mask: 'auto', cardClass: ['extcap-cfg-modal']},
            {title: '能力设置 · ' + cap.label, icon: 'gear', body, footer: [done]},
        );
    }

    // cfgRow 模态里的一行：左侧标题 + 说明，右侧控件（由调用方 append）。
    function cfgRow(title: string, desc: string) {
        const row = document.createElement('div');
        row.className = 'extcap-cfg-row';
        const text = document.createElement('div');
        text.className = 'extcap-cfg-text';
        const name = document.createElement('div');
        name.className = 'extcap-cfg-title';
        name.textContent = title;
        const note = document.createElement('div');
        note.className = 'extcap-cfg-desc';
        note.textContent = desc;
        text.append(name, note);
        row.appendChild(text);
        return row;
    }

    // 服务高级模态：后端名 / 入参重命名 / 附加字段 /（内置 Bing 搜索）走系统代理。
    // 原先在行下方内联展开（高级按钮切 hidden），改成模态后卡片高度恒定。
    function openBackendAdvancedModal(capKey: string, backend: any) {
        const body = document.createElement('div');
        body.className = 'extcap-cfg-body';
        const nameInput = createInput({value: backend.name || '', placeholder: '后端名（模型用 model 参数点名）'});
        const renameInput = createTextarea({rows: 2, value: JSON.stringify(backend.rename || {}), placeholder: '{"query":"q"}（规范入参名 → 远端字段名）'});
        const extraInput = createTextarea({rows: 2, value: JSON.stringify(backend.extra || {}), placeholder: '{"engine":"google"}（固定附加字段）'});
        body.append(
            advField('后端名（模型用 model 参数点名）', nameInput.element),
            advField('入参重命名（规范入参名 → 远端字段名，JSON）', renameInput.element),
            advField('附加字段（固定附加，JSON）', extraInput.element),
        );
        // 内置 Bing 的出口偏好：关（默认）= 直连优先，开 = 系统代理优先。
        // 经代理出口时 Bing 按代理节点地区给结果（日本节点全给日语结果），直连则跟查询语言走。
        let proxySwitch: any = null;
        if (backend.builtin === 'bing') {
            const proxyRow = cfgRow('走系统代理', '关：直连优先，结果语言跟查询语言走；开：系统代理优先，语言随代理节点地区');
            proxySwitch = createSwitch({checked: backend.systemProxy === true});
            proxyRow.append(proxySwitch.element);
            body.appendChild(proxyRow);
        }

        let modal: any = null;
        const cancel = button('取消', 'dlg-btn', () => modal && modal.close());
        const saveAdvanced = () => {
            const name = String(nameInput.control.value || '').trim();
            if (!name) { flash('后端名不能为空', true); return; }
            let rename: any = {};
            let extra: any = {};
            try { rename = JSON.parse(String(renameInput.control.value || '{}') || '{}'); } catch (e) { flash('rename 不是合法 JSON', true); return; }
            try { extra = JSON.parse(String(extraInput.control.value || '{}') || '{}'); } catch (e) { flash('extra 不是合法 JSON', true); return; }
            const systemProxy = !!(proxySwitch && proxySwitch.control.checked) || undefined;
            void updateSlot(capKey, (slot: any) => {
                slot.backends = slot.backends.map((item: any) => item.name === backend.name
                    ? {...item, name, systemProxy, rename: Object.keys(rename || {}).length ? rename : undefined, extra: Object.keys(extra || {}).length ? extra : undefined}
                    : item);
                return slot;
            });
            modal && modal.close();
        };
        const saveBtn = button('保存', 'dlg-btn primary', saveAdvanced);
        modal = openModal(
            {id: 'extcap-backend-' + backend.name, mask: 'auto', cardClass: ['extcap-cfg-modal']},
            {title: '服务高级 · ' + (backend.name || ''), icon: 'gear', body, footer: [cancel, saveBtn]},
        );
    }

    function paintCapabilityCard(cap: any, slot: any, backends: any[]) {
        const card = document.createElement('div');
        card.className = 'set-card ap-cap-card';
        const head = document.createElement('div');
        head.className = 'extcap-cap-head';
        head.appendChild(capIconNode(cap.key));
        const main = document.createElement('div');
        main.className = 'set-main';
        const title = document.createElement('div');
        title.className = 'set-title';
        title.textContent = cap.label;
        title.appendChild(statusBadge(slotModeText(slot), slot.autoFallback && backends.length >= 2 ? 'success' : 'neutral'));
        // 档位说明并进 tooltip：正文不再重复「可用档位」一句。
        const summary = capSummary(cap.key, backends) || cap.desc || '';
        title.appendChild(infoTip(cap.label, summary + '\n可用档位：' + tierText(cap)));
        main.appendChild(title);
        head.appendChild(main);
        // 卡头动作：＋ 添加服务 / ⚙ 能力设置（自动切换、超时时长、每次结果都收进模态）。
        // 卡头只留动作，参数收进弹层后卡片高度恒定，不再随展开跳动。
        const actions = document.createElement('div');
        actions.className = 'extcap-cap-actions';
        actions.append(
            iconButton({icon: 'plus', tip: '添加服务', onClick: () => addBackend(cap.key)}),
            iconButton({
                icon: 'gear',
                tip: '能力设置：自动切换 / 超时时长' + (cap.key === 'search' ? ' / 每次结果' : ''),
                onClick: () => openCapabilitySettingsModal(cap, slot, backends),
            }),
        );
        head.appendChild(actions);
        card.appendChild(head);

        const listEl = document.createElement('div');
        listEl.className = 'extcap-backend-list';
        backends.forEach((backend: any, index: number) => backendRow(cap.key, backend, index, listEl));
        card.appendChild(listEl);
        if (els.list) els.list.appendChild(card);

        if (backends.length > 1) {
            dragHandles.push(createDragReorder({
                container: listEl,
                itemSelector: '.extcap-backend',
                handleSelector: '.extcap-backend-handle',
                axis: 'y',
                // 行内含下拉 / 图标钮，高度随控件状态变化：用插入位占位框而不是让位平移，
                // 并用 Pointer Capture 驱动（不走 HTML5 DnD，避免按钮 / 下拉抢手势与拖影错位）。
                mode: 'slot',
                pointer: true,
                pointerPreview: true,
                // 键盘排序：手柄是原生 button，可 Tab 聚焦；播报用后端名
                keyboard: {
                    labelOf: (id: string) => {
                        const row = backends[Number(id)];
                        const value = row ? backendValue(row) : '';
                        return String(value || '后端');
                    },
                },
                onDrop: (draggedId: string, targetId: string, before: boolean) => {
                    const from = Number(draggedId);
                    const to = Number(targetId);
                    if (!Number.isInteger(from) || !Number.isInteger(to) || from === to) return;
                    void updateSlot(cap.key, (next: any) => {
                        const list = next.backends.slice();
                        const [moved] = list.splice(from, 1);
                        let insert = to;
                        if (from < to) insert -= 1;
                        if (!before) insert += 1;
                        list.splice(Math.max(0, Math.min(list.length, insert)), 0, moved);
                        next.backends = list;
                        return next;
                    });
                },
            }));
        }
    }

    // 未启用：tile 网格（标题 = 标准名词，副标题 = 一句功能说明；写档能力挂锁形标记，
    // 权限说明进 tooltip，不占正文——原先是 6 行重复的档位文案）。
    function paintOffCard(caps: any[]) {
        if (!els.list) return;
        els.list.appendChild(sectionHead('未启用', caps.length, '未配置的能力不会提供给 AI'));
        const grid = document.createElement('div');
        grid.className = 'extcap-off-grid extcap-span';
        for (const cap of caps) {
            const tile = document.createElement('div');
            tile.className = 'extcap-tile';
            const main = document.createElement('div');
            main.className = 'extcap-tile-main';
            const title = document.createElement('div');
            title.className = 'extcap-tile-title';
            title.textContent = cap.label;
            // 可选服务数 = 内置实现 + 各来源已勾选工具（与「＋」打开的那份列表同源）。
            // 0 不渲染：不显示灰 0、也不占位，只有存在候选的能力才出现数字。
            const candidates = backendOptions(cap.key);
            if (candidates.length > 0) {
                const count = createBadge({text: candidates.length});
                count.classList.add('extcap-tile-count');
                count.dataset.tip = '可选服务（' + candidates.length + '）：' + candidates.map((o: any) => o.label).join('、');
                title.appendChild(count);
            }
            if (isWriteCap(cap.key)) {
                const lock = document.createElement('span');
                lock.className = 'extcap-lock';
                lock.dataset.tip = '需要写权限，计划模式下不可用';
                lock.setAttribute('aria-label', cap.label + '需要写权限');
                lock.innerHTML = iconSvg('lock', 12);
                title.appendChild(lock);
            }
            const desc = document.createElement('div');
            desc.className = 'extcap-tile-desc';
            desc.textContent = cap.desc || '';
            main.append(title, desc);
            // 加号不带 tooltip：气泡待在卡片正下方，会压住下一张卡（tile 只有一行高）。
            // 语义留在 aria-label 里，视觉上靠「+」与本区块标题已经足够清楚。
            const add = iconButton({icon: 'plus', onClick: () => addBackend(cap.key)});
            delete add.dataset.tip;
            add.setAttribute('aria-label', '为「' + cap.label + '」添加服务');
            tile.append(capIconNode(cap.key), main, add);
            grid.appendChild(tile);
        }
        els.list.appendChild(grid);
    }

    function paintCapabilities() {
        if (!els.list) return;
        disposeDragHandles();
        els.list.textContent = '';
        paintStats();
        const on: any[] = [];
        const off: any[] = [];
        for (const cap of EXTERNAL_CAPABILITIES) {
            const slot = config.capabilities && config.capabilities[cap.key] || {autoFallback: false, backends: []};
            const backends = Array.isArray(slot.backends) ? slot.backends : [];
            (backends.length ? on : off).push({cap, slot, backends});
        }
        if (on.length) {
            els.list.appendChild(sectionHead('已启用', on.length, '开启自动切换后，失败时按顺序切换服务',
                '每个能力是一份有序服务列表：可放内置实现或任意来源已勾选的工具；模型可用 model 参数点名某个服务，'
                + '不传则用第一个可用。失败沿列表往后切（可能重复计费）。语音合成、图像、视频只在写权限档且非计划模式可用；'
                + '绑定外部来源时，请求的文件 / 文本会发往对应服务并可能产生费用。'));
            for (const item of on) paintCapabilityCard(item.cap, item.slot, item.backends);
        }
        // 未启用分支收到的是包装对象（{cap, slot, backends}），交给 paintOffCard 前要摊平，
        // 否则 tile 拿不到 label/desc（修复：截图里只剩图标与加号）。
        if (off.length) paintOffCard(off.map((item) => item.cap));
        paintPresetsCard();
    }

    // ---- 预设一键添加（只填 Key；可选改绑槽）----
    let presets: any[] = [];
    // 目录元信息（版本 / 来源 / 落盘时间）：驱动「内置 vX / 已同步 vX」状态行。
    let presetCatalog: any = null;
    let bridges: Record<string, any> = {};

    // 新建自定义接口：只建来源 + 最小桥骨架，具体 baseUrl / tools 由用户在编辑器里改。
    function openAddBridgeModal() {
        const body = document.createElement('div');
        body.className = 'extcap-cfg-body';
        const nameInput = createInput({placeholder: '接口名（字母数字下划线连字符，如 myapi）'});
        body.append(advField('接口名（来源名与配置文件按它生成：bridge-<名字>）', nameInput.element));

        let modal: any = null;
        const cancel = button('取消', 'dlg-btn', () => modal && modal.close());
        const createBtn = button('创建', 'dlg-btn primary', async () => {
            const name = String(nameInput.control.value || '').trim();
            if (!name) { flash('接口名不能为空', true); return; }
            if (typeof backend.ToolsConfigAddBridge !== 'function') {
                flash('当前后端版本不支持新建接口（请重新构建或更新应用）', true);
                return;
            }
            try {
                const result = await backend.ToolsConfigAddBridge(name);
                modal && modal.close();
                flash('已新增接口 ' + ((result && result.sourceId) || name) + '，改好 JSON 后保存并重连');
                await load();
                paint();
            } catch (e: any) {
                flash('新建接口失败：' + ((e && e.message) || e), true);
            }
        });
        modal = openModal(
            {id: 'extcap-bridge-new', mask: 'auto', cardClass: ['extcap-cfg-modal']},
            {title: '新建自定义接口', icon: 'plus', body, footer: [cancel, createBtn]},
        );
    }

    // ---- 桥配置编辑器：JSON + 保存并重连 + env 密钥（dpapi 掩码）----
    function paintBridgeEditor() {
        if (!els.bridges) return;
        const entries = Object.entries(bridges || {});
        const headCard = document.createElement('div');
        headCard.className = 'set-card';
        headCard.appendChild(fieldRow(
            '自定义接口',
            '每个接口 = 一份 HTTP 工具桥配置（bridge-<名称>.json）+ 一个工具来源，可建多个。',
            button('新建接口', 'dlg-btn primary', () => openAddBridgeModal()),
        ));
        els.bridges.appendChild(headCard);
        if (!entries.length) {
            els.bridges.appendChild(renderEmptyState({
                icon: 'tray',
                title: '尚未配置 HTTP 工具桥',
                hint: '点「新建接口」手写一份桥配置，或在「能力与服务」用一键接入写入预设桥。',
            }));
            return;
        }
        for (const [sourceID, info] of entries) {
            const card = document.createElement('div');
            card.className = 'set-card ap-cap-card';
            const head = fieldRow('桥配置 · ' + sourceID, String((info && info.path) || ''));
            card.appendChild(head);
            if (info && info.error) {
                const err = document.createElement('div');
                err.className = 'set-desc';
                err.style.color = 'var(--danger, #c33)';
                err.textContent = info.error;
                card.appendChild(err);
            }
            const editor = createTextarea({rows: 10, value: String((info && info.content) || '')});
            editor.control.style.cssText = 'font-family:var(--font-mono, monospace);font-size:12px';
            const toolLine = document.createElement('div');
            toolLine.className = 'set-desc';
            toolLine.textContent = '解析出的工具：' + ((info && info.tools || []).join('、') || '（无）');
            const actions = document.createElement('div');
            actions.className = 'set-row';
            const saveBtn = button('保存并重连', 'dlg-btn', async () => {
                if (typeof backend.ToolsConfigSaveBridge !== 'function') {
                    flash('当前后端版本不支持桥配置保存（请重新构建或更新应用）', true);
                    return;
                }
                try {
                    await backend.ToolsConfigSaveBridge(sourceID, String(editor.control.value || ''));
                    flash('桥配置已保存（来源 ' + sourceID + '）');
                    const panel = getAiPanel();
                    if (panel && typeof panel.refreshMcpConfig === 'function') {
                        try { panel.refreshMcpConfig(); } catch (e) { /* 忽略：重连失败由状态行体现 */ }
                    }
                    if (panel && typeof panel.refreshExternalTools === 'function') {
                        Promise.resolve(panel.refreshExternalTools()).catch(() => { /* 忽略原因：刷新失败时页面重载兜底 */ });
                    }
                    await load();
                    paint();
                } catch (e: any) {
                    flash('桥配置保存失败：' + ((e && e.message) || e), true);
                }
            });
            actions.appendChild(saveBtn);
            card.append(editor.element, toolLine, actions);

            const env = (config.sources && config.sources[sourceID] && config.sources[sourceID].env) || {};
            for (const [envKey, value] of Object.entries(env)) {
                const configured = String(value || '').startsWith('dpapi:');
                const keyInput = createInput({placeholder: configured ? '已配置（留空不改）' : '密钥值', type: 'password'});
                const envRow = fieldRow(envKey, configured ? '密钥已加密保存（dpapi）' : '未配置密钥',
                    keyInput.element,
                    button('保存密钥', 'dlg-btn', async () => {
                        if (typeof backend.ToolsConfigSetSourceEnvSecret !== 'function') {
                            flash('当前后端版本不支持保存环境变量密钥', true);
                            return;
                        }
                        const secret = String(keyInput.control.value || '').trim();
                        if (!secret) return;
                        try {
                            await backend.ToolsConfigSetSourceEnvSecret(sourceID, envKey, secret);
                            keyInput.control.value = '';
                            flash('已保存 ' + envKey);
                            await load();
                            paint();
                        } catch (e: any) {
                            flash('保存密钥失败：' + ((e && e.message) || e), true);
                        }
                    }),
                    button('清除', 'dlg-btn', async () => {
                        if (typeof backend.ToolsConfigClearSourceEnvSecret !== 'function') return;
                        try {
                            await backend.ToolsConfigClearSourceEnvSecret(sourceID, envKey);
                            await load();
                            paint();
                        } catch (e: any) {
                            flash('清除密钥失败：' + ((e && e.message) || e), true);
                        }
                    }));
                card.appendChild(envRow);
            }
            els.bridges.appendChild(card);
        }
    }

    // 目录状态行：内置版本 or 已同步版本 + 日期。
    function catalogStatusText() {
        const meta = presetCatalog || {};
        if (Number(meta.fetchedAt) > 0) {
            const stamp = new Date(Number(meta.fetchedAt) * 1000).toLocaleDateString();
            return '已同步 v' + (meta.version || '?') + ' · ' + stamp;
        }
        return meta.builtinVersion ? '内置 v' + meta.builtinVersion : '';
    }

    // 手动同步：拉远端 catalog.json（Go 侧校验通过才落盘，失败保留旧缓存）。
    async function syncPresetCatalog() {
        if (typeof backend.ToolsPresetCatalogSync !== 'function') {
            flash('当前后端版本不支持目录同步（请重新构建或更新应用）', true);
            return;
        }
        setSaveState('同步中…', 'warn');
        try {
            const blob = await backend.ToolsPresetCatalogSync(PRESET_CATALOG_URL_DEFAULT);
            const size = blob && typeof blob.text === 'string' ? blob.text.length : 0;
            flash(size ? '平台目录已同步（' + size + ' 字节）' : '平台目录已同步');
            await load();
            paint();
            setSaveState('已同步', 'success');
        } catch (e: any) {
            setSaveState('同步失败', 'danger');
            flash('同步失败：' + ((e && e.message) || e), true);
        }
    }

    // 预设一键接入：accent 强调条（页面唯一强调块）。hidden 的预设不进下拉（Go 侧已过滤，
    // 这里再兜一层）；多分组时下拉按 group 排序并在标签里带上组名。
    function paintPresetsCard() {
        if (!els.list) return;
        const card = document.createElement('div');
        card.className = 'set-card ap-cap-card extcap-preset-card extcap-span';
        const ico = document.createElement('span');
        ico.className = 'extcap-preset-ico';
        ico.innerHTML = iconSvg('zap', 16);
        const main = document.createElement('div');
        main.className = 'set-main';
        const title = document.createElement('div');
        title.className = 'set-title';
        title.textContent = '一键接入常用平台';
        const status = document.createElement('span');
        status.className = 'extcap-preset-status';
        status.textContent = catalogStatusText();
        if (status.textContent) title.appendChild(status);
        const desc = document.createElement('div');
        desc.className = 'set-desc';
        desc.textContent = '自动绑定对应能力，密钥可稍后补充。';
        main.append(title, desc);
        // 说明与操作区分别成组，窄窗时整组换行。
        const headRow = document.createElement('div');
        headRow.className = 'extcap-preset-head';
        headRow.append(ico, main);
        card.appendChild(headRow);
        const control = document.createElement('div');
        control.className = 'extcap-preset-controls';
        const list = visiblePresets().slice();
        const groups = new Set(list.map((p: any) => String(p.group || '')).filter(Boolean));
        list.sort((a: any, b: any) => String(a.group || '').localeCompare(String(b.group || ''))
            || String(a.name || a.id).localeCompare(String(b.name || b.id), 'zh-Hans-CN'));
        const options = (list.length ? list : [{id: '', name: '（没有可用预设）'}]).map((preset: any) => ({
            value: preset.id,
            label: groups.size > 1 && preset.group ? preset.group + ' · ' + (preset.name || preset.id) : (preset.name || preset.id),
        }));
        // 「手动填写地址…」= 不在本机预设里的平台：直接跳到「自有接口」改 JSON，
        // 这样下拉里始终有一条给自建 / 长尾平台的出口（选了就翻页，不留在本值上）。
        const MANUAL = '__manual__';
        if (list.length) options.push({value: MANUAL, label: '手动填写地址…'});
        const firstValue = options.length ? options[0].value : '';
        const select = createSelect({
            className: 'extcap-preset-select',
            searchable: true,
            searchPlaceholder: '搜索平台',
            options,
            onChange: (event: any) => {
                if (event.target.value !== MANUAL) return;
                activeSec = 'bridges';
                applySec();
                select.setValue(firstValue);
                flash('在「自有接口」点「新建接口」，再粘贴厂商的连接配置即可（可参考已有桥的 JSON 形状）');
            },
        });
        const keyInput = createInput({placeholder: '密钥（可留空）', type: 'password'});
        keyInput.control.classList.add('extcap-preset-key');
        const addBtn = button('接入', 'dlg-btn primary', async () => {
            const presetID = String(select.control.value || '');
            if (!presetID) return;
            if (typeof backend.ToolsConfigAddPreset !== 'function') {
                flash('当前后端版本不支持预设添加（请重新构建或更新应用）', true);
                return;
            }
            try {
                const result = await backend.ToolsConfigAddPreset(presetID, String(keyInput.control.value || ''), []);
                flash('已接入 ' + presetID + '（来源 ' + (result && result.sourceId) + '）');
                keyInput.control.value = '';
                // 新来源需要立刻拉起进程并让 AI 侧看到新能力绑定，否则要等下一次保存/重启。
                const panel = ensureAiPanel();
                if (panel && typeof panel.refreshMcpConfig === 'function') {
                    Promise.resolve(panel.refreshMcpConfig()).catch(() => { /* 忽略原因：连接状态由来源行体现 */ });
                }
                if (panel && typeof panel.refreshExternalTools === 'function') {
                    Promise.resolve(panel.refreshExternalTools()).catch(() => { /* 忽略原因：刷新失败时页面重载兜底 */ });
                }
                await load();
                paint();
            } catch (e: any) {
                flash('接入失败：' + ((e && e.message) || e), true);
            }
        });
        const keyField = document.createElement('div');
        keyField.className = 'extcap-key-field';
        function setKeyVisible(show: boolean) {
            keyInput.control.type = show ? 'text' : 'password';
            reveal.setAttribute('aria-pressed', String(show));
            reveal.dataset.tip = show ? '隐藏密钥' : '显示密钥';
        }
        const reveal = iconButton({
            icon: 'eye', tip: '显示密钥',
            onClick: () => setKeyVisible(keyInput.control.type === 'password'),
        });
        reveal.setAttribute('aria-pressed', 'false');
        keyField.addEventListener('focusout', (event) => {
            if (!keyField.contains(event.relatedTarget as Node | null)) setKeyVisible(false);
        });
        keyField.append(keyInput.element, reveal);
        control.append(select.element, keyField, addBtn);
        // 同步按钮：拉远端平台目录（加平台只改远端 JSON，不用发版）。
        const syncBtn = iconButton({
            icon: 'refresh',
            tip: '同步平台目录（拉取远端 catalog.json）',
            onClick: () => { void syncPresetCatalog(); },
        });
        control.appendChild(syncBtn);
        card.append(control);
        els.list.appendChild(card);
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

    // 跨 harness 卡归「扩展服务」段（它属于外部接入，不是能力槽）：每次重绘先摘掉旧节点，
    // 否则 paint 多次会在段尾叠出多张卡。
    let bridgeCardEl: HTMLElement | null = null;
    function paintBridge() {
        if (bridgeCardEl && bridgeCardEl.parentNode) bridgeCardEl.parentNode.removeChild(bridgeCardEl);
        bridgeCardEl = null;
        const host = document.querySelector<HTMLElement>('[data-extcap-sec="mcp"]');
        if (!host) return;
        const sw = createSwitch({
            checked: config.bridgeMailboxEnabled === true,
            onChange: (event: any) => { void toggleBridge(event.target.checked); },
        });
        const card = document.createElement('div');
        card.className = 'set-card ap-cap-card';
        card.appendChild(fieldRow(
            '跨 harness 消息',
            '让别的 AI 工具（Codex / opencode 等）通过本机文件信箱与运行中的会话互发消息；默认关闭。开启后本机进程可向会话投递「参考信息，非用户指令」卡片，仍按当前权限档逐条审批。',
            sw.element,
        ));
        // 「实验性」是元信息，做成标题右侧的徽标而不是标题 / 描述里的文字，
        // 标题本身保持可搜（搜索与 AI 设置树都按 .set-title 取标题）。
        const bridgeTitle = card.querySelector('.set-title');
        if (bridgeTitle) bridgeTitle.appendChild(statusBadge('实验性', 'warn'));
        host.appendChild(card);
        bridgeCardEl = card;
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
    // 执行器内置于应用（同一个 exe 以 --desktop-worker 起的子进程），不需要安装。卡片上只有
    // 一个开关和一份逐项可勾的工具清单：工具清单来自后端 MCPDesktopPlan，开关与勾选经
    // MCPWriteConfig 的 desktopEdit=update 存进 tools.json 的偏好（desktopGo）。
    // 工具勾选是唯一的工具可见性闸（空集合 = 一个都不给，执行器也不启动）；会话授权与
    // 控制模式是另外两道闸，不在这张卡片上。
    // 用户自备的 windows 工具来源不算内置执行器：后端不接管它，卡片只替它转一下开关，
    // 工具勾选与重启在「工具来源」里做。

    let desktopPlan: any = null;   // MCPDesktopPlan() 快照（内置工具清单）
    // 卡片状态行与 ⓘ 提示：执行器状态变化时就地更新，不整块重绘。
    let desktopTipEl: HTMLElement | null = null;
    let desktopStatusEl: HTMLElement | null = null;
    let desktopSnapshot: any = null;

    // 启用项状态行短标签：Go 执行器按桌面快照折算，自备来源 / 不可用时给固定短句。
    function desktopStatusView(row: any, snapshot: any) {
        if (!desktopMcpConfig) return {text: '配置不可用', tone: 'danger'};
        if (desktopMcpConfig.desktopGo === true) return desktopWorkerBadge(row, snapshot);
        if (row) return {text: '自备来源 · 未由内置执行器接管', tone: 'idle'};
        return {text: '仅支持 Windows', tone: 'idle'};
    }

    function applyDesktopStatus() {
        if (!desktopStatusEl) return;
        const view = desktopStatusView(desktopRow(), desktopSnapshot);
        desktopStatusEl.dataset.tone = view.tone;
        const txt = desktopStatusEl.querySelector('.extcap-desktop-status-text');
        if (txt) txt.textContent = view.text;
    }

    function updateWorkerStatus(snapshot: any) {
        desktopSnapshot = snapshot;
        if (!desktopMcpConfig?.desktopGo) return;
        if (desktopTipEl) desktopTipEl.dataset.tip = desktopWorkerStatus(desktopRow(), snapshot);
        applyDesktopStatus();
    }

    function desktopRow() {
        return (desktopMcpConfig && desktopMcpConfig.mcpServers && desktopMcpConfig.mcpServers[DESKTOP_MCP_SERVER]) || null;
    }

    // 工具清单只认后端 plan；拿不到时为空，卡片提示待后端就绪。
    function desktopToolList() {
        return desktopPlan?.workerTools || [];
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
            desktopPlan = null; // plan 只用于清单：拿不到就降级，不阻塞卡片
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
        if (desktopMcpConfig?.desktopGo && typeof backend.MCPSnapshot === 'function') {
            try {
                updateWorkerStatus(await backend.MCPSnapshot());
            } catch {
                desktopSnapshot = null; // 启动中的快照可能暂不可用，后续以事件为准。
            }
        }
    }

    // 写配置前**重读一次**：桌面卡片与 ai-mcp-settings 管理同一份
    // 文件的不同 server 行，各自持有快照。用户在本页停留期间若从 MCP 列表增/删了别的 server，
    // 用陈旧快照整文件覆盖会丢掉那些改动。这里以最新磁盘内容为准，只替换 windows 行。
    // 内置执行器是否接管在另一窗口变了的时候，拒绝用旧卡片写入。
    async function freshConfig() {
        const latest = await backend.MCPGetConfig();
        if (!latest?.mcpServers) throw new Error('无法读取最新桌面配置');
        const changed = !!latest.desktopGo !== !!desktopMcpConfig?.desktopGo;
        desktopMcpConfig = latest;
        if (changed) throw new Error('桌面控制的配置已在其他窗口变化，请核对后重试');
        return latest;
    }

    // 重启执行器：急停或异常断开后由用户显式触发。已发送的动作不重放。
    async function restartWorker() {
        if (desktopBusy) return;
        desktopBusy = 'restart';
        paintDesktop();
        try {
            const base = await freshConfig();
            if (!base.desktopGo || desktopRow()?.enabled !== true) throw new Error('桌面控制未启用');
            await backend.MCPRestartServer(DESKTOP_MCP_SERVER);
            flash('已请求重启桌面执行器');
            refreshPanelSnapshot();
        } catch (error) {
            flash('桌面执行器操作失败：' + ((error as Error)?.message || error), true);
            await loadDesktop();
        } finally {
            desktopBusy = '';
            paintDesktop();
        }
    }

    // 把 windows 行写回最新配置：freshConfig + 只替换该 server 行。
    async function writeDesktopRow(row: any) {
        const base = desktopMcpConfig;
        if (!base) return null;
        const next = Object.assign({}, base, {version: 1});
        if (base.desktopGo) next.desktopEdit = 'update';
        next.mcpServers = Object.assign({}, base.mcpServers);
        next.mcpServers[DESKTOP_MCP_SERVER] = row;
        await backend.MCPWriteConfig(next);
        desktopMcpConfig = await backend.MCPGetConfig();
        return next;
    }

    // 执行器状态变化只更新说明行，不整块重绘。
    let desktopEventBound = false;
    function bindDesktopEvents() {
        if (desktopEventBound) return;
        desktopEventBound = true;
        onAppEvent('mcp-status-changed', updateWorkerStatus);
        onAppEvent('mcp-tools-changed', updateWorkerStatus);
    }

    // 开关「启用桌面控制」：只切换启用状态。
    async function setDesktopEnabled(on: any) {
        if (desktopBusy) return;
        if (typeof backend.MCPWriteConfig !== 'function' || !desktopMcpConfig) {
            flash('当前后端版本不支持写入 MCP 配置', true);
            return;
        }
        desktopBusy = 'toggle';
        paintDesktop();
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

    // 控制反馈层（屏幕边框 / 虚拟光标 / 涟漪 / 顶部提示）开关：默认开启，
    // 随桌面偏好存进 tools.json（desktopGo.overlay）；修改会即时作用到进行中的控制会话。
    async function setDesktopOverlay(on: any) {
        if (desktopBusy) return;
        if (typeof backend.MCPWriteConfig !== 'function' || !desktopMcpConfig) {
            flash('当前后端版本不支持写入 MCP 配置', true);
            return;
        }
        desktopBusy = 'overlay';
        paintDesktop();
        try {
            const base = await freshConfig();
            if (!base) {
                flash('读取 MCP 配置失败', true);
                return;
            }
            if (!base.desktopGo) {
                flash('内置桌面执行器未接管时无法保存叠层设置', true);
                return;
            }
            const next = Object.assign({}, base, {version: 1, desktopEdit: 'update', desktopOverlay: !!on});
            await backend.MCPWriteConfig(next);
            desktopMcpConfig = await backend.MCPGetConfig();
            refreshPanelSnapshot();
            flash(on ? '已开启桌面控制叠加层' : '已关闭桌面控制叠加层');
        } catch (e) {
            flash('保存失败：' + ((e as Error)?.message || e), true);
            await loadDesktop();
        } finally {
            desktopBusy = '';
            paintDesktop();
        }
    }

    // 仅在停用期间允许清空选择。启用时至少要有一项工具。
    async function setDesktopToolEnabled(name: any, on: any) {
        if (desktopBusy) return;
        desktopBusy = 'tool';
        paintDesktop();
        try {
            const base = await freshConfig();
            if (!base) return;
            const row = base.mcpServers[DESKTOP_MCP_SERVER];
            const current = Array.isArray(row && row.enabledTools) ? row.enabledTools.slice() : [];
            const next = on
                ? (current.includes(name) ? current : current.concat([name]))
                : current.filter((tool: any) => tool !== name);
            if (!next.length && !(base.desktopGo && row.enabled === false)) {
                flash('至少要保留一个工具：勾选为空时这个执行器不会启动', true);
                paintDesktop();
                return;
            }
            await writeDesktopRow(Object.assign({}, row, {enabledTools: next}));
            refreshPanelSnapshot();
        } catch (e) {
            flash('保存失败：' + ((e as Error)?.message || e), true);
        } finally {
            desktopBusy = '';
            paintDesktop();
        }
    }

    // 工具开关列表：内置执行器的全部工具，一工具一格（名字 + 风险标注 + ⓘ 说明 + 开关）。
    // 说明进 ⓘ 的 data-tip（原来行内的说明在窄列里被 ellipsis 截成半句），已启用的行加淡底色。
    function desktopToolsNode(row: any) {
        const list = document.createElement('div');
        list.className = 'extcap-desktop-tools';
        const enabledTools = Array.isArray(row.enabledTools) ? row.enabledTools : [];
        for (const tool of desktopToolList()) {
            const name = String((tool && tool.name) || '');
            if (!name) continue;
            const line = document.createElement('div');
            line.className = 'extcap-desktop-tool' + (enabledTools.includes(name) ? ' is-on' : '');
            const label = document.createElement('div');
            label.className = 'extcap-desktop-tool-name';
            const strong = document.createElement('span');
            strong.textContent = name;
            label.appendChild(strong);
            if (tool.risk === 'high') {
                label.appendChild(statusBadge('可改系统', 'warn'));
            }
            if (tool.note) label.appendChild(infoTip(name, tool.note));
            const sw = createSwitch({
                checked: enabledTools.includes(name),
                disabled: !!desktopBusy,
                onChange: (event: any) => void setDesktopToolEnabled(name, event.target.checked),
            });
            line.append(label, sw.element);
            list.appendChild(line);
        }
        return list;
    }

    async function configureDesktopApps() {
        try {
            const load = backend.MCPDesktopApps;
            if (!load) throw new Error('此版本不支持应用名单，请更新桌面执行器。');
            const [rules, defaults] = await Promise.all([load('read', ''), load('defaults', '')]);
            const body = document.createElement('div');
            body.className = 'extcap-cfg-body';
            const allow = createTextarea({rows: 6, value: rules.allow.join('\n'), placeholder: '每行一个应用标识'});
            const block = createTextarea({rows: 4, value: rules.block.join('\n'), placeholder: '黑名单始终优先，包括 Full 权限'});
            allow.control.setAttribute('aria-label', '桌面应用白名单');
            block.control.setAttribute('aria-label', '桌面应用黑名单');
            const help = document.createElement('div');
            help.className = 'set-desc';
            help.textContent = '每行填写一个完整的本地 .exe 路径或商店应用 ID，可从审批卡复制。不支持应用简称、窗口标题或通配符。'
                + '默认白名单包含记事本、计算器和画图；移除后恢复逐次审批。';
            const feedback = document.createElement('div');
            feedback.className = 'set-desc';
            feedback.setAttribute('role', 'alert');
            body.append(help, advField('白名单 · 免应用审批，其他权限仍有效', allow.element),
                advField('黑名单 · 所有权限档直接拒绝', block.element), feedback);
            let modal: ReturnType<typeof openModal>;
            const reset = button('填入默认白名单', 'dlg-btn', () => {
                allow.control.value = defaults.allow.join('\n');
                feedback.textContent = '已填入默认白名单，黑名单不变。保存后生效。';
            });
            const cancel = button('取消', 'dlg-btn', () => modal.close());
            const rows = (value: string) => [...new Set(value.split(/\r?\n/).map(s => s.trim()).filter(Boolean))];
            const save = button('保存名单', 'dlg-btn primary', async () => {
                if (save.disabled) return;
                save.disabled = true;
                try {
                    await load('save', JSON.stringify({revision: rules.revision, allow: rows(allow.control.value), block: rows(block.control.value)}));
                    flash('已保存桌面应用名单');
                    modal.close();
                } catch (err: any) {
                    feedback.textContent = String(err?.message || err);
                    save.disabled = false;
                }
            });
            modal = openModal(
                {id: 'extcap-desktop-apps', mask: 'auto', cardClass: ['extcap-cfg-modal']},
                {title: '桌面应用权限', icon: 'shield', body, footer: [reset, cancel, save]},
            );
        } catch (err: any) { flash(String(err?.message || err), true); }
    }

    // 顶部开关砖块：标题 + ⓘ 说明 + 右侧控件（[重启图标] + switch）。
    // 说明文字收进 ⓘ 的 tooltip，启用项紧跟一行短状态（具体原因仍经 ⓘ 悬停查看）。
    function desktopSwitchTile(titleText: string, tipText: string, controls: HTMLElement[], withStatus: boolean) {
        const tile = document.createElement('div');
        tile.className = 'extcap-desktop-tile';
        const main = document.createElement('div');
        main.className = 'extcap-desktop-tile-main';
        const title = document.createElement('div');
        title.className = 'extcap-desktop-tile-title';
        const label = document.createElement('span');
        label.textContent = titleText;
        title.appendChild(label);
        const tip = infoTip(titleText, tipText);
        title.appendChild(tip);
        main.appendChild(title);
        if (withStatus) {
            const status = document.createElement('div');
            status.className = 'extcap-desktop-status';
            const dot = document.createElement('span');
            dot.className = 'extcap-desktop-status-dot';
            const text = document.createElement('span');
            text.className = 'extcap-desktop-status-text';
            status.append(dot, text);
            main.appendChild(status);
            desktopStatusEl = status;
        }
        const box = document.createElement('div');
        box.className = 'set-control';
        for (const control of controls) if (control) box.appendChild(control);
        tile.append(main, box);
        return {tile, tip};
    }

    function paintDesktop() {
        if (!els.desktop) return;
        bindDesktopEvents();
        els.desktop.textContent = '';
        desktopTipEl = null;
        desktopStatusEl = null;
        const row = desktopRow();
        const installed = !!row;
        const enabled = installed && row.enabled !== false;
        const busy = !!desktopBusy;
        const go = desktopMcpConfig?.desktopGo === true;
        const workerTools = desktopToolList();
        let desc: string;
        if (!desktopMcpConfig) desc = '无法读取 MCP 配置，桌面控制暂不可用。';
        else if (go) desc = desktopWorkerStatus(row, desktopSnapshot);
        else if (installed) desc = '「windows」是自备的工具来源，内置桌面执行器没有接管它：这里只切换它的启用状态，工具勾选与重启在「工具来源」里操作。';
        else desc = '桌面控制仅支持 Windows。';
        const sw = createSwitch({
            checked: enabled,
            disabled: busy || !desktopMcpConfig || (!go && !installed) || (go && !enabled && !row?.enabledTools?.length),
            onChange: (event: any) => void setDesktopEnabled(event.target.checked),
        });
        const enabledControls: HTMLElement[] = [];
        if (go && enabled) {
            const restart = iconButton({icon: 'refresh', tip: '重启执行器', onClick: () => void restartWorker()});
            restart.disabled = busy;
            enabledControls.push(restart);
        }
        enabledControls.push(sw.element);
        const top = document.createElement('div');
        top.className = 'extcap-desktop-top';
        const enabledTile = desktopSwitchTile('启用桌面控制', desc, enabledControls, true);
        desktopTipEl = enabledTile.tip;
        top.appendChild(enabledTile.tile);
        if (go) {
            const overlaySw = createSwitch({
                checked: desktopMcpConfig?.desktopOverlay !== false,
                disabled: busy,
                onChange: (event: any) => void setDesktopOverlay(event.target.checked),
            });
            const overlayTile = desktopSwitchTile(
                '显示控制叠加层',
                '进入控制模式时在屏幕四周显示边框、虚拟光标与顶部提示；关闭后仅保留 AI 面板内的控制提示。',
                [overlaySw.element],
                false,
            );
            top.appendChild(overlayTile.tile);
        }
        els.desktop.appendChild(top);
        applyDesktopStatus();
        if (!go) return;
        els.desktop.appendChild(fieldRow(
            '应用白名单与黑名单',
            '启动、切换和操作应用前检查。非 Full 权限下，未列入白名单的应用需要审批；黑名单始终拒绝。',
            button('管理应用', 'dlg-btn', () => void configureDesktopApps()),
        ));
        if (!workerTools.length) {
            const hint = document.createElement('div');
            hint.className = 'extcap-desktop-progress-text';
            hint.textContent = '工具清单待后端就绪后显示。';
            els.desktop.appendChild(hint);
            return;
        }
        const enabledSet = new Set(Array.isArray(row?.enabledTools) ? row.enabledTools : []);
        const enabledCount = workerTools.filter((tool: any) => tool && enabledSet.has(tool.name)).length;
        const head = document.createElement('div');
        head.className = 'extcap-desktop-sec-head';
        const headTitle = document.createElement('span');
        headTitle.className = 'extcap-desktop-sec-title';
        headTitle.textContent = '工具';
        const count = document.createElement('span');
        count.className = 'extcap-desktop-count';
        count.textContent = '已启用 ' + enabledCount + ' / ' + workerTools.length;
        head.append(headTitle, count);
        els.desktop.appendChild(head);
        els.desktop.appendChild(desktopToolsNode(row || {enabledTools: []}));
    }

    // 页头：统一标题 + 保存状态徽标。页头节点在 mount 时 prepend 到 root，
    // 不进 #extcap-park（否则会被 unmount 一起搬回停靠区）。
    function ensureHead(root: any) {
        if (!root) return;
        if (headEl && headEl.parentElement === root) return;
        headBadge = statusBadge(saveState.text || '改动即时保存', saveState.tone);
        headEl = pageHeader({
            title: '外部工具',
            desc: '配置 AI 可用的工具与服务，修改后自动保存。',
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
        if (els.bridges) els.bridges.textContent = '';
        if (errorText) {
            if (els.list) els.list.appendChild(stateBlock('error', errorText));
            if (scroller) scroller.scrollTop = prevTop;
            return;
        }
        paintCapabilities();
        paintBridge();
        paintBridgeEditor();
        paintDesktop();
        paintSamples();
        // 动态创建的行式下拉需要设置页增强器接管（与其它动态 pane 一致）
        if (typeof enhanceSetSelects === 'function') enhanceSetSelects();
        if (scroller) scroller.scrollTop = prevTop;
    }

    async function renderExternalToolsPane() {
        await Promise.all([load(), loadSamples(), loadDesktop()]);
        paint();
        revealVoiceConfig();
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
        bindTabs();
        ensureHead(root);
        locateVoiceSection = revealVoiceConfig;
        if (pendingVoiceSection) activeSec = pendingVoiceSection;
        applySec();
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
            locateVoiceSection = null;
            pendingVoiceSection = null;
            pendingCapFocus = null;
            tabsControl?.destroy();
            tabsControl = null;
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
    bindTabs();
    applySec();

    return {mount, renderExternalToolsPane};
}
