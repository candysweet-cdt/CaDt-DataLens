// shell/update-check-model.ts：版本更新域的纯逻辑（无 DOM、无副作用）。
//
// 从 update-check.ts 抽出来是为了能单测：那个模块在工厂里直接抓 DOM 元素，
// 而「文案怎么拼 / 该不该自动弹 / 进度怎么显示」是纯函数，不该被 DOM 绑住。
// 只放判定与文案，不放任何读写状态。

import {formatBytes} from '../../core/humanize.ts';

// 更新信息（Go UpdateInfo 的字段子集；d.ts 尚为待补 unknown，本地收窄）。
export type UpdateCheckInfo = {
    status?: string; hasUpdate?: boolean; currentVersion?: string; latestVersion?: string;
    publishedAt?: string; notes?: string; downloadUrl?: string; downloadName?: string; pageUrl?: string;
};

// 下载状态（Go internal/update 的 UpdateDownloadState，字段一一对应）。
export type UpdateDownloadState = {
    state?: string; version?: string; fileName?: string; path?: string;
    received?: number; total?: number; percent?: number; message?: string;
};

/** 状态栏胶囊文案；没有更新时返回空串（调用方据此隐藏）。 */
export function updatePillLabel(info: UpdateCheckInfo | null | undefined): string {
    if (!info || !info.hasUpdate) return '';
    const version = String(info.latestVersion || '').trim();
    return version ? '新版本 ' + version : '有新版本';
}

/** 是否该为这个版本自动弹一次更新对话框（每个版本只弹一次；关掉自动检查时不弹）。 */
export function shouldAutoPromptUpdate(
    info: UpdateCheckInfo | null | undefined,
    promptedVersion: string | null | undefined,
    autoCheckEnabled?: boolean,
): boolean {
    if (autoCheckEnabled === false) return false;
    if (!info || !info.hasUpdate || info.status === 'no-release') return false;
    const latest = String(info.latestVersion || '').trim();
    if (!latest) return false;
    return latest !== String(promptedVersion || '').trim();
}

/** 下载进度文案：有总长给「已下 / 总量（百分比）」，chunked 未知总量只给已下字节。 */
export function formatUpdateProgress(state: UpdateDownloadState | null | undefined): string {
    const received = Math.max(0, Number(state?.received) || 0);
    const total = Math.max(0, Number(state?.total) || 0);
    const done = state?.state === 'done';
    const head = done ? '下载完成' : '正在下载';
    if (total > 0) {
        const raw = Number(state?.percent);
        const pct = Number.isFinite(raw) ? Math.max(0, Math.min(100, raw)) : Math.floor(received * 100 / total);
        return head + ' ' + formatBytes(received) + ' / ' + formatBytes(total) + '（' + pct + '%）';
    }
    return head + ' ' + formatBytes(received);
}
