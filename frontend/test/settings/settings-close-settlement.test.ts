import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {bindAutoStart, settleAutoStartForClose} from '../../src/settings/runtime/autostart-control.ts';
import {createSettingsCloseSettlement, registerSettingsCloseCheck, settleSettingsForClose, attachSettingsCloseLedgerReporter} from '../../src/core/settings/close-settlement.ts';
import {createSnapshotWriter, settleSnapshotForClose, startStandaloneSettings} from '../../src/settings/runtime/standalone-host.ts';
import {installSettingsSaveReview, createInertFreeze} from '../../src/settings/runtime/settings-save-review.ts';
import {createOrderedWriteQueue} from '../../src/ai/security/ai-write-queue.ts';
import {createAISettingsDisplay} from '../../src/ai/settings/ai-settings-display.ts';
import {installWindowShutdown} from '../../src/shell/windows/window-close.ts';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

async function waitUntil(condition: () => boolean, timeoutMs = 500): Promise<void> {
    const started = Date.now();
    while (!condition()) {
        if (Date.now() - started > timeoutMs) throw new Error('condition timed out');
        await new Promise<void>(resolve => setTimeout(resolve, 5));
    }
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return {promise, resolve, reject};
}

function autoStartFixture() {
    const row = {hidden: true};
    const desc = {textContent: ''};
    const dialog = {classList: {contains: (name: string) => name !== 'hidden'}};
    const box: any = {checked: false, disabled: true, _change: null,
        addEventListener(name: string, fn: () => unknown) { if (name === 'change') this._change = fn; }};
    const doc = {
        getElementById(id: string) {
            if (id === 'dlg-settings') return dialog;
            if (id === 'set-autostart') return row;
            if (id === 'autostart-control') return {};
            if (id === 'autostart-desc') return desc;
            return null;
        },
        defaultView: {addEventListener() {}},
    };
    let on = false, reads = 0, writes = 0, fail = false, mismatch = false;
    let gate: ReturnType<typeof deferred<void>> | null = null;
    const flash: string[] = [];
    const snapshot = () => ({supported: true, enabled: on, registered: on, blocked: false, path: on ? 'X:/probe.exe' : ''});
    const port = {
        GetAutoStartState: async () => { reads++; return snapshot(); },
        SetAutoStart: async (value: boolean) => {
            writes++;
            if (gate) await gate.promise;
            if (fail) throw Error('fixture denied');
            if (mismatch) return {supported: true, enabled: !value, registered: !value, blocked: false, path: ''};
            on = value;
            return snapshot();
        },
    };
    const cleanup = bindAutoStart(doc as unknown as Document, port, msg => flash.push(msg), () => box as HTMLInputElement);
    return {
        doc: doc as unknown as Document, box, flash, cleanup,
        reads: () => reads, writes: () => writes, on: () => on,
        setGate: (value: ReturnType<typeof deferred<void>> | null) => { gate = value; },
        setFail: (value: boolean) => { fail = value; },
        setMismatch: (value: boolean) => { mismatch = value; },
        fire: () => box._change!(),
    };
}

test('autostart: slow write waits, resolved promise with rejection blocks, retry passes, idle is immediate', async t => {
    const f = autoStartFixture();
    t.after(f.cleanup);
    await tick();
    assert.equal(await settleAutoStartForClose(f.doc), true);
    assert.equal(f.writes(), 0);

    const slow = deferred<void>();
    f.setGate(slow);
    f.box.checked = true;
    f.fire();
    const settling = settleAutoStartForClose(f.doc);
    let finished = false;
    void settling.then(() => { finished = true; });
    await tick();
    assert.equal(finished, false);

    slow.reject(new Error('fixture write denied'));
    assert.equal(await settling, false);
    assert.equal(f.on(), false);
    assert.equal(f.box.checked, false);
    assert.ok(f.flash.some(message => message.includes('自启动设置未能保存')));

    const retry = deferred<void>();
    f.setGate(retry);
    f.box.checked = true;
    f.fire();
    const again = settleAutoStartForClose(f.doc);
    retry.resolve(undefined);
    assert.equal(await again, true);
    assert.equal(f.on(), true);
    assert.equal(f.box.checked, true);
});

test('autostart mismatch', async t => {
    const f = autoStartFixture();
    t.after(f.cleanup);
    await tick();
    f.setMismatch(true);
    f.box.checked = true;
    f.fire();
    assert.equal(await settleAutoStartForClose(f.doc), false);
    assert.match(f.flash[0], /未能保存/);
});

function shutdownHarness(settleSettings: () => boolean | Promise<boolean>) {
    const handlers = new Map<string, (payload: unknown) => Promise<void> | void>();
    const log: string[] = [];
    installWindowShutdown({
        lifetime: {appEvents: {onApp: (name, fn) => { handlers.set(name, fn); }, onWindow: () => {}}, add: () => {}} as any,
        backend: {AppGracefulQuitAck: () => log.push('ack')},
        flushCsvCellEditor: () => log.push('csv'),
        flushMemo: () => log.push('memo'),
        settleSettings,
        panel: () => null,
        clock: {setInterval: () => 1, clearInterval: () => {}} as Pick<Window, 'setInterval' | 'clearInterval'>,
    });
    return {run: (round = 'r1') => handlers.get('app-graceful-quit')!({round}), log};
}

test('shutdown ack waits for actual settings persistence', async t => {
    const f = autoStartFixture();
    t.after(f.cleanup);
    await tick();
    const gate = deferred<void>();
    f.setGate(gate);
    const s = shutdownHarness(() => settleSettingsForClose());
    f.box.checked = true;
    f.fire();
    const running = s.run();
    gate.reject(new Error('fixture denied'));
    await running;
    await tick();
    assert.deepEqual(s.log, ['csv', 'memo']);
    assert.equal(f.on(), false);
});

test('shutdown ack has no extra wait without settings edits', async t => {
    const f = autoStartFixture();
    t.after(f.cleanup);
    await tick();
    const s = shutdownHarness(() => settleSettingsForClose());
    const started = Date.now();
    await s.run();
    await tick();
    assert.deepEqual(s.log, ['csv', 'memo', 'ack']);
    assert.ok(Date.now() - started < 150);
});

test('font debounce flushes immediately on close and does not write when idle', async () => {
    const settings: any = {aiChatFont: 14};
    let saves = 0;
    let fail = false;
    const panel: any = {
        style: {setProperty() {}},
        classList: {toggle() {}},
        ownerDocument: {documentElement: {classList: {toggle() {}, contains: () => false}, querySelectorAll: () => []}},
    };
    const display = createAISettingsDisplay({
        panel, settings, opt: {}, fonts: () => ({}),
        saveSettings: () => { saves++; if (fail) throw Error('synthetic denied'); },
        view: {applyPanelSide() {}, isOpen: () => false, renderMessages() {}, updateSendState() {},
            positionOverlays() {}, renderQuotaPill() {}, refreshSessionRail() {}, refreshSystemPromptEstimate() {}},
    });
    try {
        assert.equal(await settleSettingsForClose(), true);
        assert.equal(saves, 0);
        display.setAIChatFont(18, {deferSave: true});
        assert.equal(saves, 0);
        const started = Date.now();
        assert.equal(await settleSettingsForClose(), true);
        assert.equal(saves, 1);
        assert.ok(Date.now() - started < 150);
        assert.equal(settings.aiChatFont, 18);
        fail = true;
        display.setAIChatFont(20, {deferSave: true});
        assert.equal(await settleSettingsForClose(), false);
    } finally {
        fail = true;
        display.dispose();
    }
});

test('snapshot close settlement retries a failed write and reports recovery', () => {
    let diskFail = true;
    let writes = 0;
    let recovered = 0;
    const errors: string[] = [];
    const writer = createSnapshotWriter(() => { writes++; if (diskFail) throw Error('disk full'); },
        message => errors.push(message));
    assert.equal(writer.failed(), false);
    assert.equal(settleSnapshotForClose(writer, () => recovered++), true);
    assert.equal(writes, 0);
    assert.equal(writer.write(), false);
    assert.equal(writer.failed(), true);
    assert.equal(settleSnapshotForClose(writer, () => recovered++), false);
    assert.equal(recovered, 0);
    diskFail = false;
    assert.equal(settleSnapshotForClose(writer, () => recovered++), true);
    assert.equal(writer.failed(), false);
    assert.equal(recovered, 1);
    assert.equal(settleSnapshotForClose(writer, () => recovered++), true);
    assert.equal(recovered, 1);
    assert.match(errors[0], /设置未保存/);
});

test('project rules queue waits for in-flight writes and reports the latest failure', async () => {
    const queue = createOrderedWriteQueue();
    assert.equal(await queue.settle(), true);
    const gate = deferred<void>();
    const pending = queue.enqueue(async () => { await gate.promise; });
    let settled = false;
    const settling = queue.settle().then(value => { settled = true; return value; });
    await tick();
    assert.equal(settled, false);
    gate.reject(new Error('project rules denied'));
    await pending.catch(() => {});
    assert.equal(await settling, false);
    await queue.enqueue(async () => {});
    assert.equal(await queue.settle(), true);
});

test('settings save review: failed vote thawed after abort; cancelled abort is silent; stale ignored', async () => {
    const events = new Map<string, (payload: unknown) => unknown>();
    const freezes: boolean[] = [];
    const votes: [string, string][] = [];
    const notices: string[] = [];
    const resumed: string[] = [];
    let fail = true;
    installSettingsSaveReview({
        events: {onWindow: (name, fn) => { events.set(name, fn); }},
        freeze: value => freezes.push(value),
        settle: () => !fail,
        vote: async (id, status) => { votes.push([id, status]); return true; },
        notify: text => notices.push(text),
        resumeGeneration: gen => resumed.push(gen),
    });
    await events.get('settings-save-review')!('9');
    assert.deepEqual(votes, [['9', 'failed']]);
    events.get('settings-save-abort')!({id: '9', generation: '4', reason: 'failed'});
    assert.deepEqual(freezes, [true, false]);
    assert.match(notices.at(-1)!, /设置未保存/);
    assert.deepEqual(resumed, ['4']);
    fail = false;
    await events.get('settings-save-review')!('10');
    assert.equal(votes.at(-1)![1], 'saved');
    const before = notices.length;
    events.get('settings-save-abort')!({id: '10', generation: '5', reason: 'canceled'});
    assert.deepEqual(freezes, [true, false, true, false]);
    assert.equal(notices.length, before, 'settings saved then memo veto must not report settings failure');
    events.get('settings-save-review')!('10');
    events.get('settings-save-abort')!({id: '9', generation: '4', reason: 'failed'});
    assert.equal(votes.at(-1)![1], 'saved');
    assert.equal(freezes.at(-1), false);
    assert.equal(resumed.at(-1), '5');
});

test('settings save review: abort before review thaws nothing and ignores late review; rejected vote thaws', async () => {
    const events = new Map<string, (payload: unknown) => unknown>();
    const freezes: boolean[] = [];
    const notices: string[] = [];
    let release!: () => void;
    let settleValue = false;
    installSettingsSaveReview({
        events: {onWindow: (name, fn) => { events.set(name, fn); }},
        freeze: value => freezes.push(value),
        settle: () => new Promise<boolean>(resolve => { release = () => resolve(settleValue); }),
        vote: async () => false,
        notify: text => notices.push(text),
    });
    const pending = events.get('settings-save-review')!('20');
    assert.deepEqual(freezes, [true]);
    events.get('settings-save-abort')!({id: '20', generation: '7', reason: 'canceled'});
    assert.deepEqual(freezes, [true, false]);
    settleValue = true;
    release();
    await pending;
    assert.deepEqual(notices, []);
    events.get('settings-save-review')!('20');
    events.get('settings-save-review')!('19');
    assert.deepEqual(freezes, [true, false]);
    const rejected = events.get('settings-save-review')!('21');
    release();
    await rejected;
    assert.deepEqual(freezes, [true, false, true, false]);
    assert.match(notices.at(-1)!, /窗口仍保留/);
});

test('standalone settings close review freezes dialog and thaws cleanly', async t => {
    const savedDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
    t.after(() => {
        if (savedDocument) Object.defineProperty(globalThis, 'document', savedDocument);
        else Reflect.deleteProperty(globalThis, 'document');
    });
    const dlg: any = {inert: false, querySelector: () => null, focus: () => {}};
    Object.defineProperty(globalThis, 'document', {configurable: true, value: {
        body: {classList: {add() {}}},
        documentElement: {classList: {remove() {}}},
        querySelector: (selector: string) => selector === '#dlg-settings' ? dlg : null,
        querySelectorAll: () => [],
        getElementById: () => null,
    }});
    const events = new Map<string, (payload: unknown) => unknown>();
    const votes: [string, string][] = [];
    const toasts: [string, boolean][] = [];
    let allow = true;
    const unregister = registerSettingsCloseCheck('standalone-test-check', () => allow);
    t.after(unregister);
    await startStandaloneSettings({
        getRoute: async () => ({workspace: '', pane: 'general'}),
        onNavigate() {}, workspace() {}, apply() {}, open() {}, locate() {},
        minimize() {}, maximize() {},
        closeReview: {
            events: {onWindow: (name, fn) => { events.set(name, fn); }},
            vote: async (id, status) => { votes.push([id, status]); return true; },
        },
        toast: (text, error) => toasts.push([text, error]),
    } as any);
    assert.equal(typeof events.get('settings-save-review'), 'function');
    await events.get('settings-save-review')!('7');
    assert.equal(dlg.inert, true);
    assert.deepEqual(votes, [['7', 'saved']]);
    events.get('settings-save-abort')!({id: '7', generation: '3', reason: 'canceled'});
    assert.equal(dlg.inert, false);
    assert.equal(toasts.length, 0);
    allow = false;
    await events.get('settings-save-review')!('8');
    assert.deepEqual(votes.at(-1), ['8', 'failed']);
    events.get('settings-save-abort')!({id: '8', generation: '4', reason: 'failed'});
    assert.equal(dlg.inert, false);
    assert.match(toasts.at(-1)![0], /设置未保存/);
    assert.equal(toasts.at(-1)![1], true);
});

test('settings close ledger: page generation, registry revision, presence and no-write idle', async () => {
    const s = createSettingsCloseSettlement('page-A');
    assert.deepEqual(s.ledger(), {generation: 'page-A', revision: 0, present: false});
    const seen: Array<{generation: string; revision: number; present: boolean}> = [];
    const off = s.subscribe(ledger => seen.push(ledger));
    let writes = 0;
    const unregister = s.register('synthetic-idle', () => { writes++; return true; });
    assert.deepEqual(s.ledger(), {generation: 'page-A', revision: 1, present: true});
    assert.equal(await s.settle(), true);
    assert.equal(writes, 1);
    assert.deepEqual(s.ledger(), {generation: 'page-A', revision: 1, present: true});
    const unregisterSecond = s.register('synthetic-second', () => true);
    assert.equal(s.ledger().revision, 2);
    off();
    unregister();
    assert.deepEqual(s.ledger(), {generation: 'page-A', revision: 3, present: true});
    assert.equal(seen.length, 2);
    assert.deepEqual(seen.map(item => item.revision), [1, 2]);
    unregisterSecond();
    assert.deepEqual(s.ledger(), {generation: 'page-A', revision: 4, present: false});
    assert.equal(await s.settle(), true);
    assert.equal(writes, 1);
    const other = createSettingsCloseSettlement();
    assert.notEqual(other.ledger().generation, 'page-A');
    const unique = new Set(Array.from({length: 8}, () => createSettingsCloseSettlement().ledger().generation));
    assert.equal(unique.size, 8);
});

test('settings close ledger reporter reports initial/changes, stops on dispose and surfaces errors', async () => {
    const s = createSettingsCloseSettlement('page-report');
    const calls: Array<[string, number, boolean]> = [];
    const dispose = attachSettingsCloseLedgerReporter({
        SettingsCloseLedger: async (generation, revision, present) => { calls.push([generation, revision, present]); return true; },
    }, s);
    assert.deepEqual(calls, [['page-report', 0, false]]);
    const unregister = s.register('synthetic-reported', () => true);
    await tick();
    assert.deepEqual(calls.at(-1), ['page-report', 1, true]);
    dispose();
    unregister();
    await tick();
    assert.equal(calls.length, 2, 'disposed reporter must not keep reporting');
    assert.equal(attachSettingsCloseLedgerReporter(undefined, s)(), undefined);
    const failures: unknown[] = [];
    const off = attachSettingsCloseLedgerReporter({
        SettingsCloseLedger: () => Promise.reject(new Error('synthetic ledger rejected')),
    }, s, error => failures.push(error));
    await tick();
    off();
    assert.ok(failures.some(error => String(error).includes('synthetic ledger rejected')));
    const syncFailures: unknown[] = [];
    const syncOff = attachSettingsCloseLedgerReporter({
        SettingsCloseLedger: () => { throw new Error('synthetic sync ledger failure'); },
    }, s, error => syncFailures.push(error));
    syncOff();
    assert.ok(syncFailures.some(error => String(error).includes('synthetic sync ledger failure')));
});

test('main window inert freeze is idempotent, restores prior state and tolerates missing target', () => {
    const body = {inert: false};
    const freeze = createInertFreeze(() => body);
    freeze(true);
    assert.equal(body.inert, true);
    freeze(true);
    freeze(false);
    assert.equal(body.inert, false);
    freeze(false);
    assert.equal(body.inert, false);
    body.inert = true;
    const restore = createInertFreeze(() => body);
    restore(true);
    restore(false);
    assert.equal(body.inert, true, 'must restore the caller state rather than force false');
    const missing = createInertFreeze(() => null);
    missing(true);
    missing(false);
});

test('settings close ledger reporter: false/rejection is retried, snapshots serialized and coalesced to latest', async () => {
    const s = createSettingsCloseSettlement('page-retry');
    const calls: Array<[string, number, boolean]> = [];
    let first = 2;
    const dispose = attachSettingsCloseLedgerReporter({
        SettingsCloseLedger: async (generation, revision, present) => {
            calls.push([generation, revision, present]);
            if (first-- > 0) return false;
            return true;
        },
    }, s);
    const unregister = s.register('retry-check', () => true);
    await waitUntil(() => calls.some(call => call[2] === true), 800);
    assert.equal(calls[0][2], false, 'initial report rejected by backend must be retried, not dropped');
    assert.ok(calls.some(call => call[2] === true && call[1] >= 1), 'latest present ledger never delivered');
    dispose();
    unregister();
    const afterDispose = calls.length;
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(calls.length, afterDispose, 'disposed reporter kept retrying');

    const ordered = createSettingsCloseSettlement('page-ordered');
    const deferreds: Array<{resolve: (value: boolean) => void; call: [string, number, boolean]}> = [];
    const off = attachSettingsCloseLedgerReporter({
        SettingsCloseLedger: (generation, revision, present) => {
            const call: [string, number, boolean] = [generation, revision, present];
            return new Promise<boolean>(resolve => { deferreds.push({resolve, call}); });
        },
    }, ordered);
    assert.equal(deferreds.length, 1);
    const unregisterA = ordered.register('ordered-a', () => true);
    const unregisterB = ordered.register('ordered-b', () => true);
    assert.equal(deferreds.length, 1, 'in-flight report must serialize later snapshots');
    deferreds[0].resolve(true);
    await tick();
    assert.equal(deferreds.length, 2);
    assert.deepEqual(deferreds[1].call, ['page-ordered', 2, true], 'must coalesce to latest revision, not deliver stale rev1');
    deferreds[1].resolve(true);
    await tick();
    off();
    unregisterA();
    unregisterB();
    assert.equal(deferreds.length, 2);
});

test('settings close ledger reporter: sync false and thrown report both retry without invoking checks', async () => {
    const s = createSettingsCloseSettlement('page-sync-retry');
    let checks = 0;
    s.register('idle-check', () => { checks++; return true; });
    let calls = 0;
    const dispose = attachSettingsCloseLedgerReporter({
        SettingsCloseLedger: () => {
            calls++;
            if (calls < 3) throw new Error('bridge not ready');
            return true;
        },
    }, s, () => {});
    await waitUntil(() => calls >= 3, 800);
    dispose();
    assert.equal(checks, 0, 'reporting failures must not trigger settings checks or writes');

    const s2 = createSettingsCloseSettlement('page-sync-false');
    let falseCalls = 0;
    const off = attachSettingsCloseLedgerReporter({
        SettingsCloseLedger: () => { falseCalls++; return false; },
    }, s2, () => {});
    await waitUntil(() => falseCalls >= 2, 800);
    off();
    assert.ok(falseCalls >= 2, 'synchronous false acknowledgement was treated as success');
});

test('shutdown ack failure resets the listener so a later retry can settle and ack once', async () => {
    let allow = false;
    const acks: string[] = [];
    const handlers = new Map<string, (payload: unknown) => Promise<void> | void>();
    installWindowShutdown({
        lifetime: {appEvents: {onApp: (name, fn) => { handlers.set(name, fn); }, onWindow: () => {}}, add: () => {}} as any,
        backend: {AppGracefulQuitAck: (round: string) => { acks.push(round); }},
        flushCsvCellEditor: () => {},
        flushMemo: () => {},
        settleSettings: () => allow,
        panel: () => null,
        clock: {setInterval: () => 1, clearInterval: () => {}} as unknown as Pick<Window, 'setInterval' | 'clearInterval'>,
    });
    const first = handlers.get('app-graceful-quit')!({round: 'round-1'});
    await Promise.resolve(first);
    await tick();
    assert.deepEqual(acks, [], 'unfinished settings must not ack');
    allow = true;
    await handlers.get('app-graceful-quit')!({round: 'round-2'});
    await tick();
    assert.deepEqual(acks, ['round-2'], 'retry after failed final settlement was suppressed by stale quitting flag');
});

test('shutdown canceled round stops stale ack and lets a new round succeed; duplicate round ignored', async () => {
    let allow = false;
    const acks: string[] = [];
    const handlers = new Map<string, (payload: unknown) => Promise<void> | void>();
    let release!: () => void;
    let firstPending = true;
    installWindowShutdown({
        lifetime: {appEvents: {onApp: (name, fn) => { handlers.set(name, fn); }, onWindow: () => {}}, add: () => {}} as any,
        backend: {AppGracefulQuitAck: (round: string) => { acks.push(round); }},
        flushCsvCellEditor: () => {},
        flushMemo: () => {
            if (!firstPending) return Promise.resolve();
            firstPending = false;
            return new Promise<void>(resolve => { release = resolve; });
        },
        settleSettings: () => allow,
        panel: () => null,
        clock: {setInterval: () => 1, clearInterval: () => {}} as unknown as Pick<Window, 'setInterval' | 'clearInterval'>,
    });
    allow = true;
    const old = handlers.get('app-graceful-quit')!({round: 'round-A'});
    // 重复广播同轮次不重复执行。
    await handlers.get('app-graceful-quit')!({round: 'round-A'});
    // 不匹配轮次的取消不得影响 A；匹配轮次的取消才阻止迟到 ACK。
    handlers.get('app-graceful-quit-canceled')!({round: 'round-B'});
    handlers.get('app-graceful-quit-canceled')!({round: 'round-A'});
    release();
    await old;
    await tick();
    assert.deepEqual(acks, [], 'timed-out round A must not ack after cancellation');
    allow = true;
    await handlers.get('app-graceful-quit')!({round: 'round-B'});
    await tick();
    assert.deepEqual(acks, ['round-B'], 'fresh round B must still settle and ack once');
});

test('multi-window settings review fixture: only failed holder wakes; saved holder thaws silently; retry saves', async () => {
    const settingsLedger = createSettingsCloseSettlement('page-settings-fixture');
    const mainLedger = createSettingsCloseSettlement('page-main-fixture');
    let settingsReady = true;
    let mainReady = false;
    settingsLedger.register('settings-fixture-check', () => settingsReady);
    mainLedger.register('main-fixture-check', () => mainReady);
    const settingsEvents = new Map<string, (payload: unknown) => unknown>();
    const mainEvents = new Map<string, (payload: unknown) => unknown>();
    const freezes = {settings: [] as boolean[], main: [] as boolean[]};
    const votes: Array<[string, string, string]> = [];
    const notices = {settings: [] as string[], main: [] as string[]};
    const install = (events: Map<string, (payload: unknown) => unknown>, key: 'settings' | 'main',
        ledger: ReturnType<typeof createSettingsCloseSettlement>) =>
        installSettingsSaveReview({
            events: {onWindow: (name, fn) => { events.set(name, fn); }},
            freeze: value => freezes[key].push(value),
            settle: () => ledger.settle(),
            vote: async (id, status) => { votes.push([key, id, status]); return true; },
            notify: text => notices[key].push(text),
        });
    install(settingsEvents, 'settings', settingsLedger);
    install(mainEvents, 'main', mainLedger);
    await Promise.all([
        settingsEvents.get('settings-save-review')!('1'),
        mainEvents.get('settings-save-review')!('1'),
    ]);
    assert.deepEqual(votes.slice().sort(), [['main', '1', 'failed'], ['settings', '1', 'saved']]);
    settingsEvents.get('settings-save-abort')!({id: '1', generation: '0', reason: 'canceled'});
    mainEvents.get('settings-save-abort')!({id: '1', generation: '0', reason: 'failed'});
    assert.deepEqual(freezes.settings, [true, false]);
    assert.deepEqual(freezes.main, [true, false]);
    assert.equal(notices.settings.length, 0, 'saved holder thawed by sibling failure must stay silent');
    assert.match(notices.main.at(-1) ?? '', /设置未保存/);
    mainReady = true;
    await Promise.all([
        settingsEvents.get('settings-save-review')!('2'),
        mainEvents.get('settings-save-review')!('2'),
    ]);
    assert.deepEqual(votes.slice().sort(), [
        ['main', '1', 'failed'], ['main', '2', 'saved'],
        ['settings', '1', 'saved'], ['settings', '2', 'saved'],
    ]);
    assert.deepEqual(freezes.settings, [true, false, true]);
    assert.deepEqual(freezes.main, [true, false, true]);
    assert.equal(notices.settings.length, 0);
    assert.equal(notices.main.length, 1);
    assert.equal(settingsReady, true);
    assert.equal(settingsLedger.ledger().present, true);
    assert.equal(mainLedger.ledger().present, true);
});

test('settings close ledger: per-write revision bump and rejected report retried until accepted', async () => {
    const s = createSettingsCloseSettlement('page-write');
    const seen: Array<{revision: number; present: boolean}> = [];
    s.subscribe(ledger => seen.push({revision: ledger.revision, present: ledger.present}));
    const off = s.register('synthetic-writer', () => true);
    assert.equal(s.ledger().revision, 1);
    // 每次真实写入开始都推进修订，不能只在登记/注销时推进。
    s.noteWrite();
    s.noteWrite();
    assert.equal(s.ledger().revision, 3);
    assert.deepEqual(seen.map(item => item.revision), [1, 2, 3]);
    assert.equal(await s.settle(), true);
    s.noteWrite();
    assert.equal(s.ledger().revision, 4);
    off();

    // 已确认 Present=false 后新登记：上报被拒/失败必须持续重试直到送达，不能丢弃。
    const absent = createSettingsCloseSettlement('page-absent-retry');
    const calls: Array<[number, boolean]> = [];
    let rejectRemaining = 4;
    const dispose = attachSettingsCloseLedgerReporter({
        SettingsCloseLedger: async (_generation, revision, present) => {
            calls.push([revision, present]);
            if (present && rejectRemaining-- > 0) return false;
            return true;
        },
    }, absent, () => {});
    assert.deepEqual(calls, [[0, false]]);
    const unregister = absent.register('late-writer', () => true);
    await waitUntil(() => calls.some(call => call[1] === true) && rejectRemaining < 0, 1500);
    assert.ok(calls.filter(call => call[1] === true).length >= 5, 'rejected present report must keep retrying until accepted');
    assert.equal(absent.ledger().present, true);
    dispose();
    unregister();
});

test('destructive operations: waits only started op, no replay, failure/timeout hint and thaw', async () => {
    const s = createSettingsCloseSettlement('page-op');
    const gate = deferred<void>();
    let runs = 0;
    const pending = s.trackOperation('清除测试', () => { runs++; return gate.promise; });
    let settled = false;
    const waiting = s.settle().then(value => { settled = true; return value; });
    await tick();
    assert.equal(settled, false, 'settle must wait for an already-started destructive operation');
    assert.equal(runs, 1);
    gate.resolve(undefined);
    await pending;
    assert.equal(await waiting, true);
    assert.equal(runs, 1, 'completed operation must not be replayed');

    const failed = s.trackOperation('清空测试', async () => { runs++; throw Error('synthetic clear failed'); });
    await failed.catch(() => {});
    assert.equal(await s.settle(), false);
    assert.match(s.failureHint() ?? '', /核对结果/);
    assert.equal(await s.settle(), true, 'reported failure must not permanently block later exits');
    assert.equal(runs, 2, 'failed operation must never be replayed by settle');

    // 超时取消本轮：设置窗解冻并提示核对结果，不自动重放，不永久阻塞。
    const slow = deferred<void>();
    let slowRuns = 0;
    s.trackOperation('慢清理', () => { slowRuns++; return slow.promise; });
    const events = new Map<string, (payload: unknown) => unknown>();
    const freezes: boolean[] = [];
    const notices: string[] = [];
    installSettingsSaveReview({
        events: {onWindow: (name, fn) => { events.set(name, fn); }},
        freeze: value => freezes.push(value),
        settle: () => s.settle(),
        failureHint: () => s.failureHint(),
        vote: async () => true,
        notify: text => notices.push(text),
    });
    const review = events.get('settings-save-review')!('30');
    assert.deepEqual(freezes, [true]);
    events.get('settings-save-abort')!({id: '30', generation: '1', reason: 'timeout'});
    assert.deepEqual(freezes, [true, false]);
    assert.match(notices.at(-1) ?? '', /核对结果/);
    slow.resolve(undefined);
    await review;
    assert.equal(slowRuns, 1, 'timed-out destructive operation must not be replayed');
    assert.equal(await s.settle(), true, 'operation finishing later must not permanently block exits');
});

test('same writer saved then programmatic write changes ledger fingerprint before commit', async () => {
    const ledger = createSettingsCloseSettlement('page-programmatic');
    let ready = true;
    const events = new Map<string, (payload: unknown) => unknown>();
    const freezes: boolean[] = [];
    const votes: string[] = [];
    const notices: string[] = [];
    installSettingsSaveReview({
        events: {onWindow: (name, fn) => { events.set(name, fn); }},
        freeze: value => freezes.push(value),
        settle: () => ledger.settle(),
        vote: async (_id, status) => { votes.push(status); return true; },
        notify: text => notices.push(text),
    });
    const unregister = ledger.register('programmatic-writer', () => ready);
    await events.get('settings-save-review')!('40');
    assert.deepEqual(votes, ['saved']);
    const captured = ledger.ledger();
    // 投 saved 后同一写者再发程序性写：修订推进，提交前指纹复核必须发现变化并取消本轮。
    ledger.noteWrite();
    assert.notDeepEqual(ledger.ledger(), captured);
    assert.equal(ledger.ledger().revision, captured.revision + 1);
    events.get('settings-save-abort')!({id: '40', generation: '1', reason: 'canceled'});
    assert.deepEqual(freezes, [true, false]);
    assert.equal(notices.length, 0, 'saved window thawed by canceled round must stay silent and not steal focus');
    ready = false;
    await events.get('settings-save-review')!('41');
    assert.equal(votes.at(-1), 'failed');
    events.get('settings-save-abort')!({id: '41', generation: '1', reason: 'failed'});
    assert.deepEqual(freezes, [true, false, true, false]);
    assert.match(notices.at(-1) ?? '', /设置未保存/);
    unregister();
});

test('exit wiring guards: standalone settings final ack, readonly retry reset, light-edit cancel/flush failure', () => {
    const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
    const settingsEntry = read('../../src/shell/windows/entries/settings-window.ts');
    assert.match(settingsEntry, /installWindowShutdown\(/, 'standalone settings entry must install final ACK handler');
    assert.match(settingsEntry, /settleSettings:\s*\(\)\s*=>\s*settleSettingsForClose\(\)/, 'standalone final ACK must settle settings');
    const kit = read('../../src/settings/runtime/window-kit.ts');
    assert.match(kit, /finally\s*\{[\s\S]*inFlight\.delete\(round\)/, 'readonly window must release in-flight round guard');
    assert.match(kit, /app-graceful-quit-canceled/, 'readonly window must ignore canceled round');
    assert.match(kit, /AppGracefulQuitAck\(round\)/, 'readonly window must pass round to final ack');
    const light = read('../../src/editor/light/light-edit.ts');
    assert.match(light, /latestDraft !== state\.revision/, 'light edit must not ACK when draft flush failed');
    assert.match(light, /AppGracefulQuitAck', round/, 'light edit must pass round to final ack');
    assert.match(light, /app-graceful-quit-canceled[\s\S]*writing = false; lock\(\)/, 'light edit must unlock on matching cancel');
});
