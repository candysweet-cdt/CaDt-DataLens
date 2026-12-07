// plugin/update/plugin-update-model.ts：插件更新提示的纯逻辑（无 DOM / 无网络 / 不读 localStorage）。
// 市场条目 → 可更新列表；notified 记录「已提示过的 (插件 id, 市场版本)」，同一版本只提示一次。

import {compareVersion} from '../../core/version-compare.ts';

export type PluginUpdateItem = {
    id: string;
    name: string;
    version: string;
    installedVersion: string;
};

type MarketItemLike = {
    id?: unknown; name?: unknown; repo?: unknown; version?: unknown;
    installed?: unknown; installedVersion?: unknown;
};

/** 市场条目的插件 id：优先 id，缺失时取仓库名的最后一段（与设置页「更新」按钮同一口径）。 */
export function pluginIdOf(item: MarketItemLike | null | undefined): string {
    if (!item) return '';
    const id = String(item.id || '').trim();
    if (id) return id;
    const repo = String(item.repo || '').trim();
    return repo.split('/').filter(Boolean).pop() || '';
}

/** 从市场列表里挑出「已安装且市场版本更高」的条目；幂等、顺序稳定（按 id 排序）。 */
export function pluginUpdatesFromMarket(items: unknown): PluginUpdateItem[] {
    if (!Array.isArray(items)) return [];
    const out: PluginUpdateItem[] = [];
    for (const raw of items) {
        if (!raw || typeof raw !== 'object') continue;
        const m = raw as MarketItemLike;
        const id = pluginIdOf(m);
        const version = String(m.version || '').trim();
        const installedVersion = String(m.installedVersion || '').trim();
        if (!id || m.installed !== true || !version || !installedVersion) continue;
        if (compareVersion(version, installedVersion) <= 0) continue;
        out.push({id, name: String(m.name || m.repo || id), version, installedVersion});
    }
    out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    return out;
}

/** 未提示过的条目：notified[id] 记录的版本与当前市场版本不同（或缺失）才算新。 */
export function unnotifiedPluginUpdates(
    items: readonly PluginUpdateItem[],
    notified: unknown,
): PluginUpdateItem[] {
    const seen = notified && typeof notified === 'object' && !Array.isArray(notified)
        ? notified as Record<string, unknown>
        : {};
    return items.filter((item) => String(seen[item.id] || '') !== item.version);
}

/** 消息中心文案：标题给总数，正文最多列 3 个（超出写「等 N 个」）。 */
export function pluginUpdateMessage(items: readonly PluginUpdateItem[]): {title: string; body: string} {
    const count = items.length;
    const shown = items.slice(0, 3)
        .map((item) => item.name + ' v' + item.version + '（当前 v' + item.installedVersion + '）');
    const tail = count > shown.length ? ' 等 ' + count + ' 个' : '';
    return {
        title: count + ' 个插件有新版本',
        body: '可更新：' + shown.join('、') + tail + '。点此前往 设置 → 插件 → 市场。',
    };
}
