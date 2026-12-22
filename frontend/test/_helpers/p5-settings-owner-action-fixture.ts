// p5-settings-owner-action-fixture.ts: real-DOM tests for delegated session actions.
import {installModalStack} from '../../src/core/ui/public.ts';
import {presentSettingsOwnerAction, invalidateSettingsOwnerAction} from '../../src/settings/runtime/settings-owner-action.ts';
import {createStandaloneAIPagesHost} from '../../src/settings/runtime/ai-settings-pages.ts';

type Check = (value: unknown, label: string) => void;
const tick = (ms = 0) => new Promise<void>(resolve => setTimeout(resolve, ms));
const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as unknown as T;

let ticketSeq = 1000;
function nextTicket(): string {
    ticketSeq += 1;
    return String(ticketSeq);
}

export async function verifySettingsOwnerActionConfirm(check: Check) {
    installModalStack(window);
    const receipts: Array<[string, string, string]> = [];
    const notices: Array<[string, boolean]> = [];
    let calls: string[] = [];
    let session: {id: string; root: string; title: string} | null = {id: 'sess-1', root: 'D:/ws-a', title: '合成会话'};
    let result: {status: string; message?: string} = {status: 'ok', message: '已完成'};
    let claimMode = 'claimed';
    let claimCalls = 0;
    let claimGate: {promise: Promise<void>; resolve: () => void} | null = null;
    let receiptAccept: boolean | undefined = true;
    let grantsThrow = false;
    let reviewReject = false;
    const port = {
        session: () => session,
        claim: async (ticket: string, id: string, root: string) => {
            claimCalls += 1;
            if (claimGate) await claimGate.promise;
            if (claimMode === 'throw') throw new Error('claim transport failed');
            if (claimMode === 'claimed') return {status: 'claimed', claim: 'claim-' + ticket + ':' + id + ':' + root};
            return {status: claimMode, message: 'host-' + claimMode};
        },
        clearGrants: (id: string, root: string) => {
            calls.push('grants:' + id + ':' + root);
            if (grantsThrow) throw new Error('sync clear failed');
            return result;
        },
        clearTurnReview: async (id: string, root: string) => {
            calls.push('review:' + id + ':' + root);
            if (reviewReject) throw new Error('async clear failed');
            return result;
        },
        receipt: async (ticket: string, status: string, message: string) => {
            receipts.push([ticket, status, message]);
            return receiptAccept;
        },
        notify: (message: string, isError: boolean) => notices.push([message, isError]),
    };

    // Cancel: no claim, no action, rejected receipt, dialog closed.
    {
        const ticket = nextTicket();
        presentSettingsOwnerAction({ticket, action: 'session-clear-grants', requestId: 'req-cancel'}, port);
        const bodyText = document.querySelector('#settings-owner-action-confirm .set-desc')?.textContent || '';
        check(bodyText.includes('合成会话') && bodyText.includes('sess-1') && bodyText.includes('D:/ws-a'), 'confirm shows session and scope');
        const okRef = el<HTMLButtonElement>('settings-owner-action-ok');
        el<HTMLButtonElement>('settings-owner-action-cancel').click();
        okRef.click();
        await tick(10);
        check(calls.length === 0 && claimCalls === 0, 'cancel never claims or executes');
        check(receipts.at(-1)?.[0] === ticket && receipts.at(-1)?.[1] === 'rejected', 'cancel reports rejected');
    }

    // A late grant must not revive a dialog invalidated by the host.
    for (const action of ['turn-review-clear', 'session-clear-grants']) {
        const ticket = nextTicket();
        let release!: () => void;
        claimGate = {promise: new Promise<void>(resolve => { release = resolve; }), resolve: () => release()};
        presentSettingsOwnerAction({ticket, action, requestId: 'late-' + ticket}, port);
        el<HTMLButtonElement>('settings-owner-action-ok').click();
        await Promise.resolve();
        check(invalidateSettingsOwnerAction({ticket}), 'in-flight dialog invalidated');
        claimGate.resolve();
        claimGate = null;
        await tick(10);
        check(calls.length === 0, action + ' late permission cannot run after invalidation');
    }

    // Confirm: action executes once; duplicate click ignored; duplicate event ignored.
    {
        receipts.length = 0;
        notices.length = 0;
        calls = [];
        claimCalls = 0;
        const ticket = nextTicket();
        presentSettingsOwnerAction({ticket, action: 'session-clear-grants', requestId: 'req-ok'}, port);
        presentSettingsOwnerAction({ticket, action: 'session-clear-grants', requestId: 'req-ok'}, port);
        const ok = el<HTMLButtonElement>('settings-owner-action-ok');
        ok.click();
        ok.click();
        await tick(20);
        check(claimCalls === 1 && calls.length === 1 && calls[0] === 'grants:sess-1:D:/ws-a', 'confirm claims and executes exactly once');
        check(receipts.length === 1 && receipts[0][0] === ticket && receipts[0][1] === 'ok', 'single ok receipt');
        check(notices.at(-1)?.[0] === '已完成', 'owner notified of result');
        check(!invalidateSettingsOwnerAction({ticket}), 'completed action releases dialog and session');
    }

    // Timeout before confirm: both actions must execute 0 times, no receipt sent by stale dialog.
    for (const action of ['session-clear-grants', 'turn-review-clear']) {
        receipts.length = 0;
        notices.length = 0;
        calls = [];
        claimCalls = 0;
        claimMode = 'timeout';
        const ticket = nextTicket();
        presentSettingsOwnerAction({ticket, action, requestId: 'req-timeout-' + action}, port);
        const okRef = el<HTMLButtonElement>('settings-owner-action-ok');
        okRef.click();
        await tick(20);
        check(claimCalls === 1 && calls.length === 0, action + ': expired confirmation executes 0 times');
        check(receipts.length === 0 && notices.at(-1)?.[0] === 'host-timeout', action + ': stale click reports host timeout without receipt');
        // Duplicate delivery of the expired ticket cannot recreate a dialog.
        presentSettingsOwnerAction({ticket, action, requestId: 'req-timeout-' + action}, port);
        await tick(5);
        check(!document.getElementById('settings-owner-action-ok'), action + ': expired ticket duplicate ignored');
    }

    // During in-flight claim, double click stays single flight; session switch after grant rejects before execution.
    {
        claimMode = 'claimed';
        calls = [];
        claimCalls = 0;
        receipts.length = 0;
        const ticket = nextTicket();
        presentSettingsOwnerAction({ticket, action: 'turn-review-clear', requestId: 'req-gate'}, port);
        let release: () => void = () => {};
        claimGate = {promise: new Promise<void>(resolve => { release = resolve; }), resolve: () => release()};
        const ok = el<HTMLButtonElement>('settings-owner-action-ok');
        ok.click();
        ok.click();
        await tick(10);
        check(claimCalls === 1 && ok.disabled === true, 'claim pending disables duplicate clicks');
        session = {id: 'sess-2', root: 'D:/ws-a', title: '另一会话'};
        release();
        claimGate = null;
        await tick(20);
        check(calls.length === 0 && receipts.at(-1)?.[1] === 'rejected' && receipts.at(-1)?.[2].includes('目标会话已变化'), 'session switch after claim rejects without executing');
        session = {id: 'sess-1', root: 'D:/ws-a', title: '合成会话'};
    }

    // Session changed before clicking: reject without calling claim.
    {
        calls = [];
        claimCalls = 0;
        receipts.length = 0;
        const ticket = nextTicket();
        presentSettingsOwnerAction({ticket, action: 'turn-review-clear', requestId: 'req-switch'}, port);
        session = {id: 'sess-2', root: 'D:/ws-a', title: '另一会话'};
        el<HTMLButtonElement>('settings-owner-action-ok').click();
        await tick(10);
        check(claimCalls === 0 && calls.length === 0 && receipts.at(-1)?.[1] === 'rejected', 'session switch before claim rejects');
        session = {id: 'sess-1', root: 'D:/ws-a', title: '合成会话'};
    }

    // Claim transport failure and host refusal never execute.
    {
        calls = [];
        receipts.length = 0;
        notices.length = 0;
        claimMode = 'throw';
        let ticket = nextTicket();
        presentSettingsOwnerAction({ticket, action: 'session-clear-grants', requestId: 'req-claim-err'}, port);
        el<HTMLButtonElement>('settings-owner-action-ok').click();
        await tick(20);
        check(calls.length === 0 && receipts.at(-1)?.[0] === ticket && receipts.at(-1)?.[1] === 'failed', 'claim transport error fails closed and reports failed receipt');
        for (const mode of ['canceled', 'busy', 'failed']) {
            claimMode = mode;
            calls = [];
            receipts.length = 0;
            notices.length = 0;
            ticket = nextTicket();
            presentSettingsOwnerAction({ticket, action: 'turn-review-clear', requestId: 'req-claim-' + mode}, port);
            el<HTMLButtonElement>('settings-owner-action-ok').click();
            await tick(20);
            check(calls.length === 0 && receipts.length === 0 && notices.at(-1)?.[1] === true, 'host claim refusal ' + mode + ' executes 0 times and sends no receipt');
        }
        claimMode = 'claimed';
    }

    // Busy / failed / partial results are propagated distinctly; sync throw and async rejection become failed.
    {
        session = {id: 'sess-1', root: 'D:/ws-a', title: '合成会话'};
        for (const status of ['busy', 'failed', 'partial']) {
            receipts.length = 0;
            calls = [];
            result = {status, message: 'synthetic ' + status};
            presentSettingsOwnerAction({ticket: nextTicket(), action: 'turn-review-clear', requestId: 'req-' + status}, port);
            el<HTMLButtonElement>('settings-owner-action-ok').click();
            await tick(20);
            check(calls.length === 1 && receipts.at(-1)?.[1] === status && receipts.at(-1)?.[2] === 'synthetic ' + status, 'propagates ' + status);
        }
        receipts.length = 0;
        calls = [];
        grantsThrow = true;
        presentSettingsOwnerAction({ticket: nextTicket(), action: 'session-clear-grants', requestId: 'req-sync-throw'}, port);
        el<HTMLButtonElement>('settings-owner-action-ok').click();
        await tick(20);
        grantsThrow = false;
        check(calls.length === 1 && receipts.at(-1)?.[1] === 'failed' && receipts.at(-1)?.[2].includes('sync clear failed'), 'sync action throw becomes failed result');
        receipts.length = 0;
        calls = [];
        reviewReject = true;
        presentSettingsOwnerAction({ticket: nextTicket(), action: 'turn-review-clear', requestId: 'req-async-reject'}, port);
        el<HTMLButtonElement>('settings-owner-action-ok').click();
        await tick(20);
        reviewReject = false;
        check(calls.length === 1 && receipts.at(-1)?.[1] === 'failed' && receipts.at(-1)?.[2].includes('async clear failed'), 'async action rejection becomes failed result');
        result = {status: 'ok', message: '已完成'};
        receiptAccept = true;
    }

    // Neither a rejected nor a missing host receipt can turn into a success notification.
    for (const accepted of [false, undefined]) {
        receipts.length = 0;
        notices.length = 0;
        calls = [];
        receiptAccept = accepted;
        presentSettingsOwnerAction({ticket: nextTicket(), action: 'session-clear-grants', requestId: 'req-receipt-false'}, port);
        el<HTMLButtonElement>('settings-owner-action-ok').click();
        await tick(20);
        receiptAccept = true;
        check(calls.length === 1 && notices.some(([m, e]) => e && m.includes('结果待核对')), 'unaccepted ok receipt prompts result verification');
    }
    {
        calls = [];
        notices.length = 0;
        const ticketA = nextTicket();
        presentSettingsOwnerAction({ticket: ticketA, action: 'session-clear-grants', requestId: 'req-inv-a'}, port);
        check(invalidateSettingsOwnerAction({ticket: ticketA, message: '超时，已取消'}) === true, 'matching invalidation handled');
        check(!document.getElementById('settings-owner-action-ok'), 'invalidated dialog closes');
        check(calls.length === 0 && notices.at(-1)?.[0] === '超时，已取消', 'invalidation does not execute');
        const ticketB = nextTicket();
        presentSettingsOwnerAction({ticket: ticketB, action: 'session-clear-grants', requestId: 'req-inv-b'}, port);
        check(invalidateSettingsOwnerAction({ticket: ticketA, message: '旧轮回执'}) === false, 'old-ticket invalidation ignored');
        check(!!document.getElementById('settings-owner-action-ok'), 'old invalidation does not close new dialog');
        el<HTMLButtonElement>('settings-owner-action-ok').click();
        await tick(20);
        check(calls.length === 1, 'new dialog still executes once after old invalidation');
    }

    // No current session: failed receipt, no modal/action; invalid ticket/action ignored.
    {
        session = null;
        receipts.length = 0;
        calls = [];
        const before = receipts.length;
        claimCalls = 0;
        presentSettingsOwnerAction({ticket: nextTicket(), action: 'session-clear-grants', requestId: 'req-no-session'}, port);
        await tick(10);
        check(calls.length === 0 && claimCalls === 0, 'missing session never claims or executes');
        presentSettingsOwnerAction({ticket: 'x', action: 'session-clear-grants'}, port);
        presentSettingsOwnerAction({ticket: nextTicket(), action: 'clear-all-sessions'}, port);
        await tick(5);
        check(receipts.length === before + 1 && receipts.at(-1)?.[1] === 'failed', 'missing session sends single failed receipt; invalid tickets ignored');
        session = {id: 'sess-1', root: 'D:/ws-a', title: '合成会话'};
    }
}

export async function verifySettingsOwnerActionControls(check: Check) {
    installModalStack(window);
    document.body.innerHTML = ''
        + '<div id="settings-toast" class="hidden"></div>'
        + '<div class="settings-pane" data-pane="permissions">'
        + '<div id="ai-opt-perm-table"></div><div id="ai-opt-perm-path"></div>'
        + '<div id="turn-review-capture-slot"></div><div id="turn-review-history-slot"></div>'
        + '<div id="turn-review-max-slot"></div><div id="turn-review-days-slot"></div><div id="turn-review-clear-slot"></div>'
        + '<div id="ai-opt-perm-session"></div>'
        + '<fieldset disabled><button type="button" id="ai-opt-perm-session-clear">清除本会话授权</button></fieldset>'
        + '<div id="ai-opt-perm-log"></div>'
        + '<div id="ai-opt-sandbox-state"></div><div id="ai-opt-local-status"></div><div id="ai-opt-local-test-result"></div>'
        + '<div id="ai-opt-approved"></div><button type="button" id="ai-opt-clear-sessions">清空全部</button>'
        + '</div>';
    const flashes: Array<[string, boolean]> = [];
    let generation: string | undefined = '5';
    let nextResult: any = {status: 'ok', message: '已清除当前会话的命令授权'};
    let gate: {promise: Promise<void>; resolve: () => void} | null = null;
    let openGate = (): void => {
        let release: () => void = () => {};
        gate = {promise: new Promise<void>(resolve => { release = resolve; }), resolve: () => release()};
    };
    const calls: Array<[string, string, string]> = [];
    const backend: any = {
        AIConfigRead: async () => '{}',
        AIConfigWriteIfUnchanged: async () => ({written: true, current: ''}),
        AIProjectRulesRead: async () => ({exists: false, text: '', size: 0, displayPath: '.cadt/permissions.json'}),
        SettingsOwnerAction: async (action: string, gen: string, requestId: string) => {
            calls.push([action, gen, requestId]);
            if (gate) await gate.promise;
            if (nextResult instanceof Error) throw nextResult;
            return nextResult;
        },
    };
    const host = createStandaloneAIPagesHost({
        backend,
        flash: (message: string, isError?: boolean) => flashes.push([message, !!isError]),
        getSettings: () => ({}),
        applySettings: () => {},
        getGeneration: () => generation,
    });
    await host.open('permissions');
    await tick(20);
    const sessionClear = el<HTMLButtonElement>('ai-opt-perm-session-clear');
    const clearSessions = el<HTMLButtonElement>('ai-opt-clear-sessions');
    check(sessionClear.disabled === false, 'session clear enabled with generation and delegation');
    check(clearSessions.disabled === true, 'clear all sessions remains disabled');
    const turnClear = el<HTMLButtonElement>('turn-review-clear');
    check(!!turnClear && turnClear.disabled === false, 'turn-review clear enabled with delegation');
    turnClear.click();
    await tick(20);
    check(calls.length === 1 && calls[0][0] === 'turn-review-clear' && calls[0][1] === '5' && /^[A-Za-z0-9_-]+$/.test(calls[0][2]), 'turn review delegates with generation and request id');
    check(flashes.some(([m, e]) => !e && m.includes('已清除当前会话的命令授权')), 'ok result visible');

    // Double click while pending must not issue a second request; busy status shown.
    calls.length = 0;
    nextResult = {status: 'busy', message: '来源窗口正忙'};
    openGate();
    el<HTMLButtonElement>('ai-opt-perm-session-clear').click();
    el<HTMLButtonElement>('ai-opt-perm-session-clear').click();
    await tick(10);
    check(calls.length === 1 && calls[0][0] === 'session-clear-grants', 'double click single flight');
    check(el<HTMLButtonElement>('ai-opt-perm-session-clear').disabled === true, 'controls disabled while pending');
    gate.resolve();
    gate = null;
    await tick(20);
    check(flashes.at(-1)?.[1] === true && (flashes.at(-1)?.[0] || '').includes('来源窗口正忙'), 'busy result visible');
    check(el<HTMLButtonElement>('ai-opt-perm-session-clear').disabled === false, 'controls restored after result');

    // Rejected / timeout / failed results are distinct and keep settings window open.
    for (const [status, text] of [['rejected', '已在来源窗口取消'], ['timeout', '等待来源窗口确认超时'], ['failed', '来源选窗口未能完成']] as const) {
        nextResult = {status, message: text};
        flashes.length = 0;
        el<HTMLButtonElement>('ai-opt-perm-session-clear').click();
        await tick(20);
        check(flashes.some(([m, e]) => e && m.includes(text)), 'visible status: ' + status);
    }
    nextResult = new Error('transport denied');
    flashes.length = 0;
    el<HTMLButtonElement>('turn-review-clear').click();
    await tick(20);
    check(flashes.some(([m, e]) => e && m.includes('transport denied')), 'transport error visible');
    nextResult = {status: 'ok', message: ''};

    // Missing generation: delegated controls disabled with reason; clear all stays disabled.
    generation = undefined;
    await host.open('permissions');
    await tick(20);
    check(el<HTMLButtonElement>('ai-opt-perm-session-clear').disabled === true, 'session clear disabled without generation');
    check(el<HTMLButtonElement>('turn-review-clear').disabled === true, 'turn review clear disabled without generation');
    check(el<HTMLButtonElement>('ai-opt-clear-sessions').disabled === true, 'clear all never enabled');
    check((document.getElementById('ai-opt-perm-session')?.textContent || '').includes('委托来源编辑窗口'), 'scope note explains delegation');
    host.dispose();
}
