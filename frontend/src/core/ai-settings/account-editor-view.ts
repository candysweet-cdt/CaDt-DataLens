// account-editor-view.ts：模型账号编辑器共享 DOM 组件（主窗口与独立设置窗共用）。
// 全部原生按钮 / 输入框经 core/ui/public.ts 工厂创建（UI 原生控件门禁）；
// 图标统一走 core/icons.ts 的 iconSvg，不内联 SVG 字符串（icon-guard）。
import {
    createButton, createIconButton, createInput, createSegmentedControl,
    createSelect, createSwitch, refreshSelect,
    setSelectOptions, type SegmentedControl,
} from '../ui/public.ts';
import {el} from '../dom.ts';
import {copyTextToClipboard} from '../clipboard.ts';
import {
    accountAvatarText, accountAvatarTone, canUseEffortSegment, modelMetaLine, protocolShortLabel,
    supportsAccountWebSocket, type EditorEffortOption,
} from './account-editor-model.ts';

/** 两套编辑器共享控件与可用性反馈；改协议、地址或完整 URL 模式后须重新勾选。 */
export function createAccountWebSocketSwitch(layout: 'unified' | 'standalone', onChange: (enabled: boolean) => void) {
    const standalone = layout === 'standalone';
    const id = standalone ? 'ai-opt-prefer-websocket' : 'ue-prefer-websocket';
    const title = 'WebSocket 优先';
    const row = el('div', standalone ? 'me-f-label me-f-label-spread' : 'ue-label-row');
    const label = el('label', standalone ? 'mcfg-label' : 'ue-label', title);
    label.setAttribute('for', id);
    const sw = createSwitch({id, disabled: true, attrs: {'aria-label': title}});
    if (standalone) sw.element.classList.add('me-switch');
    row.appendChild(label);
    if (!standalone) row.appendChild(el('span', 'ue-spacer'));
    row.appendChild(sw.element);
    sw.control.addEventListener('change', () => onChange(!sw.control.disabled && sw.control.checked));
    function sync(profile: Parameters<typeof supportsAccountWebSocket>[0]) {
        const supported = supportsAccountWebSocket(profile);
        sw.control.disabled = !supported;
        sw.control.checked = supported && profile.preferWebSocket === true;
        row.dataset.tip = supported ? '优先使用 Responses WebSocket，按网关能力增量续传' : '支持 Chat 标准基址或 Responses，HTTP 仅限本机回环地址';
    }
    return {row, control: sw.control, sync};
}

export type EditorViewTab = 'account' | 'models';

export function mountEditorViewSegment(
    host: HTMLElement | null,
    onChange: (tab: EditorViewTab) => void,
) {
    let current: EditorViewTab = 'models';
    const seg = createSegmentedControl([
        {value: 'account', label: '账号'},
        {value: 'models', label: '模型列表', badge: '0'},
    ], {
        value: current,
        semantics: 'tabs',
        size: 'sm',
        ariaLabel: '编辑范围切换',
        className: 'me-view-seg',
        onChange: (value) => {
            current = value === 'account' ? 'account' : 'models';
            onChange(current);
        },
    });
    if (host) host.appendChild(seg.element);
    return {
        setTab(tab: EditorViewTab, silent = true) {
            current = tab;
            if (seg.getValue() !== tab) seg.setValue(tab, !silent);
        },
        setModelCount(count: number) {
            seg.updateItem('models', {badge: String(count)});
        },
        segment: seg as SegmentedControl,
    };
}

export type SupplierRowItem = {
    id: string;
    name: string;
    provider: string;
    modelCount: number;
    hasKey: boolean;
    isNew?: boolean;
};

function makeSpan(cls: string, text?: string): HTMLSpanElement {
    const span = document.createElement('span');
    span.className = cls;
    if (text !== undefined) span.textContent = text;
    return span;
}

function makeDiv(cls: string, text?: string): HTMLDivElement {
    const div = document.createElement('div');
    div.className = cls;
    if (text !== undefined) div.textContent = text;
    return div;
}

export function mountSupplierSearch(host: HTMLElement | null, onInput: (query: string) => void) {
    const field = createInput({placeholder: '搜索供应商 / 账号…', className: 'dlg-input me-search-input'});
    field.control.setAttribute('aria-label', '搜索供应商');
    if (host) {
        host.replaceChildren();
        host.appendChild(field.element);
    }
    field.control.addEventListener('input', () => onInput(field.control.value));
    return field.control;
}

export function renderSupplierList(
    host: HTMLElement | null,
    items: readonly SupplierRowItem[],
    activeId: string,
    query: string,
    onSelect: (id: string) => void,
) {
    if (!host) return;
    const q = String(query || '').trim().toLowerCase();
    const matched = items.filter(item =>
        !q || item.name.toLowerCase().includes(q) || protocolShortLabel(item.provider).toLowerCase().includes(q));
    host.replaceChildren();
    if (!matched.length) {
        host.appendChild(makeDiv('me-list-empty'));
        host.lastElementChild!.textContent = q ? '没有匹配的供应商' : '暂无供应商，点击下方「新建账号」';
        return;
    }
    for (const item of matched) {
        const isActive = item.id === activeId;
        const row = makeDiv('me-al-row' + (isActive ? ' active' : ''));
        row.dataset.accountId = item.id;
        const nameText = item.name.trim() || '未命名供应商';
        const btn = createButton({
            label: nameText,
            appearance: 'plain',
            className: 'me-al-main',
            onClick: () => onSelect(item.id),
        });
        const avatar = makeDiv('me-al-avatar ' + accountAvatarTone(item.id || nameText));
        avatar.textContent = accountAvatarText(nameText);
        const info = makeDiv('me-al-info');
        const nameLine = makeDiv('me-al-name');
        nameLine.textContent = nameText;
        const subLine = makeDiv('me-al-sub');
        const count = item.modelCount || 0;
        subLine.textContent = protocolShortLabel(item.provider) + ' · ' + count + ' 个模型'
            + (item.isNew ? ' · 未保存' : '');
        info.append(nameLine, subLine);
        const dot = makeSpan('me-al-dot' + (item.hasKey ? ' has-key' : ''));
        dot.dataset.tip = item.hasKey ? '已配置 API Key' : '未配置 API Key';
        dot.title = item.hasKey ? '已配置 API Key' : '未配置 API Key';
        btn.replaceChildren(avatar, info, dot);
        row.appendChild(btn);
        host.appendChild(row);
    }
}

export function mountModelSearch(host: HTMLElement | null, onInput: (query: string) => void) {
    const field = createInput({placeholder: '搜索模型 ID…', className: 'dlg-input me-search-input'});
    field.control.setAttribute('aria-label', '搜索模型 ID');
    if (host) {
        host.replaceChildren();
        host.appendChild(field.element);
    }
    field.control.addEventListener('input', () => onInput(field.control.value));
    return field.control;
}

export type ModelRowItem = {
    id: string;
    model: string;
    contextWindow: number;
    outputWindow: number;
    modalities: Record<string, boolean>;
};

export function renderModelListRows(
    host: HTMLElement | null,
    models: readonly ModelRowItem[],
    selectedId: string,
    defaultId: string,
    query: string,
    readOnly: boolean,
    callbacks: {onSelect: (id: string) => void; onSetDefault: (id: string) => void; onDelete: (id: string) => void},
) {
    if (!host) return;
    const q = String(query || '').trim().toLowerCase();
    const matched = models.filter(item => !q || String(item.model || '').toLowerCase().includes(q));
    host.replaceChildren();
    if (!matched.length) {
        const empty = makeDiv('me-list-empty');
        empty.textContent = q ? '没有匹配的模型' : '暂无模型，点击上方「新增模型」或「拉取模型列表」';
        host.appendChild(empty);
        return;
    }
    for (const entry of matched) {
        const isSelected = entry.id === selectedId || (!selectedId && entry === models[0]);
        const isDef = !!defaultId && entry.id === defaultId;
        const hasId = !!String(entry.model || '').trim();
        const row = makeDiv('me-ml-row' + (isSelected ? ' active' : ''));
        row.dataset.modelId = entry.id;

        const main = createButton({
            label: hasId ? entry.model : '待填写模型 ID',
            appearance: 'plain',
            className: 'me-ml-main',
            onClick: () => callbacks.onSelect(entry.id),
        });
        main.title = hasId ? entry.model : '待填写模型 ID';
        const top = makeDiv('me-ml-top');
        const idEl = makeSpan('me-ml-id' + (hasId ? '' : ' is-empty'), hasId ? entry.model : '待填写模型 ID');
        top.appendChild(idEl);
        if (isDef) top.appendChild(makeSpan('me-ml-def', '默认'));
        const sub = makeDiv('me-ml-sub', modelMetaLine(entry));
        main.replaceChildren(top, sub);
        row.appendChild(main);

        if (!readOnly) {
            const acts = makeDiv('me-ml-acts');
            const star = createIconButton({
                icon: isDef ? 'star' : 'star-o',
                iconSize: 13,
                appearance: 'plain',
                className: 'me-ml-act me-ml-star' + (isDef ? ' on' : ''),
                accessibleName: isDef ? '当前默认模型' : '设为默认模型 ' + (entry.model || ''),
                tip: isDef ? '当前默认模型' : '设为默认模型',
                onClick: (event) => {
                    event.stopPropagation();
                    callbacks.onSetDefault(entry.id);
                },
            });
            const canDelete = models.length > 1;
            const del = createIconButton({
                icon: 'close',
                iconSize: 12,
                appearance: 'plain',
                className: 'me-ml-act me-ml-del',
                accessibleName: '删除模型 ' + (entry.model || ''),
                tip: canDelete ? '删除此模型' : '至少保留一个模型',
                disabled: !canDelete,
                onClick: (event) => {
                    event.stopPropagation();
                    callbacks.onDelete(entry.id);
                },
            });
            acts.append(star, del);
            row.appendChild(acts);
        }
        host.appendChild(row);
    }
}

export function createInlineActionButton(label: string, onClick: () => void, tip?: string) {
    const btn = createButton({label, appearance: 'plain', className: 'me-link-btn', tip, onClick});
    return btn;
}

export function createPullModelsButton(label: string, onClick: () => void) {
    const btn = createButton({
        label,
        appearance: 'plain',
        icon: 'refresh',
        iconSize: 13,
        className: 'me-btn me-btn-sm',
        onClick: () => onClick(),
    });
    return btn;
}

export function createNewAccountButton(onClick: () => void) {
    return createButton({
        label: '新建账号',
        icon: 'plus',
        iconSize: 13,
        className: 'me-btn me-btn-sm me-block-btn',
        onClick: () => onClick(),
    });
}

export function mountKeyCopyButton(
    host: HTMLElement | null,
    keyInput: HTMLInputElement | null,
    flash: (message: string, isError?: boolean) => void,
    goCopy?: (text: string) => Promise<void> | void,
) {
    const btn = createIconButton({
        icon: 'copy',
        iconSize: 14,
        appearance: 'plain',
        className: 'me-key-copy',
        accessibleName: '复制密钥',
        tip: '复制密钥',
        onClick: () => {
            void (async () => {
                const value = keyInput ? String(keyInput.value || '') : '';
                if (!value) {
                    flash('密钥框为空，没有可复制的密钥', true);
                    return;
                }
                const ok = await copyTextToClipboard(value, goCopy ? {goCopy} : {});
                flash(ok ? '密钥已复制到剪贴板' : '复制失败，请手动选中复制', !ok);
            })();
        },
    });
    if (host) {
        host.replaceChildren();
        host.appendChild(btn);
    }
    return {
        sync() {
            btn.disabled = !keyInput || !keyInput.value;
        },
    };
}

// 推理强度控件：档位少且短 → 分段器（隐藏下拉 wrap）；档位多 / 标签长 → 回退原生增强下拉（隐藏分段器）。
export function createEffortControl(options: {
    select: HTMLSelectElement | null;
    segHost: HTMLElement | null;
    selectWrap: HTMLElement | null;
}) {
    const seg = createSegmentedControl([], {
        value: '',
        semantics: 'radio',
        size: 'sm',
        block: true,
        ariaLabel: '推理强度',
        className: 'me-effort-seg',
        onChange: (value) => {
            const select = options.select;
            if (!select) return;
            select.value = value;
            select.dispatchEvent(new Event('change', {bubbles: true}));
        },
    });
    if (options.segHost) {
        options.segHost.replaceChildren();
        options.segHost.appendChild(seg.element);
    }
    let lastItemsSig = '';
    let lastDisabled: boolean | null = null;
    let lastUseSeg: boolean | null = null;
    return {
        sync(items: readonly EditorEffortOption[], value: string, disabled = false): boolean {
            const select = options.select;
            const actual = items.some(item => item.value === value) ? value : (items[0] ? items[0].value : '');
            const itemsSig = items.map(item => item.value + '\u0000' + item.label).join('\u0001');
            const useSeg = canUseEffortSegment(items);
            if (select) {
                if (select.dataset.optionsSig !== itemsSig) {
                    setSelectOptions(select, items.map(item => ({...item})));
                    select.dataset.optionsSig = itemsSig;
                }
                if (select.value !== actual) select.value = actual;
                select.disabled = !!disabled;
            }
            if (options.segHost && (lastUseSeg !== useSeg)) {
                options.segHost.classList.toggle('hidden', !useSeg);
                options.segHost.hidden = !useSeg;
            }
            if (options.selectWrap && (lastUseSeg !== useSeg)) {
                options.selectWrap.classList.toggle('hidden', useSeg);
                options.selectWrap.hidden = useSeg;
            }
            if (useSeg) {
                if (itemsSig !== lastItemsSig || select?.dataset.segValue !== actual) {
                    seg.setItems(items.map(item => ({value: item.value, label: item.label})), actual);
                    if (select) select.dataset.segValue = actual;
                }
                if (lastDisabled !== !!disabled) seg.setDisabled(!!disabled);
            } else if (select) {
                delete select.dataset.segValue;
            }
            lastItemsSig = itemsSig;
            lastDisabled = !!disabled;
            lastUseSeg = useSeg;
            return useSeg;
        },
        setDisabled(disabled: boolean) {
            const d = !!disabled;
            lastDisabled = d;
            seg.setDisabled(d);
            if (options.select) options.select.disabled = d;
        },
    };
}

// ---------- 账号级「隐私模式」共享表单行（主窗口与独立账号编辑器共用 #dlg-model-editor DOM） ----------

export type AccountPrivacyRowControls = {
    row: HTMLElement;
    switchControl: HTMLInputElement;
    levelControl: HTMLSelectElement;
    setLevel: (level: string) => void;
};

let cachedAccountPrivacyRow: AccountPrivacyRowControls | null = null;

/** 按固定 id 幂等创建/复用隐私模式行（插在「温度」行 #ai-opt-temp-field 之后、「高级连接设置」之前），绝不重复插入。 */
export function ensureAccountPrivacyRowControls(onOpenRules?: () => void): AccountPrivacyRowControls | null {
    if (typeof document === 'undefined' || !document?.createElement) return null;
    const tempAnchor = document.getElementById('ai-opt-temp-field')
        || document.getElementById('ai-opt-temp')?.closest('.me-field')
        || null;
    if (!tempAnchor || !tempAnchor.parentElement) return null;

    // 若旧挂载仍在其它位置，先统一归位到温度行正下方（幂等，不改变节点身份与已绑定监听）。
    const placeAfterTemp = (row: HTMLElement) => {
        if (row.previousElementSibling !== tempAnchor) tempAnchor.after(row);
    };

    if (cachedAccountPrivacyRow && cachedAccountPrivacyRow.row.isConnected !== false) {
        placeAfterTemp(cachedAccountPrivacyRow.row);
        return cachedAccountPrivacyRow;
    }
    const existing = document.getElementById('ai-privacy-account-row') as HTMLElement | null;
    if (existing) {
        const sw = existing.querySelector<HTMLInputElement>('input[type="checkbox"]');
        const lv = existing.querySelector<HTMLSelectElement>('select');
        if (sw && lv) {
            placeAfterTemp(existing);
            cachedAccountPrivacyRow = {
                row: existing, switchControl: sw, levelControl: lv,
                setLevel: (level: string) => { lv.value = level; refreshSelect(lv); },
            };
            return cachedAccountPrivacyRow;
        }
        existing.remove();
    }

    const row = document.createElement('div');
    row.className = 'me-field';
    row.id = 'ai-privacy-account-row';

    const labelRow = document.createElement('div');
    labelRow.className = 'me-f-label me-f-label-spread';
    const labelInline = document.createElement('span');
    labelInline.className = 'me-label-inline';
    const label = document.createElement('label');
    label.className = 'mcfg-label';
    label.textContent = '隐私模式';
    label.dataset.tip = '开启后，发往该模型账号的输入、历史与工具读取内容会自动脱敏；聊天界面与本地记录仍显示原文。';
    const hint = document.createElement('span');
    hint.className = 'me-f-hint';
    hint.textContent = '发往模型的内容自动脱敏，本地显示原文';
    labelInline.append(label, hint);

    const inlineCtl = document.createElement('span');
    inlineCtl.className = 'me-inline-check ai-privacy-account-controls';
    // 不传 mcfg-select 等框样式类：adoptNativeSelect 会把 sel.className 合并到外层 .set-select 上造成双框；
    // 自绘下拉本体已有 .set-select 标准外观，这里只挂宽度类。
    const levelSelect = createSelect({
        title: '隐私保护等级',
        options: [
            {value: 'l2', label: 'L2 全量出站'},
            {value: 'l1', label: 'L1 仅本条输入'},
            {value: 'l3', label: 'L3 严格门禁'},
        ],
        value: 'l2',
    });
    levelSelect.element.classList.add('ai-privacy-level-select');
    const sw = createSwitch({
        checked: false,
        title: '开启：发往该模型的内容自动脱敏；关闭：不写 privacy 键。开启 L3 后额外拦截 .env 等高敏文件读取并省略媒体。',
        attrs: {'aria-label': '账号隐私模式'},
    });
    // 与「完整 URL」右侧开关同尺寸（.me-switch 缩放规则）
    sw.element.classList.add('me-switch');
    inlineCtl.append(levelSelect.element, sw.element);
    if (onOpenRules) {
        // 不传 appearance:'plain'：使用标准 dlg-btn，与「测试连接」「拉取模型列表」按钮完全一致
        const rulesBtn = createButton({
            label: '识别规则…',
            className: 'ai-privacy-rules-btn',
            tip: '打开设置页「隐私」分区，单独开关各类识别规则与自定义词表',
            onClick: () => onOpenRules(),
        });
        inlineCtl.appendChild(rulesBtn);
    }

    labelRow.append(labelInline, inlineCtl);
    row.appendChild(labelRow);
    placeAfterTemp(row);

    cachedAccountPrivacyRow = {
        row,
        switchControl: sw.control,
        levelControl: levelSelect.control,
        setLevel: (level: string) => {
            levelSelect.control.value = level;
            refreshSelect(levelSelect.control);
        },
    };
    return cachedAccountPrivacyRow;
}
