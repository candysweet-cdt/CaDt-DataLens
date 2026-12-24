// ai-account-editor.ts：独立设置窗的模型账号编辑器——复用主窗口同一份 #dlg-model-editor 弹层 DOM。
//
// 只经页级窄端口 store（AIPageConfigStore）读写 AI 配置：密钥与请求头值不回显到 DOM，
// 测试连接 / 拉取模型列表也在 store 内部拼装请求配置。字段与主窗口模型账号编辑器保持一致：
// 账号（名称 / 协议 / 温度）、连接（地址 / 完整 URL / 密钥 / 代理 / 请求头 / 请求体覆盖）、
// 模型（条目 strip / 模型 ID / 上下文窗口 / 最大输出 / 频率上限 / 输入能力 / 推理模式与强度 /
// 扩展思考 / 备注）。
import {createButton, createCheckbox, createIconButton, createModal, createSelect, createTextarea, openModal, setSelectOptions, type ModalShell} from '../../core/ui/public.ts';
import {
    OPENAI_REASONING_LEVELS, REASONING_MODES, openaiReasoningLabel,
    normalizeReasoningMode, normalizeReasoningEffortForMode, parseReasoningCustom,
} from '../../core/reasoning/levels.ts';
import type {AIPageConfigStore} from '../../core/ai-settings/page-config-store.ts';
import type {AIAccountEditModel, AIAccountSaveInput} from '../../core/ai-settings/page-fields.ts';

type Deps = {
    store: AIPageConfigStore;
    flash: (message: string, isError?: boolean) => void;
    enhanceSelect?: () => void;
    onSaved?: (name: string) => void;
    onChanged?: () => void;
};

type Draft = {
    id: string | null;
    name: string;
    provider: string;
    baseURL: string;
    temperature: number;
    fullUrl: boolean;
    proxy: string;
    proxyURL: string;
    note: string;
    apiKey: string;
    clearKey: boolean;
    hasApiKey: boolean;
    extraBodyText: string;
    headersText: string;
    headerCount: number;
    grouped: boolean;
    groupId: string;
    groupName: string;
    modelEditable: boolean;
    models: AIAccountEditModel[];
    activeModelId: string;
};

const MODALITY_KEYS = ['text', 'image', 'video', 'audio'] as const;
const CONTEXT_MIN = 2048, CONTEXT_MAX = 8388608;
const OUTPUT_MIN = 1, OUTPUT_MAX = 2097152;

function defaultModel(): AIAccountEditModel {
    return {
        id: '', model: '', contextWindow: 262144, outputWindow: 65536, rpm: 0,
        modalities: {text: true, image: true, video: false, audio: false},
        reasoningMode: 'default', reasoningEffort: '', reasoningCustom: '',
        thinking: false, thinkingBudget: 8000, note: '',
    };
}

function parseTokenAmount(raw: string): number | null {
    const text = String(raw || '').trim().replace(/[,\s_]/g, '');
    if (!text) return null;
    const match = text.match(/^(\d+(?:\.\d+)?)([kKmM])?$/);
    if (!match) return null;
    const base = Number(match[1]);
    if (!Number.isFinite(base) || base <= 0) return null;
    const unit = (match[2] || '').toLowerCase();
    const scale = unit === 'k' ? 1024 : (unit === 'm' ? 1024 * 1024 : 1);
    return Math.max(1, Math.round(base * scale));
}

function formatTokenAmount(value: number): string {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n) || n <= 0) return '';
    if (n >= 1048576 && n % 1048576 === 0) return (n / 1048576) + 'M';
    if (n >= 1024 && n % 1024 === 0) return (n / 1024) + 'K';
    return String(n);
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
}

export function createAIAccountEditor(deps: Deps) {
    let shell: ModalShell | null = null;
    let draft: Draft | null = null;
    let bound = false;
    let saving = false;
    let newEntrySeq = 0;

    const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;

    function ensureShell() {
        if (shell) return shell;
        const card = byId<HTMLElement>('dlg-model-editor');
        if (!card) return null;
        const mask = byId<HTMLElement>('dlg-model-editor-mask');
        const body = card.querySelector<HTMLElement>('.dialog-body');
        if (!body) return null;
        shell = createModal({
            id: 'p5-settings-account-editor', mask: 'auto', keepContent: true, restoreFocus: true,
            reuseEl: {
                card,
                maskEl: mask || undefined,
                head: (card.querySelector('.dialog-head') as HTMLElement | null) || undefined,
                title: byId<HTMLElement>('dlg-model-title') || undefined,
                body,
                foot: (card.querySelector('.dialog-footer') as HTMLElement | null) || undefined,
            },
            onClose: () => { draft = null; return true; },
        });
        return shell;
    }

    function ensureDynamicControls() {
        const modeHost = byId<HTMLElement>('ai-opt-reasoning-mode-host');
        if (modeHost && !byId('ai-opt-reasoning-mode')) {
            const created = createSelect({
                id: 'ai-opt-reasoning-mode', title: '推理模式', className: 'mcfg-select',
                attrs: {'aria-label': '推理模式'},
                options: REASONING_MODES.map(mode => ({value: mode.id, label: mode.label})),
            });
            modeHost.appendChild(created.element);
        }
        const customHost = byId<HTMLElement>('ai-opt-reasoning-custom-host');
        if (customHost && !byId('ai-opt-reasoning-custom')) {
            const created = createTextarea({
                id: 'ai-opt-reasoning-custom', className: 'mcfg-input mcfg-textarea',
                rows: 4, spellcheck: false, autocomplete: 'off',
                placeholder: '{"levels":[{"id":"low","label":"低","body":{"reasoning_effort":"low"}}]}',
            });
            customHost.appendChild(created.element);
        }
        // 清除已保存密钥：独立窗不回显密钥，留空只表示保留原值，清除需要显式勾选。
        if (!byId('ai-opt-clearkey')) {
            const keyInput = byId<HTMLInputElement>('ai-opt-apikey');
            const control = keyInput?.closest('.mcfg-row')?.querySelector<HTMLElement>('.mcfg-control');
            if (control) {
                const cb = createCheckbox({id: 'ai-opt-clearkey', label: '清除已保存的密钥', checked: false});
                cb.element.id = 'ai-opt-clearkey-row';
                control.appendChild(cb.element);
            }
        }
        // 组内成员：模型清单归分组维护，与主窗口一致隐藏模型卡片，并说明所属分组。
        const modelCard = byId<HTMLElement>('ai-opt-model-card');
        if (modelCard && modelCard.parentElement && !byId('ai-opt-group-note')) {
            const note = document.createElement('div');
            note.id = 'ai-opt-group-note';
            note.className = 'mcfg-row';
            note.hidden = true;
            modelCard.parentElement.insertBefore(note, modelCard);
        }
    }

    function activeEntry(): AIAccountEditModel | null {
        if (!draft) return null;
        return draft.models.find(m => m.id === draft!.activeModelId) || draft.models[0] || null;
    }

    function setStatus(text: string, kind?: 'ok' | 'error') {
        const el = byId<HTMLElement>('ai-opt-status');
        if (!el) return;
        el.textContent = text;
        el.classList.toggle('ok', kind === 'ok');
        el.classList.toggle('error', kind === 'error');
    }

    function refreshReasoningOptions() {
        const select = byId<HTMLSelectElement>('ai-opt-reasoning');
        const entry = activeEntry();
        if (!select || !entry || !draft) return;
        const options: Array<{value: string; label: string}> = [{value: '', label: '自动（跟随模型默认）'}];
        if (draft.provider === 'anthropic') {
            options.push({value: 'low', label: '低'}, {value: 'medium', label: '中'}, {value: 'high', label: '高'});
        } else if (entry.reasoningMode === 'openai') {
            for (const id of OPENAI_REASONING_LEVELS) {
                if (id === 'none') continue;
                options.push({value: id, label: openaiReasoningLabel(id) || id});
            }
        } else if (entry.reasoningMode === 'custom') {
            const parsed = parseReasoningCustom(entry.reasoningCustom);
            if (!parsed.error) for (const level of parsed.levels) options.push({value: level.id, label: level.label});
        } else {
            options.push({value: 'low', label: '低'}, {value: 'medium', label: '中'}, {value: 'high', label: '高'});
        }
        const current = normalizeReasoningEffortForMode(entry.reasoningMode, entry.reasoningEffort, entry.reasoningCustom);
        if (current && !options.some(o => o.value === current)) {
            options.push({value: current, label: current});
        }
        setSelectOptions(select, options.map(o => ({...o, selected: o.value === current})));
    }

    function syncReasoningVisibility() {
        const entry = activeEntry();
        if (!entry || !draft) return;
        const customGroup = byId<HTMLElement>('ai-opt-reasoning-custom-group');
        if (customGroup) customGroup.classList.toggle('hidden', entry.reasoningMode !== 'custom');
        const thinkingLabel = byId<HTMLElement>('ai-opt-thinking-label');
        if (thinkingLabel) thinkingLabel.textContent = draft.provider === 'anthropic' ? '扩展思考' : '思考';
    }

    function renderEntries() {
        const host = byId<HTMLElement>('ai-opt-entries');
        const count = byId<HTMLElement>('ai-opt-model-count');
        if (!draft) return;
        const models = draft.models.filter(m => m.model.trim());
        if (count) count.textContent = String(models.length || draft.models.length);
        if (!host) return;
        host.innerHTML = '';
        for (const entry of draft.models) {
            if (!entry.model.trim()) continue;
            const active = entry.id === draft.activeModelId || (!draft.activeModelId && entry === draft.models[0]);
            const item = document.createElement('span');
            item.className = 'ai-entry-chip' + (active ? ' active' : '');
            const switchEntry = () => {
                if (!draft) return;
                draft.activeModelId = entry.id;
                syncModelFields();
                renderEntries();
            };
            item.addEventListener('click', switchEntry);
            const label = createButton({label: entry.model, appearance: 'plain', className: 'ai-entry-chip-main'});
            item.appendChild(label);
            if (draft.models.length > 1) {
                const remove = createIconButton({
                    icon: 'close', iconSize: 10, accessibleName: '删除模型 ' + entry.model,
                    appearance: 'plain', className: 'ai-entry-chip-x',
                    onClick: (event) => {
                        event.stopPropagation();
                        if (!draft || draft.models.length <= 1) return;
                        draft.models = draft.models.filter(m => m !== entry);
                        if (draft.activeModelId === entry.id) draft.activeModelId = draft.models[0].id;
                        syncModelFields();
                        renderEntries();
                    },
                });
                item.appendChild(remove);
            }
            host.appendChild(item);
        }
    }

    function syncModelFields() {
        const entry = activeEntry();
        if (!entry || !draft) return;
        const set = (id: string, value: string) => { const el = byId<HTMLInputElement | HTMLTextAreaElement>(id); if (el && document.activeElement !== el) el.value = value; };
        set('ai-opt-model', entry.model);
        set('ai-opt-context', formatTokenAmount(entry.contextWindow));
        set('ai-opt-maxtokens', formatTokenAmount(entry.outputWindow));
        set('ai-opt-rpm', entry.rpm > 0 ? String(entry.rpm) : '');
        set('ai-opt-note', entry.note);
        set('ai-opt-reasoning-custom', entry.reasoningCustom);
        const modeSelect = byId<HTMLSelectElement>('ai-opt-reasoning-mode');
        if (modeSelect) {
            setSelectOptions(modeSelect, REASONING_MODES.map(m => ({value: m.id, label: m.label, selected: m.id === entry.reasoningMode})));
        }
        const thinking = byId<HTMLInputElement>('ai-opt-thinking');
        if (thinking) thinking.checked = entry.thinking === true;
        const budget = byId<HTMLInputElement>('ai-opt-budget');
        if (budget) budget.value = String(entry.thinkingBudget);
        const modalities = byId<HTMLElement>('ai-opt-modalities');
        if (modalities) {
            for (const node of modalities.querySelectorAll<HTMLInputElement>('input[data-modality]')) {
                node.checked = entry.modalities[node.dataset.modality || ''] === true;
            }
        }
        refreshReasoningOptions();
        syncReasoningVisibility();
    }

    function fillForm() {
        if (!draft) return;
        const name = byId<HTMLInputElement>('ai-opt-name');
        if (name) name.value = draft.name;
        const title = byId<HTMLElement>('dlg-model-title');
        if (title) title.textContent = draft.id ? '编辑模型账号' : '新建模型账号';
        const provider = byId<HTMLSelectElement>('ai-opt-provider');
        if (provider) {
            setSelectOptions(provider, [
                {value: 'openai', label: 'Chat Completions（/chat/completions）', selected: draft.provider === 'openai'},
                {value: 'anthropic', label: 'Anthropic Messages（/v1/messages）', selected: draft.provider === 'anthropic'},
                {value: 'responses', label: 'Responses（/responses）', selected: draft.provider === 'responses'},
            ]);
        }
        const baseURL = byId<HTMLInputElement>('ai-opt-baseurl');
        if (baseURL) baseURL.value = draft.baseURL;
        const temp = byId<HTMLInputElement>('ai-opt-temp');
        if (temp) temp.value = String(draft.temperature);
        const tempVal = byId<HTMLElement>('ai-opt-temp-val');
        if (tempVal) tempVal.textContent = String(draft.temperature);
        const fullUrl = byId<HTMLInputElement>('ai-opt-fullurl');
        if (fullUrl) fullUrl.checked = draft.fullUrl;
        const apiKey = byId<HTMLInputElement>('ai-opt-apikey');
        if (apiKey) {
            apiKey.type = 'password';
            apiKey.value = '';
            apiKey.placeholder = draft.hasApiKey ? '已配置，留空保持不变' : '请输入 API Key';
        }
        const keyToggle = byId<HTMLElement>('ai-opt-key-toggle');
        if (keyToggle) {
            keyToggle.setAttribute('aria-pressed', 'false');
            keyToggle.setAttribute('aria-label', '显示密钥');
            keyToggle.dataset.tip = '显示密钥';
        }
        const proxy = byId<HTMLSelectElement>('ai-opt-proxy');
        const proxyURL = byId<HTMLInputElement>('ai-opt-proxy-url');
        const proxyMode = draft.proxy === 'direct' ? 'direct' : (draft.proxy && draft.proxy !== 'system' ? 'custom' : 'system');
        if (proxy) {
            setSelectOptions(proxy, [
                {value: 'system', label: '跟随系统', selected: proxyMode === 'system'},
                {value: 'direct', label: '直连', selected: proxyMode === 'direct'},
                {value: 'custom', label: '自定义', selected: proxyMode === 'custom'},
            ]);
        }
        if (proxyURL) {
            proxyURL.value = proxyMode === 'custom' ? draft.proxy : '';
            proxyURL.disabled = proxyMode !== 'custom';
        }
        const headers = byId<HTMLTextAreaElement>('ai-opt-headers');
        if (headers) {
            headers.value = '';
            headers.placeholder = draft.headerCount > 0
                ? '已配置 ' + draft.headerCount + ' 条（不回显）；留空保持不变，填写则替换，每行一条 Header-Name=value'
                : '每行一条：Header-Name=value';
        }
        const extraBody = byId<HTMLTextAreaElement>('ai-opt-extrabody');
        if (extraBody) extraBody.value = draft.extraBodyText;
        const modelCard = byId<HTMLElement>('ai-opt-model-card');
        if (modelCard) modelCard.style.display = draft.grouped ? 'none' : '';
        const groupNote = byId<HTMLElement>('ai-opt-group-note');
        if (groupNote) {
            groupNote.hidden = !draft.grouped;
            groupNote.textContent = draft.grouped
                ? '组内成员：模型清单由账号分组「' + (draft.groupName || '账号分组') + '」维护，在此只读。'
                : '';
        }
        const clearRow = byId<HTMLElement>('ai-opt-clearkey-row');
        if (clearRow) {
            clearRow.style.display = draft.hasApiKey ? '' : 'none';
            const clearControl = byId<HTMLInputElement>('ai-opt-clearkey');
            if (clearControl) clearControl.checked = false;
        }
        const catalogNote = byId<HTMLElement>('ai-opt-catalog-note');
        if (catalogNote) catalogNote.classList.add('hidden');
        const modelsBtn = byId<HTMLButtonElement>('ai-opt-models');
        if (modelsBtn) modelsBtn.disabled = draft.grouped;
        setStatus('未测试');
        syncModelFields();
        renderEntries();
    }

    function readDraftFromForm(): Draft | null {
        if (!draft) return null;
        const name = byId<HTMLInputElement>('ai-opt-name');
        if (name) draft.name = String(name.value || '');
        const provider = byId<HTMLSelectElement>('ai-opt-provider');
        if (provider) draft.provider = provider.value;
        const baseURL = byId<HTMLInputElement>('ai-opt-baseurl');
        if (baseURL) draft.baseURL = String(baseURL.value || '').trim();
        const temp = byId<HTMLInputElement>('ai-opt-temp');
        if (temp) draft.temperature = Math.min(2, Math.max(0, Number(temp.value) || 0));
        const fullUrl = byId<HTMLInputElement>('ai-opt-fullurl');
        if (fullUrl) draft.fullUrl = fullUrl.checked === true;
        const apiKey = byId<HTMLInputElement>('ai-opt-apikey');
        if (apiKey) draft.apiKey = String(apiKey.value || '');
        const clearKey = byId<HTMLInputElement>('ai-opt-clearkey');
        if (clearKey) draft.clearKey = clearKey.checked === true;
        const proxy = byId<HTMLSelectElement>('ai-opt-proxy');
        const proxyURL = byId<HTMLInputElement>('ai-opt-proxy-url');
        if (proxy) {
            if (proxy.value === 'system') draft.proxy = 'system';
            else if (proxy.value === 'direct') draft.proxy = 'direct';
            else draft.proxy = String(proxyURL?.value || '').trim() || 'http://';
        }
        const headers = byId<HTMLTextAreaElement>('ai-opt-headers');
        if (headers) draft.headersText = String(headers.value || '');
        const extraBody = byId<HTMLTextAreaElement>('ai-opt-extrabody');
        if (extraBody) draft.extraBodyText = String(extraBody.value || '');
        const note = byId<HTMLInputElement>('ai-opt-note');
        if (note) draft.note = String(note.value || '');
        const entry = activeEntry();
        if (entry) {
            const modelInput = byId<HTMLInputElement>('ai-opt-model');
            if (modelInput) entry.model = String(modelInput.value || '').trim();
            const rpm = byId<HTMLInputElement>('ai-opt-rpm');
            if (rpm) entry.rpm = clampInt(String(rpm.value || '').replace(/[^\d]/g, '') || 0, 0, 6000, 0);
            const budget = byId<HTMLInputElement>('ai-opt-budget');
            if (budget) entry.thinkingBudget = clampInt(budget.value, 1024, 393215, 8000);
            const thinking = byId<HTMLInputElement>('ai-opt-thinking');
            if (thinking) entry.thinking = thinking.checked === true;
            const custom = byId<HTMLTextAreaElement>('ai-opt-reasoning-custom');
            if (custom) entry.reasoningCustom = String(custom.value || '');
            const mode = byId<HTMLSelectElement>('ai-opt-reasoning-mode');
            if (mode) entry.reasoningMode = normalizeReasoningMode(mode.value);
            const effort = byId<HTMLSelectElement>('ai-opt-reasoning');
            if (effort) entry.reasoningEffort = effort.value;
        }
        return draft;
    }

    function buildSaveInput(d: Draft): AIAccountSaveInput {
        const models = d.modelEditable
            ? d.models.filter(m => m.model.trim()).map(m => ({
                id: m.id || undefined,
                model: m.model.trim(),
                contextWindow: m.contextWindow,
                outputWindow: m.outputWindow,
                rpm: m.rpm,
                modalities: {...m.modalities},
                reasoningMode: m.reasoningMode,
                reasoningEffort: m.reasoningEffort,
                reasoningCustom: m.reasoningCustom,
                thinking: m.thinking,
                thinkingBudget: m.thinkingBudget,
                note: m.note,
            }))
            : undefined;
        const input: AIAccountSaveInput = {
            id: d.id || undefined,
            name: d.name.trim(),
            provider: d.provider,
            baseURL: d.baseURL,
            apiKey: d.apiKey,
            clearKey: d.clearKey,
            temperature: d.temperature,
            fullUrl: d.fullUrl,
            proxy: d.proxy,
            note: d.note,
            extraBodyText: d.extraBodyText,
            models,
            activeModelId: d.activeModelId,
        };
        if (!d.id && d.groupId) input.groupId = d.groupId;
        if (d.headersText.trim()) input.headersText = d.headersText;
        return input;
    }

    function close() {
        shell?.close();
        draft = null;
    }

    async function save() {
        if (saving || !draft) return;
        const d = readDraftFromForm();
        if (!d) return;
        const name = d.name.trim();
        if (!name) { deps.flash('账号名称不能为空', true); return; }
        const entries = d.modelEditable ? d.models.filter(m => m.model.trim()) : [];
        if (d.modelEditable && !entries.length) { deps.flash('至少填写一个模型 ID', true); return; }
        if (d.modelEditable && entries.some(m => m.reasoningMode === 'custom' && m.reasoningCustom.trim() && parseReasoningCustom(m.reasoningCustom).error)) {
            deps.flash('自定义推理映射格式错误', true);
            return;
        }
        saving = true;
        try {
            const ok = await deps.store.saveAccount(buildSaveInput(d));
            if (!draft) return;
            if (ok) {
                deps.flash('模型账号已保存：' + name + (entries.length ? '（' + entries.length + ' 个模型）' : ''));
                deps.onSaved?.(name);
                close();
            } else {
                deps.onChanged?.();
            }
        } finally {
            saving = false;
        }
    }

    async function testConnection() {
        if (!draft) return;
        const d = readDraftFromForm();
        if (!d) return;
        setStatus('测试中…');
        const result = await deps.store.testAccount(buildSaveInput(d));
        setStatus(result.ok ? (result.message || '连接成功') : '失败：' + result.message, result.ok ? 'ok' : 'error');
    }

    async function pickModels() {
        if (!draft) return;
        const d = readDraftFromForm();
        if (!d) return;
        setStatus('获取中…');
        try {
            const list = await deps.store.listAccountModels(buildSaveInput(d));
            if (!list.length) { setStatus('未返回模型'); return; }
            setStatus('可用模型 ' + list.length + ' 个，勾选后添加', 'ok');
            const body = document.createElement('div');
            body.className = 'ai-account-model-picker';
            const checks: Array<{id: string; control: HTMLInputElement}> = [];
            for (const id of list) {
                const cb = createCheckbox({id: 'ai-account-pick-' + id, label: id, checked: false});
                checks.push({id, control: cb.control});
                body.appendChild(cb.element);
            }
            let dialog: {close: () => void} | null = null;
            const cancel = createButton({label: '取消', onClick: () => dialog?.close()});
            const ok = createButton({
                label: '添加', variant: 'primary',
                onClick: () => {
                    if (!draft) return;
                    const chosen = checks.filter(c => c.control.checked).map(c => c.id);
                    for (const id of chosen) {
                        if (draft.models.some(m => m.model.trim() === id)) continue;
                        const empty = draft.models.find(m => !m.model.trim());
                        if (empty) empty.model = id;
                        else {
                            const entry = defaultModel();
                            entry.id = 'new-' + (++newEntrySeq) + '-' + Date.now().toString(36);
                            entry.model = id;
                            draft.models.push(entry);
                        }
                    }
                    dialog?.close();
                    renderEntries();
                    syncModelFields();
                },
            });
            ok.id = 'ai-account-pick-ok';
            dialog = openModal(
                {id: 'p5-settings-account-model-picker', mask: 'auto', tier: 'modal'},
                {title: '选择要添加的模型', body, footer: [cancel, ok]},
            );
        } catch (error) {
            setStatus('失败：' + (error && typeof error === 'object' && 'message' in error ? String((error as {message?: unknown}).message) : String(error)), 'error');
        }
    }

    function bind() {
        if (bound) return;
        bound = true;
        const on = <T extends HTMLElement>(id: string, type: string, fn: (el: T, ev: Event) => void) => {
            const el = byId<T>(id);
            if (el) el.addEventListener(type, ev => fn(el, ev));
        };
        on<HTMLInputElement>('ai-opt-name', 'input', (el) => { if (draft) draft.name = el.value; });
        on<HTMLSelectElement>('ai-opt-provider', 'change', (el) => {
            if (!draft) return;
            draft.provider = el.value;
            refreshReasoningOptions();
            syncReasoningVisibility();
        });
        on<HTMLInputElement>('ai-opt-temp', 'input', (el) => {
            if (!draft) return;
            draft.temperature = Math.min(2, Math.max(0, Number(el.value) || 0));
            const val = byId<HTMLElement>('ai-opt-temp-val');
            if (val) val.textContent = String(draft.temperature);
        });
        on<HTMLInputElement>('ai-opt-baseurl', 'input', (el) => { if (draft) draft.baseURL = el.value; });
        on<HTMLInputElement>('ai-opt-fullurl', 'change', (el) => { if (draft) draft.fullUrl = el.checked; });
        on<HTMLInputElement>('ai-opt-apikey', 'input', (el) => { if (draft) draft.apiKey = el.value; });
        on<HTMLInputElement>('ai-opt-clearkey', 'change', (el) => { if (draft) draft.clearKey = el.checked; });
        on<HTMLElement>('ai-opt-key-toggle', 'click', () => {
            const key = byId<HTMLInputElement>('ai-opt-apikey');
            const toggle = byId<HTMLElement>('ai-opt-key-toggle');
            if (!key) return;
            const show = key.type === 'password';
            key.type = show ? 'text' : 'password';
            toggle?.setAttribute('aria-pressed', show ? 'true' : 'false');
            toggle?.setAttribute('aria-label', show ? '隐藏密钥' : '显示密钥');
        });
        on<HTMLSelectElement>('ai-opt-proxy', 'change', (el) => {
            const url = byId<HTMLInputElement>('ai-opt-proxy-url');
            if (url) url.disabled = el.value !== 'custom';
            if (draft) draft.proxy = el.value === 'custom' ? (String(url?.value || '').trim() || 'http://') : el.value;
        });
        on<HTMLInputElement>('ai-opt-proxy-url', 'input', (el) => {
            if (draft && byId<HTMLSelectElement>('ai-opt-proxy')?.value === 'custom') draft.proxy = el.value.trim();
        });
        on<HTMLTextAreaElement>('ai-opt-headers', 'input', (el) => { if (draft) draft.headersText = el.value; });
        on<HTMLTextAreaElement>('ai-opt-extrabody', 'input', (el) => { if (draft) draft.extraBodyText = el.value; });
        on<HTMLInputElement>('ai-opt-model', 'input', (el) => {
            const entry = activeEntry();
            if (!entry) return;
            entry.model = el.value.trim();
            renderEntries();
        });
        on<HTMLInputElement>('ai-opt-context', 'change', (el) => {
            const entry = activeEntry();
            if (!entry) return;
            const parsed = parseTokenAmount(el.value);
            entry.contextWindow = clampInt(parsed != null ? parsed : el.value, CONTEXT_MIN, CONTEXT_MAX, entry.contextWindow);
            el.value = formatTokenAmount(entry.contextWindow);
        });
        on<HTMLInputElement>('ai-opt-maxtokens', 'change', (el) => {
            const entry = activeEntry();
            if (!entry) return;
            const parsed = parseTokenAmount(el.value);
            entry.outputWindow = clampInt(parsed != null ? parsed : el.value, OUTPUT_MIN, OUTPUT_MAX, entry.outputWindow);
            el.value = formatTokenAmount(entry.outputWindow);
        });
        on<HTMLInputElement>('ai-opt-rpm', 'change', (el) => {
            const entry = activeEntry();
            if (!entry) return;
            entry.rpm = clampInt(String(el.value || '').replace(/[^\d]/g, '') || 0, 0, 6000, 0);
            el.value = entry.rpm > 0 ? String(entry.rpm) : '';
        });
        on<HTMLInputElement>('ai-opt-note', 'input', (el) => {
            const entry = activeEntry();
            if (entry) entry.note = el.value.trim();
        });
        on<HTMLInputElement>('ai-opt-budget', 'change', (el) => {
            const entry = activeEntry();
            if (!entry) return;
            entry.thinkingBudget = clampInt(el.value, 1024, 393215, 8000);
            el.value = String(entry.thinkingBudget);
        });
        on<HTMLInputElement>('ai-opt-thinking', 'change', (el) => {
            const entry = activeEntry();
            if (entry) entry.thinking = el.checked;
        });
        on<HTMLElement>('ai-opt-modalities', 'change', () => {
            const entry = activeEntry();
            const host = byId<HTMLElement>('ai-opt-modalities');
            if (!entry || !host) return;
            for (const node of host.querySelectorAll<HTMLInputElement>('input[data-modality]')) {
                entry.modalities[node.dataset.modality || ''] = node.checked;
            }
        });
        on<HTMLSelectElement>('ai-opt-reasoning-mode', 'change', (el) => {
            const entry = activeEntry();
            if (!entry) return;
            entry.reasoningMode = normalizeReasoningMode(el.value);
            entry.reasoningEffort = '';
            refreshReasoningOptions();
            syncReasoningVisibility();
        });
        on<HTMLTextAreaElement>('ai-opt-reasoning-custom', 'input', (el) => {
            const entry = activeEntry();
            if (!entry) return;
            entry.reasoningCustom = el.value;
            refreshReasoningOptions();
        });
        on<HTMLSelectElement>('ai-opt-reasoning', 'change', (el) => {
            const entry = activeEntry();
            if (entry) entry.reasoningEffort = el.value;
        });
        on<HTMLElement>('ai-opt-entry-add', 'click', () => {
            if (!draft) return;
            let entry = draft.models.find(m => !m.model.trim());
            if (!entry) {
                entry = defaultModel();
                entry.id = 'new-' + (++newEntrySeq) + '-' + Date.now().toString(36);
                draft.models.push(entry);
            }
            draft.activeModelId = entry.id;
            syncModelFields();
            renderEntries();
            const input = byId<HTMLInputElement>('ai-opt-model');
            input?.focus();
        });
        on<HTMLElement>('ai-opt-test', 'click', () => { void testConnection(); });
        on<HTMLElement>('ai-opt-models', 'click', () => { void pickModels(); });
        on<HTMLElement>('ai-model-editor-save', 'click', () => { void save(); });
        on<HTMLElement>('ai-model-editor-cancel', 'click', () => close());
        on<HTMLElement>('ai-model-editor-close', 'click', () => close());
    }

    function open(accountId: string | null, opts?: {groupId?: string}) {
        if (!deps.store.isLoaded()) {
            deps.flash('AI 配置尚未成功读取，无法编辑账号；请先重试读取。', true);
            return;
        }
        const existing = accountId ? deps.store.accountForEdit(accountId) : null;
        if (accountId && !existing) {
            deps.flash('账号不存在或已被删除', true);
            return;
        }
        const models = existing && existing.models.length
            ? existing.models.map(m => ({...m, modalities: {...m.modalities}}))
            : [defaultModel()];
        const fresh = existing || null;
        const newGroupId = !fresh && opts && opts.groupId ? String(opts.groupId) : '';
        const newGroup = newGroupId
            ? deps.store.accountList().groups.find(group => group.id === newGroupId) || null
            : null;
        if (newGroupId && !newGroup) {
            deps.flash('账号分组不存在或已被删除', true);
            return;
        }
        const defaultName = '账号 ' + (deps.store.getPageConfig().accountSummaries.length + 1);
        draft = {
            id: fresh ? fresh.id : null,
            name: fresh ? fresh.name : defaultName,
            provider: fresh ? fresh.provider : 'openai',
            baseURL: fresh ? fresh.baseURL : '',
            temperature: fresh ? fresh.temperature : 0.7,
            fullUrl: fresh ? fresh.fullUrl : false,
            proxy: fresh ? fresh.proxy : '',
            proxyURL: fresh && fresh.proxy && fresh.proxy !== 'system' && fresh.proxy !== 'direct' ? fresh.proxy : '',
            note: fresh ? fresh.note : '',
            apiKey: '',
            clearKey: false,
            hasApiKey: fresh ? fresh.hasApiKey : false,
            extraBodyText: fresh ? fresh.extraBodyText : '',
            headersText: '',
            headerCount: fresh ? fresh.headerCount : 0,
            grouped: fresh ? fresh.grouped : !!newGroup,
            groupId: fresh ? '' : newGroupId,
            groupName: fresh ? fresh.groupName : (newGroup ? newGroup.name : ''),
            modelEditable: fresh ? fresh.modelEditable : !newGroup,
            models,
            activeModelId: fresh && fresh.activeModelId ? fresh.activeModelId : models[0].id,
        };
        ensureDynamicControls();
        bind();
        const editorShell = ensureShell();
        if (!editorShell) {
            deps.flash('找不到模型账号编辑器，请在来源窗口编辑。', true);
            draft = null;
            return;
        }
        fillForm();
        deps.enhanceSelect?.();
        editorShell.open({body: []});
        window.setTimeout(() => {
            const name = byId<HTMLInputElement>('ai-opt-name');
            if (name) { name.focus(); name.select(); }
        }, 50);
    }

    return {open, close};
}
