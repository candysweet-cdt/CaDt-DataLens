// plugin/update/plugin-update-check.ts：插件更新的主动提示（启动时最多 24 小时检查一次）。
// 与设置页插件面板共用同一份市场数据：面板拉到列表时经 syncFromMarket 同步，避免重复请求；
// 同一 (插件 id, 市场版本) 只进一次消息中心。失败只记调试日志，不打扰用户。

import {kvGetJson, kvSetJson} from '../../core/kv-store.ts';
import {PLUGIN_UPDATE_CHECK_KEY} from '../../core/storage-keys.ts';
import {
    pluginUpdateMessage,
    pluginUpdatesFromMarket,
    unnotifiedPluginUpdates,
    type PluginUpdateItem,
} from './plugin-update-model.ts';

export const PLUGIN_UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const SETTINGS_TIP = '设置 (Ctrl+,)';

type PluginUpdateCheckDeps = {
    backend: { GetPluginMarket?: () => Promise<unknown> };
    settings: { autoCheckUpdate?: boolean };
    addMessage?: (message: { kind: string; title: string; body: string; actionId?: string }) => unknown;
    logFrontend: (level: string, message: string) => void;
};

type PluginUpdateCache = {
    at: number;
    items: PluginUpdateItem[];
    notified: Record<string, string>;
};

function readCache(): PluginUpdateCache {
    const raw = kvGetJson(PLUGIN_UPDATE_CHECK_KEY, null);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return {at: 0, items: [], notified: {}};
    }
    const cache = raw as Partial<PluginUpdateCache>;
    const items: PluginUpdateItem[] = [];
    if (Array.isArray(cache.items)) {
        for (const item of cache.items) {
            if (!item || typeof item !== 'object') continue;
            const id = String((item as PluginUpdateItem).id || '').trim();
            const version = String((item as PluginUpdateItem).version || '').trim();
            const installedVersion = String((item as PluginUpdateItem).installedVersion || '').trim();
            if (!id || !version || !installedVersion) continue;
            items.push({id, name: String((item as PluginUpdateItem).name || id), version, installedVersion});
        }
    }
    const notified = cache.notified && typeof cache.notified === 'object' && !Array.isArray(cache.notified)
        ? cache.notified as Record<string, string>
        : {};
    return {at: Number(cache.at) || 0, items, notified};
}

export function createPluginUpdateCheck(deps: PluginUpdateCheckDeps) {
    let checking = false;
    let baseTip = '';

    function enabled(): boolean {
        return !(deps.settings && deps.settings.autoCheckUpdate === false);
    }

    // 设置入口角标：有可更新插件时亮橙点，并把它写进 tooltip。
    function applyBadge(count: number) {
        if (typeof document === 'undefined') return;
        const btn = document.getElementById('ab-settings');
        if (!btn) return;
        if (!baseTip) baseTip = String(btn.dataset.tip || SETTINGS_TIP);
        const on = count > 0;
        btn.classList.toggle('has-changes', on);
        btn.dataset.tip = on ? baseTip + ' · ' + count + ' 个插件可更新' : baseTip;
    }

    // 落盘最新一次市场结果，并按需提示（notify=false 用于设置面板同步：用户已经看到了）。
    function apply(marketItems: unknown, opts: {notify: boolean}) {
        const updates = pluginUpdatesFromMarket(marketItems);
        const cache = readCache();
        if (opts.notify && typeof deps.addMessage === 'function') {
            const pending = unnotifiedPluginUpdates(updates, cache.notified);
            if (pending.length) {
                const message = pluginUpdateMessage(updates);
                deps.addMessage({
                    kind: 'update',
                    title: message.title,
                    body: message.body,
                    actionId: 'open-plugin-market',
                });
            }
        }
        // 只保留当前仍可更新条目的「已提示」记录：插件更新完/下架后旧记录随之消失，
        // 将来它再有新版本时仍会被提示。
        const notified: Record<string, string> = {};
        for (const item of updates) notified[item.id] = item.version;
        kvSetJson(PLUGIN_UPDATE_CHECK_KEY, {at: Date.now(), items: updates, notified});
        applyBadge(updates.length);
    }

    async function check(): Promise<void> {
        if (checking) return;
        if (!deps.backend || typeof deps.backend.GetPluginMarket !== 'function') return;
        checking = true;
        try {
            const items = await deps.backend.GetPluginMarket();
            apply(items, {notify: true});
        } catch (e) {
            deps.logFrontend('warn', '插件更新检查失败：' + ((e as Error)?.message || e));
        } finally {
            checking = false;
        }
    }

    // 启动时调用：24 小时内已有结果就只刷新角标，不发消息、不请求网络。
    function maybeCheckOnStartup(): void {
        if (!enabled()) return;
        const cache = readCache();
        const age = Date.now() - cache.at;
        if (cache.at > 0 && age >= 0 && age < PLUGIN_UPDATE_CHECK_INTERVAL_MS) {
            applyBadge(cache.items.length);
            return;
        }
        void check();
    }

    // 设置页插件面板每次拿到市场列表（缓存或新拉）时同步：角标即时正确，且不重复提示。
    function syncFromMarket(items: unknown): void {
        if (!enabled()) return;
        apply(items, {notify: false});
    }

    return {maybeCheckOnStartup, syncFromMarket, check};
}
