// 主会话摘要请求的计时器。每次模型请求独立等待首包，质量纠偏共享总时限。
// 流式增量只改截止时间，旧定时器到点再检查，避免高频重建。
const FIRST_MS = 120_000;
const IDLE_MS = 90_000;
const TOTAL_MS = 600_000;
const COOLDOWN_MS = 60_000;

export function createCompactWatchdog(expire: (reason: 'first' | 'idle' | 'total') => void) {
    const end = Date.now() + TOTAL_MS;
    let due = end;
    let phase: 'first' | 'idle' = 'first';
    let timer: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    function stop() {
        stopped = true;
        clearTimeout(timer);
    }

    function check() {
        if (stopped) return false;
        const now = Date.now();
        const delay = Math.min(end, due) - now;
        if (delay > 0) return true;
        stop();
        expire(end <= due ? 'total' : phase);
        return false;
    }

    function arm() {
        if (!check()) return;
        clearTimeout(timer);
        timer = setTimeout(arm, Math.max(0, Math.min(end, due) - Date.now()));
        (timer as any).unref?.();
    }

    return {
        begin() {
            if (!check()) return false;
            phase = 'first';
            due = Date.now() + FIRST_MS;
            arm();
            return !stopped;
        },
        progress() {
            if (!check()) return false;
            const first = phase === 'first';
            phase = 'idle';
            due = Date.now() + IDLE_MS;
            if (first) arm(); // 首包很早到达时，空闲期限可能早于原首包期限。
            return !stopped;
        },
        received() {
            if (!check()) return false;
            due = end; // 等待归档副本时只保留总时限，正式提交前停表。
            arm();
            return !stopped;
        },
        stop,
    };
}

// 按超时结算时刻计，不与按发起时刻计数的费用限额混用。
export function createCompactCooldown() {
    const until = new Map<string, number>();
    return {
        blocked(id: string) {
            const now = Date.now();
            for (const [key, deadline] of until) if (deadline <= now) until.delete(key);
            return until.has(id);
        },
        timeout(id: string) { until.set(id, Date.now() + COOLDOWN_MS); },
        success(id: string) { until.delete(id); },
    };
}
