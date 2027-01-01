// ai-settings-pages.ts：P5 独立设置候选的 AI 页面宿主（通用配置 / 个性化 / 上下文 / 模型 / 权限）。
//
// 约束：
//   - 只用 core/ai-settings/page-config-store.ts 的字段白名单窄端口（不读密钥、不开通用文件/工具权限）；
//   - 写入复用唯一 AI 配置 CAS writer + noteSettingsWrite / 退出结算（store.save）；
//   - 需要会话运行态、密钥/账号编辑、文件读写、插件/分类器运行时、危险动作的控件明确禁用并给出原因；
//   - 设置快照字段（显示 / 上下文注入开关等）写 settings 对象后调用既有 applySettings（复用 settings-snapshot 持久化与广播）；
//   - 清空全部 AI 会话（ai-opt-clear-sessions）恒禁用；清除本会话授权（ai-opt-perm-session-clear）仅在来源代次与委托能力就绪时启用。
import {showStyleProfile} from '../../core/ai-settings/style-profile-dialog.ts';
import {clearSuggestionBehavior} from '../../core/ai-settings/suggestion-behavior.ts';
import {clearSuggestionStyle} from '../../core/ai-settings/suggestion-style.ts';
import {createButton, createCheckbox, createInput, createSelect, createSwitch, createTextarea, openModal, setSelectOptions} from '../../core/ui/public.ts';
import {OWNER_CONTROLS, type OwnerControlPane} from './settings-owner-controls.ts';
import {formatBytes} from '../../core/humanize.ts';
import {AI_PERSONA_NAME_DEFAULTS, AI_PERSONA_TANGERINE, normalizePersona} from '../../core/ai-settings/persona.ts';
import {AI_DEFAULT_SYSTEM_PROMPT} from '../../core/ai-settings/prompts.ts';
import {aiNowId, type AIPreferenceItem} from '../../core/ai-settings/shared.ts';
import type {AIPageConfigStore} from '../../core/ai-settings/page-config-store.ts';
import {AI_ACCOUNT_PROVIDERS} from '../../core/ai-settings/page-fields.ts';
import {inheritHelperTaskModels, normalizeHelperTaskModels} from '../../core/ai-settings/helper-models.ts';
import {ensureHelperModelControls} from '../../core/ai-settings/helper-model-controls.ts';
import {ensureSuggestStyleControls} from '../../core/ai-settings/suggest-style-controls.ts';
import {
    MODEL_CATALOG_V2_READ_ENABLED,
    catalogSummaryFromText,
    catalogV2SummaryFromText,
    formatCatalogV2Status,
} from '../../core/ai-settings/model-catalog-summary.ts';
import {planCatalogSync, syncCatalogV2WithValidation, toCatalogMs} from '../../core/ai-settings/model-catalog-sync.ts';
import {createStandaloneAIPageStore} from './ai-settings-standalone.ts';
import {createAIAccountEditor} from './ai-account-editor.ts';
import {createAIModelListView} from './ai-model-list.ts';
import {mountAIPrivacySettingsInDocument} from './ai-privacy-settings-pane.ts';
import {refreshSelect, configureSelectSearch} from '../../core/ui/public.ts';
import {ensureMascotControl} from '../../core/ai-settings/mascot-control.ts';

type BackendLike = {
    AIConfigRead?: () => Promise<unknown> | unknown;
    AIConfigWrite?: (data: string) => Promise<unknown> | unknown;
    AIConfigWriteIfUnchanged?: (base: string, data: string) => Promise<unknown> | unknown;
    AIConfigBackupSealed?: () => Promise<unknown> | unknown;
    AIModelCatalogSync?: (url: string) => Promise<unknown> | unknown;
    AIModelCatalogCached?: () => Promise<unknown> | unknown;
    AIModelCatalogCachedV2?: (url: string) => Promise<unknown> | unknown;
    AIModelCatalogFetchV2?: (url: string) => Promise<unknown> | unknown;
    AIModelCatalogCommitV2?: (ticket: string) => Promise<unknown> | unknown;
    GetDataSource?: () => Promise<unknown> | unknown;
    AIProjectRulesRead?: (generation: string) => Promise<unknown> | unknown;
    AISettingsClassifierStatus?: (generation: string) => Promise<unknown> | unknown;
    AIMemoryList?: (generation: string) => Promise<unknown> | unknown;
    AIMemoryRead?: (generation: string, id: string) => Promise<unknown> | unknown;
    SettingsOwnerAction?: (action: string, generation: string, requestId: string) => Promise<unknown> | unknown;
    AIAppDir?: () => Promise<unknown> | unknown;
    ShowInFolder?: (path: string) => Promise<unknown> | unknown;
    CopyText?: (text: string) => Promise<unknown> | unknown;
};

export type StandaloneAIPagesDeps = {
    backend: BackendLike;
    flash: (message: string, isError?: boolean) => void;
    store?: AIPageConfigStore;
    getSettings?: () => Record<string, any>;
    applySettings?: () => void;
    getGeneration?: () => string | undefined;
    openOwnerDestination?: (destination: string) => Promise<boolean>;
    enhanceSelect?: () => void;
    now?: () => number;
    id?: (prefix: string) => string;
};

export type StandaloneAIPagesHost = {
    open: (pane: string) => Promise<void>;
    dispose: () => void;
    store: () => AIPageConfigStore;
};

/**
 * 从模型目录 v2 原文抽出平台键（models[].platform，trim + 小写，排序去重）：
 * 独立设置窗账号编辑的「模型平台」下拉只列当前表提供的键 + 通用。
 * 不是合法 JSON / 无平台字段时返回空数组（下拉退化为只有「通用」+ 旧值保留提示）。
 */
export function platformKeysFromCatalogText(text: unknown): string[] {
    if (typeof text !== 'string' || !text.trim()) return [];
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return [];
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
    const models = (parsed as {models?: unknown}).models;
    if (!Array.isArray(models)) return [];
    const keys = new Set<string>();
    for (const model of models) {
        if (!model || typeof model !== 'object' || Array.isArray(model)) continue;
        const platform = (model as {platform?: unknown}).platform;
        if (typeof platform !== 'string') continue;
        const key = platform.trim().toLowerCase();
        if (key) keys.add(key);
    }
    return [...keys].sort();
}

type El = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement | null;

const AI_PANES = ['ai', 'ai-runtime', 'ai-notify', 'persona', 'context', 'privacy', 'models', 'permissions', 'permissions-classifier', 'permissions-advanced'];

const INJECT_SETTING_KEYS: Record<string, string> = {
    'ai-opt-inject-root': 'aiInjectRoot',
    'ai-opt-inject-active': 'aiInjectActiveFile',
    'ai-opt-inject-caret': 'aiInjectCaret',
    'ai-opt-inject-viewport': 'aiInjectViewport',
    'ai-opt-inject-openfiles': 'aiInjectOpenFiles',
    'ai-opt-inject-time': 'aiInjectTimeContext',
    'ai-opt-inject-agents': 'aiInjectAgentsMd',
    'ai-opt-inject-memory': 'aiInjectMemory',
    'ai-opt-inject-skills': 'aiInjectSkills',
    'ai-opt-inject-prefs': 'aiInjectPreferences',
    'ai-opt-inject-persona': 'aiInjectPersona',
    'ai-opt-inject-envvars': 'aiInjectEnvVars',
};

const DELEGATE_TIP = '此项需在来源编辑窗口中设置，请点击旁边的来源窗入口';
const UNWIRED: Record<string, {ids: string[]; tip: string}> = {
    ai: {
        ids: [
            'ai-opt-display-mode', 'ai-opt-chatfont-en', 'ai-opt-chatfont-cjk', 'ai-opt-chatfont-code',
            'ai-opt-long-paste-host', 'ai-opt-export-keys', 'ai-opt-export-persona', 'ai-opt-export', 'ai-opt-import',
        ],
        tip: DELEGATE_TIP,
    },
    context: {ids: ['ai-opt-open-memory', 'ai-opt-open-skills'], tip: DELEGATE_TIP},
    'ai-runtime': {ids: ['ai-opt-open-logs'], tip: DELEGATE_TIP},
    'ai-notify': {ids: ['ai-opt-notify-test'], tip: DELEGATE_TIP},
    models: {ids: ['ai-opt-preset', 'ai-opt-preset-add', 'ai-model-export', 'ai-model-import'], tip: DELEGATE_TIP},
    permissions: {ids: ['ai-opt-default-desktop', 'ai-opt-approved-clear'], tip: DELEGATE_TIP},
    'permissions-rules-editor': {
        ids: [
            'ai-opt-perm-add-kind', 'ai-opt-perm-add-behavior', 'ai-opt-perm-add-pattern',
            'ai-opt-perm-add-btn', 'ai-opt-perm-allow', 'ai-opt-perm-ask', 'ai-opt-perm-deny',
        ],
        tip: '项目规则请在来源编辑窗口的权限编辑器中增删（点击下方「在来源窗口编辑规则…」前往）',
    },
    'permissions-advanced': {ids: ['ai-opt-sandbox-scan', 'ai-opt-sandbox-revoke'], tip: DELEGATE_TIP},
    'permissions-classifier': {
        ids: [
            'ai-opt-local-semantic', 'ai-opt-local-refresh', 'ai-opt-local-market',
            'ai-opt-local-test', 'ai-opt-local-reset', 'ai-opt-local-clear', 'ai-opt-local-export',
        ],
        tip: DELEGATE_TIP,
    },
};

function byId<T extends El = El>(id: string): T {
    return document.getElementById(id) as unknown as T;
}

function errorText(error: unknown): string {
    if (error && typeof error === 'object' && 'message' in error) return String((error as {message?: unknown}).message);
    return String(error);
}

export function createStandaloneAIPagesHost(deps: StandaloneAIPagesDeps): StandaloneAIPagesHost {
    const store = deps.store || createStandaloneAIPageStore({backend: deps.backend, flash: deps.flash, now: deps.now, id: deps.id});
    let bound = false;
    let disposed = false;
    let activePane = 'ai';
    let banner: HTMLDivElement | null = null;
    let bannerText: HTMLSpanElement | null = null;
    let retryButton: HTMLButtonElement | null = null;
    let retryMode: 'load' | 'save' = 'load';
    let personaTimer = 0;
    let memoryListSeq = 0;
    let rulesReadSeq = 0;
    let classifierSeq = 0;
    let pendingOwnerAction = '';
    let flashToast: (message: string, isError?: boolean) => void = deps.flash;

    const view = () => store.getPageConfig();
    const settings = () => deps.getSettings ? deps.getSettings() : undefined;

    function flash(message: string, isError = false) {
        try { flashToast(message, isError); } catch (error) { console.warn('AI 页面提示失败', error); }
    }

    function writeSetting(key: string, value: unknown) {
        const s = settings();
        if (!s) return false;
        s[key] = value;
        if (deps.applySettings) deps.applySettings();
        return true;
    }

    function saveConfig(message?: string) {
        if (!store.isLoaded()) {
            flash('AI 配置尚未成功读取，无法保存；请先重试读取。', true);
            return;
        }
        void store.save().then(ok => {
            if (disposed) return;
            if (ok && message) flash(message);
            updateStatus();
            if (ok) renderPane(activePane);
        });
    }

    // ---------- 通用绑定 ----------
    function bindConfigCheck(id: string, field: string, message?: string) {
        const el = byId<HTMLInputElement>(id);
        if (!el) return;
        el.addEventListener('change', () => {
            if (!store.isLoaded()) { flash('AI 配置尚未成功读取，无法保存；请先重试读取。', true); renderPane(activePane); return; }
            (view() as any)[field] = !!el.checked;
            saveConfig(message);
        });
    }

    function bindConfigSelect(id: string, field: string, message?: string) {
        const el = byId<HTMLSelectElement>(id);
        if (!el) return;
        el.addEventListener('change', () => {
            if (!store.isLoaded()) { flash('AI 配置尚未成功读取，无法保存；请先重试读取。', true); renderPane(activePane); return; }
            (view() as any)[field] = el.value;
            saveConfig(message);
        });
    }

    function bindConfigInput(id: string, field: string, message?: string) {
        const el = byId<HTMLInputElement>(id);
        if (!el) return;
        el.addEventListener('change', () => {
            if (!store.isLoaded()) { flash('AI 配置尚未成功读取，无法保存；请先重试读取。', true); renderPane(activePane); return; }
            (view() as any)[field] = el.value;
            saveConfig(message);
        });
    }

    // 历史召回开关用 createSwitch 动态生成（避免 index.html 原生 input 触发 UI 守卫），幂等。
    function ensureHistorySwitch(): void {
        const host = document.getElementById('ai-opt-history-recall-host');
        if (host && !host.querySelector('input')) {
            const sw = createSwitch({id: 'ai-opt-history-recall'});
            host.appendChild(sw.element);
        }
    }

    // 工具并行与熔断总开关同样动态生成（静态 index.html 的 set-switch 会触发 UI 守卫），幂等。
    function ensureToolExecSwitch(): void {
        const host = document.getElementById('ai-opt-tool-exec-host');
        if (host && !host.querySelector('input')) {
            const sw = createSwitch({id: 'ai-opt-tool-exec-enabled'});
            host.appendChild(sw.element);
        }
    }

    function bindSettingCheck(id: string, key: string, invert = false) {
        const el = byId<HTMLInputElement>(id);
        if (!el) return;
        el.addEventListener('change', () => {
            if (!settings()) return;
            writeSetting(key, invert ? !el.checked : !!el.checked);
        });
    }

    function bindSettingSelect(id: string, key: string) {
        const el = byId<HTMLSelectElement>(id);
        if (!el) return;
        el.addEventListener('change', () => { if (settings()) writeSetting(key, el.value); });
    }

    function bindSettingInput(id: string, key: string, parser: (raw: string) => unknown) {
        const el = byId<HTMLInputElement>(id);
        if (!el) return;
        el.addEventListener('change', () => { if (settings()) writeSetting(key, parser(el.value)); });
    }

    function setDisabled(id: string, reason: string) {
        const el = document.getElementById(id);
        if (!el) return;
        el.dataset.standaloneDisabled = '1';
        el.dataset.tip = reason;
        el.setAttribute('title', reason);
        if ('disabled' in el) (el as HTMLInputElement).disabled = true;
        el.querySelectorAll('input,button,select,textarea').forEach(node => {
            (node as HTMLInputElement).disabled = true;
            (node as HTMLElement).dataset.tip = reason;
            (node as HTMLElement).setAttribute('title', reason);
        });
    }

    function bindOwnerControlLinks(pane: string) {
        if (!(pane in OWNER_CONTROLS)) return;
        for (const id of OWNER_CONTROLS[pane as OwnerControlPane]) {
            const original = document.getElementById(id);
            if (!original || !deps.openOwnerDestination || document.getElementById(id + '-owner-link')) continue;
            const row = original.closest('.set-row') || original.parentElement;
            if (!row) continue;
            const rowTitle = row.querySelector('.set-title')?.textContent?.trim() || original.textContent?.trim() || '设置项';
            let label = '去来源窗修改';
            if (original.tagName === 'BUTTON') {
                // 按钮型动作直接接管入口并收起原禁用按钮，避免一行并排两个同义按钮。
                const btnText = (original.textContent || '').trim().replace(/…$/, '').slice(0, 12);
                if (btnText) label = btnText + '（来源窗）';
                original.classList.add('hidden');
            }
            const navigation = createButton({label, size: 'sm', onClick: () => {
                if (navigation.disabled || disposed) return;
                navigation.disabled = true;
                void deps.openOwnerDestination!('control-' + id).then(ok => {
                    if (!ok && !disposed) flash('来源窗口未显示对应控件；设置和输入均已保留。', true);
                }).catch(error => { if (!disposed) flash('打开来源控件失败：' + errorText(error), true); })
                    .finally(() => { if (!disposed) navigation.disabled = false; });
            }});
            navigation.id = id + '-owner-link';
            navigation.dataset.tip = '在来源编辑窗口中设置「' + rowTitle + '」';
            navigation.setAttribute('title', navigation.dataset.tip);
            (original.closest('.set-control') || row).appendChild(navigation);
        }
    }

    // 全部页共用一份幂等禁用与来源跳转：不随访问顺序漏禁用冷直达子页，也不向页面尾部堆内部说明长段。
    function applyDisabled() {
        for (const spec of Object.values(UNWIRED)) {
            for (const id of spec.ids) setDisabled(id, spec.tip);
        }
        for (const pane of Object.keys(OWNER_CONTROLS) as OwnerControlPane[]) {
            bindOwnerControlLinks(pane);
        }
        const saveRules = byId<HTMLButtonElement>('ai-opt-perm-save');
        if (saveRules) saveRules.textContent = '在来源窗口编辑规则…';
        byId<HTMLButtonElement>('ai-opt-perm-reload')?.classList.add('hidden');
        const clearSessions = byId<HTMLButtonElement>('ai-opt-clear-sessions');
        if (clearSessions) {
            clearSessions.disabled = true;
            clearSessions.dataset.tip = '清空全部 AI 会话需跨窗口安全校验，当前暂不支持。';
        }
        const sessionClear = byId<HTMLButtonElement>('ai-opt-perm-session-clear');
        if (sessionClear) {
            sessionClear.disabled = !ownerActionAvailable();
            sessionClear.dataset.tip = sessionClear.disabled
                ? '设置窗来源尚未就绪，暂不能清除本会话授权。'
                : '委托来源编辑窗口确认并清除其当前会话命令授权。';
        }
    }

    function ownerActionRequestId(action: string): string {
        const raw = deps.id ? deps.id('oa-') : 'oa-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
        return (action.replace(/[^A-Za-z0-9]/g, '').slice(0, 8) + '-' + raw).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
    }

    async function runOwnerSessionAction(action: string) {
        if (pendingOwnerAction) return;
        const generation = deps.getGeneration?.();
        const call = deps.backend.SettingsOwnerAction;
        if (!generation) {
            flash('设置窗来源尚未就绪，请重试。', true);
            return;
        }
        if (typeof call !== 'function') {
            flash('当前版本不支持委托来源编辑窗口处理会话操作。', true);
            return;
        }
        pendingOwnerAction = action;
        if (isPermissionsPane(activePane)) renderPane(activePane);
        try {
            const raw: any = await call(action, generation, ownerActionRequestId(action));
            if (disposed) return;
            const status = String(raw?.status || 'failed');
            const message = String(raw?.message || '');
            if (status === 'ok') flash(message || '操作已完成');
            else if (status === 'rejected') flash(message || '已在来源窗口取消操作', true);
            else if (status === 'busy') flash(message || '来源编辑窗口正忙，请稍后重试', true);
            else if (status === 'timeout') flash(message || '等待来源窗口确认超时，已取消本轮操作', true);
            else if (status === 'partial') flash(message || '操作仅部分完成，请核对结果', true);
            else if (status === 'canceled') flash(message || '来源窗口或设置窗口已变化，已取消本轮操作', true);
            else if (status === 'unknown') flash((message || '会话操作结果待核对') + '（请在来源窗口核对实际状态后再操作，本次不会自动重放）', true);
            else flash(message || '来源编辑窗口未能完成操作', true);
        } catch (error) {
            if (!disposed) flash('会话操作未完成或结果待核对，请核对实际状态后重试：' + errorText(error), true);
        } finally {
            pendingOwnerAction = '';
            if (!disposed && isPermissionsPane(activePane)) renderPane(activePane);
        }
    }

    function isPermissionsPane(pane: string): boolean {
        return pane === 'permissions' || pane.startsWith('permissions-');
    }

    function ownerActionAvailable(): boolean {
        return !!deps.getGeneration?.() && typeof deps.backend.SettingsOwnerAction === 'function' && !pendingOwnerAction;
    }

    // ---------- 保存失败横幅 ----------
    function ensureBanner() {
        const pane = document.querySelector<HTMLElement>(`.settings-pane[data-pane="${activePane}"]`);
        if (!pane) return;
        if (banner && banner.isConnected && banner.parentElement === pane) return;
        if (banner) banner.remove();
        banner = document.createElement('div');
        banner.id = 'ai-pages-save-status';
        banner.className = 'set-card';
        banner.hidden = true;
        const row = document.createElement('div');
        row.className = 'set-row';
        const main = document.createElement('div');
        main.className = 'set-main';
        bannerText = document.createElement('span');
        bannerText.className = 'ai-pref-status-text';
        main.appendChild(bannerText);
        const control = document.createElement('div');
        control.className = 'set-control';
        retryButton = createButton({
            label: '重试保存',
            size: 'sm',
            onClick: () => {
                if (!retryButton || retryButton.disabled) return;
                retryButton.disabled = true;
                void store.retry().then(() => {
                    if (disposed) return;
                    if (retryButton) retryButton.disabled = false;
                    updateStatus();
                    if (store.isLoaded()) renderPane(activePane);
                });
            },
        });
        retryButton.id = 'ai-pages-retry';
        control.appendChild(retryButton);
        row.append(main, control);
        banner.appendChild(row);
        pane.insertBefore(banner, pane.firstChild);
    }

    function updateStatus() {
        if (disposed) return;
        ensureBanner();
        if (!banner || !bannerText || !retryButton) return;
        const loadError = store.loadError();
        if (loadError && !store.isLoaded()) {
            retryMode = 'load';
            banner.hidden = false;
            banner.dataset.state = 'load-failed';
            bannerText.textContent = '读取 AI 配置失败：' + loadError + '。原配置未被覆盖，可重试。';
            retryButton.textContent = '重试读取';
            retryButton.disabled = store.pending();
            return;
        }
        if (store.failed()) {
            retryMode = 'save';
            banner.hidden = false;
            banner.dataset.state = 'save-failed';
            bannerText.textContent = 'AI 设置未保存，修改仍保留在本窗口，可重试保存。';
            retryButton.textContent = '重试保存';
            retryButton.disabled = store.pending();
            return;
        }
        banner.hidden = true;
        banner.dataset.state = 'ok';
        retryButton.textContent = '重试保存';
        retryButton.disabled = store.pending();
    }

    // ---------- 渲染：AI 通用配置 ----------
    function renderModelSelect(el: HTMLSelectElement | null, selected: string) {
        if (!el) return;
        const options = view().modelOptions;
        const prev = el.value;
        setSelectOptions(el, [
            {value: '', label: '跟随当前会话模型（默认）'},
            ...options.map(opt => ({value: opt.ref, label: opt.label})),
        ]);
        const wanted = selected || '';
        el.value = options.some(opt => opt.ref === wanted) ? wanted : '';
        if (prev && options.some(opt => opt.ref === prev) && !selected) el.value = prev;
    }

    function renderPromptSelect() {
        const select = byId<HTMLSelectElement>('ai-opt-prompt');
        const text = byId<HTMLTextAreaElement>('ai-opt-prompt-text');
        const del = byId<HTMLButtonElement>('ai-opt-prompt-del');
        const prompts = view().prompts;
        const active = view().activePromptId;
        if (select) {
            const previous = select.value;
            setSelectOptions(select, prompts.map(prompt => ({
                value: prompt.id,
                label: prompt.name + (prompt.builtin ? '（内置）' : '') + (prompt.id === active ? ' · 默认' : ''),
            })));
            const keep = previous && prompts.some(p => p.id === previous) ? previous : active;
            select.value = keep || (prompts[0] ? prompts[0].id : '');
        }
        const selected = prompts.find(p => p.id === (select ? select.value : active)) || null;
        if (text) text.value = selected ? selected.content : '';
        if (del) del.disabled = !selected || !!selected.builtin;
    }

    function renderAiPane() {
        const v = view();
        const s = settings();
        const setCheck = (id: string, value: boolean) => { const el = byId<HTMLInputElement>(id); if (el) el.checked = !!value; };
        const setSelect = (id: string, value: string) => { const el = byId<HTMLSelectElement>(id); if (el) el.value = value; };
        const setValue = (id: string, value: string) => { const el = byId<HTMLInputElement>(id); if (el) el.value = value; };
        setSelect('ai-opt-memory-mode', v.memoryMode);
        setCheck('ai-opt-autocompact', v.autoCompact);
        setSelect('ai-opt-output-lang', v.outputLanguage);
        setCheck('ai-opt-auto-title', v.autoTitle);
        setCheck('ai-opt-auto-title-refresh', v.autoTitleRefresh);
        setCheck('ai-opt-suggest-next', v.suggestNext);
        ensureSuggestStyleControls();
        setCheck('ai-opt-suggest-style', v.suggestStyle);
        setCheck('ai-opt-suggest-adaptive', v.suggestAdaptive);
        setCheck('ai-opt-suggest-behavior', v.suggestBehavior);
        setCheck('ai-opt-suggest-behavior-use', v.suggestBehaviorUse);
        setCheck('ai-opt-log-enabled', v.logEnabled);
        ensureToolExecSwitch();
        setCheck('ai-opt-tool-exec-enabled', v.toolExecEnabled !== false);
        setSelect('ai-opt-tool-failure-max', String(v.toolFailureMax));
        // 工具并行与熔断总开关关闭时，下方分项禁用（值保留）。
        const toolExecEnabled = v.toolExecEnabled !== false;
        const failureSelect = byId<HTMLSelectElement>('ai-opt-tool-failure-max');
        if (failureSelect) failureSelect.disabled = !toolExecEnabled;
        setValue('ai-opt-subagent-max', String(v.subAgentMax));
        setValue('ai-opt-subagent-depth', String(v.subAgentMaxDepth));
        setValue('ai-opt-subagent-rounds', String(v.subAgentRounds));
        renderModelSelect(byId<HTMLSelectElement>('ai-opt-subagent-model'), v.subAgentModel);
        setValue('ai-opt-skill-index-max', String(v.skillIndexMaxUser));
        setSelect('ai-opt-idle-timeout', String(v.idleTimeoutSec));
        setSelect('ai-opt-ask-timeout', String(v.askTimeout));
        setSelect('ai-opt-ask-action', v.askTimeoutAction);
        setSelect('ai-opt-retry-max', String(v.retryMax));
        setCheck('ai-opt-notify-inapp', v.notifyInApp);
        setCheck('ai-opt-notify-system', v.notifySystem);
        setCheck('ai-opt-notify-finish', v.notifyFinish);
        setCheck('ai-opt-notify-error', v.notifyError);
        setCheck('ai-opt-notify-ask', v.notifyAsk);
        setCheck('ai-opt-notify-approve', v.notifyApprove);
        setCheck('ai-opt-notify-sound', v.notifySound);
        const parallels: Array<[string, number]> = [
            ['ai-opt-parallel-lite-read', v.toolParallelLiteRead],
            ['ai-opt-parallel-scan', v.toolParallelScan],
            ['ai-opt-parallel-web', v.toolParallelWeb],
            ['ai-opt-parallel-write', v.toolParallelWrite],
            ['ai-opt-parallel-spawn', v.toolParallelSpawn],
        ];
        for (const [id, val] of parallels) {
            const host = document.getElementById(id);
            if (!host) continue;
            let input = host.querySelector<HTMLInputElement>('input');
            if (!input) {
                const created = createInput({
                    type: 'number', min: 1, max: 32, step: 1,
                    className: 'ai-settings-input ai-font-size-num',
                    attrs: {'aria-label': id},
                    onChange: () => { onParallelChange(id, created.control.value); },
                });
                host.appendChild(created.element);
                input = created.control;
            }
            input.value = String(val);
            input.disabled = !toolExecEnabled;
        }
        if (s) {
            const setSettingCheck = (id: string, key: string, fallback: boolean) => {
                const el = byId<HTMLInputElement>(id);
                if (el) el.checked = s[key] === undefined ? fallback : !!s[key];
            };
            setSettingCheck('ai-opt-session-rail', 'aiSessionRail', true);
            setSettingCheck('ai-opt-show-usage', 'aiShowUsage', true);
            setSettingCheck('ai-opt-show-quota-pill', 'aiShowQuotaPill', false);
            setSettingCheck('ai-opt-show-thinking', 'aiShowThinking', true);
            setSettingCheck('ai-opt-always-collapse', 'aiAlwaysCollapse', false);
            setSettingCheck('ai-opt-turn-meta-all', 'aiShowEveryTurnMeta', false);
            setSettingCheck('ai-opt-assistant-card', 'aiAssistantCard', false);
            setSettingCheck('ai-opt-todos-expanded', 'aiTodosDefaultExpanded', false);
            setSettingCheck('ai-opt-inline-widgets', 'aiInlineWidgets', true);
            setSettingCheck('ai-opt-context-slim', 'aiContextSlim', true);
            setSettingCheck('ai-opt-cognition', 'aiCognition', false);
            ensureHistorySwitch();
            setSettingCheck('ai-opt-history-recall', 'aiComposerHistory', true);
            setSettingCheck('ai-opt-auto-collapse-editor', 'aiAutoCollapseEditor', false);
            setSettingCheck('ai-opt-expand-editor-on-tab', 'editorExpandOnNewTab', true);
            const chain = byId<HTMLSelectElement>('ai-opt-tool-chain-style');
            if (chain) chain.value = s.aiToolChainStyle === 'quote' ? 'quote' : 'card';
            const send = byId<HTMLSelectElement>('ai-opt-sendkey');
            if (send) send.value = s.aiSendKey === 'ctrl-enter' ? 'ctrl-enter' : 'enter';
            const font = Math.min(32, Math.max(10, Number(s.aiChatFont) || 15));
            const range = byId<HTMLInputElement>('ai-opt-chatfont');
            const num = byId<HTMLInputElement>('ai-opt-chatfont-val');
            if (range) range.value = String(font);
            if (num) num.value = String(font);
        }
        const memPath = document.getElementById('ai-opt-memory-path');
        if (memPath) memPath.textContent = '记忆目录：请到来源编辑窗口的「记忆管理」中查看';
        const logPath = document.getElementById('ai-opt-log-path');
        if (logPath) logPath.textContent = '需主窗口运行态';
    }

    function onParallelChange(id: string, raw: string) {
        if (!store.isLoaded()) return;
        const map: Record<string, string> = {
            'ai-opt-parallel-lite-read': 'toolParallelLiteRead',
            'ai-opt-parallel-scan': 'toolParallelScan',
            'ai-opt-parallel-web': 'toolParallelWeb',
            'ai-opt-parallel-write': 'toolParallelWrite',
            'ai-opt-parallel-spawn': 'toolParallelSpawn',
        };
        const field = map[id];
        if (!field) return;
        (view() as any)[field] = raw;
        saveConfig();
    }

    // ---------- 渲染：个性化 ----------
    function updatePersonaCounts() {
        const v = view();
        const ic = document.getElementById('ai-persona-instructions-count');
        if (ic) ic.textContent = String(v.persona.customInstructions.length) + ' / 2048';
        const tc = document.getElementById('ai-persona-text-count');
        if (tc) tc.textContent = String(v.persona.personaText.length) + ' / 4096';
        const hint = document.getElementById('ai-persona-name-hint');
        if (hint) {
            const d = AI_PERSONA_NAME_DEFAULTS;
            hint.textContent = v.outputLanguage === 'en'
                ? '留空即用默认名：' + d.en + '（中文名 ' + d.zh + ' / 自称 ' + d.nickname + '）'
                : '留空即用默认名：' + d.zh + '（自称 ' + d.nickname + '），英文输出时用 ' + d.en;
        }
    }

    function syncPersonaInputs(force = false) {
        const p = view().persona;
        const set = (id: string, value: string) => {
            const el = byId<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>(id);
            if (!el) return;
            if (!force && document.activeElement === el) return;
            el.value = value;
        };
        set('ai-persona-user-label', p.userLabel);
        set('ai-persona-name', p.assistantName.custom);
        set('ai-persona-style', p.replyStyle);
        set('ai-persona-mascot', p.mascotMode || 'natural');
        set('ai-persona-instructions', p.customInstructions);
        set('ai-persona-text', p.personaText);
        updatePersonaCounts();
    }

    function ensureMemoryListHost(): HTMLElement | null {
        const preview = document.getElementById('ai-persona-memory-preview');
        if (!preview) return null;
        let host = document.getElementById('ai-persona-memory-list');
        if (!host) {
            host = document.createElement('div');
            host.id = 'ai-persona-memory-list';
            host.className = 'ai-memory-list';
            preview.parentElement?.insertBefore(host, preview);
        }
        return host;
    }

    async function previewMemoryEntry(generation: string, listSeq: number, id: string, name: string) {
        const preview = document.getElementById('ai-persona-memory-preview');
        if (!preview) return;
        if (typeof deps.backend.AIMemoryRead !== 'function') {
            preview.textContent = '当前版本不支持预览记忆条目。';
            return;
        }
        preview.textContent = '正在读取 ' + name + ' …';
        try {
            const raw: any = await deps.backend.AIMemoryRead(generation, id);
            if (disposed || listSeq !== memoryListSeq) return;
            const text = typeof raw?.text === 'string' ? raw.text : '';
            const max = 20000;
            preview.textContent = text.length > max ? text.slice(0, max) + '\n…（预览已截断，共 ' + text.length + ' 字符）' : text;
        } catch (error) {
            if (disposed || listSeq !== memoryListSeq) return;
            preview.textContent = '预览失败：' + errorText(error);
        }
    }

    async function loadMemoryList() {
        const preview = document.getElementById('ai-persona-memory-preview');
        const mode = document.getElementById('ai-persona-memory-mode');
        const host = ensureMemoryListHost();
        if (!preview || !host) return;
        host.textContent = '';
        const generation = deps.getGeneration?.();
        if (!generation || typeof deps.backend.AIMemoryList !== 'function') {
            if (mode) mode.textContent = '不可用（缺少窗口来源代次或后端能力）';
            preview.textContent = '当前窗口无法读取记忆目录，请在来源编辑窗口使用原入口。';
            return;
        }
        const seq = ++memoryListSeq;
        if (mode) mode.textContent = '正在读取记忆目录…';
        try {
            const raw: any = await deps.backend.AIMemoryList(generation);
            if (disposed || seq !== memoryListSeq) return;
            const scope = raw?.scope === 'app' ? 'app' : 'workspace';
            const entries = Array.isArray(raw?.entries) ? raw.entries : [];
            if (mode) mode.textContent = scope === 'app' ? '应用数据 ai-memory' : '工作区 .cadt/memory';
            if (!entries.length) {
                preview.textContent = '（还没有记忆文件；写入仍走原入口）';
                return;
            }
            preview.textContent = '选择上方条目查看只读预览。';
            for (const entry of entries) {
                const name = String(entry?.name || '');
                const id = String(entry?.id || '');
                if (!name || !id) continue;
                const size = Number(entry?.size) || 0;
                const button = createButton({
                    label: name + ' · ' + formatBytes(size) + (entry?.tooLarge ? ' · 过大' : ''),
                    size: 'sm',
                    disabled: !!entry?.tooLarge,
                    onClick: () => { void previewMemoryEntry(generation, seq, id, name); },
                });
                button.dataset.memoryEntryId = id;
                button.dataset.memoryEntryName = name;
                host.appendChild(button);
            }
        } catch (error) {
            if (disposed || seq !== memoryListSeq) return;
            if (mode) mode.textContent = '记忆目录读取失败';
            preview.textContent = '读取记忆目录失败：' + errorText(error);
        }
    }

    function renderPersonaPane() {
        syncPersonaInputs(true);
        const open = byId<HTMLButtonElement>('ai-persona-memory-open');
        if (open) open.disabled = !deps.openOwnerDestination;
        void loadMemoryList();
    }

    function takePersona(field: 'userLabel' | 'assistantName' | 'instructions' | 'persona') {
        if (!store.isLoaded()) return;
        const next = JSON.parse(JSON.stringify(view().persona));
        if (field === 'userLabel') next.userLabel = String(byId<HTMLInputElement>('ai-persona-user-label')?.value || '');
        else if (field === 'assistantName') next.assistantName.custom = String(byId<HTMLInputElement>('ai-persona-name')?.value || '');
        else if (field === 'instructions') next.customInstructions = String(byId<HTMLTextAreaElement>('ai-persona-instructions')?.value || '');
        else next.personaText = String(byId<HTMLTextAreaElement>('ai-persona-text')?.value || '');
        view().persona = next;
        updatePersonaCounts();
    }

    function schedulePersonaSave(immediate = false) {
        clearTimeout(personaTimer);
        if (immediate) { personaTimer = 0; saveConfig(); return; }
        personaTimer = window.setTimeout(() => { personaTimer = 0; saveConfig(); }, 300);
    }

    // ---------- 渲染：上下文 ----------
    function renderContextPane() {
        renderPromptSelect();
        const s = settings();
        if (s) {
            for (const [id, key] of Object.entries(INJECT_SETTING_KEYS)) {
                const el = byId<HTMLInputElement>(id);
                if (el) el.checked = s[key] === undefined ? true : s[key] !== false;
            }
            const budget = byId<HTMLInputElement>('ai-opt-agents-budget');
            if (budget) budget.value = String(Math.min(512, Math.max(8, Math.round(Number(s.aiAgentsBudgetKb) || 64))));
        }
        const skill = byId<HTMLInputElement>('ai-opt-skill-index-max');
        if (skill) skill.value = String(view().skillIndexMaxUser);
        for (const id of ['ai-opt-inject-preview', 'ai-opt-inject-preview-project', 'ai-opt-inject-preview-persona', 'ai-opt-inject-preview-env']) {
            const node = document.getElementById(id);
            if (node) node.textContent = '四张注入预览需在来源编辑窗口就地展示；点击“在来源窗口查看注入预览”打开来源窗口上下文注入卡，本窗不读取提示词、环境变量或会话正文。';
        }
        for (const id of ['ai-opt-inject-preview-sample', 'ai-opt-inject-preview-project-sample', 'ai-opt-inject-preview-persona-sample', 'ai-opt-inject-preview-env-sample']) {
            const node = document.getElementById(id);
            if (node) node.hidden = true;
        }
        const previewHost = document.getElementById('ai-opt-inject-preview')?.parentElement;
        if (previewHost && !document.getElementById('ai-opt-inject-preview-open')) {
            const openPreview = createButton({
                label: '在来源窗口查看注入预览',
                size: 'sm',
                onClick: () => {
                    const opener = deps.openOwnerDestination;
                    if (!opener) { flash('当前版本不支持委托来源窗口展示注入预览。', true); return; }
                    openPreview.disabled = true;
                    void opener('inject-preview').then(ok => {
                        if (disposed) return;
                        openPreview.disabled = false;
                        if (ok) flash('已在来源编辑窗口打开上下文注入预览。');
                        else flash('未能打开来源窗口注入预览，设置窗口与当前输入仍保留。', true);
                    }).catch(error => {
                        if (disposed) return;
                        openPreview.disabled = false;
                        flash('打开来源窗口注入预览失败：' + errorText(error), true);
                    });
                },
            });
            openPreview.id = 'ai-opt-inject-preview-open';
            openPreview.dataset.tip = '委托来源编辑窗口就地展示工作区/项目/个性化/环境变量四张注入预览；只在真实打开后回执。';
            const firstPreview = document.getElementById('ai-opt-inject-preview');
            if (firstPreview && firstPreview.parentElement === previewHost) previewHost.insertBefore(openPreview, firstPreview);
            else previewHost.appendChild(openPreview);
        }
    }

    function selectedPrompt() {
        const select = byId<HTMLSelectElement>('ai-opt-prompt');
        const id = select ? select.value : view().activePromptId;
        return view().prompts.find(p => p.id === id) || null;
    }

    function openNameDialog(title: string, label: string, okLabel: string, onSubmit: (name: string) => void, initial = '') {
        const body = document.createElement('div');
        body.className = 'set-desc';
        const caption = document.createElement('div');
        caption.textContent = label;
        const fieldInput = createInput({
            type: 'text', id: 'ai-prompt-name-dialog-input', value: initial,
            className: 'ai-settings-input', attrs: {maxlength: '40'},
        });
        const field = fieldInput.control;
        body.append(caption, fieldInput.element);
        let dialog: {close: () => void} | null = null;
        const cancel = createButton({label: '取消', onClick: () => dialog?.close()});
        const ok = createButton({
            label: okLabel,
            variant: 'primary',
            onClick: () => {
                try {
                    onSubmit(String(field.value || ''));
                    dialog?.close();
                } catch (error) {
                    flash(errorText(error), true);
                }
            },
        });
        ok.id = 'ai-prompt-dialog-ok';
        cancel.id = 'ai-prompt-dialog-cancel';
        dialog = openModal({id: 'p5-settings-standalone-prompt-dialog', mask: 'auto', tier: 'modal', initialFocus: field}, {title, body, footer: [cancel, ok]});
    }

    function confirmDialog(message: string, okLabel: string, title: string, onOk: () => void) {
        const body = document.createElement('div');
        body.className = 'set-desc';
        body.textContent = message;
        let dialog: {close: () => void} | null = null;
        const cancel = createButton({label: '取消', onClick: () => dialog?.close()});
        const ok = createButton({label: okLabel, variant: 'primary', onClick: () => { dialog?.close(); onOk(); }});
        ok.id = 'ai-prompt-confirm-ok';
        dialog = openModal({id: 'p5-settings-standalone-prompt-confirm', mask: 'auto', tier: 'modal'}, {title, body, footer: [cancel, ok]});
    }

    // ---------- 渲染：模型（账号与密钥编辑 + 目录同步 + 脱敏摘要） ----------
    let catalogBusy = false;
    let catalogText = '';
    let catalogLoaded = false;
    let catalogSeq = 0;
    let catalogFormatSelect: {control: HTMLSelectElement} | null = null;
    // 当前 v2 表提供的平台键（账号编辑「模型平台」下拉的来源；来自缓存 / 同步到的 v2 原文）
    let catalogPlatformKeys: string[] = [];

    async function catalogSource(): Promise<string> {
        if (typeof deps.backend.GetDataSource !== 'function') return 'gitee';
        try {
            return (await deps.backend.GetDataSource()) === 'github' ? 'github' : 'gitee';
        } catch {
            // 忽略原因：数据源读取失败时沿用默认地址，同步结果仍会在下方可见报告
            return 'gitee';
        }
    }

    function catalogPlan(source: string) {
        // 与主 store 同源：planCatalogSync 额外给出 official / custom / sourceKey（v2 候选校验要用）。
        return planCatalogSync(settings() || {}, source, MODEL_CATALOG_V2_READ_ENABLED);
    }

    // 为自定义同步地址追加「格式」选择行（动态建行，不改静态页面骨架）。
    function ensureCatalogFormatRow(): {control: HTMLSelectElement} | null {
        if (catalogFormatSelect) return catalogFormatSelect;
        const existing = document.getElementById('ai-catalog-format') as HTMLSelectElement | null;
        if (existing) {
            catalogFormatSelect = {control: existing};
            return catalogFormatSelect;
        }
        const urlInput = document.getElementById('ai-catalog-url');
        const row = urlInput ? urlInput.closest('.set-row') : null;
        if (!row || !row.parentElement) return null;
        const created = createSelect({
            id: 'ai-catalog-format',
            className: 'ai-settings-input',
            options: [
                {value: 'v1', label: 'v1（catalog.json，默认）'},
                {value: 'v2', label: 'v2（catalog.v2.json）'},
            ],
            attrs: {'aria-label': '自定义同步地址格式'},
        });
        const wrapper = document.createElement('div');
        wrapper.className = 'set-row';
        wrapper.id = 'ai-catalog-format-row';
        const main = document.createElement('div');
        main.className = 'set-main';
        const title = document.createElement('div');
        title.className = 'set-title';
        title.textContent = '自定义地址格式';
        const desc = document.createElement('div');
        desc.className = 'set-desc';
        desc.textContent = '仅自定义同步地址时生效；默认地址跟随应用约定。切换会清空当前内存状态并重新读取。';
        main.append(title, desc);
        const control = document.createElement('div');
        control.className = 'set-control';
        control.appendChild(created.element);
        wrapper.append(main, control);
        row.insertAdjacentElement('afterend', wrapper);
        catalogFormatSelect = created;
        return created;
    }

    function setCatalogText(text: string) {
        catalogText = text;
        const status = document.getElementById('ai-catalog-status');
        if (status) status.textContent = text;
    }

    async function loadCachedCatalog() {
        if (catalogLoaded) {
            const status = document.getElementById('ai-catalog-status');
            if (status && catalogText) status.textContent = catalogText;
            return;
        }
        catalogLoaded = true;
        const seq = ++catalogSeq;
        const source = await catalogSource();
        if (disposed || seq !== catalogSeq) return;
        const plan = catalogPlan(source);
        if (plan.format === 'v2') {
            if (typeof deps.backend.AIModelCatalogCachedV2 !== 'function') {
                setCatalogText('当前版本不支持读取模型配置表 v2 缓存。');
                return;
            }
            try {
                const cached: any = await deps.backend.AIModelCatalogCachedV2(plan.url);
                if (disposed || seq !== catalogSeq) return;
                catalogPlatformKeys = platformKeysFromCatalogText(cached?.text);
                const summary = catalogV2SummaryFromText(cached?.text);
                if (summary.ok) {
                    const rev = Number(cached?.revision) || summary.revision;
                    const at = Number(cached?.fetchedAt) || 0;
                    setCatalogText(formatCatalogV2Status({revision: rev, count: summary.count}, at > 0 ? (at < 1e12 ? at * 1000 : at) : 0, '来自本地缓存'));
                } else {
                    setCatalogText('尚未同步模型配置表 v2（主窗口沿用内置表）。');
                }
            } catch (error) {
                if (disposed || seq !== catalogSeq) return;
                setCatalogText('读取模型配置表 v2 缓存失败：' + errorText(error));
            }
            return;
        }
        if (typeof deps.backend.AIModelCatalogCached !== 'function') {
            setCatalogText('当前版本不支持读取模型配置表缓存。');
            return;
        }
        try {
            const cached: any = await deps.backend.AIModelCatalogCached();
            if (disposed || seq !== catalogSeq) return;
            const summary = catalogSummaryFromText(cached?.text);
            if (summary.ok) {
                const at = Number(cached?.fetchedAt) || 0;
                const when = at > 0 ? ' · 缓存时间 ' + new Date(at < 1e12 ? at * 1000 : at).toLocaleString() : '';
                setCatalogText('模型配置表：' + (summary.version ? 'v' + summary.version + ' · ' : '') + summary.count + ' 个模型 · 来自本地缓存' + when);
            } else {
                setCatalogText('尚未同步模型配置表（主窗口沿用内置表）。');
            }
        } catch (error) {
            if (disposed || seq !== catalogSeq) return;
            setCatalogText('读取模型配置表缓存失败：' + errorText(error));
        }
    }

    function resetCatalogState() {
        catalogSeq += 1; // 让在飞请求结果过期
        catalogBusy = false;
        catalogLoaded = false;
        catalogText = '';
        catalogPlatformKeys = [];
        const syncBtn = byId<HTMLButtonElement>('ai-catalog-sync');
        if (syncBtn) syncBtn.disabled = false;
        setCatalogText('正在读取模型配置表…');
        void loadCachedCatalog();
    }

    async function syncCatalogV2(plan: {url: string; official: boolean; sourceKey: string}) {
        // 与主 store 同一套候选校验（全量校验 / 2MiB / 官方最低 revision + 导出字节摘要 / 当前快照比对）：
        // 不通过直接抛错、不 commit，避免设置窗把浅校验过的候选写进 model-catalog.v2.json 缓存。
        const outcome = await syncCatalogV2WithValidation(deps.backend, plan);
        catalogPlatformKeys = platformKeysFromCatalogText(outcome.text);
        const text = formatCatalogV2Status({revision: outcome.revision, count: outcome.count}, toCatalogMs(outcome.fetchedAt, 0), '已同步');
        return {text, count: outcome.count};
    }

    async function syncCatalog() {
        if (catalogBusy) return;
        const seq = ++catalogSeq;
        catalogBusy = true;
        const button = byId<HTMLButtonElement>('ai-catalog-sync');
        if (button) button.disabled = true;
        setCatalogText('正在同步模型配置表…');
        try {
            const source = await catalogSource();
            if (disposed || seq !== catalogSeq) return;
            const plan = catalogPlan(source);
            if (plan.format === 'v2') {
                const result = await syncCatalogV2(plan);
                if (disposed || seq !== catalogSeq) return;
                setCatalogText(result.text);
                flash('模型配置表 v2 已同步：' + result.count + ' 个模型');
                return;
            }
            if (typeof deps.backend.AIModelCatalogSync !== 'function') throw new Error('当前版本不支持同步模型配置表');
            const result: any = await deps.backend.AIModelCatalogSync(plan.url);
            if (disposed || seq !== catalogSeq) return;
            const summary = catalogSummaryFromText(result?.text);
            if (!summary.ok) throw new Error('返回内容不是合法的模型配置表');
            const at = Number(result?.fetchedAt) || 0;
            const when = at > 0 ? ' · ' + new Date(at < 1e12 ? at * 1000 : at).toLocaleString() : '';
            setCatalogText('模型配置表：' + (summary.version ? 'v' + summary.version + ' · ' : '') + summary.count + ' 个模型 · 已同步' + when);
            flash('模型配置表已同步：' + summary.count + ' 个模型');
        } catch (error) {
            if (disposed || seq !== catalogSeq) return;
            const message = errorText(error);
            setCatalogText('同步失败：' + message + '（已保留旧缓存）');
            flash('同步模型配置表失败：' + message, true);
        } finally {
            if (seq === catalogSeq) {
                catalogBusy = false;
                const current = byId<HTMLButtonElement>('ai-catalog-sync');
                if (current) current.disabled = false;
            }
        }
    }

    function confirmAction(message: string, action: () => unknown, okLabel = '确定', title = '确认', variant?: string) {
        const body = document.createElement('div');
        body.className = 'set-desc';
        body.textContent = message;
        let dialog: {close: () => void} | null = null;
        const cancel = createButton({label: '取消', onClick: () => dialog?.close()});
        cancel.id = 'p5-settings-ai-confirm-cancel';
        const ok = createButton({
            label: okLabel, variant: variant === 'danger' ? 'danger' : 'primary',
            onClick: () => { dialog?.close(); void action(); },
        });
        ok.id = 'p5-settings-ai-confirm-ok';
        dialog = openModal({id: 'p5-settings-ai-confirm', mask: 'auto', tier: 'modal'}, {title, body, footer: [cancel, ok]});
    }

    const accountEditor = createAIAccountEditor({
        store,
        flash,
        enhanceSelect: deps.enhanceSelect,
        // 账号「模型平台」下拉：只列当前 v2 表提供的键 + 通用（旧值由编辑器保留并提示）
        catalogPlatforms: () => catalogPlatformKeys.slice(),
        onSaved: () => { if (!disposed) { updateStatus(); renderPane(activePane); } },
        onChanged: () => { if (!disposed) { updateStatus(); renderPane(activePane); } },
        goCopy: typeof deps.backend.CopyText === 'function'
            ? async (text: string) => { await deps.backend.CopyText?.(text); }
            : undefined,
        openDir: typeof deps.backend.AIAppDir === 'function' && typeof deps.backend.ShowInFolder === 'function'
            ? async () => {
                const dir = String(await deps.backend.AIAppDir?.() || '');
                if (dir) await deps.backend.ShowInFolder?.(dir);
            }
            : undefined,
    });

    const modelListView = createAIModelListView({
        store,
        flash,
        confirmAction,
        openEditor: (accountId, opts) => openAccountEditor(accountId, opts),
        openGroupEditor: groupId => openGroupEditor(groupId),
        onChanged: () => { if (!disposed) { updateStatus(); renderPane(activePane); } },
    });

    function openAccountEditor(accountId: string | null, opts?: {groupId?: string}) {
        accountEditor.open(accountId, opts);
    }

    function openGroupEditor(groupId: string | null) {
        if (!store.isLoaded()) {
            flash('AI 配置尚未成功读取，无法编辑账号分组；请先重试读取。', true);
            return;
        }
        const existing = groupId ? store.groupForEdit(groupId) : null;
        if (groupId && !existing) {
            flash('账号分组不存在或已被删除', true);
            return;
        }
        const body = document.createElement('div');
        body.className = 'ai-group-editor';
        const field = (labelText: string, controlEl: HTMLElement, hint?: string) => {
            const wrap = document.createElement('div');
            wrap.className = 'set-row';
            const main = document.createElement('div');
            main.className = 'set-main';
            const title = document.createElement('div');
            title.className = 'set-title';
            title.textContent = labelText;
            main.appendChild(title);
            if (hint) {
                const desc = document.createElement('div');
                desc.className = 'set-desc';
                desc.textContent = hint;
                main.appendChild(desc);
            }
            const control = document.createElement('div');
            control.className = 'set-control';
            control.appendChild(controlEl);
            wrap.append(main, control);
            body.appendChild(wrap);
        };
        const nameInput = createInput({type: 'text', id: 'ai-group-name', value: existing ? existing.name : '', className: 'ai-settings-input', attrs: {maxlength: '80'}});
        field('分组名称', nameInput.element);
        const rotation = createCheckbox({id: 'ai-group-rotation', label: '自动轮换成员', checked: existing ? existing.rotation : true});
        field('自动轮换', rotation.element, '关闭后为纯分类组，成员不随认证失败自动切换。');
        const modelsInput = createTextarea({
            id: 'ai-group-models', rows: 4,
            value: existing ? existing.models.join('\n') : '',
            className: 'ai-settings-input ai-settings-textarea',
            placeholder: '每行一个模型 ID（模型归分组，成员共用）',
            attrs: {spellcheck: 'false'},
        });
        field('分组模型 ID 清单', modelsInput.element, '组内成员共用本清单；未知条目与账号密钥原样保留。');
        const candidatesList: Array<{id: string; name: string}> = [];
        if (existing) {
            for (const item of existing.candidates) candidatesList.push(item);
        } else {
            for (const acct of view().accountSummaries) {
                if (!acct.groupName) candidatesList.push({id: acct.id, name: acct.name});
            }
        }
        const selected = new Set<string>(existing ? existing.members.map(m => m.id) : []);
        const memberBox = document.createElement('div');
        memberBox.className = 'ai-group-members';
        const checks: Array<{id: string; control: HTMLInputElement}> = [];
        for (const candidate of candidatesList) {
            const cb = createCheckbox({id: 'ai-group-member-' + candidate.id, label: candidate.name, checked: selected.has(candidate.id)});
            cb.control.dataset.memberId = candidate.id;
            checks.push({id: candidate.id, control: cb.control});
            memberBox.appendChild(cb.element);
        }
        if (!candidatesList.length) {
            const empty = document.createElement('div');
            empty.className = 'set-desc';
            empty.textContent = '暂无可加入的独立账号（已属于其他分组的账号需先在其分组中调整）。';
            memberBox.appendChild(empty);
        }
        field('组成员（不删除账号，可随时调整）', memberBox);
        let dialog: {close: () => void} | null = null;
        const cancel = createButton({label: '取消', onClick: () => dialog?.close()});
        cancel.id = 'ai-group-cancel';
        const save = createButton({
            label: existing ? '保存分组' : '创建分组', variant: 'primary',
            onClick: () => {
                if (!store.isLoaded()) return;
                const name = String(nameInput.control.value || '').trim();
                const modelIds = String(modelsInput.control.value || '').split(/\r?\n/);
                const memberIds = checks.filter(c => c.control.checked).map(c => c.id);
                const currentMemberId = existing && memberIds.includes(existing.currentMemberId) ? existing.currentMemberId : '';
                dialog?.close();
                void store.saveGroup({
                    id: existing ? existing.id : undefined,
                    name,
                    rotation: !!rotation.control.checked,
                    modelIds,
                    memberIds,
                    ...(currentMemberId ? {currentMemberId} : {}),
                }).then(saved => {
                    if (disposed) return;
                    if (saved) {
                        flash((existing ? '已保存账号分组：' : '已创建账号分组：') + name);
                        updateStatus();
                        renderPane(activePane);
                    } else {
                        flash('账号分组未保存，修改仍保留在本窗口内存，可重试保存。', true);
                        updateStatus();
                        renderPane(activePane);
                    }
                });
            },
        });
        save.id = 'ai-group-save';
        dialog = openModal({id: 'p5-settings-group-editor', mask: 'auto', tier: 'modal', initialFocus: nameInput.control},
            {title: existing ? '编辑账号分组' : '新建账号分组', body, footer: [cancel, save]});
    }

    function renderHelperSelect(el: HTMLSelectElement | null, selected: string) {
        if (!el) return;
        const options = view().modelOptions;
        const wanted = selected || '';
        setSelectOptions(el, [
            {value: '', label: '跟随当前会话模型（默认）'},
            ...options.map(opt => ({value: opt.ref, label: opt.label})),
        ]);
        el.value = options.some(opt => opt.ref === wanted) ? wanted : '';
        refreshSelect(el);
    }

    function renderHelperModelSection() {
        ensureHelperModelControls();
        const v = view();
        const perTask = v.helperPerTask === true;
        const toggle = byId<HTMLInputElement>('ai-opt-helper-per-task');
        if (toggle) toggle.checked = perTask;
        const unifiedRow = document.getElementById('ai-helper-unified-row');
        if (unifiedRow) unifiedRow.classList.toggle('hidden', perTask);
        renderHelperSelect(byId<HTMLSelectElement>('ai-opt-helper-model'), v.helperModel);
        const tasks = normalizeHelperTaskModels(v.helperTaskModels);
        for (const [rowId, selectId, ref] of [
            ['ai-helper-row-title', 'ai-opt-helper-model-title', tasks.title],
            ['ai-helper-row-summary', 'ai-opt-helper-model-summary', tasks.summary],
            ['ai-helper-row-suggest', 'ai-opt-helper-model-suggest', tasks.suggest],
        ] as const) {
            const row = document.getElementById(rowId);
            if (row) row.classList.toggle('hidden', !perTask);
            renderHelperSelect(byId<HTMLSelectElement>(selectId), ref);
        }
    }

    function renderModelsPane() {
        renderHelperModelSection();
        const host = document.getElementById('ai-model-list');
        if (host) {
            const groupsHost = document.getElementById('ai-model-groups-list');
            if (groupsHost) groupsHost.remove();
            modelListView.render();
        }
        const groupBtn = byId<HTMLButtonElement>('ai-model-create-group');
        if (groupBtn) {
            groupBtn.disabled = false;
            delete groupBtn.dataset.standaloneDisabled;
            groupBtn.dataset.tip = '新建账号分组：成员从独立账号中勾选，模型归分组，密钥仍只在本窗单向写入。';
            groupBtn.setAttribute('title', groupBtn.dataset.tip);
        }
        const createBtn = byId<HTMLButtonElement>('ai-model-create');
        if (createBtn) {
            createBtn.disabled = false;
            delete createBtn.dataset.standaloneDisabled;
            createBtn.dataset.tip = '';
            createBtn.removeAttribute('title');
        }
        const syncBtn = byId<HTMLButtonElement>('ai-catalog-sync');
        if (syncBtn) {
            syncBtn.disabled = catalogBusy;
            delete syncBtn.dataset.standaloneDisabled;
            syncBtn.dataset.tip = '';
            syncBtn.removeAttribute('title');
        }
        const s = settings();
        const format = ensureCatalogFormatRow();
        if (s) {
            const auto = byId<HTMLInputElement>('ai-catalog-auto');
            if (auto) auto.checked = s.aiCatalogAutoSync === true;
            const url = byId<HTMLInputElement>('ai-catalog-url');
            if (url && document.activeElement !== url) url.value = String(s.aiCatalogURL || '');
            if (format) {
                const value = s.aiCatalogFormat === 'v2' ? 'v2' : 'v1';
                if (format.control.value !== value) format.control.value = value;
            }
        }
        const status = document.getElementById('ai-catalog-status');
        if (status && catalogText) status.textContent = catalogText;
        void loadCachedCatalog();
    }

    // ---------- 渲染：权限 ----------
    function renderTurnReviewSlots() {
        const policy = view().turnReview;
        const makeCheck = (slotId: string, id: string, checked: boolean, field: 'capture' | 'history', label: string) => {
            const slot = document.getElementById(slotId);
            if (!slot) return;
            slot.innerHTML = '';
            const created = createSwitch({
                id, checked, attrs: {'aria-label': label},
                onChange: () => {
                    if (!store.isLoaded()) return;
                    const next = {...view().turnReview, [field]: !!created.control.checked};
                    view().turnReview = next;
                    saveConfig();
                },
            });
            slot.appendChild(created.element);
        };
        makeCheck('turn-review-capture-slot', 'turn-review-capture', policy.capture, 'capture', '保存可审阅的差异');
        makeCheck('turn-review-history-slot', 'turn-review-history', policy.history, 'history', '保留多个变更轮次');
        const makeNumber = (slotId: string, id: string, value: number, min: number, max: number, field: 'maxTurns' | 'days', label: string) => {
            const slot = document.getElementById(slotId);
            if (!slot) return;
            slot.innerHTML = '';
            const created = createInput({
                type: 'number', id, min, max, step: 1, value: String(value),
                className: 'ai-settings-input ai-font-size-num', attrs: {'aria-label': label},
                onChange: () => {
                    if (!store.isLoaded()) return;
                    const n = Number(created.control.value);
                    const bounded = Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : value;
                    created.control.value = String(bounded);
                    const next = {...view().turnReview, [field]: bounded};
                    view().turnReview = next;
                    saveConfig();
                },
            });
            slot.appendChild(created.element);
        };
        makeNumber('turn-review-max-slot', 'turn-review-max', policy.maxTurns, 1, 500, 'maxTurns', '每会话轮数上限');
        makeNumber('turn-review-days-slot', 'turn-review-days', policy.days, 1, 365, 'days', '正文保留天数');
        const clearSlot = document.getElementById('turn-review-clear-slot');
        if (clearSlot) {
            clearSlot.innerHTML = '';
            const available = ownerActionAvailable();
            const btn = createButton({
                label: '清理当前会话的差异正文',
                size: 'sm',
                disabled: !available,
                onClick: () => { void runOwnerSessionAction('turn-review-clear'); },
            });
            btn.id = 'turn-review-clear';
            btn.disabled = !available;
            btn.dataset.tip = available
                ? '委托来源编辑窗口确认其当前目标会话后清理差异正文。'
                : '设置窗来源尚未就绪或当前版本不支持委托会话操作，已禁用。';
            clearSlot.appendChild(btn);
        }
    }

    async function loadProjectRules() {
        const permPath = document.getElementById('ai-opt-perm-path');
        const permTable = document.getElementById('ai-opt-perm-table');
        if (!permTable) return;
        const seq = ++rulesReadSeq;
        permTable.innerHTML = '';
        const note = document.createElement('div');
        note.className = 'ai-approved-empty';
        note.id = 'ai-opt-perm-read-status';
        note.textContent = '正在读取项目规则…';
        permTable.appendChild(note);
        const generation = deps.getGeneration?.();
        if (!generation || typeof deps.backend.AIProjectRulesRead !== 'function') {
            if (permPath) permPath.textContent = '项目规则只读预览不可用（缺少窗口来源代次或后端能力）';
            note.textContent = '项目规则只读预览不可用；编辑请使用原设置窗口入口。';
            return;
        }
        try {
            const raw: any = await deps.backend.AIProjectRulesRead(generation);
            if (disposed || seq !== rulesReadSeq) return;
            if (permPath) permPath.textContent = (raw?.exists ? '工作区 ' : '工作区（尚未创建）') + String(raw?.displayPath || '.cadt/permissions.json') + '（只读预览）';
            permTable.innerHTML = '';
            if (!raw?.exists) {
                const empty = document.createElement('div');
                empty.className = 'ai-approved-empty';
                empty.textContent = '当前工作区尚未创建项目规则文件。';
                permTable.appendChild(empty);
                return;
            }
            const text = typeof raw?.text === 'string' ? raw.text : '';
            const pre = document.createElement('pre');
            pre.className = 'ai-perm-readonly-preview';
            pre.id = 'ai-opt-perm-readonly-preview';
            const max = 20000;
            pre.textContent = text.length > max ? text.slice(0, max) + '\n…（预览已截断，共 ' + text.length + ' 字符）' : text;
            permTable.appendChild(pre);
        } catch (error) {
            if (disposed || seq !== rulesReadSeq) return;
            if (permPath) permPath.textContent = '项目规则读取失败';
            permTable.innerHTML = '';
            const failed = document.createElement('div');
            failed.className = 'ai-approved-empty';
            failed.id = 'ai-opt-perm-read-status';
            failed.textContent = '读取项目规则失败：' + errorText(error);
            permTable.appendChild(failed);
        }
    }

    async function loadClassifierStatus() {
        const localStatus = document.getElementById('ai-opt-local-status');
        if (!localStatus) return;
        const seq = ++classifierSeq;
        localStatus.textContent = '正在读取分类器学习数据状态…';
        const generation = deps.getGeneration?.();
        if (!generation || typeof deps.backend.AISettingsClassifierStatus !== 'function') {
            localStatus.textContent = '未启用（缺少窗口来源代次或后端能力）';
            return;
        }
        try {
            const raw: any = await deps.backend.AISettingsClassifierStatus(generation);
            if (disposed || seq !== classifierSeq) return;
            localStatus.textContent = '';
            const bits: string[] = [];
            if (raw?.exists) {
                bits.push('学习数据 ' + (Number(raw.fileCount) || 0) + ' 个文件 · ' + formatBytes(Number(raw.bytes) || 0));
                if (raw.hasWeights) bits.push('含权重');
                if (raw.hasSamples) bits.push('含样本');
                const at = Number(raw.updatedAt) || 0;
                if (at > 0) bits.push('更新于 ' + new Date(at).toLocaleString());
            } else {
                bits.push('尚无个性化学习数据');
            }
            localStatus.appendChild(document.createTextNode(bits.join(' · ')));
            if (deps.openOwnerDestination) {
                localStatus.appendChild(document.createTextNode(' '));
                const manage = createButton({
                    label: '管理学习数据',
                    size: 'sm',
                    onClick: () => {
                        void deps.openOwnerDestination!('classifier-manager').then(ok => {
                            if (disposed) return;
                            if (ok) flash('已在来源编辑窗口打开分类器学习数据管理。');
                            else flash('未能打开分类器学习数据管理，设置窗口仍保留。', true);
                        }).catch(error => {
                            if (!disposed) flash('打开分类器学习数据管理失败：' + errorText(error), true);
                        });
                    },
                });
                manage.id = 'ai-opt-local-manage';
                localStatus.appendChild(manage);
            }
        } catch (error) {
            if (disposed || seq !== classifierSeq) return;
            localStatus.textContent = '分类器学习数据状态读取失败：' + errorText(error);
        }
    }

    function renderPermissionsPane() {
        const v = view();
        const setCheck = (id: string, value: boolean) => { const el = byId<HTMLInputElement>(id); if (el) el.checked = !!value; };
        const setSelect = (id: string, value: string) => { const el = byId<HTMLSelectElement>(id); if (el) el.value = value; };
        setCheck('ai-opt-auto-classifier', v.autoClassifier);
        renderModelSelect(byId<HTMLSelectElement>('ai-opt-classifier-model'), v.autoClassifierModel);
        setSelect('ai-opt-default-scope', v.defaultScope);
        setCheck('ai-opt-worklog', v.worklogEnabled);
        setCheck('ai-opt-app-control', v.appControlEnabled);
        setSelect('ai-opt-local-linear', v.localClassifierLinear);
        setSelect('ai-opt-local-strictness', v.localClassifierStrictness);
        setCheck('ai-opt-local-personalize', v.localClassifierPersonalize);
        renderTurnReviewSlots();

        const localTestResult = document.getElementById('ai-opt-local-test-result');
        if (localTestResult) localTestResult.textContent = '';
        const sandboxState = document.getElementById('ai-opt-sandbox-state');
        if (sandboxState) sandboxState.textContent = '沙箱授权状态与清除请在来源编辑窗口中操作。';
        const localStatus = document.getElementById('ai-opt-local-status');
        if (localStatus) localStatus.textContent = '';
        void loadClassifierStatus();
        void loadProjectRules();

        const approved = document.getElementById('ai-opt-approved');
        if (approved) {
            approved.innerHTML = '';
            if (!v.approvedPaths.length) {
                const empty = document.createElement('div');
                empty.className = 'ai-approved-empty';
                empty.textContent = '（没有全局已授权路径；会话级授权不在此页展示）';
                approved.appendChild(empty);
            } else {
                for (const p of v.approvedPaths) {
                    const row = document.createElement('div');
                    row.className = 'ai-approved-row';
                    row.textContent = p;
                    approved.appendChild(row);
                }
            }
        }
        const sessionBox = document.getElementById('ai-opt-perm-session');
        if (sessionBox) {
            sessionBox.innerHTML = '';
            const note = document.createElement('div');
            note.className = 'ai-approved-empty';
            note.textContent = '委托来源编辑窗口确认并清除其当前会话的命令授权；本窗不直接修改。';
            sessionBox.appendChild(note);
        }
        const sessionClear = byId<HTMLButtonElement>('ai-opt-perm-session-clear');
        if (sessionClear) {
            const available = ownerActionAvailable();
            const fieldset = sessionClear.closest('fieldset');
            if (fieldset) fieldset.disabled = !available;
            sessionClear.disabled = !available;
            sessionClear.dataset.tip = available
                ? '委托来源编辑窗口确认并清除其当前会话命令授权。'
                : '设置窗来源尚未就绪或当前版本不支持委托会话操作，已禁用。';
            if (fieldset) fieldset.removeAttribute('aria-disabled');
        }
        for (const id of ['ai-opt-perm-save', 'ai-opt-perm-reload']) {
            const rulesBtn = byId<HTMLButtonElement>(id);
            if (!rulesBtn) continue;
            rulesBtn.disabled = false;
            delete rulesBtn.dataset.standaloneDisabled;
            rulesBtn.dataset.tip = '委托来源编辑窗口的权限编辑器修改并保存规则；本窗不直接写规则文件。';
            rulesBtn.setAttribute('title', rulesBtn.dataset.tip);
        }
        const logBox = document.getElementById('ai-opt-perm-log');
        if (logBox) {
            logBox.innerHTML = '';
            const note = document.createElement('div');
            note.className = 'ai-approved-empty';
            note.textContent = '最近审批记录请在来源编辑窗口中查看。';
            logBox.appendChild(note);
        }
        const desktop = byId<HTMLInputElement>('ai-opt-default-desktop');
        if (desktop) {
            desktop.checked = v.defaultDesktopControl;
            desktop.disabled = true;
            desktop.dataset.tip = '需先在「外部工具」页安装桌面控制组件；请到来源编辑窗口查看安装状态并开启。';
        }
    }

    function renderPane(pane: string) {
        if (disposed || !store.isLoaded()) return;
        if (pane === 'ai' || pane === 'ai-runtime' || pane === 'ai-notify') renderAiPane();
        else if (pane === 'persona') renderPersonaPane();
        else if (pane === 'context') { renderContextPane(); renderAiPane(); }
        else if (pane === 'privacy') void mountAIPrivacySettingsInDocument({backend: deps.backend, flash, store});
        else if (pane === 'models') renderModelsPane();
        else if (isPermissionsPane(pane)) renderPermissionsPane();
    }

    // ---------- 事件绑定（一次） ----------
    function bindAll() {
        if (bound) return;
        bound = true;
        store.subscribe(() => {
            if (disposed) return;
            updateStatus();
            if (store.isLoaded()) renderPane(activePane);
        });

        // AI 通用配置（config 字段）
        bindConfigSelect('ai-opt-memory-mode', 'memoryMode');
        bindConfigCheck('ai-opt-autocompact', 'autoCompact');
        bindConfigSelect('ai-opt-output-lang', 'outputLanguage');
        bindConfigCheck('ai-opt-auto-title', 'autoTitle');
        bindConfigCheck('ai-opt-auto-title-refresh', 'autoTitleRefresh');
        bindConfigCheck('ai-opt-suggest-next', 'suggestNext');
        ensureSuggestStyleControls();
        byId<HTMLButtonElement>('ai-opt-view-style')?.addEventListener('click', showStyleProfile);
        byId<HTMLButtonElement>('ai-opt-clear-behavior')?.addEventListener('click', async () => {
            const ok = await clearSuggestionBehavior();
            flash(ok ? '已清除本机行为统计' : '行为统计清除失败', !ok);
        });
        byId<HTMLButtonElement>('ai-opt-clear-style')?.addEventListener('click', async () => {
            const ok = await clearSuggestionStyle();
            flash(ok ? '已清除本机所有会话的表达习惯' : '表达习惯清除失败', !ok);
        });
        bindConfigCheck('ai-opt-suggest-style', 'suggestStyle');
        bindConfigCheck('ai-opt-suggest-adaptive', 'suggestAdaptive');
        bindConfigCheck('ai-opt-suggest-behavior', 'suggestBehavior');
        bindConfigCheck('ai-opt-suggest-behavior-use', 'suggestBehaviorUse');
        bindConfigCheck('ai-opt-log-enabled', 'logEnabled');
        ensureToolExecSwitch();
        bindConfigCheck('ai-opt-tool-exec-enabled', 'toolExecEnabled');
        bindConfigSelect('ai-opt-tool-failure-max', 'toolFailureMax');
        bindConfigInput('ai-opt-subagent-max', 'subAgentMax');
        bindConfigInput('ai-opt-subagent-depth', 'subAgentMaxDepth');
        bindConfigInput('ai-opt-subagent-rounds', 'subAgentRounds');
        bindConfigSelect('ai-opt-subagent-model', 'subAgentModel');
        configureSelectSearch(byId<HTMLSelectElement>('ai-opt-subagent-model'), {placeholder: '搜索模型'});
        bindConfigInput('ai-opt-skill-index-max', 'skillIndexMaxUser');
        bindConfigSelect('ai-opt-idle-timeout', 'idleTimeoutSec');
        bindConfigSelect('ai-opt-ask-timeout', 'askTimeout');
        bindConfigSelect('ai-opt-ask-action', 'askTimeoutAction');
        bindConfigSelect('ai-opt-retry-max', 'retryMax');
        bindConfigCheck('ai-opt-notify-inapp', 'notifyInApp');
        bindConfigCheck('ai-opt-notify-system', 'notifySystem');
        bindConfigCheck('ai-opt-notify-finish', 'notifyFinish');
        bindConfigCheck('ai-opt-notify-error', 'notifyError');
        bindConfigCheck('ai-opt-notify-ask', 'notifyAsk');
        bindConfigCheck('ai-opt-notify-approve', 'notifyApprove');
        bindConfigCheck('ai-opt-notify-sound', 'notifySound');

        // AI 通用配置（settings 快照字段；复用 settings-ui applySettings 持久化与广播）
        bindSettingCheck('ai-opt-session-rail', 'aiSessionRail');
        bindSettingCheck('ai-opt-show-usage', 'aiShowUsage');
        bindSettingCheck('ai-opt-show-quota-pill', 'aiShowQuotaPill');
        bindSettingCheck('ai-opt-show-thinking', 'aiShowThinking');
        bindSettingCheck('ai-opt-always-collapse', 'aiAlwaysCollapse');
        bindSettingSelect('ai-opt-tool-chain-style', 'aiToolChainStyle');
        bindSettingCheck('ai-opt-turn-meta-all', 'aiShowEveryTurnMeta');
        bindSettingCheck('ai-opt-assistant-card', 'aiAssistantCard');
        bindSettingCheck('ai-opt-todos-expanded', 'aiTodosDefaultExpanded');
        bindSettingCheck('ai-opt-inline-widgets', 'aiInlineWidgets');
        bindSettingCheck('ai-opt-context-slim', 'aiContextSlim');
        bindSettingCheck('ai-opt-cognition', 'aiCognition');
        bindSettingSelect('ai-opt-sendkey', 'aiSendKey');
        ensureHistorySwitch();
        bindSettingCheck('ai-opt-history-recall', 'aiComposerHistory');
        bindSettingCheck('ai-opt-auto-collapse-editor', 'aiAutoCollapseEditor');
        bindSettingCheck('ai-opt-expand-editor-on-tab', 'editorExpandOnNewTab');
        const fontRange = byId<HTMLInputElement>('ai-opt-chatfont');
        const fontNum = byId<HTMLInputElement>('ai-opt-chatfont-val');
        const applyFont = (raw: unknown) => {
            const value = Math.min(32, Math.max(10, Math.round(Number(raw) || 15)));
            if (fontRange) fontRange.value = String(value);
            if (fontNum) fontNum.value = String(value);
            writeSetting('aiChatFont', value);
        };
        if (fontRange) fontRange.addEventListener('change', () => applyFont(fontRange.value));
        if (fontNum) fontNum.addEventListener('change', () => applyFont(fontNum.value));

        // 个性化
        ensureMascotControl();
        for (const [id, field] of [['ai-persona-user-label', 'userLabel'], ['ai-persona-name', 'assistantName'],
            ['ai-persona-instructions', 'instructions'], ['ai-persona-text', 'persona']] as const) {
            const el = byId<HTMLInputElement | HTMLTextAreaElement>(id);
            if (!el) continue;
            el.addEventListener('input', () => { takePersona(field); schedulePersonaSave(false); });
            el.addEventListener('change', () => { takePersona(field); schedulePersonaSave(true); });
        }
        for (const [id, key] of [['ai-persona-style', 'replyStyle'], ['ai-persona-mascot', 'mascotMode']] as const) {
            const choice = byId<HTMLSelectElement>(id);
            choice?.addEventListener('change', () => {
                if (!store.isLoaded()) return;
                view().persona = {...view().persona, [key]: choice.value};
                saveConfig();
            });
        }
        const loadPersona = byId<HTMLButtonElement>('ai-persona-text-load');
        if (loadPersona) loadPersona.addEventListener('click', () => {
            if (!store.isLoaded()) return;
            const next = JSON.parse(JSON.stringify(view().persona));
            next.personaText = AI_PERSONA_TANGERINE;
            view().persona = next;
            syncPersonaInputs(true);
            saveConfig('已载入甜澄人设');
        });
        const clearPersona = byId<HTMLButtonElement>('ai-persona-text-clear');
        if (clearPersona) clearPersona.addEventListener('click', () => {
            if (!store.isLoaded()) return;
            const next = JSON.parse(JSON.stringify(view().persona));
            next.personaText = '';
            view().persona = next;
            syncPersonaInputs(true);
            saveConfig();
        });
        const resetPersona = byId<HTMLButtonElement>('ai-persona-reset');
        if (resetPersona) resetPersona.addEventListener('click', () => {
            if (!store.isLoaded()) return;
            view().persona = normalizePersona(null);
            syncPersonaInputs(true);
            saveConfig('已恢复默认个性化设定');
        });
        const memoryOpen = byId<HTMLButtonElement>('ai-persona-memory-open');
        if (memoryOpen) memoryOpen.addEventListener('click', () => {
            if (!deps.openOwnerDestination) {
                flash('当前版本不支持在来源编辑窗口打开记忆管理。', true);
                return;
            }
            memoryOpen.disabled = true;
            void deps.openOwnerDestination('memory-manager').then(ok => {
                if (disposed) return;
                memoryOpen.disabled = false;
                if (ok) flash('已在来源编辑窗口打开记忆管理。');
                else flash('未能打开记忆管理，设置窗口仍保留。', true);
            }).catch(error => {
                if (disposed) return;
                memoryOpen.disabled = false;
                flash('打开记忆管理失败：' + errorText(error), true);
            });
        });

        // 上下文提示词
        const promptSelect = byId<HTMLSelectElement>('ai-opt-prompt');
        if (promptSelect) promptSelect.addEventListener('change', () => {
            const selected = selectedPrompt();
            const text = byId<HTMLTextAreaElement>('ai-opt-prompt-text');
            if (text) text.value = selected ? selected.content : '';
            const del = byId<HTMLButtonElement>('ai-opt-prompt-del');
            if (del) del.disabled = !selected || !!selected.builtin;
        });
        const promptSave = byId<HTMLButtonElement>('ai-opt-prompt-save');
        if (promptSave) promptSave.addEventListener('click', () => {
            if (!store.isLoaded()) return;
            const selected = selectedPrompt();
            if (!selected) return;
            const content = String(byId<HTMLTextAreaElement>('ai-opt-prompt-text')?.value || '').trim();
            if (!content) { flash('模板内容不能为空', true); return; }
            const next = view().prompts.map(p => p.id === selected.id ? {...p, content} : p);
            view().prompts = next;
            saveConfig('模板已保存：' + selected.name);
        });
        const promptDefault = byId<HTMLButtonElement>('ai-opt-prompt-default');
        if (promptDefault) promptDefault.addEventListener('click', () => {
            if (!store.isLoaded()) return;
            const selected = selectedPrompt();
            if (!selected) return;
            view().activePromptId = selected.id;
            saveConfig('默认提示词模板：' + selected.name);
        });
        const promptNew = byId<HTMLButtonElement>('ai-opt-prompt-new');
        if (promptNew) promptNew.addEventListener('click', () => {
            if (!store.isLoaded()) return;
            const content = String(byId<HTMLTextAreaElement>('ai-opt-prompt-text')?.value || '').trim() || AI_DEFAULT_SYSTEM_PROMPT;
            openNameDialog('新建提示词模板', '模板名称', '创建', (name) => {
                const trimmed = String(name || '').trim().slice(0, 40) || '新模板';
                const id = (deps.id ? deps.id('prompt-') : aiNowId('prompt-'));
                const next = [...view().prompts, {id, name: trimmed, content, builtin: false}];
                view().prompts = next;
                view().activePromptId = id;
                saveConfig('已新建模板：' + trimmed);
                renderPromptSelect();
            });
        });
        const promptDel = byId<HTMLButtonElement>('ai-opt-prompt-del');
        if (promptDel) promptDel.addEventListener('click', () => {
            if (!store.isLoaded()) return;
            const selected = selectedPrompt();
            if (!selected) return;
            if (selected.builtin) { flash('内置模板不可删除', true); return; }
            confirmDialog('删除模板「' + selected.name + '」？', '删除', '删除模板', () => {
                const next = view().prompts.filter(p => p.id !== selected.id);
                const active = view().activePromptId === selected.id ? (next[0] ? next[0].id : '') : view().activePromptId;
                view().prompts = next;
                view().activePromptId = active;
                saveConfig('已删除模板：' + selected.name);
                renderPromptSelect();
            });
        });
        for (const [id, key] of Object.entries(INJECT_SETTING_KEYS)) bindSettingCheck(id, key);
        const budget = byId<HTMLInputElement>('ai-opt-agents-budget');
        if (budget) budget.addEventListener('change', () => {
            if (!settings()) return;
            const value = Math.min(512, Math.max(8, Math.round(Number(budget.value) || 64)));
            budget.value = String(value);
            writeSetting('aiAgentsBudgetKb', value);
        });

        // 模型页：辅助任务模型（统一 / 逐个配置）
        ensureHelperModelControls();
        const helper = byId<HTMLSelectElement>('ai-opt-helper-model');
        if (helper) helper.addEventListener('change', () => {
            if (!store.isLoaded()) return;
            view().helperModel = helper.value;
            saveConfig();
        });
        const helperPerTask = byId<HTMLInputElement>('ai-opt-helper-per-task');
        if (helperPerTask) helperPerTask.addEventListener('change', () => {
            if (!store.isLoaded()) return;
            const nextOn = !!helperPerTask.checked;
            if (nextOn && view().helperPerTask !== true) view().helperTaskModels = inheritHelperTaskModels(view().helperModel);
            view().helperPerTask = nextOn;
            saveConfig();
        });
        for (const [id, kind] of [
            ['ai-opt-helper-model-title', 'title'],
            ['ai-opt-helper-model-summary', 'summary'],
            ['ai-opt-helper-model-suggest', 'suggest'],
        ] as const) {
            const sel = byId<HTMLSelectElement>(id);
            if (sel) sel.addEventListener('change', () => {
                if (!store.isLoaded()) return;
                view().helperTaskModels = {...normalizeHelperTaskModels(view().helperTaskModels), [kind]: sel.value};
                saveConfig();
            });
        }
        const modelCreate = byId<HTMLButtonElement>('ai-model-create');
        if (modelCreate) modelCreate.addEventListener('click', () => openAccountEditor(null));
        const groupCreate = byId<HTMLButtonElement>('ai-model-create-group');
        if (groupCreate) groupCreate.addEventListener('click', () => openGroupEditor(null));
        const catalogSync = byId<HTMLButtonElement>('ai-catalog-sync');
        if (catalogSync) catalogSync.addEventListener('click', () => { void syncCatalog(); });
        bindSettingCheck('ai-catalog-auto', 'aiCatalogAutoSync');
        const catalogUrlInput = byId<HTMLInputElement>('ai-catalog-url');
        if (catalogUrlInput) catalogUrlInput.addEventListener('change', () => {
            if (!settings()) return;
            writeSetting('aiCatalogURL', String(catalogUrlInput.value || '').trim());
            resetCatalogState();
        });
        const catalogFormat = ensureCatalogFormatRow();
        if (catalogFormat) catalogFormat.control.addEventListener('change', () => {
            if (!settings()) return;
            writeSetting('aiCatalogFormat', catalogFormat.control.value === 'v2' ? 'v2' : 'v1');
            resetCatalogState();
        });

        // 权限页
        bindConfigCheck('ai-opt-auto-classifier', 'autoClassifier');
        bindConfigSelect('ai-opt-classifier-model', 'autoClassifierModel');
        bindConfigSelect('ai-opt-default-scope', 'defaultScope');
        bindConfigCheck('ai-opt-worklog', 'worklogEnabled');
        bindConfigCheck('ai-opt-app-control', 'appControlEnabled');
        bindConfigSelect('ai-opt-local-linear', 'localClassifierLinear');
        bindConfigSelect('ai-opt-local-strictness', 'localClassifierStrictness');
        bindConfigCheck('ai-opt-local-personalize', 'localClassifierPersonalize');
        const sessionClearBtn = byId<HTMLButtonElement>('ai-opt-perm-session-clear');
        if (sessionClearBtn) sessionClearBtn.addEventListener('click', () => { void runOwnerSessionAction('session-clear-grants'); });
        for (const id of ['ai-opt-perm-save', 'ai-opt-perm-reload']) {
            const rulesBtn = byId<HTMLButtonElement>(id);
            if (rulesBtn) rulesBtn.addEventListener('click', () => {
                const opener = deps.openOwnerDestination;
                if (!opener) { flash('当前版本不支持委托来源窗口编辑项目规则。', true); return; }
                rulesBtn.disabled = true;
                void opener('project-rules-editor').then(ok => {
                    if (disposed) return;
                    rulesBtn.disabled = false;
                    if (ok) flash('已在来源编辑窗口打开项目规则编辑器；本窗只保留只读预览。');
                    else flash('未能打开来源窗口项目规则编辑器，设置窗口与当前输入仍保留。', true);
                }).catch(error => {
                    if (disposed) return;
                    rulesBtn.disabled = false;
                    flash('打开来源窗口项目规则编辑器失败：' + errorText(error), true);
                });
            });
        }
    }

    async function open(pane: string) {
        if (disposed) return;
        activePane = AI_PANES.includes(pane) ? pane : 'ai';
        applyDisabled();
        bindAll();
        ensureBanner();
        updateStatus();
        const ok = await store.load();
        if (disposed) return;
        updateStatus();
        if (ok) renderPane(activePane);
    }

    return {
        open,
        dispose: () => {
            disposed = true;
            accountEditor.close();
            clearTimeout(personaTimer);
        },
        store: () => store,
    };
}
