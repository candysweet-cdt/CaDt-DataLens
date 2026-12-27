// wait-lifecycle.ts —— 等待票据（run-time wait tickets）。
//
// 审批、提问、资源排队各自有超时规则，但旧实现把「是否在等用户」直接散落在
// 各个 Map 上：没有唯一票据、重复契约结算、停止后迟到登记都无法统一处理。
// 这里只记录运行期身份和状态（不序列化，不保存输入值），供审批域按会话聚合，
// 以及后续的诊断/编排状态读取。

export type WaitTicketKind = 'approval' | 'question' | 'resource' | 'input' | 'plan';

export type WaitTicketState = 'pending' | 'settled' | 'cancelled';

export type WaitTicket = {
    /** 运行期唯一 id；不依赖模型提供的 toolCallId（跨会话可能重复）。 */
    id: string;
    sessionId: string;
    toolCallId: string;
    kind: WaitTicketKind;
    reason: string;
    startedAt: number;
    /** 毫秒时间戳；null = 人工授权等待（无限等待）。 */
    deadline: number | null;
    needsUser: boolean;
    cancellable: boolean;
    state: WaitTicketState;
    result?: any;
};

export type WaitLifecycleDeps = {
    now?: () => number;
    /** 唯一 id 生成（测试可注入）。 */
    newId?: (prefix: string) => string;
    /** 会话从「无待决」变「有待决」或反向时触发（仅 needsUser 票据）。 */
    onSessionWaiting?: (sessionId: string, waiting: boolean) => void;
};

export type WaitLifecycle = ReturnType<typeof createWaitLifecycle>;

export function createWaitLifecycle(deps: WaitLifecycleDeps = {}) {
    const now = deps.now || (() => Date.now());
    const tickets = new Map<string, WaitTicket>();
    const userWaitingBySession = new Map<string, number>();
    let seq = 0;
    const newId = deps.newId || ((prefix: string) => prefix + '-' + (++seq) + '-' + now().toString(36));

    function notifySession(sessionId: string): void {
        if (!deps.onSessionWaiting || !sessionId) return;
        try {
            deps.onSessionWaiting(sessionId, (userWaitingBySession.get(sessionId) || 0) > 0);
        } catch { /* 通知失败不影响票据结算 */ }
    }

    function open(sessionId: string, toolCallId: string, opts: Partial<WaitTicket> & {reason?: string; needsUser?: boolean} = {}): WaitTicket {
        const ticket: WaitTicket = {
            id: newId('wait'),
            sessionId: String(sessionId || ''),
            toolCallId: String(toolCallId || ''),
            kind: opts.kind || 'approval',
            reason: String(opts.reason || ''),
            startedAt: now(),
            deadline: opts.deadline === undefined ? null : opts.deadline,
            needsUser: opts.needsUser !== false,
            cancellable: opts.cancellable !== false,
            state: 'pending',
        };
        tickets.set(ticket.id, ticket);
        if (ticket.needsUser && ticket.sessionId) {
            const prev = userWaitingBySession.get(ticket.sessionId) || 0;
            userWaitingBySession.set(ticket.sessionId, prev + 1);
            if (prev === 0) notifySession(ticket.sessionId);
        }
        return ticket;
    }

    /** 唯一一次结算；重复回调 / 迟到回调返回 false，不覆盖结果。结算即移除票据，避免长会话累积。 */
    function settle(id: string, state: 'settled' | 'cancelled' = 'settled', result?: any): boolean {
        const ticket = tickets.get(id);
        if (!ticket || ticket.state !== 'pending') return false;
        ticket.state = state;
        ticket.result = result;
        if (ticket.needsUser && ticket.sessionId) {
            const left = (userWaitingBySession.get(ticket.sessionId) || 0) - 1;
            if (left <= 0) {
                userWaitingBySession.delete(ticket.sessionId);
                notifySession(ticket.sessionId);
            } else {
                userWaitingBySession.set(ticket.sessionId, left);
            }
        }
        tickets.delete(id);
        return true;
    }

    function get(id: string): WaitTicket | undefined {
        return tickets.get(id);
    }

    function forSession(sessionId: string): WaitTicket[] {
        const out: WaitTicket[] = [];
        for (const t of tickets.values()) {
            if (t.state === 'pending' && t.sessionId === sessionId) out.push(t);
        }
        return out;
    }

    /** 仅返回运行期未结算票据；调用方处理完后可按需清理。 */
    function pending(): WaitTicket[] {
        const out: WaitTicket[] = [];
        for (const t of tickets.values()) if (t.state === 'pending') out.push(t);
        return out;
    }

    function clearSettled(): void {
        for (const [id, t] of tickets) if (t.state !== 'pending') tickets.delete(id);
    }

    return {open, settle, get, forSession, pending, clearSettled, isSessionWaiting: (id: string) => (userWaitingBySession.get(id) || 0) > 0};
}
