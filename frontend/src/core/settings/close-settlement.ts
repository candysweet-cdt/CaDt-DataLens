// core/settings/close-settlement.ts：正常退出前收集本窗口已托管的设置写入域。
// 只回答「是否真的已经落盘」；无编辑/无在途写入时必须立即返回 true，不引入额外等待。
// 账本指纹（页面代次 + 修订 + 是否持有写入域）上报 Go 供多持有人票据结算；修订在
// 登记/注销与每次真实写入开始时推进，提交前任何新写都会改变指纹使本轮取消重试。
export type SettingsCloseCheck = () => boolean | Promise<boolean>;
export type SettingsCloseLedger = {generation: string; revision: number; present: boolean};
type LedgerListener = (ledger: SettingsCloseLedger) => void;
type InFlightOperation = {label: string; promise: Promise<unknown>};
export type SettingsCloseSettlement = {
    register(name: string, check: SettingsCloseCheck): () => void;
    names(): string[];
    settle(): Promise<boolean>;
    ledger(): SettingsCloseLedger;
    subscribe(listener: LedgerListener): () => void;
    /** 真实写入开始：推进修订并上报，让已投票后的程序性写也能在提交前被识别。 */
    noteWrite(): void;
    /** 记录已开始的一次性危险操作（不注册成可重试写者，只等待/报告结果）。 */
    trackOperation<T>(label: string, run: () => Promise<T> | T): Promise<T>;
    failureHint(): string | null;
};

let fallbackSequence = 0;
function newLedgerGeneration(): string {
    const perf = (globalThis as {performance?: {timeOrigin?: number}}).performance;
    const micros = Math.floor((typeof perf?.timeOrigin === 'number' ? perf.timeOrigin : Date.now()) * 1000);
    // Fixed-width timestamp prefix keeps page generations monotonic across reloads; Go rejects regressions.
    const stamp = String(micros).padStart(17, '0');
    const cryptoApi = (globalThis as {crypto?: {randomUUID?: () => string}}).crypto;
    if (cryptoApi && typeof cryptoApi.randomUUID === 'function') return stamp + '-' + cryptoApi.randomUUID();
    fallbackSequence++;
    return stamp + '-g-' + fallbackSequence + '-' + Math.random().toString(36).slice(2, 10);
}

export function createSettingsCloseSettlement(generation: string = newLedgerGeneration()): SettingsCloseSettlement {
    const checks = new Map<string, SettingsCloseCheck>();
    const listeners = new Set<LedgerListener>();
    const operations = new Set<InFlightOperation>();
    const failedOperations: string[] = [];
    let revision = 0;
    let settling = 0;
    let lastHint: string | null = null;
    const snapshot = (): SettingsCloseLedger => ({generation, revision, present: checks.size > 0});
    const notify = () => {
        const current = snapshot();
        for (const listener of Array.from(listeners)) {
            try {
                listener(current);
            } catch (error) {
                console.warn('设置退出账本监听失败', error);
            }
        }
    };
    const bump = () => {
        revision++;
        notify();
    };
    const settleOnce = async (): Promise<boolean> => {
        const list = Array.from(checks.values());
        const ops = Array.from(operations);
        let saved = true;
        await Promise.all([
            ...list.map(async check => {
                try {
                    if ((await check()) !== true) saved = false;
                } catch (error) {
                    // 写入域自身抛错等同于尚未落盘，不能放行退出。
                    console.warn('退出前结算设置失败', error);
                    saved = false;
                }
            }),
            ...ops.map(async op => {
                try {
                    await op.promise;
                } catch (error) {
                    console.warn('退出前等待后台操作失败', op.label, error);
                    saved = false;
                }
            }),
        ]);
        return saved;
    };
    return {
        register(name: string, check: SettingsCloseCheck): () => void {
            checks.set(name, check);
            bump();
            return () => {
                if (checks.get(name) === check) {
                    checks.delete(name);
                    bump();
                }
            };
        },
        names(): string[] {
            return Array.from(checks.keys());
        },
        async settle(): Promise<boolean> {
            settling++;
            lastHint = null;
            try {
                let saved = true;
                // 结算期间可能有新登记/新写者或新开始的后台操作：重复结算直到稳定，
                // 保证投票前已经看到本轮所有写入（不做无限重试）。
                for (let attempt = 0; attempt < 4; attempt++) {
                    const before = revision;
                    const beforeOps = operations.size;
                    saved = await settleOnce();
                    if (operations.size !== 0 && operations.size > beforeOps) continue;
                    if (revision !== before && attempt < 3) continue;
                    break;
                }
                if (failedOperations.length > 0) {
                    const labels = Array.from(new Set(failedOperations.splice(0)));
                    saved = false;
                    lastHint = '后台操作（' + labels.join('、') + '）未完成或失败，请核对结果后重试退出。';
                }
                if (!saved && lastHint === null && operations.size > 0) {
                    lastHint = '后台操作尚未结束，请核对结果后重试退出。';
                }
                return saved;
            } finally {
                settling--;
            }
        },
        ledger(): SettingsCloseLedger {
            return snapshot();
        },
        subscribe(listener: LedgerListener): () => void {
            listeners.add(listener);
            return () => { listeners.delete(listener); };
        },
        noteWrite(): void {
            // 结算自身触发的重试写不改变本轮指纹；投票后的程序性写推进修订供提交前复核拦截。
            if (settling > 0) return;
            bump();
        },
        trackOperation<T>(label: string, run: () => Promise<T> | T): Promise<T> {
            if (settling === 0) bump();
            let promise: Promise<T>;
            try {
                promise = Promise.resolve(run());
            } catch (error) {
                promise = Promise.reject(error);
            }
            const op: InFlightOperation = {label, promise};
            operations.add(op);
            promise.then(
                () => { operations.delete(op); },
                () => { operations.delete(op); failedOperations.push(label); },
            );
            return promise;
        },
        failureHint(): string | null {
            if (lastHint) return lastHint;
            if (operations.size > 0) return '后台操作尚未结束，请核对结果后重试退出。';
            return null;
        },
    };
}

// 每个 WebView 页面独立 JS realm，因此这里的单例天然按窗口隔离。
export const settingsCloseSettlement = createSettingsCloseSettlement();
export function registerSettingsCloseCheck(name: string, check: SettingsCloseCheck): () => void {
    return settingsCloseSettlement.register(name, check);
}
export function settleSettingsForClose(): Promise<boolean> {
    return settingsCloseSettlement.settle();
}
export function settingsCloseLedgerSnapshot(): SettingsCloseLedger {
    return settingsCloseSettlement.ledger();
}
export function noteSettingsWrite(): void {
    settingsCloseSettlement.noteWrite();
}
// 一次性危险清理/还原动作：只登记已开始的操作并等待其结果，绝不注册成可重试写者。
export function trackDestructiveOperation<T>(label: string, run: () => Promise<T> | T): Promise<T> {
    return settingsCloseSettlement.trackOperation(label, run);
}
export function settingsCloseFailureHint(): string | null {
    return settingsCloseSettlement.failureHint();
}

// 页面入口把本窗账本指纹上报 Go（真实窗口页面才持有 bindings）；取消挂载即停止上报。
export type SettingsCloseLedgerSink = {
    SettingsCloseLedger?: (generation: string, revision: number, present: boolean) => unknown;
};
// 同一份快照的连续拒绝上限：瞬时 bridge 失败必须重试到送达（参与资格与票据指纹都依赖它），
// 但 memo/terminal 等本就不持有设置写入域的页面会被永久拒绝，不能无限重试。
// 新登记/新修订会换快照并重置计数（确认 Present=false 后新登记上报失败仍会持续重试）。
const MAX_LEDGER_REPORT_RETRIES = 30;
export function attachSettingsCloseLedgerReporter(
    sink: SettingsCloseLedgerSink | null | undefined,
    settlement: SettingsCloseSettlement = settingsCloseSettlement,
    onError?: (error: unknown) => void,
): () => void {
    if (!sink || typeof sink.SettingsCloseLedger !== 'function') return () => {};
    let disposed = false;
    let sending = false;
    let pending: SettingsCloseLedger | null = null;
    let retries = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const reportError = (error: unknown) => {
        if (onError) onError(error);
        else console.warn('设置退出账本上报失败', error);
    };
    const clearRetry = () => {
        if (timer !== null) {
            clearTimeout(timer);
            timer = null;
        }
    };
    const scheduleRetry = () => {
        if (disposed || sending || timer !== null || pending === null) return;
        if (retries >= MAX_LEDGER_REPORT_RETRIES) {
            reportError(new Error('设置退出账本上报被连续拒绝 ' + retries + ' 次，已暂停（新修订会重置）'));
            return;
        }
        retries++;
        const delay = Math.min(1000, 25 * Math.pow(2, Math.min(retries - 1, 6)));
        timer = setTimeout(() => {
            timer = null;
            if (!disposed) flush();
        }, delay);
        const handle = timer as unknown as {unref?: () => void};
        if (typeof handle.unref === 'function') handle.unref();
    };
    const finish = (sent: SettingsCloseLedger, accepted: unknown) => {
        sending = false;
        if (disposed) return;
        if (accepted === false) {
            // Backend returned false (stale/not yet registered/rejected): keep the latest
            // snapshot queued and retry until accepted; never treat a rejected report as delivered.
            if (pending === null) pending = sent;
            scheduleRetry();
            return;
        }
        retries = 0;
        clearRetry();
        if (pending !== null) flush();
    };
    const flush = () => {
        if (disposed || sending || pending === null) return;
        const next = pending;
        pending = null;
        sending = true;
        let result: unknown;
        try {
            result = sink.SettingsCloseLedger!(next.generation, next.revision, next.present);
        } catch (error) {
            sending = false;
            reportError(error);
            if (!disposed && pending === null) pending = next;
            scheduleRetry();
            return;
        }
        const thenable = result !== null && (typeof result === 'object' || typeof result === 'function') &&
            typeof (result as {then?: unknown}).then === 'function';
        if (thenable) {
            Promise.resolve(result as PromiseLike<unknown>).then(
                accepted => finish(next, accepted),
                error => { reportError(error); finish(next, false); },
            );
        } else {
            finish(next, result);
        }
    };
    const receive = (ledger: SettingsCloseLedger) => {
        if (disposed) return;
        pending = ledger;
        retries = 0;
        clearRetry();
        flush();
    };
    const off = settlement.subscribe(receive);
    receive(settlement.ledger());
    return () => {
        disposed = true;
        off();
        pending = null;
        clearRetry();
    };
}
