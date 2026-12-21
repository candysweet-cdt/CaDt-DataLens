// settings/runtime/settings-mode-sync.ts：设置页对后端偏好键（打开方式 / 关闭行为）的可追踪写。
//
// 这些值是 Go config.json 的真相，不在本窗设置快照里：写入必须串行、可等待、失败可见并可重试。
// 首次同步只建立基线不写；连续改值只落最后一次期望值；旧请求的迟到/拒写不得清掉新值的失败态；
// 退出预检等待在途写，并把「失败未重试成功」报为未保存（不编造成功）。
import {registerSettingsCloseCheck, noteSettingsWrite} from '../../core/settings/close-settlement.ts';

export type TrackedBackendWriteDeps<T> = {
    /** 退出预检参与者名（同窗已注册会覆盖，工厂随窗口只建一份）。 */
    name: string;
    /** 可见错误前缀（例：打开方式设置）。 */
    label: string;
    /** 控件/旧值归一化（非法值收敛到后端可接受形态）。 */
    normalize: (value: T) => T;
    /** 真实写后端；缺能力时省略（视为不可写，不做假成功）。 */
    write?: (value: T) => unknown;
    flash: (message: string, isError?: boolean) => void;
};

export type TrackedBackendWrite<T> = {
    /** 首次只建基线；之后把期望值排入串行写队列。 */
    sync: (value: T) => void;
    /** 以后端已有值重设基线（启动回读 / 外部同步），不触发写。 */
    seed: (value: T) => void;
    /** 退出预检：空闲且未失败立即 true；在途等待；失败时只重试当前期望值一次。 */
    settle: () => boolean | Promise<boolean>;
    /** 是否仍有在途写 / 未恢复失败（测试与诊断用）。 */
    pending: () => boolean;
    failed: () => boolean;
};

export function createTrackedBackendWrite<T>(deps: TrackedBackendWriteDeps<T>): TrackedBackendWrite<T> {
    let seeded = false;
    let persisted: T | undefined;
    let desired: T | undefined;
    let pumping: Promise<void> | null = null;
    let failed = false;
    let retryRequested = false;

    function errorText(error: unknown): string {
        if (error && typeof error === 'object' && 'message' in error) return String((error as {message?: unknown}).message);
        return String(error);
    }

    function kick() {
        if (pumping) return;
        const work = (async () => {
            while (seeded) {
                const value = desired as T;
                const force = retryRequested;
                retryRequested = false;
                if (!force && value === persisted) break;
                if (!deps.write) {
                    // 后端没有该能力（旧版本）：不做假写，也不阻塞关闭（与改造前一致）。
                    persisted = value;
                    if (desired === value) failed = false;
                    break;
                }
                try {
                    noteSettingsWrite();
                    await Promise.resolve().then(() => deps.write!(value));
                    // 只有最后一次发出的期望值才算成功落盘；中途改值时继续追最新值。
                    persisted = value;
                    if (desired === value) failed = false;
                } catch (error) {
                    // 旧请求迟到失败：新的期望值还没写，继续追新值，不把旧错误算到新值上。
                    if (desired === value) {
                        failed = true;
                        deps.flash(deps.label + '未保存，可重试：' + errorText(error), true);
                        break;
                    }
                    continue;
                }
                if (desired === value) break;
            }
        })();
        const current = work.finally(() => { if (pumping === current) pumping = null; });
        pumping = current;
    }

    function sync(value: T) {
        const next = deps.normalize(value);
        if (!seeded) {
            seeded = true;
            persisted = next;
            desired = next;
            return;
        }
        desired = next;
        const pending = !!pumping;
        if (!pending && next === persisted) {
            // 改回后端已持久化的值：未落盘失败不再成立，也不必重复写。
            failed = false;
            retryRequested = false;
            return;
        }
        kick();
    }

    function seed(value: T) {
        if (pumping || failed) return;
        seeded = true;
        const next = deps.normalize(value);
        persisted = next;
        desired = next;
        retryRequested = false;
    }

    async function settleNow(): Promise<boolean> {
        while (pumping) await pumping;
        if (!failed && desired === persisted) return true;
        // 最近一次写失败：退出预检只重试当前期望值一次，成功才清失败态并放行。
        if (!deps.write) return false;
        if (!pumping) {
            retryRequested = true;
            kick();
        }
        while (pumping) await pumping;
        return !failed && desired === persisted;
    }

    function settle(): boolean | Promise<boolean> {
        if (!seeded) return true;
        if (!pumping && !failed && desired === persisted) return true;
        return settleNow();
    }

    registerSettingsCloseCheck(deps.name, settle);

    return {
        sync,
        seed,
        settle,
        pending: () => !!pumping,
        failed: () => failed && desired !== persisted,
    };
}
