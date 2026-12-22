// settings-owner-action.ts: owner-window confirmation for delegated session actions.
//
// Two-phase contract: presenting the dialog only displays the authoritative
// owner session. Confirming first asks Go for the single-use execution claim
// (host-time adjudication of expiry/cancel/route/instance); the local action
// runs only after that claim is granted and the captured session is rechecked.
// Invalidation events close only the matching dialog; duplicate or stale
// deliveries never execute and never touch a newer dialog.
import {createButton, openModal} from '../../core/ui/public.ts';

export type OwnerActionSession = {id: string; root: string; title: string};
export type OwnerActionResult = {status: string; message?: string};
export type OwnerActionClaimResult = {status?: unknown; claim?: unknown; message?: unknown};

export type OwnerActionPort = {
    session: () => OwnerActionSession | null;
    claim: (ticket: string, sessionId: string, sessionRoot: string) => Promise<OwnerActionClaimResult | unknown> | OwnerActionClaimResult | unknown;
    clearGrants: (id: string, root: string) => Promise<OwnerActionResult> | OwnerActionResult;
    clearTurnReview: (id: string, root: string) => Promise<OwnerActionResult>;
    receipt: (ticket: string, status: string, message: string) => Promise<unknown> | unknown;
    notify?: (message: string, isError: boolean) => void;
};

// A local action is not a delivered result. Only literal host acceptance is
// authoritative; an absent bridge, old void reply, or late false is not success.
type HostReceipt = (ticket: string, status: string, message: string) => unknown;
export async function forwardSettingsOwnerReceipt(call: HostReceipt | undefined, ticket: string, status: string, message: string): Promise<boolean> {
    return typeof call === 'function' && await call(ticket, status, message) === true;
}

export type OwnerActionRequest = {ticket?: unknown; action?: unknown; requestId?: unknown};

const ACTIONS = new Set(['session-clear-grants', 'turn-review-clear']);
const STATUSES = new Set(['ok', 'rejected', 'busy', 'failed', 'partial']);
const TICKET_RE = /^[1-9][0-9]{0,19}$/;
const CLAIM_STATUSES = new Set(['timeout', 'canceled', 'rejected', 'busy', 'failed', 'unknown', 'ok', 'partial']);

type ActiveEntry = {
    ticket: string;
    invalidate: (message: string) => void;
};

const activeActions = new Map<string, ActiveEntry>();
const recentTickets = new Set<string>();

function rememberTicket(ticket: string): void {
    recentTickets.add(ticket);
    if (recentTickets.size > 128) {
        const first = recentTickets.values().next().value;
        if (first !== undefined) recentTickets.delete(first);
    }
}

function textOf(error: unknown): string {
    if (error && typeof error === 'object' && 'message' in error) return String((error as {message?: unknown}).message);
    return String(error);
}

function sameSession(current: OwnerActionSession | null, captured: OwnerActionSession): boolean {
    return !!current && !!current.id && String(current.id) === captured.id && String(current.root || '') === captured.root;
}

export function ownerActionScopeText(action: string, session: OwnerActionSession): string {
    const name = session.title ? session.title + '（' + session.id + '）' : session.id;
    const root = session.root ? session.root : '未绑定工作区';
    if (action === 'session-clear-grants') {
        return '会话：' + name + '\n范围：仅清除该会话在本窗口的命令授权（内存态，不影响其他会话或项目规则）\n工作区：' + root;
    }
    return '会话：' + name + '\n范围：仅清理该会话保存的差异正文（聊天与记录卡保留，清理后无法恢复）\n工作区：' + root;
}

export function presentSettingsOwnerAction(payload: OwnerActionRequest, port: OwnerActionPort): void {
    const ticket = typeof payload?.ticket === 'string' ? payload.ticket : '';
    const action = typeof payload?.action === 'string' ? payload.action : '';
    if (!TICKET_RE.test(ticket) || !ACTIONS.has(action)) return;
    if (activeActions.has(ticket) || recentTickets.has(ticket)) return;
    const notify = (message: string, isError: boolean): void => {
        try { port.notify?.(message, isError); } catch (error) { console.warn('会话操作提示失败', error); }
    };
    const sendReceipt = async (status: string, message: string): Promise<boolean> => {
        try {
            const accepted = await Promise.resolve(port.receipt(ticket, status, message));
            return accepted === true;
        } catch (error) {
            notify('会话操作回执发送失败，结果待核对：' + textOf(error), true);
            return false;
        }
    };
    const session = port.session();
    if (!session || !session.id) {
        rememberTicket(ticket);
        void sendReceipt('failed', '来源编辑窗口没有当前会话').then(accepted => {
            if (!accepted) notify('来源编辑窗口没有当前会话', true);
        });
        return;
    }
    const captured: OwnerActionSession = {id: String(session.id), root: String(session.root || ''), title: String(session.title || '')};
    const scope = ownerActionScopeText(action, captured);
    const body = document.createElement('div');
    body.className = 'set-desc';
    body.style.whiteSpace = 'pre-line';
    body.textContent = scope;
    let dialog: {close: () => void; el?: {card?: HTMLElement}} | null = null;
    let confirmed = false;
    let replied = false;
    let claiming = false;
    let closed = false;

    const release = (): void => {
        activeActions.delete(ticket);
        rememberTicket(ticket);
    };
    const closeDialog = (): void => {
        if (closed) return;
        closed = true;
        try { dialog?.close(); } catch (error) { console.warn('关闭会话操作确认框失败', error); }
    };
    const settle = async (status: string, message: string, notifyResult: boolean): Promise<void> => {
        if (replied) return;
        replied = true;
        release();
        closeDialog();
        const accepted = await sendReceipt(status, message);
        if (!accepted && status === 'ok') {
            notify('来源窗口未接受结果回执，操作结果待核对', true);
        } else if (notifyResult) {
            notify(message, status !== 'ok');
        }
    };

    const cancel = createButton({
        label: '取消',
        onClick: () => {
            if (confirmed || replied || claiming) return;
            void settle('rejected', '已取消该会话操作', true);
        },
    });
    cancel.id = 'settings-owner-action-cancel';
    const ok = createButton({
        label: action === 'turn-review-clear' ? '清理差异正文' : '清除本会话授权',
        variant: 'danger',
        onClick: () => {
            if (confirmed || replied || claiming) return;
            const pre = port.session();
            if (!sameSession(pre, captured)) {
                void settle('rejected', '目标会话已变化，已取消本轮操作', true);
                return;
            }
            claiming = true;
            ok.disabled = true;
            cancel.disabled = true;
            let rawClaim: OwnerActionClaimResult | null = null;
            let claimError: unknown = null;
            void Promise.resolve()
                .then(() => replied ? undefined : port.claim(ticket, captured.id, captured.root))
                .then(value => { rawClaim = value as OwnerActionClaimResult; })
                .catch(error => { claimError = error; })
                .then(() => {
                    claiming = false;
                    // The host may have invalidated this ticket while its RPC was in flight.
                    if (replied) return;
                    if (closed) {
                        void settle('rejected', '确认窗口已关闭，本次操作未执行', true);
                        return;
                    }
                    if (claimError) {
                        void settle('failed', '未能确认操作许可，本次操作未执行：' + textOf(claimError), true);
                        return;
                    }
                    const claimStatus = rawClaim && typeof rawClaim.status === 'string' ? rawClaim.status : 'failed';
                    const claimId = rawClaim && typeof rawClaim.claim === 'string' ? rawClaim.claim : '';
                    if (claimStatus !== 'claimed' || !claimId) {
                        replied = true;
                        closeDialog();
                        const safe = CLAIM_STATUSES.has(claimStatus) ? claimStatus : 'failed';
                        const defaultMessage = safe === 'timeout'
                            ? '等待来源窗口确认超时，已取消本轮操作'
                            : safe === 'busy'
                                ? '该会话操作正在执行，请勿重复确认'
                                : safe === 'canceled'
                                    ? '来源窗口或设置窗口已变化，已取消本轮操作'
                                    : safe === 'failed'
                                        ? '来源窗口未能开始该会话操作'
                                        : '来源窗口未确认该会话操作';
                        const message = rawClaim && typeof rawClaim.message === 'string' && rawClaim.message.trim()
                            ? rawClaim.message.trim()
                            : defaultMessage;
                        notify(message, true);
                        release();
                        return;
                    }
                    const current = port.session();
                    if (!sameSession(current, captured)) {
                        void settle('rejected', '目标会话已变化，已取消本轮操作', true);
                        return;
                    }
                    confirmed = true;
                    closeDialog();
                    void (async () => {
                        try {
                            const result = action === 'session-clear-grants'
                                ? await Promise.resolve(port.clearGrants(captured.id, captured.root))
                                : await Promise.resolve(port.clearTurnReview(captured.id, captured.root));
                            const status = result && STATUSES.has(String(result.status)) ? String(result.status) : 'failed';
                            const message = result && typeof result.message === 'string' && result.message.trim()
                                ? result.message.trim()
                                : (status === 'ok' ? '操作已完成' : '来源窗口未能完成操作');
                            await settle(status, message, true);
                        } catch (error) {
                            await settle('failed', '操作失败：' + textOf(error), true);
                        }
                    })();
                });
        },
    });
    ok.id = 'settings-owner-action-ok';
    dialog = openModal({
        id: 'settings-owner-action-confirm', mask: 'auto', tier: 'modal', initialFocus: cancel,
        onClose: () => {
            closed = true;
            if (claiming || confirmed || replied) return;
            replied = true;
            release();
            void sendReceipt('rejected', '已取消该会话操作').then(accepted => {
                notify(accepted ? '已取消该会话操作' : '取消回执未确认，操作许可将在时限后自动失效', !accepted);
            });
        },
    }, {title: '确认会话操作', body, footer: [cancel, ok]});
    if (dialog.el?.card) dialog.el.card.id = 'settings-owner-action-confirm';
    activeActions.set(ticket, {
        ticket,
        invalidate: (message: string) => {
            if (replied) return;
            replied = true;
            confirmed = false;
            claiming = false;
            closeDialog();
            release();
            notify(message || '会话操作已失效，已取消本轮操作', true);
        },
    });
}

// Invalidate only the dialog whose ticket matches the host event. Old-round
// deliveries never close a newer dialog and duplicate deliveries are no-ops.
export function invalidateSettingsOwnerAction(payload: unknown): boolean {
    if (!payload || typeof payload !== 'object') return false;
    const ticket = (payload as {ticket?: unknown}).ticket;
    if (typeof ticket !== 'string' || !TICKET_RE.test(ticket)) return false;
    const entry = activeActions.get(ticket);
    if (!entry) return false;
    const raw = (payload as {message?: unknown}).message;
    const message = typeof raw === 'string' ? raw.trim() : '';
    entry.invalidate(message);
    return true;
}

// Exit-blocked host event: only carries a human message for the toast.
export function settingsOwnerActionBlockedMessage(payload: unknown): string {
    const raw = payload && typeof payload === 'object' ? (payload as {message?: unknown}).message : '';
    return typeof raw === 'string' && raw.trim()
        ? raw.trim()
        : '会话操作仍在执行，本次退出已取消，请等待结果或核对后再重试';
}
