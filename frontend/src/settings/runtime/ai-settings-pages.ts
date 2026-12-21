// ai-settings-pages.ts：P5 独立设置候选的 AI 页面宿主（通用配置 / 个性化 / 上下文 / 模型 / 权限）。
//
// 约束：
//   - 只用 core/ai-settings/page-config-store.ts 的字段白名单窄端口（不读密钥、不开通用文件/工具权限）；
//   - 写入复用唯一 AI 配置 CAS writer + noteSettingsWrite / 退出结算（store.save）；
//   - 需要会话运行态、密钥/账号编辑、文件读写、插件/分类器运行时、危险动作的控件明确禁用并给出原因；
//   - 设置快照字段（显示 / 上下文注入开关等）写 settings 对象后调用既有 applySettings（复用 settings-snapshot 持久化与广播）；
//   - 清空全部 AI 会话（ai-opt-clear-sessions）与清除本会话授权（ai-opt-perm-session-clear）保持禁用，绝不启用。
import {createButton, createInput, createSwitch, openModal, setSelectOptions} from '../../core/ui/public.ts';
import {AI_PERSONA_NAME_DEFAULTS, AI_PERSONA_TANGERINE, normalizePersona} from '../../core/ai-settings/persona.ts';
import {AI_DEFAULT_SYSTEM_PROMPT} from '../../core/ai-settings/prompts.ts';
import {aiNowId, type AIPreferenceItem} from '../../core/ai-settings/shared.ts';
import type {AIPageConfigStore} from '../../core/ai-settings/page-config-store.ts';
import {createStandaloneAIPageStore} from './ai-settings-standalone.ts';

type BackendLike = {
    AIConfigRead?: () => Promise<unknown> | unknown;
    AIConfigWrite?: (data: string) => Promise<unknown> | unknown;
    AIConfigWriteIfUnchanged?: (base: string, data: string) => Promise<unknown> | unknown;
    AIConfigBackupSealed?: () => Promise<unknown> | unknown;
};

export type StandaloneAIPagesDeps = {
    backend: BackendLike;
    flash: (message: string, isError?: boolean) => void;
    store?: AIPageConfigStore;
    getSettings?: () => Record<string, any>;
    applySettings?: () => void;
    now?: () => number;
    id?: (prefix: string) => string;
};

export type StandaloneAIPagesHost = {
    open: (pane: string) => Promise<void>;
    dispose: () => void;
    store: () => AIPageConfigStore;
};

type El = HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement | HTMLButtonElement | null;

const AI_PANES = ['ai', 'persona', 'context', 'models', 'permissions'];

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

const UNWIRED: Record<string, {ids: string[]; reason: string}> = {
    ai: {
        ids: [
            'ai-opt-display-mode', 'ai-opt-chatfont-en', 'ai-opt-chatfont-cjk', 'ai-opt-chatfont-code',
            'ai-opt-long-paste-host', 'ai-opt-open-memory', 'ai-opt-open-skills', 'ai-opt-open-logs',
            'ai-opt-notify-test', 'ai-opt-export-keys', 'ai-opt-export-persona', 'ai-opt-export', 'ai-opt-import',
            'ai-opt-voice-enabled', 'ai-opt-voice-waveform', 'ai-opt-voice-hold', 'ai-opt-voice-punctuation',
            'ai-voice-source-controls', 'ai-voice-mcp-controls',
        ],
        reason: '以下控件依赖主窗口运行态（停靠/浮窗面板、字体目录、输入框粘贴组件、日志与记忆目录、语音插件、通知测试、文件导入导出），独立设置候选未接：已禁用并保留原设置窗口入口。清空全部 AI 会话跨窗不可安全验证，保持禁用。',
    },
    persona: {
        ids: ['ai-persona-memory-open'],
        reason: '记忆目录预览与「打开记忆管理」依赖会话工作区与记忆读写运行时，独立设置候选未接（只保留身份 / 人设 / 长期指令的配置读写）。',
    },
    context: {
        ids: [],
        reason: '注入预览依赖主窗口会话与工作区上下文，独立设置候选不提供预览；模板与各注入开关仍可独立读写，切回主窗口后生效。',
    },
    models: {
        ids: ['ai-model-create-group', 'ai-model-create', 'ai-opt-preset', 'ai-opt-preset-add', 'ai-catalog-sync', 'ai-model-export', 'ai-model-import'],
        reason: '账号 / 预设 / 密钥编辑、模型目录拉取与账号导入导出依赖密钥存取、网络目录服务与文件选择，独立设置候选只展示脱敏账号摘要并提供辅助任务模型、额度胶囊与配置表同步开关/地址的独立读写。',
    },
    permissions: {
        ids: [
            'ai-opt-default-desktop', 'ai-opt-perm-add-kind', 'ai-opt-perm-add-behavior',
            'ai-opt-perm-add-pattern', 'ai-opt-perm-add-btn', 'ai-opt-perm-allow', 'ai-opt-perm-ask',
            'ai-opt-perm-deny', 'ai-opt-perm-save', 'ai-opt-perm-reload', 'ai-opt-sandbox-scan',
            'ai-opt-sandbox-revoke', 'ai-opt-approved-clear', 'ai-opt-local-semantic', 'ai-opt-local-refresh',
            'ai-opt-local-market', 'ai-opt-local-test', 'ai-opt-local-reset', 'ai-opt-local-clear',
            'ai-opt-local-export',
        ],
        reason: '项目规则文件读写、桌面控制安装状态、子代理沙箱检查/清除、已授权清理（含会话级）、语义分类器插件扫描、分类器学习数据操作与默认桌面控制需目标工作区文件能力 / 会话所有者 / 插件与分类器运行时或真实危险动作，独立设置候选未开放：已禁用。AI 分类器 / 默认权限档 / 端侧线性与严格度 / 轮次审阅 / 工具开关可独立读写。',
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

    function applyDisabled(pane: string) {
        const spec = UNWIRED[pane];
        if (!spec) return;
        for (const id of spec.ids) setDisabled(id, spec.reason);
        // 永久禁用项：清空全部 AI 会话 / 清除本会话授权（不因任何页刷新被启用）。
        const clearSessions = byId<HTMLButtonElement>('ai-opt-clear-sessions');
        if (pane === 'ai' && clearSessions) {
            clearSessions.disabled = true;
            clearSessions.dataset.tip = '清空全部 AI 会话跨窗口无法安全验证，独立设置候选保持禁用。';
        }
        const sessionClear = byId<HTMLButtonElement>('ai-opt-perm-session-clear');
        if (pane === 'permissions' && sessionClear) {
            sessionClear.disabled = true;
            sessionClear.dataset.tip = '清除会话命令授权需验证目标会话与代次，独立设置候选无会话所有者能力，保持禁用。';
        }
        const paneEl = document.querySelector<HTMLElement>(`.settings-pane[data-pane="${pane}"]`);
        if (paneEl && !document.getElementById('ai-standalone-notice-' + pane)) {
            const note = document.createElement('div');
            note.className = 'set-card ai-standalone-notice';
            note.id = 'ai-standalone-notice-' + pane;
            const desc = document.createElement('div');
            desc.className = 'set-desc';
            desc.textContent = spec.reason;
            note.appendChild(desc);
            paneEl.appendChild(note);
        }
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
        setValue('ai-opt-threshold', String(v.autoCompactThreshold));
        setCheck('ai-opt-autocompact', v.autoCompact);
        setSelect('ai-opt-output-lang', v.outputLanguage);
        setCheck('ai-opt-auto-title', v.autoTitle);
        setCheck('ai-opt-auto-title-refresh', v.autoTitleRefresh);
        setCheck('ai-opt-suggest-next', v.suggestNext);
        setCheck('ai-opt-log-enabled', v.logEnabled);
        setSelect('ai-opt-tool-failure-max', String(v.toolFailureMax));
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
        }
        if (s) {
            const setSettingCheck = (id: string, key: string, fallback: boolean) => {
                const el = byId<HTMLInputElement>(id);
                if (el) el.checked = s[key] === undefined ? fallback : !!s[key];
            };
            setSettingCheck('ai-opt-session-rail', 'aiSessionRail', true);
            setSettingCheck('ai-opt-show-usage', 'aiShowUsage', true);
            setSettingCheck('ai-opt-show-thinking', 'aiShowThinking', true);
            setSettingCheck('ai-opt-always-collapse', 'aiAlwaysCollapse', false);
            setSettingCheck('ai-opt-turn-meta-all', 'aiShowEveryTurnMeta', false);
            setSettingCheck('ai-opt-assistant-card', 'aiAssistantCard', false);
            setSettingCheck('ai-opt-todos-expanded', 'aiTodosDefaultExpanded', false);
            setSettingCheck('ai-opt-inline-widgets', 'aiInlineWidgets', true);
            setSettingCheck('ai-opt-context-slim', 'aiContextSlim', true);
            setSettingCheck('ai-opt-cognition', 'aiCognition', false);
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
        if (memPath) memPath.textContent = '记忆目录：独立设置候选未接会话运行态，切回主窗口查看。';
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
        set('ai-persona-instructions', p.customInstructions);
        set('ai-persona-text', p.personaText);
        updatePersonaCounts();
    }

    function renderPersonaPane() {
        syncPersonaInputs(true);
        const mode = document.getElementById('ai-persona-memory-mode');
        if (mode) mode.textContent = '不可用（独立设置候选未接会话工作区）';
        const preview = document.getElementById('ai-persona-memory-preview');
        if (preview) preview.textContent = '独立设置候选不读取长期记忆文件；记忆预览与打开记忆管理请使用原设置窗口。';
        const open = byId<HTMLButtonElement>('ai-persona-memory-open');
        if (open) open.disabled = true;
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
            if (node) node.textContent = '注入预览依赖主窗口会话与工作区上下文，独立设置候选不提供。';
        }
        for (const id of ['ai-opt-inject-preview-sample', 'ai-opt-inject-preview-project-sample', 'ai-opt-inject-preview-persona-sample', 'ai-opt-inject-preview-env-sample']) {
            const node = document.getElementById(id);
            if (node) node.hidden = true;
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

    // ---------- 渲染：模型（脱敏） ----------
    function renderModelsPane() {
        const v = view();
        renderModelSelect(byId<HTMLSelectElement>('ai-opt-helper-model'), v.helperModel);
        const host = document.getElementById('ai-model-list');
        if (host) {
            host.innerHTML = '';
            if (!v.accountSummaries.length) {
                const empty = document.createElement('div');
                empty.className = 'set-desc';
                empty.id = 'ai-model-standalone-empty';
                empty.textContent = '尚未配置账号；独立设置候选不提供账号与密钥编辑，请使用原设置窗口。';
                host.appendChild(empty);
            } else {
                for (const acct of v.accountSummaries) {
                    const card = document.createElement('div');
                    card.className = 'set-card ai-model-standalone-card';
                    card.dataset.accountId = acct.id;
                    const row = document.createElement('div');
                    row.className = 'set-row';
                    const main = document.createElement('div');
                    main.className = 'set-main';
                    const title = document.createElement('div');
                    title.className = 'set-title';
                    title.textContent = acct.name;
                    const desc = document.createElement('div');
                    desc.className = 'set-desc';
                    desc.textContent = acct.provider + (acct.groupName ? ' · 分组：' + acct.groupName : '') +
                        ' · ' + acct.modelCount + ' 个模型 · API Key：' + (acct.hasApiKey ? '已配置（不显示）' : '未配置');
                    main.append(title, desc);
                    row.appendChild(main);
                    card.appendChild(row);
                    host.appendChild(card);
                }
            }
        }
        const s = settings();
        if (s) {
            const quota = byId<HTMLInputElement>('ai-opt-show-quota-pill');
            if (quota) quota.checked = s.aiShowQuotaPill === true;
            const auto = byId<HTMLInputElement>('ai-catalog-auto');
            if (auto) auto.checked = s.aiCatalogAutoSync === true;
            const url = byId<HTMLInputElement>('ai-catalog-url');
            if (url && document.activeElement !== url) url.value = String(s.aiCatalogURL || '');
        }
        const status = document.getElementById('ai-catalog-status');
        if (status) status.textContent = '独立设置候选不拉取模型目录；仅保存自动同步开关与同步地址，主窗口沿用。';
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
            const btn = createButton({label: '清理当前会话的差异正文', size: 'sm', onClick: () => {}});
            btn.id = 'turn-review-clear';
            btn.disabled = true;
            btn.dataset.tip = '清理当前会话的差异正文需要目标会话所有者验证与真实删除动作，独立设置候选未接，已禁用。';
            clearSlot.appendChild(btn);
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

        const permPath = document.getElementById('ai-opt-perm-path');
        if (permPath) permPath.textContent = '项目规则文件需目标工作区文件读写能力，独立设置候选未开放。';
        const permTable = document.getElementById('ai-opt-perm-table');
        if (permTable) {
            permTable.innerHTML = '';
            const empty = document.createElement('div');
            empty.className = 'ai-approved-empty';
            empty.textContent = '项目规则（.cadt/permissions.json）未在独立设置候选开放，请使用原设置窗口。';
            permTable.appendChild(empty);
        }
        const sandboxState = document.getElementById('ai-opt-sandbox-state');
        if (sandboxState) sandboxState.textContent = '需主窗口沙箱能力，独立设置候选未开放检查 / 清除。';
        const localStatus = document.getElementById('ai-opt-local-status');
        if (localStatus) localStatus.textContent = '端侧分类器状态与学习数据操作依赖主窗口分类器运行时；此处只保存开关与严格度。';
        const localTestResult = document.getElementById('ai-opt-local-test-result');
        if (localTestResult) localTestResult.textContent = '';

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
            note.textContent = '需会话运行态（本会话授权与代次校验），独立设置候选不提供。';
            sessionBox.appendChild(note);
        }
        const logBox = document.getElementById('ai-opt-perm-log');
        if (logBox) {
            logBox.innerHTML = '';
            const note = document.createElement('div');
            note.className = 'ai-approved-empty';
            note.textContent = '最近审批记录需会话运行态，独立设置候选不提供。';
            logBox.appendChild(note);
        }
        const desktop = byId<HTMLInputElement>('ai-opt-default-desktop');
        if (desktop) {
            desktop.checked = v.defaultDesktopControl;
            desktop.disabled = true;
            desktop.dataset.tip = '默认桌面控制需检查桌面控制组件安装状态，独立设置候选未接，已禁用。';
        }
    }

    function renderPane(pane: string) {
        if (disposed || !store.isLoaded()) return;
        if (pane === 'ai') renderAiPane();
        else if (pane === 'persona') renderPersonaPane();
        else if (pane === 'context') renderContextPane();
        else if (pane === 'models') renderModelsPane();
        else if (pane === 'permissions') renderPermissionsPane();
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
        bindConfigInput('ai-opt-threshold', 'autoCompactThreshold');
        bindConfigCheck('ai-opt-autocompact', 'autoCompact');
        bindConfigSelect('ai-opt-output-lang', 'outputLanguage');
        bindConfigCheck('ai-opt-auto-title', 'autoTitle');
        bindConfigCheck('ai-opt-auto-title-refresh', 'autoTitleRefresh');
        bindConfigCheck('ai-opt-suggest-next', 'suggestNext');
        bindConfigCheck('ai-opt-log-enabled', 'logEnabled');
        bindConfigSelect('ai-opt-tool-failure-max', 'toolFailureMax');
        bindConfigInput('ai-opt-subagent-max', 'subAgentMax');
        bindConfigInput('ai-opt-subagent-depth', 'subAgentMaxDepth');
        bindConfigInput('ai-opt-subagent-rounds', 'subAgentRounds');
        bindConfigSelect('ai-opt-subagent-model', 'subAgentModel');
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
        for (const [id, field] of [['ai-persona-user-label', 'userLabel'], ['ai-persona-name', 'assistantName'],
            ['ai-persona-instructions', 'instructions'], ['ai-persona-text', 'persona']] as const) {
            const el = byId<HTMLInputElement | HTMLTextAreaElement>(id);
            if (!el) continue;
            el.addEventListener('input', () => { takePersona(field); schedulePersonaSave(false); });
            el.addEventListener('change', () => { takePersona(field); schedulePersonaSave(true); });
        }
        const style = byId<HTMLSelectElement>('ai-persona-style');
        if (style) style.addEventListener('change', () => {
            if (!store.isLoaded()) return;
            const next = JSON.parse(JSON.stringify(view().persona));
            next.replyStyle = style.value;
            view().persona = next;
            saveConfig();
        });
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

        // 模型页
        const helper = byId<HTMLSelectElement>('ai-opt-helper-model');
        if (helper) helper.addEventListener('change', () => {
            if (!store.isLoaded()) return;
            view().helperModel = helper.value;
            saveConfig();
        });
        bindSettingCheck('ai-opt-show-quota-pill', 'aiShowQuotaPill');
        bindSettingCheck('ai-catalog-auto', 'aiCatalogAutoSync');
        bindSettingInput('ai-catalog-url', 'aiCatalogURL', raw => String(raw || '').trim());

        // 权限页
        bindConfigCheck('ai-opt-auto-classifier', 'autoClassifier');
        bindConfigSelect('ai-opt-classifier-model', 'autoClassifierModel');
        bindConfigSelect('ai-opt-default-scope', 'defaultScope');
        bindConfigCheck('ai-opt-worklog', 'worklogEnabled');
        bindConfigCheck('ai-opt-app-control', 'appControlEnabled');
        bindConfigSelect('ai-opt-local-linear', 'localClassifierLinear');
        bindConfigSelect('ai-opt-local-strictness', 'localClassifierStrictness');
        bindConfigCheck('ai-opt-local-personalize', 'localClassifierPersonalize');
    }

    async function open(pane: string) {
        if (disposed) return;
        activePane = AI_PANES.includes(pane) ? pane : 'ai';
        applyDisabled(activePane);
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
            clearTimeout(personaTimer);
        },
        store: () => store,
    };
}
