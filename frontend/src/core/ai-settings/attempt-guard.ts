// attempt-guard.ts：设置写尝试的世代守卫（无状态依赖的纯状态机）。
//
// 每次尝试拿一个单调序号；只有**最新完成的尝试**能决定失败态。这样：
//   · 旧尝试迟到的成功不能清掉新尝试的失败（「迟到成功不能清新失败」）；
//   · 旧尝试迟到的失败也不能覆盖新尝试已成功的事实。
// 串行写盘链本身保证顺序，但异步回调/熔断分支仍靠这张表兜底，并可直接单测乱序完成。
export type AttemptGuard = {
    /** 开始一次尝试，返回递增序号并计入在途。 */
    begin(): number;
    /** 该尝试成功：仅当没有更新完成的尝试时清除失败态。 */
    settleSuccess(attempt: number): void;
    /** 该尝试失败：仅当没有更新完成的尝试时置失败态。 */
    settleFailure(attempt: number): void;
    /** 最近完成的尝试是否失败。 */
    failed(): boolean;
    /** 在途尝试数。 */
    pending(): number;
};

export function createAttemptGuard(): AttemptGuard {
    let sequence = 0;
    let latestSettled = 0;
    let failed = false;
    let pending = 0;
    return {
        begin() {
            sequence += 1;
            pending += 1;
            return sequence;
        },
        settleSuccess(attempt: number) {
            pending = Math.max(0, pending - 1);
            if (attempt < latestSettled) return;
            latestSettled = attempt;
            failed = false;
        },
        settleFailure(attempt: number) {
            pending = Math.max(0, pending - 1);
            if (attempt < latestSettled) return;
            latestSettled = attempt;
            failed = true;
        },
        failed: () => failed,
        pending: () => pending,
    };
}
