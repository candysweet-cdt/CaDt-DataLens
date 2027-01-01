// ai-account-editor.ts：独立设置窗的模型账号编辑器——复用主窗口同一份 #dlg-model-editor 弹层 DOM。
//
// 经页级窄端口 store（AIPageConfigStore）读写配置：账号视图本身保持脱敏，编辑器打开时单独调
// accountSecretForEdit 把密钥与请求头回填进输入框（方便复制；清空输入框并保存即删除密钥 / 请求头）。
// 会话内维护多份内存草稿：切换左侧供应商时未保存的改动不丢，点「保存」一次性串行 CAS 落盘，
// 点「取消 / 关闭」丢弃全部未保存草稿。与主窗口共用 account-editor-view 的列表 / 分段器 / 密钥复制组件。
import {
    createButton, createCheckbox, createInput, createModal, createSelect, createTextarea,
    openModal, setSelectOptions, type ModalShell,
} from '../../core/ui/public.ts';
import {
    REASONING_MODES, normalizeReasoningMode, parseReasoningCustom,
} from '../../core/reasoning/levels.ts';
import {
    EDITOR_CONTEXT_MAX, EDITOR_CONTEXT_MIN, EDITOR_OUTPUT_MAX, EDITOR_OUTPUT_MIN,
    baseUrlPlaceholder, clampEditorInt, createDefaultEditorModel, editorEffortOptions,
    editorWindowValue, exactTokenLabel, formatTokenAmount,
} from '../../core/ai-settings/account-editor-model.ts';
import {
    createAccountWebSocketSwitch, createEffortControl, createInlineActionButton, createNewAccountButton, createPullModelsButton,
    ensureAccountPrivacyRowControls,
    mountEditorViewSegment, mountKeyCopyButton, mountModelSearch, mountSupplierSearch,
    renderModelListRows, renderSupplierList,
} from '../../core/ai-settings/account-editor-view.ts';
import {normalizePrivacyLevel, type PrivacyLevel} from '../../core/ai-settings/privacy-policy.ts';
import type {AIPageConfigStore} from '../../core/ai-settings/page-config-store.ts';
import type {AIAccountEditModel, AIAccountEditView, AIAccountSaveInput} from '../../core/ai-settings/page-fields.ts';

type Deps = {
    store: AIPageConfigStore;
    flash: (message: string, isError?: boolean) => void;
    enhanceSelect?: () => void;
    onSaved?: (name: string) => void;
    onChanged?: () => void;
    goCopy?: (text: string) => Promise<void> | void;
    openDir?: () => void | Promise<void>;
    /** 模型目录 v2 当前表提供的平台键（平台下拉；缺省只列「通用」+ 账号旧值）。 */
    catalogPlatforms?: () => string[];
};

type Draft = {
    key: string;
    id: string | null;
    dirty: boolean;
    name: string;
    provider: string;
    /** 模型目录 v2 平台键（空串 = 通用）；仅当配置页视图支持该字段时可编辑。 */
    catalogPlatform: string;
    catalogPlatformEditable: boolean;
    baseURL: string;
    temperature: number;
    fullUrl: boolean;
    preferWebSocket: boolean;
    privacyEnabled: boolean;
    privacyLevel: PrivacyLevel;
    proxy: string;
    accountNote: string;
    apiKey: string;
    extraBodyText: string;
    systemPromptInject: string;
    headersText: string;
    grouped: boolean;
    groupId: string;
    groupName: string;
    modelEditable: boolean;
    models: AIAccountEditModel[];
    selectedModelId: string;
    defaultModelId: string;
};

function defaultModel(id?: string): AIAccountEditModel {
    return createDefaultEditorModel(id || '');
}

function copyModel(m: AIAccountEditModel): AIAccountEditModel {
    return {...m, modalities: {...m.modalities}};
}

export function createAIAccountEditor(deps: Deps) {
    let shell: ModalShell | null = null;
    let draft: Draft | null = null;
    const sessionDrafts = new Map<string, Draft>();
    let currentKey = '';
    let viewTab: 'account' | 'models' = 'models';
    let supplierQuery = '';
    let modelQuery = '';
    let bound = false;
    let chromeBound = false;
    let saving = false;
    let newEntrySeq = 0;
    let draftSeq = 0;
    let switchToken = 0;
    let tabsCtl: ReturnType<typeof mountEditorViewSegment> | null = null;
    let effortCtl: ReturnType<typeof createEffortControl> | null = null;
    let webSocket: ReturnType<typeof createAccountWebSocketSwitch> | null = null;
    let keyCopy: {sync: () => void} | null = null;
    let acctModelsBtn: HTMLButtonElement | null = null;

    const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T | null;

    function showNode(el: HTMLElement | null, visible: boolean) {
        if (!el) return;
        el.hidden = !visible;
        el.classList.toggle('hidden', !visible);
    }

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
            onClose: () => { resetSession(); return true; },
        });
        return shell;
    }

    function resetSession() {
        switchToken++;
        draft = null;
        sessionDrafts.clear();
        currentKey = '';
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
        const systemInjectHost = byId<HTMLElement>('ai-opt-sysinject-host');
        if (systemInjectHost && !byId('ai-opt-sysinject')) {
            const created = createTextarea({
                id: 'ai-opt-sysinject', className: 'mcfg-input mcfg-textarea', rows: 3,
                spellcheck: false, autocomplete: 'off',
                placeholder: "例如：You are Claude Code, Anthropic's official CLI for Claude.",
            });
            systemInjectHost.appendChild(created.element);
        }
        // 旧版「清除密钥」勾选已废弃：密钥直接回填，清空输入框保存即清除。
        byId('ai-opt-clearkey-row')?.remove();
        byId('ai-opt-clearkey')?.remove();
        // 模型平台下拉（模型目录 v2 的 catalogPlatform）：动态挂到「接口协议」字段后
        // （与主窗口同款 #dlg-model-editor 模板；index.html 静态模板不在本批改动面）。
        ensureCatalogPlatformField();
        const baseURL = byId('ai-opt-baseurl');
        if (baseURL && !webSocket) {
            webSocket = createAccountWebSocketSwitch('standalone', enabled => {
                if (!draft) return;
                draft.preferWebSocket = enabled;
                draft.dirty = true;
            });
            baseURL.after(webSocket.row);
        }
    }

    function ensureCatalogPlatformField() {
        const provider = byId<HTMLSelectElement>('ai-opt-provider');
        if (!provider || byId('ai-opt-catalog-platform')) return;
        const field = document.createElement('div');
        field.className = 'me-field';
        field.id = 'ai-opt-catalog-platform-field';
        const labelRow = document.createElement('div');
        labelRow.className = 'me-f-label';
        const label = document.createElement('label');
        label.className = 'mcfg-label';
        label.setAttribute('for', 'ai-opt-catalog-platform');
        label.textContent = '模型平台';
        const hint = document.createElement('span');
        hint.className = 'me-f-hint';
        hint.id = 'ai-opt-catalog-platform-hint';
        labelRow.append(label, hint);
        const select = createSelect({
            id: 'ai-opt-catalog-platform', title: '模型平台', className: 'mcfg-select',
            options: [{value: '', label: '通用（按模型 ID 匹配）'}],
        });
        field.append(labelRow, select.element);
        const anchor = typeof provider.closest === 'function' ? provider.closest('.me-field') : null;
        if (anchor && anchor.parentElement) anchor.after(field);
        else if (provider.parentElement) provider.parentElement.insertBefore(field, provider);
    }

    /** 平台下拉选项：只列当前表提供的键及「通用」；旧值不在表内保留并提示。 */
    function platformChoices(current: string): {options: Array<{value: string; label: string}>; missing: boolean; value: string} {
        const list = (typeof deps.catalogPlatforms === 'function' ? deps.catalogPlatforms() : [])
            .map(platform => String(platform || '').trim().toLowerCase()).filter(Boolean);
        const raw = String(current || '').trim();
        const key = raw.toLowerCase();
        const options: Array<{value: string; label: string}> = [{value: '', label: '通用（按模型 ID 匹配）'}];
        for (const platform of list) options.push({value: platform, label: platform});
        const included = !key || list.includes(key);
        let value = '';
        if (key) value = included ? list[list.indexOf(key)] : raw;
        if (!included) options.push({value: raw, label: raw + '（当前表未收录）'});
        return {options, missing: !included, value};
    }

    function syncCatalogPlatformField() {
        const field = byId<HTMLElement>('ai-opt-catalog-platform-field');
        const select = byId<HTMLSelectElement>('ai-opt-catalog-platform');
        if (!field || !select) return;
        // 配置页视图尚未暴露 catalogPlatform（窄端口白名单未加时）不显示该字段，避免看起来能存其实存不下
        const editable = !!draft && draft.catalogPlatformEditable;
        showNode(field, editable);
        if (!draft || !editable) return;
        const choices = platformChoices(draft.catalogPlatform);
        setSelectOptions(select, choices.options);
        select.value = choices.value;
        const hint = byId('ai-opt-catalog-platform-hint');
        if (hint) hint.textContent = choices.missing ? '当前值不在配置表内，已保留原值' : '';
    }

    function ensureChrome() {
        effortCtl = effortCtl || createEffortControl({
            select: byId<HTMLSelectElement>('ai-opt-reasoning'),
            segHost: byId('ai-opt-effort-seg-host'),
            selectWrap: byId('ai-opt-reasoning-select-wrap'),
        });
        keyCopy = keyCopy || mountKeyCopyButton(
            byId('ai-key-copy-host'), byId<HTMLInputElement>('ai-opt-apikey'),
            (message, isError) => deps.flash(message, isError), deps.goCopy,
        );
        if (chromeBound) {
            tabsCtl?.segment.refreshThumb();
            return;
        }
        chromeBound = true;
        tabsCtl = mountEditorViewSegment(byId('ai-model-view-seg-host'), (tab) => setViewTab(tab));
        mountSupplierSearch(byId('ai-account-search-host'), (q) => {
            supplierQuery = q;
            renderSupplierRows();
        });
        mountModelSearch(byId('ai-model-search-host'), (q) => {
            modelQuery = q;
            renderModelRows();
        });
        const newHost = byId('ai-account-new-host');
        if (newHost) {
            newHost.replaceChildren(createNewAccountButton(() => addSessionDraft()));
        }
        const gotoHost = byId('ai-goto-models-host');
        if (gotoHost) gotoHost.replaceChildren(createInlineActionButton('模型列表', () => setViewTab('models')));
        const defHost = byId('ai-opt-detail-actions-host');
        if (defHost) defHost.replaceChildren(createInlineActionButton('设为默认', () => {
            if (draft && draft.modelEditable) setDefaultModel(draft.selectedModelId);
        }));
        const acctModelsHost = byId('ai-opt-models-acct-host');
        if (acctModelsHost) {
            acctModelsBtn = createPullModelsButton('拉取模型列表', () => { void pickModels(); });
            acctModelsBtn.id = 'ai-opt-models-acct';
            acctModelsHost.replaceChildren(acctModelsBtn);
        }
        const dirHost = byId('ai-dir-open-host');
        if (dirHost && deps.openDir) {
            dirHost.replaceChildren(createButton({
                label: '应用数据目录', icon: 'folder', iconSize: 14, className: 'dlg-btn me-dir-btn',
                tip: '在文件资源管理器中打开应用数据目录',
                onClick: () => { void deps.openDir?.(); },
            }));
        }
        tabsCtl.segment.refreshThumb();
    }

    function setViewTab(tab: 'account' | 'models') {
        viewTab = tab;
        tabsCtl?.setTab(tab, true);
        showNode(byId('me-account-view'), tab === 'account');
        showNode(byId('me-models-view'), tab === 'models');
        if (tab === 'account') renderSupplierRows();
    }

    function activeEntry(d: Draft | null = draft): AIAccountEditModel | null {
        if (!d) return null;
        return d.models.find(m => m.id === d.selectedModelId) || d.models[0] || null;
    }

    function setStatus(text: string, kind?: 'ok' | 'error') {
        const el = byId<HTMLElement>('ai-opt-status');
        if (!el) return;
        el.textContent = text;
        el.classList.toggle('ok', kind === 'ok');
        el.classList.toggle('error', kind === 'error');
    }

    function resetTestStatus() {
        setStatus('未测试');
        const apiKey = byId<HTMLInputElement>('ai-opt-apikey');
        if (apiKey) apiKey.type = 'password';
        const keyToggle = byId('ai-opt-key-toggle');
        if (keyToggle) {
            keyToggle.setAttribute('aria-pressed', 'false');
            keyToggle.setAttribute('aria-label', '显示密钥');
            keyToggle.dataset.tip = '显示密钥';
        }
    }

    function markDirty() {
        if (draft) draft.dirty = true;
    }

    function nextDraftName(): string {
        const names = new Set<string>();
        for (const a of deps.store.accountList().accounts) names.add(a.name);
        for (const d of sessionDrafts.values()) names.add(d.name);
        let n = names.size + 1;
        while (names.has('账号 ' + n)) n++;
        return '账号 ' + n;
    }

    function nextModelId(): string {
        newEntrySeq++;
        return 'draft-m-' + Date.now().toString(36) + '-' + newEntrySeq;
    }

    function siblingGroupModels(groupId: string): AIAccountEditModel[] {
        if (!groupId) return [];
        const sibling = deps.store.accountList().accounts.find(a => a.groupId === groupId);
        if (!sibling) return [];
        const view = deps.store.accountForEdit(sibling.id);
        return view ? view.models.map(copyModel) : [];
    }

    function viewSupportsCatalogPlatform(view: AIAccountEditView | null | undefined): boolean {
        return !!view && Object.prototype.hasOwnProperty.call(view, 'catalogPlatform');
    }

    /** 新建账号没有编辑视图可探：看已存在账号的视图是否带 catalogPlatform 字段。 */
    function storeSupportsCatalogPlatform(): boolean {
        const accounts = deps.store.accountList().accounts || [];
        for (const item of accounts) {
            const view = deps.store.accountForEdit(item.id);
            if (view) return viewSupportsCatalogPlatform(view);
        }
        return false;
    }

    function draftFromView(view: AIAccountEditView, secret: {apiKey: string; headersText: string} | null, groupId: string): Draft {
        const models = view.models.length
            ? view.models.map(copyModel)
            : (view.modelEditable ? [defaultModel(nextModelId())] : []);
        const defaultModelId = models.some(m => m.id === view.activeModelId)
            ? view.activeModelId : (models[0] ? models[0].id : '');
        const rawPlatform = (view as AIAccountEditView & {catalogPlatform?: unknown}).catalogPlatform;
        const platformText = typeof rawPlatform === 'string' ? rawPlatform.trim() : '';
        return {
            key: view.id,
            id: view.id,
            dirty: false,
            name: view.name,
            provider: view.provider,
            // 与下拉选值对齐：表内键（大小写规范）取表键，表外旧值原样保留
            catalogPlatform: platformChoices(platformText).value,
            catalogPlatformEditable: viewSupportsCatalogPlatform(view),
            baseURL: view.baseURL,
            temperature: view.temperature,
            fullUrl: view.fullUrl,
            preferWebSocket: view.preferWebSocket === true,
            privacyEnabled: view.privacyEnabled === true,
            privacyLevel: normalizePrivacyLevel(view.privacyLevel),
            proxy: view.proxy || 'system',
            accountNote: view.note || '',
            apiKey: secret ? secret.apiKey : '',
            extraBodyText: view.extraBodyText || '',
            systemPromptInject: view.systemPromptInject || '',
            headersText: secret ? secret.headersText : '',
            grouped: view.grouped,
            groupId,
            groupName: view.groupName,
            modelEditable: view.modelEditable,
            models,
            selectedModelId: defaultModelId,
            defaultModelId,
        };
    }

    function freshDraft(opts?: {groupId?: string}): Draft | null {
        const groupId = opts && opts.groupId ? String(opts.groupId) : '';
        const newGroup = groupId
            ? deps.store.accountList().groups.find(g => g.id === groupId) || null
            : null;
        if (groupId && !newGroup) {
            deps.flash('账号分组不存在或已被删除', true);
            return null;
        }
        const groupModels = groupId ? siblingGroupModels(groupId) : [];
        const models = groupId ? groupModels : [defaultModel(nextModelId())];
        const firstId = models[0] ? models[0].id : '';
        const key = 'draft-' + (++draftSeq);
        return {
            key,
            id: null,
            dirty: true,
            name: nextDraftName(),
            provider: 'openai',
            catalogPlatform: '',
            catalogPlatformEditable: storeSupportsCatalogPlatform(),
            baseURL: '',
            temperature: 0.7,
            fullUrl: false,
            preferWebSocket: false,
            privacyEnabled: false,
            privacyLevel: 'l2',
            proxy: 'system',
            accountNote: '',
            apiKey: '',
            extraBodyText: '',
            systemPromptInject: '',
            headersText: '',
            grouped: !!groupId,
            groupId,
            groupName: newGroup ? newGroup.name : '',
            modelEditable: !groupId,
            models,
            selectedModelId: firstId,
            defaultModelId: firstId,
        };
    }

    function renderSupplierRows() {
        const items: Array<{id: string; name: string; provider: string; modelCount: number; hasKey: boolean; isNew?: boolean}> = [];
        const summaries = deps.store.accountList().accounts;
        for (const s of summaries) {
            const cached = sessionDrafts.get(s.id);
            if (cached) {
                items.push({
                    id: s.id, name: cached.name, provider: cached.provider,
                    modelCount: cached.models.length, hasKey: cached.apiKey.trim() !== '', isNew: cached.dirty,
                });
            } else {
                items.push({
                    id: s.id, name: s.name, provider: s.provider,
                    modelCount: s.modelCount, hasKey: s.hasApiKey,
                });
            }
        }
        for (const d of sessionDrafts.values()) {
            if (d.id !== null) continue;
            items.push({
                id: d.key, name: d.name, provider: d.provider,
                modelCount: d.models.length, hasKey: d.apiKey.trim() !== '', isNew: true,
            });
        }
        const count = byId('ai-opt-account-count');
        if (count) count.textContent = String(items.length);
        renderSupplierList(byId('ai-opt-supplier-list'), items, currentKey, supplierQuery, (id) => {
            void switchToAccount(id);
        });
    }

    function renderModelRows() {
        const count = byId('ai-opt-model-count');
        const models = draft ? draft.models : [];
        if (count) count.textContent = String(models.length);
        tabsCtl?.setModelCount(models.length);
        if (!draft) return;
        renderModelListRows(
            byId('ai-opt-entries'), models, draft.selectedModelId, draft.defaultModelId, modelQuery,
            !draft.modelEditable,
            {
                onSelect: (id) => {
                    if (!draft) return;
                    draft.selectedModelId = id;
                    syncModelFields();
                    renderModelRows();
                },
                onSetDefault: (id) => setDefaultModel(id),
                onDelete: (id) => {
                    if (!draft || !draft.modelEditable || draft.models.length <= 1) return;
                    draft.models = draft.models.filter(m => m.id !== id);
                    if (draft.selectedModelId === id) draft.selectedModelId = draft.models[0] ? draft.models[0].id : '';
                    if (draft.defaultModelId === id) draft.defaultModelId = draft.models[0] ? draft.models[0].id : '';
                    markDirty();
                    syncModelFields();
                    renderModelRows();
                },
            },
        );
        syncModelScope();
    }

    function setDefaultModel(id: string) {
        if (!draft || !draft.modelEditable) return;
        if (!draft.models.some(m => m.id === id)) return;
        draft.defaultModelId = id;
        markDirty();
        renderModelRows();
    }

    function syncModelScope() {
        const readOnly = !draft || !draft.modelEditable;
        const fs = byId<HTMLFieldSetElement>('ai-opt-model-fields-fs');
        if (fs) fs.disabled = readOnly;
        showNode(byId('ai-opt-group-note'), readOnly);
        const gname = byId('ai-opt-group-name');
        if (gname) gname.textContent = draft && draft.groupName ? draft.groupName : '账号分组';
        showNode(byId('ai-opt-models-toolbar'), !readOnly);
        showNode(byId('ai-opt-group-toolbar-note'), readOnly);
        showNode(byId('ai-opt-detail-actions-host'), !readOnly);
        const isDef = !!draft && !!activeEntry(draft) && activeEntry(draft)!.id === draft.defaultModelId;
        showNode(byId('ai-opt-detail-default-tag'), isDef);
        const sub = byId('ai-opt-detail-sub');
        if (sub) sub.textContent = readOnly ? '只读预览 · 点击左侧模型切换查看' : '窗口与能力按模型单独生效';
        if (acctModelsBtn) acctModelsBtn.disabled = !draft || readOnly;
        const modelsBtn = byId<HTMLButtonElement>('ai-opt-models');
        if (modelsBtn) modelsBtn.disabled = !draft || readOnly;
        const entryAdd = byId<HTMLButtonElement>('ai-opt-entry-add');
        if (entryAdd) entryAdd.disabled = !draft || readOnly;
    }

    function refreshTempAvailability() {
        const entry = activeEntry();
        const tempOff = !!draft && draft.provider === 'anthropic' && entry && entry.thinking === true;
        const temp = byId<HTMLInputElement>('ai-opt-temp');
        if (temp) temp.disabled = !draft || !!tempOff;
        showNode(byId('ai-opt-temp-na'), !!tempOff);
    }

    function refreshWindowHints() {
        const entry = activeEntry();
        const ctx = byId('ai-opt-context-human');
        const out = byId('ai-opt-maxtokens-human');
        if (ctx) ctx.textContent = entry ? exactTokenLabel(entry.contextWindow) : '—';
        if (out) out.textContent = entry ? exactTokenLabel(entry.outputWindow) : '—';
    }

    function syncEffortControl() {
        const entry = activeEntry();
        const select = byId<HTMLSelectElement>('ai-opt-reasoning');
        if (!select) return;
        if (!draft || !entry) {
            effortCtl?.sync([{value: '', label: '自动'}], '', true);
            return;
        }
        const options = editorEffortOptions(draft.provider, entry.model, entry.reasoningMode, entry.reasoningCustom);
        if (entry.reasoningEffort && !options.some(o => o.value === entry.reasoningEffort)) {
            options.push({value: entry.reasoningEffort, label: entry.reasoningEffort});
        }
        const meta = byId('ai-opt-effort-meta');
        const useSeg = effortCtl ? effortCtl.sync(options, entry.reasoningEffort || '', false) : false;
        if (meta) meta.textContent = options.length + (useSeg ? ' 档' : ' 档可选');
    }

    function syncReasoningVisibility() {
        const entry = activeEntry();
        const anthropic = !!draft && draft.provider === 'anthropic';
        const mode = normalizeReasoningMode(entry && entry.reasoningMode);
        showNode(byId('ai-opt-reasoning-group'), !!draft && !anthropic);
        showNode(byId('ai-opt-reasoning-mode-group'), !!draft && !anthropic);
        showNode(byId('ai-opt-reasoning-custom-group'), !!draft && !anthropic && mode === 'custom');
        showNode(byId('ai-opt-thinking-group'), !!draft);
        const thinkingLabel = byId('ai-opt-thinking-label');
        if (thinkingLabel) thinkingLabel.textContent = anthropic ? '扩展思考' : '思考';
        for (const id of ['ai-opt-budget-note', 'ai-opt-budget', 'ai-opt-budget-unit']) {
            showNode(byId(id), anthropic);
        }
        const hint = byId('ai-opt-thinking-hint');
        if (hint) {
            hint.textContent = anthropic
                ? '开启后请求省略 temperature，预算须小于最大输出。'
                : '按服务商协议下发思考开关（thinking.type / enable_thinking）。';
        }
        const customHint = byId('ai-opt-reasoning-custom-hint');
        if (customHint) {
            if (mode !== 'custom') customHint.textContent = 'JSON 需含 levels 数组，每档给出 id / label / body；body 会合并进请求体。';
            else {
                const parsed = parseReasoningCustom(entry && entry.reasoningCustom);
                customHint.textContent = parsed.error ? parsed.error : 'JSON 合法：已解析 ' + parsed.levels.length + ' 个档位。';
            }
        }
        refreshTempAvailability();
        syncEffortControl();
    }

    function updateBaseUrlMeta() {
        if (!draft) return;
        webSocket?.sync(draft);
        const baseURL = byId<HTMLInputElement>('ai-opt-baseurl');
        if (baseURL) baseURL.placeholder = baseUrlPlaceholder(draft.provider, draft.fullUrl);
        const tip = byId('ai-opt-baseurl-tip');
        if (tip) {
            tip.dataset.tip = draft.provider === 'anthropic'
                ? '填写兼容 Claude API 的服务端点地址，不要以斜杠结尾'
                : '填写兼容 OpenAI Chat Completions 的服务端点地址，不要以斜杠结尾';
        }
    }

    function syncModelFields() {
        const entry = activeEntry();
        if (!entry || !draft) return;
        const set = (id: string, value: string) => {
            const el = byId<HTMLInputElement | HTMLTextAreaElement>(id);
            if (el) el.value = value;
        };
        set('ai-opt-model', entry.model);
        set('ai-opt-context', formatTokenAmount(entry.contextWindow));
        set('ai-opt-maxtokens', formatTokenAmount(entry.outputWindow));
        set('ai-opt-rpm', entry.rpm > 0 ? String(entry.rpm) : '');
        set('ai-opt-note', entry.note);
        set('ai-opt-reasoning-custom', entry.reasoningCustom);
        const modeSelect = byId<HTMLSelectElement>('ai-opt-reasoning-mode');
        if (modeSelect) {
            setSelectOptions(modeSelect, REASONING_MODES.map(m => ({value: m.id, label: m.label})));
            modeSelect.value = normalizeReasoningMode(entry.reasoningMode);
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
        refreshWindowHints();
        syncReasoningVisibility();
    }

    function fillForm() {
        if (!draft) return;
        const d = draft;
        const name = byId<HTMLInputElement>('ai-opt-name');
        if (name) name.value = d.name;
        const title = byId<HTMLElement>('dlg-model-title');
        if (title) title.textContent = d.id ? '编辑模型账号' : '新建模型账号';
        const provider = byId<HTMLSelectElement>('ai-opt-provider');
        if (provider) {
            setSelectOptions(provider, [
                {value: 'openai', label: 'Chat Completions（/chat/completions）'},
                {value: 'anthropic', label: 'Anthropic Messages（/v1/messages）'},
                {value: 'responses', label: 'Responses（/responses）'},
            ]);
            provider.value = d.provider;
        }
        syncCatalogPlatformField();
        const baseURL = byId<HTMLInputElement>('ai-opt-baseurl');
        if (baseURL) baseURL.value = d.baseURL;
        updateBaseUrlMeta();
        const temp = byId<HTMLInputElement>('ai-opt-temp');
        if (temp) temp.value = String(d.temperature);
        const tempVal = byId('ai-opt-temp-val');
        if (tempVal) tempVal.textContent = String(d.temperature);
        const fullUrl = byId<HTMLInputElement>('ai-opt-fullurl');
        if (fullUrl) fullUrl.checked = d.fullUrl;
        const privacyCtl = ensureAccountPrivacyRowControls();
        if (privacyCtl) {
            privacyCtl.switchControl.checked = d.privacyEnabled;
            privacyCtl.setLevel(d.privacyLevel);
        }
        const apiKey = byId<HTMLInputElement>('ai-opt-apikey');
        if (apiKey) {
            apiKey.type = 'password';
            apiKey.value = d.apiKey;
            apiKey.placeholder = '请输入 API Key';
        }
        keyCopy?.sync();
        const proxy = byId<HTMLSelectElement>('ai-opt-proxy');
        const proxyURL = byId<HTMLInputElement>('ai-opt-proxy-url');
        const proxyMode = d.proxy === 'direct' ? 'direct' : (d.proxy && d.proxy !== 'system' ? 'custom' : 'system');
        if (proxy) {
            setSelectOptions(proxy, [
                {value: 'system', label: '跟随系统'},
                {value: 'direct', label: '直连'},
                {value: 'custom', label: '自定义'},
            ]);
            proxy.value = proxyMode;
        }
        if (proxyURL) {
            proxyURL.value = proxyMode === 'custom' ? d.proxy : '';
            proxyURL.disabled = proxyMode !== 'custom';
        }
        const headers = byId<HTMLTextAreaElement>('ai-opt-headers');
        if (headers) {
            headers.value = d.headersText;
            headers.placeholder = '每行一条：Header-Name=value';
        }
        const extraBody = byId<HTMLTextAreaElement>('ai-opt-extrabody');
        if (extraBody) extraBody.value = d.extraBodyText;
        const systemInject = byId<HTMLTextAreaElement>('ai-opt-sysinject');
        if (systemInject) systemInject.value = d.systemPromptInject;
        const modelCard = byId('ai-opt-model-card');
        if (modelCard) modelCard.style.display = '';
        // 独立设置窗不提供「按配置表填充」入口（主窗口设置页才挂），进表单先收起来
        const catalogFill = byId('ai-opt-catalog-fill');
        showNode(catalogFill, false);
        setStatus('未测试');
        setViewTab(viewTab);
        syncModelFields();
        renderModelRows();
        renderSupplierRows();
        syncModelScope();
        tabsCtl?.segment.refreshThumb();
    }

    // 把当前表单值收回当前草稿；只有实际发生变化的字段才标脏（纯切换浏览不弄脏账号）。
    function readDraftFromForm(): Draft | null {
        if (!draft) return null;
        const d = draft;
        const before = JSON.stringify([
            d.name, d.provider, d.catalogPlatform, d.baseURL, d.temperature, d.fullUrl, d.preferWebSocket, d.proxy, d.apiKey,
            d.extraBodyText, d.systemPromptInject, d.headersText, activeEntry(d)?.id, activeEntry(d)?.model, d.privacyEnabled, d.privacyLevel,
        ]);
        const name = byId<HTMLInputElement>('ai-opt-name');
        if (name) d.name = String(name.value || '');
        const provider = byId<HTMLSelectElement>('ai-opt-provider');
        const endpoint = {provider: d.provider, baseURL: d.baseURL.trim(), fullUrl: d.fullUrl};
        if (provider) d.provider = provider.value;
        const platform = byId<HTMLSelectElement>('ai-opt-catalog-platform');
        if (platform && d.catalogPlatformEditable) d.catalogPlatform = String(platform.value || '').trim();
        const baseURL = byId<HTMLInputElement>('ai-opt-baseurl');
        if (baseURL) d.baseURL = String(baseURL.value || '').trim();
        const temp = byId<HTMLInputElement>('ai-opt-temp');
        if (temp) d.temperature = Math.min(2, Math.max(0, Number(temp.value) || 0));
        const fullUrl = byId<HTMLInputElement>('ai-opt-fullurl');
        if (fullUrl) d.fullUrl = fullUrl.checked === true;
        if (endpoint.provider !== d.provider || endpoint.baseURL !== d.baseURL || endpoint.fullUrl !== d.fullUrl) {
            d.preferWebSocket = false;
            webSocket?.sync(d);
        } else if (webSocket) {
            d.preferWebSocket = !webSocket.control.disabled && webSocket.control.checked === true;
        }
        const privacyCtl = ensureAccountPrivacyRowControls();
        if (privacyCtl) {
            d.privacyEnabled = privacyCtl.switchControl.checked === true;
            d.privacyLevel = normalizePrivacyLevel(privacyCtl.levelControl.value);
        }
        const apiKey = byId<HTMLInputElement>('ai-opt-apikey');
        if (apiKey) d.apiKey = String(apiKey.value || '');
        const proxy = byId<HTMLSelectElement>('ai-opt-proxy');
        const proxyURL = byId<HTMLInputElement>('ai-opt-proxy-url');
        if (proxy) {
            if (proxy.value === 'system') d.proxy = 'system';
            else if (proxy.value === 'direct') d.proxy = 'direct';
            else d.proxy = String(proxyURL?.value || '').trim() || 'http://';
        }
        const headers = byId<HTMLTextAreaElement>('ai-opt-headers');
        if (headers) d.headersText = String(headers.value || '');
        const extraBody = byId<HTMLTextAreaElement>('ai-opt-extrabody');
        if (extraBody) d.extraBodyText = String(extraBody.value || '');
        const systemInject = byId<HTMLTextAreaElement>('ai-opt-sysinject');
        if (systemInject) d.systemPromptInject = String(systemInject.value || '');
        const entry = activeEntry(d);
        if (entry) {
            const modelInput = byId<HTMLInputElement>('ai-opt-model');
            if (modelInput) entry.model = String(modelInput.value || '').trim();
            const note = byId<HTMLInputElement>('ai-opt-note');
            if (note) entry.note = String(note.value || '').trim();
            const rpm = byId<HTMLInputElement>('ai-opt-rpm');
            if (rpm) entry.rpm = clampEditorInt(String(rpm.value || '').replace(/[^\d]/g, '') || 0, 0, 6000, 0);
            const budget = byId<HTMLInputElement>('ai-opt-budget');
            if (budget) entry.thinkingBudget = clampEditorInt(budget.value, 1024, 393215, 8000);
            const thinking = byId<HTMLInputElement>('ai-opt-thinking');
            if (thinking) entry.thinking = thinking.checked === true;
            const custom = byId<HTMLTextAreaElement>('ai-opt-reasoning-custom');
            if (custom) entry.reasoningCustom = String(custom.value || '');
            const mode = byId<HTMLSelectElement>('ai-opt-reasoning-mode');
            if (mode) entry.reasoningMode = normalizeReasoningMode(mode.value);
            const effort = byId<HTMLSelectElement>('ai-opt-reasoning');
            if (effort) entry.reasoningEffort = effort.value;
            for (const node of byId('ai-opt-modalities')?.querySelectorAll<HTMLInputElement>('input[data-modality]') || []) {
                entry.modalities[node.dataset.modality || ''] = node.checked;
            }
        }
        const after = JSON.stringify([
            d.name, d.provider, d.catalogPlatform, d.baseURL, d.temperature, d.fullUrl, d.preferWebSocket, d.proxy, d.apiKey,
            d.extraBodyText, d.systemPromptInject, d.headersText, entry?.id, entry?.model, d.privacyEnabled, d.privacyLevel,
        ]);
        if (after !== before) d.dirty = true;
        return d;
    }

    function buildSaveInput(d: Draft, forConnection = false): AIAccountSaveInput {
        const models = d.modelEditable
            ? d.models.filter(m => m.model.trim()).map(m => ({
                id: m.id || undefined,
                model: m.model.trim(),
                contextWindow: m.contextWindow,
                outputWindow: m.outputWindow,
                defaultCtxLimit: m.defaultCtxLimit,
                roundLimit: m.roundLimit,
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
        const entryForConn = d.models.find(m => m.id === d.selectedModelId) || d.models[0];
        const input: AIAccountSaveInput = {
            id: d.id || undefined,
            name: d.name.trim(),
            provider: d.provider,
            baseURL: d.baseURL,
            apiKey: d.apiKey,
            clearKey: d.apiKey.trim() === '',
            temperature: d.temperature,
            fullUrl: d.fullUrl,
            preferWebSocket: d.preferWebSocket,
            privacyEnabled: d.privacyEnabled,
            privacyLevel: d.privacyLevel,
            proxy: d.proxy,
            note: d.accountNote,
            extraBodyText: d.extraBodyText,
            systemPromptInject: d.systemPromptInject,
            models,
            activeModelId: forConnection ? (entryForConn ? entryForConn.id : '') : (d.defaultModelId || d.selectedModelId),
            headersText: d.headersText,
            clearHeaders: d.headersText.trim() === '',
        };
        if (!d.id && d.groupId) input.groupId = d.groupId;
        // 模型目录 v2 平台键：配置页白名单支持后随保存一起落盘（applyAccountSave 未收录时忽略）
        if (d.catalogPlatformEditable) (input as AIAccountSaveInput & {catalogPlatform?: string}).catalogPlatform = d.catalogPlatform;
        return input;
    }

    function validateDraft(d: Draft): string | null {
        if (!d.name.trim()) return '账号名称不能为空';
        if (d.name.trim().length > 80) return '账号名称过长（最多 80 字）';
        if (d.modelEditable) {
            const entries = d.models.filter(m => m.model.trim());
            if (!entries.length) return '至少填写一个模型 ID';
            if (entries.some(m => m.reasoningMode === 'custom' && parseReasoningCustom(m.reasoningCustom).error)) {
                return '自定义推理映射格式错误';
            }
        }
        const bodyText = d.extraBodyText.trim();
        if (bodyText) {
            try {
                const parsed = JSON.parse(bodyText);
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).length > 32) {
                    return '请求体覆盖格式错误：需为合法 JSON 对象（最多 32 个键）';
                }
            } catch {
                return '请求体覆盖格式错误：需为合法 JSON 对象';
            }
        }
        if (d.systemPromptInject.trim().length > 16384) return '系统提示词注入过长（上限 16KB）';
        const headerLines = d.headersText.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
        if (headerLines.length > 8) return '自定义请求头最多 8 条';
        for (const line of headerLines) {
            const eq = line.indexOf('=');
            const colon = line.indexOf(':');
            const index = eq >= 0 ? eq : colon;
            if (index <= 0) return '自定义请求头格式错误：每行一条 Name=value';
        }
        return null;
    }

    async function switchToAccount(keyOrId: string) {
        if (!draft || !keyOrId) return;
        if (keyOrId === currentKey && sessionDrafts.has(currentKey)) return;
        readDraftFromForm();
        renderSupplierRows();
        const cached = sessionDrafts.get(keyOrId);
        const token = ++switchToken;
        if (cached) {
            draft = cached;
            currentKey = cached.key;
            fillForm();
            return;
        }
        const view = deps.store.accountForEdit(keyOrId);
        if (!view) {
            deps.flash('账号不存在或已被删除', true);
            return;
        }
        const secret = await deps.store.accountSecretForEdit(keyOrId);
        if (token !== switchToken || !shell || !draft) return;
        const loaded = draftFromView(view, secret, view.grouped
            ? (deps.store.accountList().accounts.find(a => a.id === view.id)?.groupId || '') : '');
        sessionDrafts.set(loaded.key, loaded);
        draft = loaded;
        currentKey = loaded.key;
        fillForm();
    }

    function addSessionDraft(opts?: {groupId?: string}) {
        if (draft) readDraftFromForm();
        const created = freshDraft(opts);
        if (!created) return;
        sessionDrafts.set(created.key, created);
        switchToken++;
        draft = created;
        currentKey = created.key;
        modelQuery = '';
        const searchInput = byId('ai-model-search-host')?.querySelector('input');
        if (searchInput) searchInput.value = '';
        setViewTab('account');
        fillForm();
        window.setTimeout(() => {
            const name = byId<HTMLInputElement>('ai-opt-name');
            if (name) { name.focus(); name.select(); }
        }, 30);
    }

    function close() {
        shell?.close();
        resetSession();
    }

    async function save() {
        if (saving || !draft) return;
        readDraftFromForm();
        const all = [...sessionDrafts.values()];
        const targets = all.filter(d => d.dirty || d.id === null);
        if (!targets.length) {
            close();
            return;
        }
        for (const d of targets) {
            const error = validateDraft(d);
            if (error) {
                draft = d;
                currentKey = d.key;
                switchToken++;
                fillForm();
                deps.flash(error, true);
                return;
            }
        }
        saving = true;
        let savedCount = 0;
        try {
            for (const d of targets) {
                const knownIds = new Set(deps.store.accountList().accounts.map(a => a.id));
                const ok = await deps.store.saveAccount(buildSaveInput(d));
                if (!shell) return;
                if (!ok) {
                    draft = d;
                    currentKey = d.key;
                    switchToken++;
                    fillForm();
                    deps.onChanged?.();
                    return;
                }
                savedCount++;
                d.dirty = false;
                if (d.id === null) {
                    const created = deps.store.accountList().accounts.find(a => !knownIds.has(a.id));
                    if (created) {
                        const oldKey = d.key;
                        sessionDrafts.delete(oldKey);
                        d.id = created.id;
                        d.key = created.id;
                        sessionDrafts.set(created.id, d);
                        if (currentKey === oldKey) {
                            currentKey = created.id;
                            draft = d;
                        }
                    }
                }
            }
            const currentName = draft.name.trim();
            const currentModels = draft.modelEditable
                ? draft.models.filter(m => m.model.trim()).length
                : draft.models.length;
            deps.flash(savedCount > 1
                ? '已保存 ' + savedCount + ' 个模型账号'
                : '模型账号已保存：' + currentName + (currentModels ? '（' + currentModels + ' 个模型）' : ''));
            deps.onSaved?.(currentName);
            close();
        } finally {
            saving = false;
        }
    }

    async function testConnection() {
        if (!draft) return;
        const d = readDraftFromForm();
        if (!d) return;
        setStatus('测试中…');
        const result = await deps.store.testAccount(buildSaveInput(d, true));
        setStatus(result.ok ? (result.message || '连接成功') : '失败：' + result.message, result.ok ? 'ok' : 'error');
    }

    async function pickModels() {
        if (!draft || !draft.modelEditable) return;
        const d = readDraftFromForm();
        if (!d || !d.modelEditable) return;
        setStatus('获取中…');
        try {
            const list = await deps.store.listAccountModels(buildSaveInput(d, true));
            if (!draft) return;
            if (!list.length) { setStatus('未返回模型'); return; }
            setStatus('可用模型 ' + list.length + ' 个，勾选后添加', 'ok');
            const existing = new Set(d.models.map(m => m.model.trim()).filter(Boolean));
            const body = document.createElement('div');
            body.className = 'ai-account-model-picker';
            const searchWrap = createInput({placeholder: '搜索模型 ID…', className: 'dlg-input'});
            const listWrap = document.createElement('div');
            listWrap.style.maxHeight = '300px';
            listWrap.style.overflow = 'auto';
            body.appendChild(searchWrap.element);
            body.appendChild(listWrap);
            const checks: Array<{id: string; control: HTMLInputElement}> = [];
            const renderChecks = (query: string) => {
                listWrap.replaceChildren();
                checks.length = 0;
                const q = query.trim().toLowerCase();
                for (const id of list) {
                    if (q && !id.toLowerCase().includes(q)) continue;
                    const already = existing.has(id);
                    const cb = createCheckbox({
                        id: 'ai-account-pick-' + id,
                        label: id + (already ? '（已添加）' : ''),
                        checked: false,
                        disabled: already,
                    });
                    checks.push({id, control: cb.control});
                    listWrap.appendChild(cb.element);
                }
            };
            renderChecks('');
            searchWrap.control.addEventListener('input', () => renderChecks(searchWrap.control.value));
            let dialog: {close: () => void} | null = null;
            const cancel = createButton({label: '取消', onClick: () => dialog?.close()});
            const ok = createButton({
                label: '添加选中', variant: 'primary',
                onClick: () => {
                    const cur = draft;
                    if (!cur || !cur.modelEditable) { dialog?.close(); return; }
                    const chosen = checks.filter(c => c.control.checked && !existing.has(c.id)).map(c => c.id);
                    for (const id of chosen) {
                        const empty = cur.models.find(m => !m.model.trim());
                        if (empty) {
                            empty.model = id;
                            if (!empty.id) empty.id = nextModelId();
                        } else {
                            const entry = defaultModel(nextModelId());
                            entry.model = id;
                            cur.models.push(entry);
                        }
                    }
                    if (chosen.length) {
                        const firstAdded = cur.models.find(m => m.model === chosen[0]);
                        if (firstAdded) cur.selectedModelId = firstAdded.id;
                        if (!cur.models.some(m => m.id === cur.defaultModelId && m.model.trim())) {
                            const firstNonEmpty = cur.models.find(m => m.model.trim());
                            if (firstNonEmpty) cur.defaultModelId = firstNonEmpty.id;
                        }
                        cur.dirty = true;
                    }
                    dialog?.close();
                    if (!chosen.length) return;
                    modelQuery = '';
                    const searchInput = byId('ai-model-search-host')?.querySelector('input');
                    if (searchInput) searchInput.value = '';
                    setViewTab('models');
                    syncModelFields();
                    renderModelRows();
                    renderSupplierRows();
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
        on<HTMLInputElement>('ai-opt-name', 'input', (el) => {
            if (!draft) return;
            draft.name = el.value;
            draft.dirty = true;
            renderSupplierRows();
        });
        on<HTMLSelectElement>('ai-opt-provider', 'change', (el) => {
            if (!draft) return;
            draft.provider = el.value;
            draft.preferWebSocket = false;
            draft.dirty = true;
            updateBaseUrlMeta();
            syncReasoningVisibility();
            refreshTempAvailability();
            renderSupplierRows();
        });
        on<HTMLSelectElement>('ai-opt-catalog-platform', 'change', (el) => {
            if (!draft) return;
            draft.catalogPlatform = String(el.value || '').trim();
            draft.dirty = true;
            syncCatalogPlatformField();
        });
        on<HTMLInputElement>('ai-opt-temp', 'input', (el) => {
            if (!draft) return;
            draft.temperature = Math.min(2, Math.max(0, Number(el.value) || 0));
            draft.dirty = true;
            const val = byId('ai-opt-temp-val');
            if (val) val.textContent = String(draft.temperature);
        });
        on<HTMLInputElement>('ai-opt-baseurl', 'input', (el) => {
            if (!draft) return;
            draft.baseURL = el.value;
            draft.preferWebSocket = false;
            draft.dirty = true;
            webSocket?.sync(draft);
        });
        on<HTMLInputElement>('ai-opt-fullurl', 'change', (el) => {
            if (!draft) return;
            draft.fullUrl = el.checked;
            draft.preferWebSocket = false;
            draft.dirty = true;
            updateBaseUrlMeta();
        });
        {
            const privacyCtl = ensureAccountPrivacyRowControls();
            if (privacyCtl && !privacyCtl.row.dataset.privacyBound) {
                privacyCtl.row.dataset.privacyBound = '1';
                privacyCtl.switchControl.addEventListener('change', () => {
                    if (!draft) return;
                    draft.privacyEnabled = privacyCtl.switchControl.checked === true;
                    draft.dirty = true;
                });
                privacyCtl.levelControl.addEventListener('change', () => {
                    if (!draft) return;
                    draft.privacyLevel = normalizePrivacyLevel(privacyCtl.levelControl.value);
                    draft.dirty = true;
                });
            }
        }
        on<HTMLInputElement>('ai-opt-apikey', 'input', (el) => {
            if (!draft) return;
            draft.apiKey = el.value;
            draft.dirty = true;
            keyCopy?.sync();
            renderSupplierRows();
        });
        on<HTMLElement>('ai-opt-key-toggle', 'click', () => {
            const key = byId<HTMLInputElement>('ai-opt-apikey');
            const toggle = byId('ai-opt-key-toggle');
            if (!key) return;
            const show = key.type === 'password';
            key.type = show ? 'text' : 'password';
            toggle?.setAttribute('aria-pressed', show ? 'true' : 'false');
            toggle?.setAttribute('aria-label', show ? '隐藏密钥' : '显示密钥');
            if (toggle) toggle.dataset.tip = show ? '隐藏密钥' : '显示密钥';
        });
        on<HTMLSelectElement>('ai-opt-proxy', 'change', (el) => {
            const url = byId<HTMLInputElement>('ai-opt-proxy-url');
            if (url) url.disabled = el.value !== 'custom';
            if (draft) {
                draft.proxy = el.value === 'custom' ? (String(url?.value || '').trim() || 'http://') : el.value;
                draft.dirty = true;
            }
        });
        on<HTMLInputElement>('ai-opt-proxy-url', 'input', (el) => {
            if (draft && byId<HTMLSelectElement>('ai-opt-proxy')?.value === 'custom') {
                draft.proxy = el.value.trim();
                draft.dirty = true;
            }
        });
        on<HTMLTextAreaElement>('ai-opt-headers', 'input', (el) => { if (draft) { draft.headersText = el.value; draft.dirty = true; } });
        on<HTMLTextAreaElement>('ai-opt-extrabody', 'input', (el) => { if (draft) { draft.extraBodyText = el.value; draft.dirty = true; } });
        on<HTMLTextAreaElement>('ai-opt-sysinject', 'input', (el) => { if (draft) { draft.systemPromptInject = el.value; draft.dirty = true; } });
        on<HTMLInputElement>('ai-opt-model', 'input', (el) => {
            const entry = activeEntry();
            if (!entry) return;
            entry.model = el.value.trim();
            markDirty();
            renderModelRows();
            syncEffortControl();
        });
        on<HTMLInputElement>('ai-opt-context', 'change', (el) => {
            const entry = activeEntry();
            if (!entry) return;
            entry.contextWindow = editorWindowValue(el.value, EDITOR_CONTEXT_MIN, EDITOR_CONTEXT_MAX, entry.contextWindow);
            el.value = formatTokenAmount(entry.contextWindow);
            markDirty();
            refreshWindowHints();
            renderModelRows();
        });
        on<HTMLInputElement>('ai-opt-maxtokens', 'change', (el) => {
            const entry = activeEntry();
            if (!entry) return;
            entry.outputWindow = editorWindowValue(el.value, EDITOR_OUTPUT_MIN, EDITOR_OUTPUT_MAX, entry.outputWindow);
            el.value = formatTokenAmount(entry.outputWindow);
            markDirty();
            refreshWindowHints();
            renderModelRows();
        });
        on<HTMLInputElement>('ai-opt-rpm', 'change', (el) => {
            const entry = activeEntry();
            if (!entry) return;
            entry.rpm = clampEditorInt(String(el.value || '').replace(/[^\d]/g, '') || 0, 0, 6000, 0);
            el.value = entry.rpm > 0 ? String(entry.rpm) : '';
            markDirty();
        });
        on<HTMLInputElement>('ai-opt-note', 'input', (el) => {
            const entry = activeEntry();
            if (entry) { entry.note = el.value; markDirty(); }
        });
        on<HTMLInputElement>('ai-opt-budget', 'change', (el) => {
            const entry = activeEntry();
            if (!entry) return;
            entry.thinkingBudget = clampEditorInt(el.value, 1024, 393215, 8000);
            el.value = String(entry.thinkingBudget);
            markDirty();
        });
        on<HTMLInputElement>('ai-opt-thinking', 'change', (el) => {
            const entry = activeEntry();
            if (entry) { entry.thinking = el.checked; markDirty(); refreshTempAvailability(); }
        });
        on<HTMLElement>('ai-opt-modalities', 'change', () => {
            const entry = activeEntry();
            const host = byId('ai-opt-modalities');
            if (!entry || !host) return;
            for (const node of host.querySelectorAll<HTMLInputElement>('input[data-modality]')) {
                entry.modalities[node.dataset.modality || ''] = node.checked;
            }
            markDirty();
            renderModelRows();
        });
        on<HTMLSelectElement>('ai-opt-reasoning-mode', 'change', (el) => {
            const entry = activeEntry();
            if (!entry) return;
            entry.reasoningMode = normalizeReasoningMode(el.value);
            entry.reasoningEffort = '';
            markDirty();
            syncReasoningVisibility();
        });
        on<HTMLTextAreaElement>('ai-opt-reasoning-custom', 'input', (el) => {
            const entry = activeEntry();
            if (!entry) return;
            entry.reasoningCustom = el.value;
            markDirty();
            syncReasoningVisibility();
        });
        on<HTMLSelectElement>('ai-opt-reasoning', 'change', (el) => {
            const entry = activeEntry();
            if (entry) { entry.reasoningEffort = el.value; markDirty(); }
        });
        on<HTMLElement>('ai-opt-entry-add', 'click', () => {
            if (!draft || !draft.modelEditable) return;
            let entry = draft.models.find(m => !m.model.trim());
            if (!entry) {
                entry = defaultModel(nextModelId());
                draft.models.push(entry);
            }
            if (!entry.id) entry.id = nextModelId();
            draft.selectedModelId = entry.id;
            modelQuery = '';
            const searchInput = byId('ai-model-search-host')?.querySelector('input');
            if (searchInput) searchInput.value = '';
            markDirty();
            syncModelFields();
            renderModelRows();
            renderSupplierRows();
            const input = byId<HTMLInputElement>('ai-opt-model');
            input?.focus();
        });
        on<HTMLElement>('ai-opt-test', 'click', () => { void testConnection(); });
        on<HTMLElement>('ai-opt-models', 'click', () => { void pickModels(); });
        on<HTMLElement>('ai-model-editor-save', 'click', () => { void save(); });
        on<HTMLElement>('ai-model-editor-cancel', 'click', () => close());
        on<HTMLElement>('ai-model-editor-close', 'click', () => close());
    }

    async function open(accountId: string | null, opts?: {groupId?: string}) {
        if (!deps.store.isLoaded()) {
            deps.flash('AI 配置尚未成功读取，无法编辑账号；请先重试读取。', true);
            return;
        }
        ensureDynamicControls();
        bind();
        ensureChrome();
        resetSession();
        let initial: Draft | null = null;
        if (accountId) {
            const existing = deps.store.accountForEdit(accountId);
            if (!existing) {
                deps.flash('账号不存在或已被删除', true);
                return;
            }
            const secret = await deps.store.accountSecretForEdit(accountId);
            const groupId = existing.grouped
                ? (deps.store.accountList().accounts.find(a => a.id === existing.id)?.groupId || '') : '';
            initial = draftFromView(existing, secret, groupId);
        } else {
            initial = freshDraft(opts);
            if (!initial) return;
        }
        sessionDrafts.set(initial.key, initial);
        draft = initial;
        currentKey = initial.key;
        viewTab = initial.id === null ? 'account' : 'models';
        supplierQuery = '';
        modelQuery = '';
        const editorShell = ensureShell();
        if (!editorShell) {
            deps.flash('找不到模型账号编辑器，请在来源窗口编辑。', true);
            resetSession();
            return;
        }
        fillForm();
        deps.enhanceSelect?.();
        editorShell.open({body: []});
        tabsCtl?.segment.refreshThumb();
        if (viewTab === 'account') {
            window.setTimeout(() => {
                const name = byId<HTMLInputElement>('ai-opt-name');
                if (name) { name.focus(); name.select(); }
            }, 50);
        }
    }

    return {open, close};
}
