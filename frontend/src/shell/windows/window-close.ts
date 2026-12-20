import {installMemoCloseReview} from './memo-close-review.ts';
import type {MemoCloseReviewPorts} from './memo-close-review.ts';
import type {WindowLifetime} from './window-lifetime.ts';
// shell/window-close.ts：关窗 / 退出确认的三个窗口事件订阅（main.js 拆分 MB10）。
// closeReasonsText 是纯函数；三个 onWindow 订阅安装一次，宿主能力经 deps 注入。
type AnyFn = (...args: any[]) => any;
type WindowCloseDeps = {
    appEvents: {onWindow: (name: string, fn: AnyFn) => void};
    backend: any;
    flushCsvCellEditor: AnyFn;
    memoFlushHook: AnyFn | null;
    openCloseConfirmDialog: AnyFn;
    openConfirmDialog: AnyFn;
    get settings(): any;
    applySettings: AnyFn;
    beforeConfirm: () => void;
};

export function closeReasonsText(r: any, actionWord: string): string {
    const bgJobs = Number(r.bgJobs) || 0;
    const terms = Number(r.terms) || 0;
    const active = [];
    if (r.aiRunning) active.push('AI 会话正在进行中');
    if (bgJobs > 0) active.push(bgJobs + ' 个 AI 后台命令仍在运行');
    if (terms > 0) active.push(terms + ' 个终端正在执行任务');
    if (!active.length) return '';
    return (r.dirty ? '有未保存的修改，且 ' : '') + active.join('，') +
        '；' + actionWord + '将终止这些任务' + (r.dirty ? '并丢弃未保存的修改' : '') + '。';
}

export function installWindowCloseHandlers(deps: WindowCloseDeps) {
    const rememberClose = (remember: any, value: string) => {
        if (remember) { deps.settings.closeAction = value; deps.applySettings(); }
    };
    // close-choice：ask 模式点 X 的三选一（取消 / 退出应用 / 最小化到托盘）。
    deps.appEvents.onWindow('close-choice', (reasons) => {
        deps.beforeConfirm();
        deps.flushCsvCellEditor();
        if (deps.memoFlushHook) deps.memoFlushHook();
        deps.openCloseConfirmDialog(closeReasonsText(reasons || {}, '退出'), {
            cancel: () => {},
            exit: (remember: any) => { rememberClose(remember, 'exit'); if (deps.backend.ForceQuitAll) deps.backend.ForceQuitAll(); },
            tray: (remember: any) => { rememberClose(remember, 'tray'); if (deps.backend.MinimizeToTray) deps.backend.MinimizeToTray(); },
        });
    });
    deps.appEvents.onWindow('confirm-close', (reasons) => {
        deps.beforeConfirm();
        deps.flushCsvCellEditor();
        if (deps.memoFlushHook) deps.memoFlushHook();
        const message = closeReasonsText(reasons || {}, '关闭');
        if (message) {
            deps.openConfirmDialog(
                message,
                () => { if (deps.backend.ForceClose) deps.backend.ForceClose(); },
                '终止并关闭', '关闭', 'danger');
            return;
        }
        deps.openConfirmDialog(undefined, undefined, undefined, undefined, 'danger');
    });
    // 显式退出（菜单/托盘）：Go 汇总全部窗口的风险后发来；确认后一次关闭所有窗口。
    deps.appEvents.onWindow('app-quit-request', (reasons) => {
        deps.beforeConfirm();
        deps.flushCsvCellEditor();
        if (deps.memoFlushHook) deps.memoFlushHook();
        const message = closeReasonsText(reasons || {}, '退出');
        deps.openConfirmDialog(
            message || '确定退出应用？',
            () => { if (deps.backend.ForceQuitAll) deps.backend.ForceQuitAll(); },
            '退出', '退出应用', 'danger');
    });
}

type ShutdownDeps = {
    lifetime: WindowLifetime;
    backend: {AppGracefulQuitAck?: () => unknown; SetAIRunning?: (running: boolean) => unknown};
    flushCsvCellEditor: () => unknown;
    flushMemo: () => unknown;
    panel: () => {settleForShutdown?: () => unknown; hasActiveTurn?: () => boolean} | null;
    clock: Pick<Window, 'setInterval' | 'clearInterval'>;
    memoReview?: Omit<MemoCloseReviewPorts, 'events'>;
};

// 外部 --quit 是无 sender 的全局广播。每个窗口只应答一次；即使某一路失败，
// 其余保存和 AI 释放租约仍需完成。只让 Go 使用原来的 6s 兜底，不在前端抢先 ack。
export function installWindowShutdown(deps: ShutdownDeps) {
    const {appEvents} = deps.lifetime;
    if (deps.memoReview) installMemoCloseReview({...deps.memoReview, events: appEvents});
    let quitting = false;
    async function settle(task: () => unknown, name: string) {
        try { await task(); return true; }
        catch (e) { console.warn('退出时' + name + '失败', e); return false; }
    }
    appEvents.onApp('app-graceful-quit', async () => {
        if (quitting) return;
        quitting = true;
        const [, memoSaved] = await Promise.all([
            settle(deps.flushCsvCellEditor, '提交单元格'),
            settle(deps.flushMemo, '保存便签'),
            settle(() => deps.panel()?.settleForShutdown?.(), '结束 AI 会话'),
        ]);
        if (memoSaved) await settle(() => deps.backend.AppGracefulQuitAck?.(), '回执');
    });

    let lastRunning = false;
    const timer = deps.clock.setInterval(() => {
        try {
            const running = !!deps.panel()?.hasActiveTurn?.();
            if (running === lastRunning) return;
            lastRunning = running;
            Promise.resolve(deps.backend.SetAIRunning?.(running))
                .catch(e => console.warn('同步 AI 会话状态失败', e));
        } catch (e) { console.warn('读取 AI 会话状态失败', e); }
    }, 800);
    deps.lifetime.add(() => deps.clock.clearInterval(timer));
}
