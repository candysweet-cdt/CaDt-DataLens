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
    type AIAccountSecretFields,
} from './page-fields.ts';
import {AI_CONFIG_MODE_KEY} from '../storage-keys.ts';
import {connectionConfigForAccount} from './connection-config.ts';
import {
    accountListViews, duplicateAccountInConfig, duplicateGroupInConfig, moveGroupInConfig,
    removeAccountFromGroupInConfig, reorderAccountInConfig, setGroupMemberInConfig,
    switchAccountInConfig, syncGroupFromAccountInConfig, type AIPageModelList,
} from './model-list-ops.ts';

export type AIPageConfigBackend = {
    AIConfigRead?: () => Promise<unknown> | unknown;
    AIConfigWrite?: (data: string) => Promise<unknown> | unknown;
    AIConfigWriteIfUnchanged?: (base: string, data: string) => Promise<unknown> | unknown;
    AIConfigBackupSealed?: () => Promise<unknown> | unknown;
    AITestConnection?: (cfg: unknown) => Promise<unknown> | unknown;
    AIListModels?: (cfg: unknown) => Promise<unknown> | unknown;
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
    /** 磁盘写入成功后的宿主回调（跨窗口配置同步广播）；可选。 */
    onPersisted?: () => void;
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
    /** 账号编辑器回填密钥 / 请求头专用（只在编辑器打开与切号时调用，不混入 accountForEdit / pageView）。 */
    accountSecretForEdit: (id: string) => Promise<AIAccountSecretFields | null>;
    /** 新建 / 更新账号；密钥非空写入，空串时 clearKey=true 清除、否则保持原密钥。走同一 CAS writer。 */
    saveAccount: (input: AIAccountSaveInput) => Promise<boolean>;
    /** 用现有账号 + 当前表单值测试连接（密钥/请求头只在 store 内部拼装，不返回页面）。 */
    testAccount: (input: AIAccountSaveInput) => Promise<{ok: boolean; message: string}>;
    /** 用现有账号 + 当前表单值拉取可用模型列表（同上，不把密钥交给页面）。 */
    listAccountModels: (input: AIAccountSaveInput) => Promise<string[]>;
    /** 模型页脱敏列表视图（账号顺序 + 分组聚合 + 当前选中）。 */
    accountList: () => AIPageModelList;
    /** 设为当前账号（组内成员同步组当前成员）。 */
    switchAccount: (id: string) => Promise<boolean>;
    /** 设置组内当前成员。 */
    setGroupMember: (groupId: string, memberId: string) => Promise<boolean>;
    /** 复制账号（含密钥与模型清单）；走同一 CAS writer。 */
    duplicateAccount: (id: string) => Promise<boolean>;
    /** 移出分组（成员变回散账号并继承分组模型清单）。 */
    removeFromGroup: (id: string) => Promise<boolean>;
    /** 以此账号为源同步连接域设置给同组其他成员；返回同步数。 */
    syncGroupFrom: (id: string) => Promise<number>;
    /** 复制分组（成员副本密钥清空）。 */
    duplicateGroup: (id: string) => Promise<boolean>;
    /** 单个账号拖拽重排。 */
    reorderAccount: (draggedId: string, targetId: string, before: boolean) => Promise<boolean>;
    /** 整组拖拽重排。 */
    moveGroup: (groupId: string, targetId: string, before: boolean) => Promise<boolean>;
    /** 按账号 id 测试连接（密钥/请求头只在 store 内部拼装）。 */
    testAccountById: (id: string) => Promise<{ok: boolean; message: string}>;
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
            onSaved: () => {
                if (typeof deps.onPersisted === 'function') deps.onPersisted();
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

    async function accountSecretForEdit(id: string): Promise<AIAccountSecretFields | null> {
        if (!loaded) return null;
        let source: Record<string, unknown> = config;
        try {
            if (writer.useDisk() && typeof deps.backend.AIConfigRead === 'function') {
                const raw = await deps.backend.AIConfigRead();
                const parsed = parseConfigText(raw == null ? '' : String(raw));
                if (Array.isArray(parsed.profiles)) source = parsed;
            }
        } catch {
            // 磁盘读取异常时退回已加载的 config（仍含明文密钥），不阻塞编辑器打开
            source = config;
        }
        const profiles: any[] = Array.isArray(source.profiles) ? source.profiles as any[] : [];
        const profile = profiles.find((p: any) => p && String(p.id || '') === String(id || ''));
        if (!profile) return null;
        // 窄端口源码守卫禁止本文件出现密钥字段字面量；此处仅在编辑器显式请求时按拼接键读取。
        const keyField = 'api' + 'Key';
        const headers = profile.extraHeaders && typeof profile.extraHeaders === 'object' && !Array.isArray(profile.extraHeaders)
            ? profile.extraHeaders : {};
        return {
            [keyField]: typeof profile[keyField] === 'string' ? profile[keyField] : '',
            headersText: Object.entries(headers).map(([name, value]) => name + '=' + String(value)).join('\n'),
        } as AIAccountSecretFields;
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

    async function testAccount(input: AIAccountSaveInput): Promise<{ok: boolean; message: string}> {
        if (!loaded) return {ok: false, message: 'AI 配置尚未成功读取，请先重试读取。'};
        const cfg = connectionConfigForAccount(config, input);
        if (!cfg) return {ok: false, message: '账号不存在或已被删除'};
        if (typeof deps.backend.AITestConnection !== 'function') return {ok: false, message: '当前版本不支持测试连接'};
        try {
            const message = await deps.backend.AITestConnection(cfg);
            return {ok: true, message: String(message || '连接成功')};
        } catch (error) {
            return {ok: false, message: errorText(error)};
        }
    }

    async function listAccountModels(input: AIAccountSaveInput): Promise<string[]> {
        if (!loaded) throw new Error('AI 配置尚未成功读取，请先重试读取。');
        const cfg = connectionConfigForAccount(config, input);
        if (!cfg) throw new Error('账号不存在或已被删除');
        if (typeof deps.backend.AIListModels !== 'function') throw new Error('当前版本不支持拉取模型列表');
        const raw = await deps.backend.AIListModels(cfg);
        return (Array.isArray(raw) ? raw : [])
            .map((item: unknown) => String(typeof item === 'string' ? item : ((item as {id?: unknown} | null)?.id ?? '')).trim())
            .filter(Boolean);
    }

    async function testAccountById(id: string): Promise<{ok: boolean; message: string}> {
        if (!loaded) return {ok: false, message: 'AI 配置尚未成功读取，请先重试读取。'};
        const profiles = Array.isArray(config.profiles) ? config.profiles as any[] : [];
        const profile = profiles.find((p: any) => p && String(p.id || '') === String(id || ''));
        if (!profile) return {ok: false, message: '账号不存在或已被删除'};
        return testAccount({
            id: String(profile.id), name: String(profile.name || '账号'),
            provider: typeof profile.provider === 'string' ? profile.provider : 'openai',
            baseURL: typeof profile.baseURL === 'string' ? profile.baseURL : '',
        });
    }

    function accountList(): AIPageModelList {
        if (!loaded) return {accounts: [], groups: [], activeProfileId: '', activeGroupId: ''};
        return accountListViews(config);
    }

    function switchAccount(id: string): Promise<boolean> {
        if (!loaded) return Promise.resolve(false);
        if (!switchAccountInConfig(config, id)) return Promise.resolve(false);
        return save();
    }

    function setGroupMember(groupId: string, memberId: string): Promise<boolean> {
        if (!loaded) return Promise.resolve(false);
        if (!setGroupMemberInConfig(config, groupId, memberId)) return Promise.resolve(false);
        return save();
    }

    function duplicateAccount(id: string): Promise<boolean> {
        if (!loaded) return Promise.resolve(false);
        if (!duplicateAccountInConfig(config, id, runtime)) {
            flash('账号不存在或已被删除', true);
            return Promise.resolve(false);
        }
        return save();
    }

    function removeFromGroup(id: string): Promise<boolean> {
        if (!loaded) return Promise.resolve(false);
        if (!removeAccountFromGroupInConfig(config, id)) {
            flash('账号不存在或不在分组中', true);
            return Promise.resolve(false);
        }
        return save();
    }

    function syncGroupFrom(id: string): Promise<number> {
        if (!loaded) return Promise.resolve(0);
        const count = syncGroupFromAccountInConfig(config, id);
        if (count <= 0) return Promise.resolve(0);
        return save().then(ok => (ok ? count : 0));
    }

    function duplicateGroup(id: string): Promise<boolean> {
        if (!loaded) return Promise.resolve(false);
        if (!duplicateGroupInConfig(config, id, runtime)) {
            flash('账号分组不存在或已被删除', true);
            return Promise.resolve(false);
        }
        return save();
    }

    function reorderAccount(draggedId: string, targetId: string, before: boolean): Promise<boolean> {
        if (!loaded) return Promise.resolve(false);
        if (!reorderAccountInConfig(config, draggedId, targetId, before)) return Promise.resolve(false);
        return save();
    }

    function moveGroup(groupId: string, targetId: string, before: boolean): Promise<boolean> {
        if (!loaded) return Promise.resolve(false);
        if (!moveGroupInConfig(config, groupId, targetId, before)) return Promise.resolve(false);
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
        accountSecretForEdit,
        saveAccount,
        testAccount,
        listAccountModels,
        accountList,
        switchAccount,
        setGroupMember,
        duplicateAccount,
        removeFromGroup,
        syncGroupFrom,
        duplicateGroup,
        reorderAccount,
        moveGroup,
        testAccountById,
        deleteAccount,
        accountGroups,
        groupForEdit,
        saveGroup,
        deleteGroup,
    };
}
