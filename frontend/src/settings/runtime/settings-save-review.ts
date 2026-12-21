// 设置窗的退出保存审查：只由真实设置 WebView 的 Go 定向事件触发。
// Go 侧 SettingsSaveGate 是唯一提交权；本模块只负责冻结本窗、结算已托管的设置写入并回报真实结果。
type Events = {
    onWindow(name: 'settings-save-review' | 'settings-save-abort', callback: (payload: unknown) => void): void;
};
export type SettingsSaveReviewDeps = {
    events: Events;
    freeze(on: boolean): void;
    settle(): boolean | Promise<boolean>;
    vote(id: string, status: 'saved' | 'failed'): Promise<boolean>;
    notify(message: string): void;
    failureHint?(): string | null;
    resumeGeneration?(value: string): void;
};

const compare = (a: string, b: string) => a.length === b.length ? (a < b ? -1 : a > b ? 1 : 0) : a.length - b.length;
const validID = (value: unknown): value is string => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value);
export const validSettingsGeneration = (value: unknown): value is string =>
    typeof value === 'string' && /^(?:0|[1-9][0-9]{0,19})$/.test(value);
export const newerGeneration = (value: string, last: string): boolean => compare(value, last) >= 0;

// 冻结任意可逆 DOM 根（主窗/浮窗用 body.inert）；重复冻结/解冻幂等，解冻恢复调用前状态。
export function createInertFreeze(target: () => {inert: boolean} | null | undefined): (frozen: boolean) => void {
    let prior: boolean | undefined;
    return (frozen: boolean) => {
        const el = target();
        if (!el) return;
        if (frozen) {
            if (prior === undefined) {
                prior = el.inert;
                el.inert = true;
            }
        } else if (prior !== undefined) {
            el.inert = prior;
            prior = undefined;
        }
    };
}

type AbortPayload = {id: string; generation?: string; reason?: string};

export function installSettingsSaveReview(d: SettingsSaveReviewDeps): void {
    const appEvents = d.events;
    let current: {id: string; failed: boolean} | undefined;
    let newest = '';
    appEvents.onWindow('settings-save-review', async raw => {
        const id = typeof raw === 'string' ? raw : raw && typeof raw === 'object' && 'id' in raw ? (raw as {id: unknown}).id : null;
        if (!validID(id) || (newest && compare(id, newest) <= 0)) return;
        newest = id;
        const attempt = {id, failed: false};
        current = attempt;
        d.freeze(true);
        try { attempt.failed = (await d.settle()) !== true; }
        catch (error) {
            console.warn('退出前结算设置失败', error);
            attempt.failed = true;
        }
        if (current !== attempt) return;
        try {
            // 回执未被接收时不能把本窗永久冻住；Go 审查仍是唯一的提交/取消权威。
            if (await d.vote(id, attempt.failed ? 'failed' : 'saved')) return;
        } catch (error) {
            console.warn('设置退出回执未送达', error);
        }
        if (current !== attempt) return;
        current = undefined;
        d.freeze(false);
        d.notify('退出等待已结束，设置窗口仍保留，请重试。');
    });
    appEvents.onWindow('settings-save-abort', raw => {
        if (!raw || typeof raw !== 'object') return;
        const payload = raw as Partial<AbortPayload>;
        if (!validID(payload.id)) return;
        const generation = validSettingsGeneration(payload.generation) ? payload.generation : undefined;
        if (newest && compare(payload.id, newest) < 0) return;
        const wasCurrent = current;
        if (!wasCurrent && newest === payload.id && !generation) return;
        newest = payload.id;
        current = undefined;
        // 恢复的是 Go 发起本轮时捕获的原始代次；后续普通导航一旦推进了代次就不会被旧值覆盖。
        if (generation) d.resumeGeneration?.(generation);
        if (!wasCurrent) return;
        d.freeze(false);
        // 设置已经保存、仅因便签等别的窗口否决而取消：静默 thaw，不误报设置失败。
        if (payload.reason === 'canceled') return;
        const hint = payload.reason === 'failed' || payload.reason === 'timeout' ? d.failureHint?.() : null;
        if (hint) {
            d.notify(hint);
        } else if (wasCurrent.failed || payload.reason === 'failed') {
            d.notify('设置未保存，窗口已保留。请修正失败项或再次尝试退出。');
        } else {
            d.notify('退出等待已结束，设置窗口仍保留。请检查未保存的项目后重试。');
        }
    });
}
