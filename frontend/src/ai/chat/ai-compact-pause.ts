// 硬限制暂停只保存进程内的续跑凭据。复用起轮的租约与上下文装配，绝不重发原问题。
// 历史、权限、工作区或回合改变即作废。仅本次主动压缩提交可以推进凭据。
import {Button} from '../../core/ui/public.ts';
import {compactSnapshot} from './ai-compact-plan.ts';
import {isRealUserTurn} from './ai-context-slim.ts';

type Ticket = {
    valid: () => boolean;
    pins: any[];
    count: number;
};
const paused = new WeakMap<object, Ticket>();
const stamp = (s: any) => JSON.stringify([s.id, s.round, s.scope, s.planMode, s.workspace, s.archivedAt]);

export function storeCompactPause(session: any, pins: any[] = []) {
    const messages = session.messages;
    const count = messages.length;
    const state = stamp(session);
    const matches = compactSnapshot(session, count);
    const ticket: Ticket = {
        pins, count: messages.filter((m: any) => m.role === 'tool' && m.status === 'done').length,
        valid: () => paused.get(session) === ticket && !session.archivedAt && session.messages.length === count &&
            state === stamp(session) && matches(session),
    };
    paused.set(session, ticket);
    return ticket;
}

export function clearCompactPause(session: object) { paused.delete(session); }

export function readCompactPause(session: any) {
    const ticket = paused.get(session);
    return ticket?.valid() ? ticket : null;
}

type Controls = {
    active: (session: any) => boolean;
    compact: (options: any) => boolean;
    start: (session: any, text: string, opts: any) => Promise<any>;
    model: () => void;
    failure: (result: any) => void;
    resumeQueue: (id: string) => void;
};

export function appendCompactPause(host: HTMLElement, session: any, controls: Controls) {
    const ticket = readCompactPause(session);
    if (!ticket) return;
    const bar = document.createElement('div');
    bar.className = 'ai-interrupt-bar';
    bar.textContent = '上下文超限，已暂停。当前历史有 ' + ticket.count + ' 条成功工具记录。';
    const button = (label: string, act: () => void) => {
        bar.append(Button({label, className: 'ai-interrupt-resume', onClick: act}));
    };
    // 只保留本轮目标和插话。旧回合的目标已由摘要承接。
    let origin = session.messages.length - 1;
    while (origin >= 0 && !isRealUserTurn(session.messages[origin])) origin--;
    const currentTurn = new Set(session.messages.slice(Math.max(0, origin)));
    const pinnedAt = (cut: number) => [...ticket.pins, ...session.messages.slice(Math.max(0, origin), cut)
        .filter((m: any) => isRealUserTurn(m) || m.steer)];
    let starting = false;
    const proceed = async (proof: Ticket) => {
        if (starting || !proof.valid() || !controls.active(session)) return;
        starting = true;
        try {
            const result = await controls.start(session, '从最后一个已结算步骤继续。请核对工具记录，避免重复执行，未知结果先查证。', {
                app: {kind: 'interrupted', label: '上下文恢复'}, compactProof: proof,
                onStarted: () => controls.resumeQueue(session.id),
            });
            if (!result?.ok) controls.failure(result);
        } catch (error) { controls.failure({reason: 'resume_failed', error: String(error)}); }
        finally { starting = false; }
    };
    button('压缩后继续', () => {
        if (!ticket.valid() || !controls.active(session)) return;
        let proof: Ticket | undefined;
        controls.compact({
            session, stayPaused: true, validate: ticket.valid,
            pinnedAt,
            onPublish(archived: any[]) {
                const goals = archived.filter(m => currentTurn.has(m) && (isRealUserTurn(m) || m.steer));
                proof = storeCompactPause(session, [...ticket.pins, ...goals]);
            },
            onReleased() { if (proof) void proceed(proof); },
        });
    });
    button('切换模型', () => { if (ticket.valid() && controls.active(session)) controls.model(); });
    button('继续回合', () => { void proceed(ticket); });
    button('保留进度并停止', () => {
        if (paused.get(session) === ticket) clearCompactPause(session);
        bar.remove();
    });
    host.appendChild(bar);
}
