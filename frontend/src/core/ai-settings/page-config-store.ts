// page-config-store.ts：独立设置候选（及后续同类页）共用的 AI 配置页级窄端口。
//
// 只暴露页面必需的配置读写：
//   - 页面视图只有 allowlist 字段（见 page-fields.ts），不返回账号档案 / 密钥 / 原始配置；
//   - 读取经注入的 AIConfigRead / 镜像读；写盘复用 core/ai-settings/config-writer.ts 的唯一 CAS 逻辑；
//   - 不开通用文件、密钥读取、工具执行或聊天运行时；
//   - 保存失败保留内存修改并暴露明确的重试入口（retry）；不变量由 AttemptGuard 兜底：
//     旧尝试迟到的成功不能清掉新尝试的失败；退出预检参与名仍由 writer 登记为 ai-config-writer。
import {createAIConfigWriter} from './config-writer.ts';
import {createAttemptGuard} from './attempt-guard.ts';
import {
    AI_FAILURE_NOTICE_COOLDOWN_MS, normalizePreferenceList,
} from './shared.ts';
import {
    AI_PAGE_CONFIG_KEYS, readPageField, writePageField,
    accountEditView, applyAccountSave, removeAccountFromConfig,
    accountGroupEditView, accountGroupSummaries, applyAccountGroupSave, removeAccountGroupFromConfig,
    type PageConfigView, type AIAccountEditView, type AIAccountSaveInput,
    type AIAccountGroupEditView, type AIAccountGroupSaveInput, type AIAccountGroupSummary,
} from './page-fields.ts';
import {AI_CONFIG_MODE_KEY} from '../storage-keys.ts';

export type AIPageConfigBackend = {
    AIConfigRead?: () => Promise<unknown> | unknown;
    AIConfigWrite?: (data: string) => Promise<unknown> | unknown;
    AIConfigWriteIfUnchanged?: (base: string, data: string) => Promise<unknown> | unknown;
    AIConfigBackupSealed?: () => Promise<unknown> | unknown;
};

export type AIPageConfigStoreDeps = {
    backend: AIPageConfigBackend;
    store: {
        readKey: (key: string) => string | null | undefined;
        readMirror: () => string | null | undefined;
        writeMirror: (text: string) => void;
        redactMirror: (text: string) => string;
    };
    flash: (message: string, isError?: boolean) => void;
    notifyFailure?: (title: string, detail: string, meta?: {key?: string; kind?: string}) => void;
    onChanged?: () => void;
    now?: () => number;
    id?: (prefix: string) => string;
};

export type AIPageConfigView = PageConfigView;

type PageConfigData = Record<string, unknown> & {preferences?: unknown};

export type AIPageConfigStore = {
    load: () => Promise<boolean>;
    isLoaded: () => boolean;
    loadError: () => string;
    getPageConfig: () => AIPageConfigView;
    save: () => Promise<boolean>;
    retry: () => Promise<boolean>;
    pending: () => boolean;
    failed: () => boolean;
    subscribe: (listener: () => void) => () => void;
    /** 账号编辑视图：只含非密钥字段（不返回已保存的密钥 / 请求头 / 用量密钥）。 */
    accountForEdit: (id: string) => AIAccountEditView | null;
    /** 新建 / 更新账号；密钥只在输入时单向写入，空串保持原密钥。走同一 CAS writer。 */
    saveAccount: (input: AIAccountSaveInput) => Promise<boolean>;
    /** 删除账号（UI 必须确认后调用）；走同一 CAS writer。 */
    deleteAccount: (id: string) => Promise<boolean>;
    /** 账号分组脱敏摘要（不返回密钥或成员完整档案）。 */
    accountGroups: () => AIAccountGroupSummary[];
    /** 分组编辑视图（成员只含非密钥摘要 + 可加入候选账号）。 */
    groupForEdit: (id: string) => AIAccountGroupEditView | null;
    /** 新建 / 更新分组与成员（模型归分组）；走同一 CAS writer。 */
    saveGroup: (input: AIAccountGroupSaveInput) => Promise<boolean>;
    /** 删除分组：成员变回独立账号并继承分组模型清单，不删除账号；走同一 CAS writer。 */
    deleteGroup: (id: string) => Promise<boolean>;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function errorText(error: unknown): string {
    if (error && typeof error === 'object' && 'message' in error) return String((error as {message?: unknown}).message);
    return String(error);
}

function parseConfigText(text: string): Record<string, unknown> {
    const trimmed = text.trim();
    if (!trimmed) return {};
    const parsed: unknown = JSON.parse(trimmed);
    if (!isPlainObject(parsed)) throw new Error('AI 配置不是有效对象');
    return parsed;
}

export function createAIPageConfigStore(deps: AIPageConfigStoreDeps): AIPageConfigStore {
    const runtime = {now: deps.now, id: deps.id};
    let config: PageConfigData = {};
    let loaded = false;
    let loadError = '';
    let loading: Promise<boolean> | null = null;
    const pageAttempts = createAttemptGuard();
    const listeners = new Set<() => void>();

    // 白名单视图：只暴露 AI_PAGE_CONFIG_KEYS 列出的字段（不返回账号档案 / 密钥等原始配置）。
    // 数组 / 对象字段读取时返回归一化副本；赋值经 writePageField 归一写回底层原始配置。
    const pageView = {} as Record<string, unknown>;
    for (const key of AI_PAGE_CONFIG_KEYS) {
        if (key === 'preferences') {
            // 偏好清单在主域与偏好页里按「就地增删改」使用（push / filter / 改条目字段），
            // 必须返回底层配置数组本体而不是副本；normalizeConfig 已保证它始终是归一化数组。
            Object.defineProperty(pageView, key, {
                enumerable: true,
                configurable: false,
                get: () => config.preferences || (config.preferences = normalizePreferenceList(config.preferences, runtime)),
                set: (next: unknown) => {
                    writePageField(config, key as keyof PageConfigView, next, runtime);
                },
            });
            continue;
        }
        if (key === 'modelOptions' || key === 'accountSummaries' || key === 'approvedPaths') {
            Object.defineProperty(pageView, key, {
                enumerable: true,
                configurable: false,
                get: () => readPageField(pageView as unknown as PageConfigView, key, config, runtime),
            });
            continue;
        }
        Object.defineProperty(pageView, key, {
            enumerable: true,
            configurable: false,
            get: () => readPageField(pageView as unknown as PageConfigView, key, config, runtime),
            set: (next: unknown) => {
                writePageField(config, key as keyof PageConfigView, next, runtime);
            },
        });
    }

    function notify() {
        for (const listener of Array.from(listeners)) {
            try {
                listener();
            } catch (error) {
                // 忽略原因：单个页面重绘监听异常不能打断保存/读取主链路
                console.warn('独立设置 AI 配置页重绘失败', error);
            }
        }
    }

    function normalizeConfig(raw: unknown): PageConfigData {
        if (!isPlainObject(raw)) throw new Error('AI 配置不是有效对象');
        const next: PageConfigData = {...raw};
        // 只把偏好清单物化回配置；其余白名单字段按需读取并在赋值时归一，
        // 避免把未经用户改动的默认值写回磁盘（未知字段与账号配置原样保留）。
        next.preferences = normalizePreferenceList(raw.preferences, runtime);
        return next;
    }

    function flash(message: string, isError = false) {
        try {
            deps.flash(message, isError);
        } catch (error) {
            // 忽略原因：提示出口异常不能打断配置读写链路
            console.warn('独立设置 AI 配置提示失败', error);
        }
    }

    const writer = createAIConfigWriter({
        backend: deps.backend,
        store: {
            readKey: (key) => deps.store.readKey(key),
            writeMirror: (text) => deps.store.writeMirror(text),
            redactMirror: (text) => deps.store.redactMirror(text),
        },
        config: {
            get: () => config,
            normalize: (raw) => normalizeConfig(raw),
            replace: (next) => {
                config = normalizeConfig(next);
            },
            snapshotForSave: () => config,
            cooldownMs: AI_FAILURE_NOTICE_COOLDOWN_MS,
            legacyModeKey: AI_CONFIG_MODE_KEY,
        },
        ui: {
            notifyFailure: (title, detail, meta) => {
                if (deps.notifyFailure) deps.notifyFailure(title, detail, meta);
                else flash(title + '：' + detail, true);
            },
            flash,
        },
        hooks: {
            syncPluginAccounts: () => {},
            onReplaced: () => {
                deps.onChanged?.();
                notify();
            },
        },
        workspaceKey: () => '',
    });

    async function readConfig(): Promise<boolean> {
        if (loading) return loading;
        const task = (async (): Promise<boolean> => {
            try {
                const disk = writer.useDisk();
                let text = '';
                let parsed: unknown;
                if (disk) {
                    if (!deps.backend.AIConfigRead) throw new Error('当前版本不支持读取 AI 配置');
                    const raw = await deps.backend.AIConfigRead();
                    text = raw == null ? '' : String(raw);
                    parsed = parseConfigText(text);
                } else {
                    const raw = deps.store.readMirror();
                    text = raw == null ? '' : String(raw);
                    parsed = parseConfigText(text);
                }
                config = normalizeConfig(parsed);
                writer.noteLoaded(config, text);
                loaded = true;
                loadError = '';
                notify();
                return true;
            } catch (error) {
                loaded = false;
                loadError = errorText(error);
                flash('读取 AI 配置失败：' + loadError + '（可重试）', true);
                notify();
                return false;
            } finally {
                loading = null;
            }
        })();
        loading = task;
        return task;
    }

    function save(): Promise<boolean> {
        if (!loaded) {
            flash('AI 配置尚未成功读取，无法保存；请先重试读取。', true);
            return Promise.resolve(false);
        }
        const attempt = pageAttempts.begin();
        return writer.save().then(ok => {
            if (ok) pageAttempts.settleSuccess(attempt);
            else pageAttempts.settleFailure(attempt);
            notify();
            return ok;
        });
    }

    function retry(): Promise<boolean> {
        if (!loaded) return readConfig();
        return save();
    }

    function accountForEdit(id: string): AIAccountEditView | null {
        if (!loaded) return null;
        return accountEditView(config, id);
    }

    function saveAccount(input: AIAccountSaveInput): Promise<boolean> {
        if (!loaded) {
            flash('AI 配置尚未成功读取，无法保存账号；请先重试读取。', true);
            return Promise.resolve(false);
        }
        const result = applyAccountSave(config, input, runtime);
        if (!result.ok) {
            flash(result.error, true);
            return Promise.resolve(false);
        }
        return save();
    }

    function deleteAccount(id: string): Promise<boolean> {
        if (!loaded) {
            flash('AI 配置尚未成功读取，无法删除账号；请先重试读取。', true);
            return Promise.resolve(false);
        }
        if (!removeAccountFromConfig(config, id)) {
            flash('账号不存在或已被删除', true);
            return Promise.resolve(false);
        }
        return save();
    }

    function accountGroups(): AIAccountGroupSummary[] {
        if (!loaded) return [];
        return accountGroupSummaries(config);
    }

    function groupForEdit(id: string): AIAccountGroupEditView | null {
        if (!loaded) return null;
        return accountGroupEditView(config, id);
    }

    function saveGroup(input: AIAccountGroupSaveInput): Promise<boolean> {
        if (!loaded) {
            flash('AI 配置尚未成功读取，无法保存分组；请先重试读取。', true);
            return Promise.resolve(false);
        }
        const result = applyAccountGroupSave(config, input, runtime);
        if (!result.ok) {
            flash(result.error, true);
            return Promise.resolve(false);
        }
        return save();
    }

    function deleteGroup(id: string): Promise<boolean> {
        if (!loaded) {
            flash('AI 配置尚未成功读取，无法删除分组；请先重试读取。', true);
            return Promise.resolve(false);
        }
        if (!removeAccountGroupFromConfig(config, id)) {
            flash('账号分组不存在或已被删除', true);
            return Promise.resolve(false);
        }
        return save();
    }

    return {
        load: readConfig,
        isLoaded: () => loaded,
        loadError: () => loadError,
        getPageConfig: () => pageView as unknown as AIPageConfigView,
        save,
        retry,
        pending: () => writer.hasPendingWrites() || pageAttempts.pending() > 0,
        failed: () => writer.isWriteFailed() || pageAttempts.failed() || loadError !== '',
        subscribe: (listener) => {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        accountForEdit,
        saveAccount,
        deleteAccount,
        accountGroups,
        groupForEdit,
        saveGroup,
        deleteGroup,
    };
}
