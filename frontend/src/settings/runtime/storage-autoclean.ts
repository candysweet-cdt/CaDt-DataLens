// storage-autoclean.js：设置 → 存储与清理 的「自动清理」驱动器（前端驱动，Go 侧零改动）。
// 检查时机：启动后 2 分钟 + 运行中每 6 小时（最小化被 WebView2 节流只意味着检查延后，无害）；
// 判定满足（距上次清理超过间隔 / 缓存总量超阈值，任一）就把 autoCleanScope 给出的
// 安全子集交给 StorageClear 执行——范围不含登录态与任何用户数据，无需确认。
// 浮窗 / 调试控制台窗口（__aiFloatWindow / __consoleWindowMode）不参与，避免重复检查；
// 多窗口并发时 StorageClear 有互斥锁且缓存直删幂等，最坏重复清一次，无害。
import {AUTO_CLEAN_LAST_KEY, autoCleanScope, clearReportText, shouldAutoClean} from '../panes/settings-pane-storage.ts';
import {kvGet, kvSet} from '../../core/kv-store.ts';
import {trackDestructiveOperation} from '../../core/settings/close-settlement.ts';

const CHECK_DELAY_MS = 2 * 60 * 1000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

type StorageAutoCleanDeps = {
    settings: (() => Record<string, unknown>) | Record<string, unknown>;
    backend: import('../../types/backend.d').Backend;
    notify?: (msg: { kind: string; title: string; body: string; }, opts?: { toast?: boolean; }) => void;
    activity?: { log: (action: string, target: string, meta: Record<string, unknown>, opts?: { actor?: string; noRel?: boolean; }) => void; };
    logFrontend?: (level: string, message: string) => void;
};

/** @param {StorageAutoCleanDeps} deps */
export function createStorageAutoClean(deps: StorageAutoCleanDeps) {
    let delayTimer = 0;
    let intervalTimer = 0;
    let running = false;

    function isAuxWindow() {
        // 浮窗 / 调试控制台标志是 main.js 挂在 window 上的运行时字段
        const w =  ( (window) as (unknown)) as ({ __aiFloatWindow?: unknown; __consoleWindowMode?: unknown; });
        return !!(w.__aiFloatWindow || w.__consoleWindowMode);
    }

    function config() {
        const s = (typeof deps.settings === 'function' ? deps.settings() : deps.settings) || {};
        return {
            enabled: s.storageAutoClean === true,
            intervalDays: Number(s.storageAutoCleanDays) || 0,
            thresholdBytes: (Number(s.storageAutoCleanMB) || 0) * 1024 * 1024,
        };
    }

    function lastAt() {
        const n = Number(kvGet(AUTO_CLEAN_LAST_KEY) || 0);
        return Number.isFinite(n) && n > 0 ? n : 0;
    }

    function markCleaned() {
        // 先记时间再清理：并发窗口里第二个检查者看到新鲜时间戳就跳过
        kvSet(AUTO_CLEAN_LAST_KEY, String(Date.now()));
    }

    async function check() {
        const cfg = config();
        if (!cfg.enabled || running || isAuxWindow()) return false;
        if (!deps.backend || !deps.backend.StorageScan || !deps.backend.StorageClear) return false;
        running = true;
        try {
            // StorageScan 绑定返回 unknown（报告待补），本地收窄到判定用到的最小面
            const report =  (await deps.backend.StorageScan('')) as ({ items?: Array<{ inCache?: unknown; exists?: unknown; bytes?: unknown; }>; } | null);
            const items = report && Array.isArray(report.items) ? report.items : [];
            const bytes = items.reduce((sum, item) => sum + (item.inCache && item.exists ? (Number(item.bytes) || 0) : 0), 0);
            const verdict = shouldAutoClean({
                now: Date.now(),
                lastAt: lastAt(),
                intervalDays: cfg.intervalDays,
                cacheBytes: bytes,
                thresholdBytes: cfg.thresholdBytes,
            });
            if (!verdict) return false;
            const ids = autoCleanScope(items);
            markCleaned();
            if (!ids.length) return false;
            // StorageClear 绑定返回宽形状（freed 待补），本地收窄
            const result =  (await trackDestructiveOperation('自动清理缓存', () => deps.backend.StorageClear(ids, ''))) as ({ freed?: unknown; });
            const trigger = verdict === 'size' ? '缓存超过阈值' : '距上次清理已到期';
            if (typeof deps.notify === 'function') {
                // 后台静默清理要主动可见：只进消息中心的话，用户不点状态栏角标就完全
                // 不知道清过。与其它后台事件（工作区防护 / 更新检查）一致弹右下角 toast。
                deps.notify({kind: 'success', title: '自动清理完成', body: trigger + ' · ' + clearReportText(result)}, {toast: true});
            }
            if (deps.activity) {
                deps.activity.log('storage.auto_clean', '', {
                    trigger,
                    ids,
                    freed: Number(result && result.freed) || 0,
                }, {actor: 'system', noRel: true});
            }
            return true;
        } catch (e) {
            const err =  (e) as ({ stack?: unknown; message?: unknown; } | null | undefined);
            if (typeof deps.logFrontend === 'function') {
                try {
                    deps.logFrontend('warn', '自动清理失败：' + String(err && (err.stack || err.message) || e));
                } catch (e2) {}
            }
            return false;
        } finally {
            running = false;
        }
    }

    function start() {
        if (delayTimer || intervalTimer || isAuxWindow()) return;
        delayTimer = setTimeout(() => { check(); }, CHECK_DELAY_MS);
        intervalTimer = setInterval(() => { check(); }, CHECK_INTERVAL_MS);
    }

    return {check, start};
}
