// 组合根唯一的配置写入器。读盘、内存替换、插件派生账号与镜像均读同一个活动配置。
import {kvGet, kvGetJson, kvSet} from '../../core/kv-store.ts';
import {AI_CONFIG_KEY, AI_CONFIG_MODE_KEY, AI_FAILURE_NOTICE_COOLDOWN_MS} from '../core/ai-constants.ts';
import {redactAIConfigMirror} from '../core/ai-config-model.ts';
import {rememberActiveSession} from '../session/ai-session-scope.ts';
import {normalizeAIConfig} from './ai-config-normalize.ts';
import {createAIConfigBoot, type AIConfigBootDeps as Boot} from './ai-config-boot.ts';
import {createAIConfigWriter, type ConfigWriterDeps as Writer} from './ai-config-writer.ts';

type MockMode = {isMock: boolean; mockEmpty: boolean};

export function readStoredAIConfig(mode: MockMode) {
    return normalizeAIConfig(kvGetJson(AI_CONFIG_KEY, {}) || {}, mode);
}

export type AISettingsLifecycleDeps = {
    backend: Writer['backend'];
    config: Pick<Boot['config'], 'get' | 'replace'> & MockMode;
    plugins: {accounts: () => any[]; invalidateSkillsCache: () => void};
    sessions: Omit<Boot['sessions'], 'rememberActive'>;
    ui: Omit<Boot['ui'], 'applyLoaded' | 'stickBottom'> & Writer['ui'] & {
        refreshSettingsPane: () => void;
        refreshChatSettings: () => void;
        refreshPromptSettings: () => void;
        renderProfileSelect: () => void;
        refreshSystemPromptEstimate: (force: boolean) => unknown;
        stickBottom: (on: boolean) => void;
    };
    effects: {
        syncCatalog: () => Promise<unknown>;
        loadImagePolicy: () => Promise<unknown>;
        onSaved: () => void;
        /** 磁盘写入成功（跨窗口配置同步广播）；可选，旧调用点不传时静默。 */
        onPersisted?: () => void;
    };
    window: {events: EventTarget; floating: boolean; anyStreaming: () => boolean};
};

export function createAISettingsLifecycle(deps: AISettingsLifecycleDeps) {
    const {backend, config: live, sessions, ui, effects} = deps;
    const {isMock, mockEmpty} = live;
    const {notifyFailure, flash, refreshSettingsPane, refreshChatSettings, refreshPromptSettings,
        renderProfileSelect, composer: updateComposerState, refreshSystemPromptEstimate} = ui;
    const {accounts: pluginAIAccounts, invalidateSkillsCache} = deps.plugins;
    const {events, floating, anyStreaming} = deps.window;
    let disposed = false;

    // 镜像去密钥：实现已下沉到 ai-config-model 的纯函数（可单测），这里只保留调用点的语义说明——
    // apiKey / extraHeaders / usage.extraFields / 代理 userinfo 一律不落 localStorage 镜像。
    const mirrorWithoutKeys = redactAIConfigMirror;

    // 写盘形态：插件虚拟账号只在内存里，绝不写进磁盘配置 / localStorage 镜像。
    function configForSave() {
        const config = live.get();
        return config.profiles.some((p: any) => p.pluginAI)
            ? {...config, profiles: config.profiles.filter((p: any) => !p.pluginAI)}
            : config;
    }

    // bootstrap 和 writer 的 get/replace/normalize/snapshot 必须指向同一实现。
    const configAccess = {
        get: live.get,
        replace: live.replace,
        normalize: (raw: unknown) => normalizeAIConfig(raw, {isMock, mockEmpty}),
        snapshotForSave: configForSave,
    };
    const cfgWriter = createAIConfigWriter({
        backend,
        store: {
            readKey: (key) => kvGet(key),
            writeMirror: (text) => kvSet(AI_CONFIG_KEY, text),
            redactMirror: mirrorWithoutKeys,
        },
        config: {
            ...configAccess,
            cooldownMs: AI_FAILURE_NOTICE_COOLDOWN_MS,
            legacyModeKey: AI_CONFIG_MODE_KEY,
        },
        ui: {
            notifyFailure,
            flash,
        },
        hooks: {
            syncPluginAccounts: () => syncPluginAIAccounts(),
            onReplaced: () => applyLoadedAIConfig(),
            onSaved: () => {
                if (typeof deps.effects.onPersisted === 'function') deps.effects.onPersisted();
            },
        },
        workspaceKey: sessions.workspaceKey,
    });

    // 插件启用/禁用后原位增删虚拟账号，不动用户已保存的配置。
    function syncPluginAIAccounts() {
        const config = live.get();
        const keep = config.profiles.filter((p: any) => !p.pluginAI);
        const seen = new Set(keep.map((p: any) => p.id));
        for (const account of pluginAIAccounts()) {
            if (seen.has(account.id)) continue;
            keep.push(account);
            seen.add(account.id);
        }
        const changed = keep.length !== config.profiles.length ||
            keep.some((p: any, i: any) => p !== config.profiles[i]);
        config.profiles = keep;
        if (!keep.some((p: any) => p.id === config.activeProfileId)) {
            const first = keep[0];
            config.activeProfileId = first ? first.id : '';
            config.activeModelId = first && first.models[0] ? first.models[0].id : '';
        }
        return changed;
    }

    function applyLoadedAIConfig() {
        syncPluginAIAccounts();
        if (disposed) return;
        refreshSettingsPane();
        refreshChatSettings();
        refreshPromptSettings();
        renderProfileSelect();
        updateComposerState();
        refreshSystemPromptEstimate(true);
        // 模型配置表：先读磁盘缓存，过期才静默同步；拿到后刷新一次模型页（状态行 + 命中提示）
        effects.syncCatalog().then(() => { if (!disposed) refreshSettingsPane(); }).catch(() => {});
        // 图片三层限制：拉一次投影（失败静默回落内置快照，不打扰用户）
        effects.loadImagePolicy().catch(() => {});
    }

    function onPluginsLoaded() {
        if (cfgWriter.useDisk() && !cfgWriter.isLoaded()) return;
        if (!syncPluginAIAccounts()) return;
        renderProfileSelect();
        updateComposerState();
    }
    function onSkillsLoaded() {
        try { invalidateSkillsCache(); } catch { /* 不影响配置刷新 */ }
    }
    function onFocus() {
        if (!anyStreaming()) void configBoot.reload();
    }
    const configBoot = createAIConfigBoot({
        writer: cfgWriter,
        config: configAccess,
        backend: {readConfig: () => backend.AIConfigRead()},
        sessions: {...sessions, rememberActive: rememberActiveSession},
        ui: {...ui, applyLoaded: applyLoadedAIConfig},
    });

    // 两个独立监听：即使磁盘未就绪、账号无变化，技能缓存仍须失效。
    events.addEventListener('cadt-plugins-loaded', onPluginsLoaded);
    events.addEventListener('cadt-plugins-loaded', onSkillsLoaded);
    if (floating) events.addEventListener('focus', onFocus);
    function dispose() {
        disposed = true;
        events.removeEventListener('cadt-plugins-loaded', onPluginsLoaded);
        events.removeEventListener('cadt-plugins-loaded', onSkillsLoaded);
        if (floating) events.removeEventListener('focus', onFocus);
    }

    function saveAIConfig() {
        cfgWriter.save();
        effects.onSaved();
        return cfgWriter.waitForWrites();
    }
    return {cfgWriter, whenConfigReady: configBoot.whenReady, reloadAIConfigFromDisk: configBoot.reload, saveAIConfig, dispose};
}
