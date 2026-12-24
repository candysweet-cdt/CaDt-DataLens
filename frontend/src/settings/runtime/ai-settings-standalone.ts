// ai-settings-standalone.ts：独立设置候选的 AI 偏好页宿主。
// 复用 settings/panes/settings-pane-ai-preferences.ts 页面逻辑 + core/ai-settings/page-config-store.ts
// 窄端口（内部复用唯一 AI 配置 CAS writer）；只用合成数据/注入后端，不挂聊天运行时、不碰 ai/ 域。
// 保存失败与读取失败都保留原值并暴露可见重试按钮（用户不改值也能重试）；迟到成功不能清掉新失败。
import {createButton, createTextarea, openModal} from '../../core/ui/public.ts';
import {legacyPathKey} from '../../core/path-key.ts';
import {kvGet, kvSet} from '../../core/kv-store.ts';
import {AI_CONFIG_KEY} from '../../core/storage-keys.ts';
import {redactAIConfigMirror} from '../../core/ai-settings/mirror-redact.ts';
import {createAIPageConfigStore, type AIPageConfigStore} from '../../core/ai-settings/page-config-store.ts';
import {createAIPreferenceSettings} from '../../core/ai-settings/preference-pane.ts';

type BackendLike = {
    AIConfigRead?: () => Promise<unknown> | unknown;
    AIConfigWrite?: (data: string) => Promise<unknown> | unknown;
    AIConfigWriteIfUnchanged?: (base: string, data: string) => Promise<unknown> | unknown;
    AIConfigBackupSealed?: () => Promise<unknown> | unknown;
};

export type StandaloneAIPreferencesDeps = {
    backend: BackendLike;
    flash: (message: string, isError?: boolean) => void;
    /** 磁盘写入成功后的跨窗口同步广播；可选。 */
    onPersisted?: () => void;
    now?: () => number;
    id?: (prefix: string) => string;
    /** 共享的页级窄端口（独立设置候选所有 AI 页共用同一个 writer / 读世代）。 */
    store?: AIPageConfigStore;
};

/** 创建独立设置候选所有 AI 页共用的页级窄端口（内部复用唯一 AI 配置 CAS writer）。 */
export function createStandaloneAIPageStore(deps: StandaloneAIPreferencesDeps): AIPageConfigStore {
    return createAIPageConfigStore({
        backend: deps.backend,
        store: {
            readKey: (key) => kvGet(key),
            readMirror: () => kvGet(AI_CONFIG_KEY),
            writeMirror: (text) => { kvSet(AI_CONFIG_KEY, text); },
            redactMirror: redactAIConfigMirror,
        },
        flash: deps.flash,
        notifyFailure: (title, detail) => deps.flash(title + '：' + detail, true),
        onChanged: () => { /* 各页宿主自行订阅并重绘 */ },
        onPersisted: deps.onPersisted,
        now: deps.now,
        id: deps.id,
    });
}

export type StandaloneAIPreferencesHost = {
    /** 切到偏好页时调用：首次读盘，之后只重绘当前内存值。 */
    open: () => Promise<void>;
    /** 卸载监听（窗口销毁时）。 */
    dispose: () => void;
    /** 当前窄端口（测试诊断用；不返回原始配置）。 */
    store: () => AIPageConfigStore;
};

function errorText(error: unknown): string {
    if (error && typeof error === 'object' && 'message' in error) return String((error as {message?: unknown}).message);
    return String(error);
}

export function createStandaloneAIPreferencesHost(deps: StandaloneAIPreferencesDeps): StandaloneAIPreferencesHost {
    const preferPane = document.querySelector<HTMLElement>('.settings-pane[data-pane="preferences"]');
    const prefList = document.getElementById('ai-opt-prefs');
    const prefAdd = document.getElementById('ai-opt-pref-add') as HTMLButtonElement | null;
    const prefFilter = document.getElementById('ai-opt-pref-filter') as HTMLInputElement | null;
    const prefCount = document.getElementById('ai-opt-pref-count');

    const opt = {
        prefs: prefList,
        prefAdd,
        prefFilter,
        prefCount,
    };

    let bound = false;
    let opened = false;
    let disposed = false;
    let banner: HTMLDivElement | null = null;
    let bannerText: HTMLSpanElement | null = null;
    let retryButton: HTMLButtonElement | null = null;
    let retryMode: 'load' | 'save' = 'load';

    const store = deps.store || createStandaloneAIPageStore({...deps, flash: deps.flash});

    const pref = createAIPreferenceSettings({
        ui: {renderProfileSelect: () => {}},
        aiPathKey: (value) => legacyPathKey(value == null ? '' : String(value)),
        defaultProfile: () => null,
        flash: deps.flash,
        getConfig: () => store.getPageConfig() as any,
        opt,
        promptById: () => null,
        saveAIConfig: () => { void store.save(); },
        showNameDialog: (options) => {
            const body = document.createElement('div');
            body.className = 'set-desc';
            const label = document.createElement('div');
            label.textContent = options.label || '';
            const field = createTextarea({
                value: options.value || '',
                rows: options.multiline ? 5 : 1,
                placeholder: options.label || '',
            });
            field.control.id = 'ai-pref-name-dialog-input';
            field.control.maxLength = 500;
            body.append(label, field.element);
            let dialog: {close: () => void} | null = null;
            const cancel = createButton({label: '取消', onClick: () => dialog?.close()});
            const ok = createButton({
                label: options.okLabel || '确定',
                variant: 'primary',
                onClick: () => {
                    try {
                        options.onSubmit(String(field.control.value || ''));
                        dialog?.close();
                    } catch (error) {
                        deps.flash(errorText(error), true);
                    }
                },
            });
            ok.id = 'ai-pref-dialog-ok';
            cancel.id = 'ai-pref-dialog-cancel';
            dialog = openModal(
                {id: 'p5-settings-standalone-pref-dialog', mask: 'auto', tier: 'modal', initialFocus: field.element},
                {title: options.title || '编辑', body, footer: [cancel, ok]},
            );
        },
    }, {
        setSettingsStatus: (message: string, kind: string) => deps.flash(message, kind === 'error'),
        renderModelList: () => {},
        openModelEditor: () => {},
        presets: [],
    });

    function render() {
        if (disposed) return;
        if (!store.isLoaded()) return;
        pref.renderPreferenceSettings();
    }

    function ensureBanner() {
        if (banner) return;
        const host = preferPane?.querySelector('.set-card.ai-pref-view');
        if (!host) return;
        banner = document.createElement('div');
        banner.id = 'ai-pref-save-status';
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
                if (!retryButton) return;
                retryButton.disabled = true;
                const task = retryMode === 'load' ? store.retry() : store.retry();
                void task.then(() => {
                    if (disposed) return;
                    if (retryButton) retryButton.disabled = false;
                    updateStatus();
                    render();
                });
            },
        });
        retryButton.id = 'ai-pref-retry';
        control.appendChild(retryButton);
        row.append(main, control);
        banner.appendChild(row);
        host.insertBefore(banner, host.firstChild);
    }

    function updateStatus() {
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
            bannerText.textContent = 'AI 偏好未保存，修改仍保留在本窗口，可重试保存。';
            retryButton.textContent = '重试保存';
            retryButton.disabled = store.pending();
            return;
        }
        banner.hidden = true;
        banner.dataset.state = 'ok';
        retryButton.textContent = '重试保存';
        retryButton.disabled = store.pending();
    }

    function bind() {
        if (bound) return;
        bound = true;
        if (prefAdd) prefAdd.addEventListener('click', () => pref.addPreference());
        if (prefFilter) prefFilter.addEventListener('input', () => pref.renderPreferenceSettings());
        store.subscribe(() => {
            updateStatus();
            render();
        });
        updateStatus();
    }

    async function open() {
        if (disposed) return;
        bind();
        const ok = await store.load();
        if (disposed) return;
        opened = true;
        updateStatus();
        if (ok) render();
    }

    return {
        open,
        dispose: () => {
            disposed = true;
            opened = false;
            // 订阅随窗口销毁；store 的退出预检参与者不在此注销（共享结算表按窗隔离）。
        },
        store: () => store,
    };
}
